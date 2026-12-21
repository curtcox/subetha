// Queue consumer for paid relay transports. Each job carries a reservation that is settled to the
// actual cost on success and released on permanent failure, so nothing is billed after the fact.
import { accountQueries } from "../accounts.ts";
import { endpointQueries } from "../endpoint-queries.ts";
import { accountStub } from "../durable/account.ts";
import { topicStub } from "../durable/topic.ts";
import { optedCountries } from "../endpoint-model.ts";
import type { DeliveryJob, Env } from "../types.ts";
import { senders, PermanentError } from "./index.ts";
import { checkRelayCircuit, checkTelephonyCircuit, tripAccountTelephonyCircuit } from "../cron.ts";
import { emitMetric, estimatedCostMicros } from "../telemetry.ts";
import { deliverSiteEvent, isSiteEventJob, stageSiteEvent, SITE_EVENT_ATTEMPTS } from "../site-event-producer.ts";

const MAX_ATTEMPTS = 5;

export async function processJob(job: DeliveryJob, env: Env): Promise<"delivered" | "skipped" | "failed" | "retry"> {
  const started = Date.now();
  const topic = topicStub(env, job.topic);
  const account = accountStub(env, job.owner);
  const skip = async (reason: string, outcome: string) => {
    await account.release(job.reservation.ref);
    await topic.recordDelivery(job.message.id!, { sub: job.sub.id, transport: job.sub.transport, result: `skipped: ${reason}` });
    emitMetric(env, { accountId: job.owner, event: "delivery", transport: job.sub.transport, sku: job.sku, outcome, latencyMs: Date.now() - started });
    return "skipped" as const;
  };
  if (job.mode !== "all" && (job.sub.after_s || job.attempt > 0) && (await topic.isAcked(job.message.id!))) {
    return skip("acked", "skipped_acked");
  }
  if (job.deadline_ms && Date.now() > job.deadline_ms) {
    return skip("past deadline", "skipped_deadline");
  }
  if (job.expires_ms && Date.now() >= job.expires_ms) {
    return skip("message expired", "skipped_expired");
  }
  // A retry after a successful send (bookkeeping failed, or the worker died before acking) must
  // not send again: the send is marked before any bookkeeping.
  if (await topic.wasSent(job.reservation.ref)) {
    await account.settle(job.reservation.ref, job.reservation.micros).catch(() => {});
    return "delivered";
  }
  // Re-check kill switches, freeze, subscription pause/delete, and country opt-out before sending
  // (important for delayed escalation jobs queued up to an hour earlier).
  const acct = await accountQueries.deliveryControls(env.DB)
    .bind(job.owner).first<{ paused: number; frozen_since: number | null; telephony_countries: string | null }>();
  if (acct?.paused) return skip("account paused", "skipped_paused");
  if (acct?.frozen_since) return skip("account frozen", "skipped_frozen");
  if (job.sub.country && job.sub.country !== "US" && acct && !optedCountries(acct.telephony_countries).includes(job.sub.country)) {
    return skip(`country ${job.sub.country} disabled`, "skipped_policy");
  }
  const meta = await topic.getMeta();
  if (meta?.policy.paused) return skip("topic paused", "skipped_paused");
  if (job.sub.id.startsWith("sub_")) {
    const subRow = await endpointQueries.subscriptionPausedById(env.DB).bind(job.sub.id).first<{ paused: number }>();
    if (!subRow || subRow.paused) return skip(subRow ? "subscription paused" : "subscription deleted", "skipped_paused");
  }
  const send = senders[job.sub.transport];
  let sent = false;
  try {
    if (!send) throw new PermanentError(`no sender for transport ${job.sub.transport}`);
    const relayCircuit = await checkRelayCircuit(env);
    if (relayCircuit) throw new PermanentError(`relay paused: ${relayCircuit}`);
    const telephony = job.sub.transport === "sms" || job.sub.transport === "voice" || job.sub.transport === "whatsapp";
    if (telephony) {
      const circuit = await checkTelephonyCircuit(env, job.owner);
      if (circuit) throw new PermanentError(`telephony paused: ${circuit}`);
    }
    const r = await send(job, env);
    sent = true;
    await topic.markSent(job.reservation.ref);
    const settled = Math.min(r.costMicros ?? job.reservation.micros, job.reservation.micros);
    // Deferred settlement (voice): the provider's status callback settles to the real duration.
    if (!r.deferSettle) await account.settle(job.reservation.ref, settled);
    const estCost = estimatedCostMicros(job.sku, 1);
    emitMetric(env, {
      accountId: job.owner, event: "delivery", transport: job.sub.transport, sku: job.sku, outcome: "delivered",
      revenueMicros: r.deferSettle ? job.reservation.micros : settled,
      providerCostMicros: estCost,
      latencyMs: Date.now() - started,
    });
    // Per-account margin guard: if a non-deferred telephony delivery settled below estimated provider cost, trip per-account breaker.
    if (telephony && !r.deferSettle && estCost > 0 && settled < estCost && job.sku !== "deliver_sms_intl" && job.sku !== "deliver_voice_intl") {
      await tripAccountTelephonyCircuit(env, job.owner, `telephony settled (${settled} µ$) below cost (${estCost} µ$)`);
    }
    await topic.recordDelivery(job.message.id!, { sub: job.sub.id, transport: job.sub.transport, result: "delivered", detail: r.detail });
    return "delivered";
  } catch (e) {
    if (sent) return "retry"; // bookkeeping failed after sending; the retry only settles
    const pastDeadline = !!job.deadline_ms && Date.now() >= job.deadline_ms;
    const permanent = e instanceof PermanentError || pastDeadline || job.attempt + 1 >= MAX_ATTEMPTS;
    await topic.recordDelivery(job.message.id!, { sub: job.sub.id, transport: job.sub.transport, result: permanent ? "failed" : "retrying", error: String((e as Error).message ?? e), attempt: job.attempt }).catch(() => {});
    if (permanent) {
      await account.release(job.reservation.ref).catch(() => {});
      // The owner's dead-letter topic, if the topic has one (never for a dead-letter event itself).
      if (!job.dl) await topic.deadLetter({ id: job.message.id!, ref: job.reservation.ref, sub: job.sub.id, endpoint: job.sub.endpoint, transport: job.sub.transport, reason: "failed", error: String((e as Error).message ?? e), attempts: job.attempt + 1 }).catch(() => {});
      // At most one endpoint.failed per subscription per hour (the charge is once per event id).
      await stageSiteEvent(env, job.owner, { type: "endpoint.failed", id: `${job.sub.id}${Math.floor(Date.now() / 3_600_000)}`,
        data: { subscription: job.sub.id, endpoint: job.sub.endpoint, transport: job.sub.transport, topic: job.topic } });
      emitMetric(env, { accountId: job.owner, event: "delivery", transport: job.sub.transport, sku: job.sku, outcome: "failed", latencyMs: Date.now() - started });
      return "failed";
    }
    return "retry";
  }
}

export async function handleDeliveryBatch(batch: MessageBatch<DeliveryJob>, env: Env, ctx: ExecutionContext) {
  for (const msg of batch.messages) {
    if (isSiteEventJob(msg.body)) {
      // Site events (DBA B11 J7) publish through subetha's own route, in process, with DBA's token.
      const { app } = await import("../app.ts");
      const r = await deliverSiteEvent(msg.body, env, (req) => Promise.resolve(app.fetch(req, env, ctx)));
      if (r === "retry" && msg.attempts < SITE_EVENT_ATTEMPTS) msg.retry({ delaySeconds: 60 });
      else msg.ack();
      continue;
    }
    const job = { ...msg.body, attempt: msg.attempts - 1 };
    const r = await processJob(job, env);
    if (r === "retry") msg.retry({ delaySeconds: Math.min(300, 5 * 2 ** job.attempt) });
    else msg.ack();
  }
}
