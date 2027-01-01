// TopicDO operations for dead letters (ROUTING_PLAN.md §3): recording, suppression and redelivery.
import { ulid, type Envelope, type Transport } from "@subetha/sdk/protocol";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "../../price-table.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { planDeliveries } from "../../routing.ts";
import { mmsMedia, smsBody, smsSegments, voiceMinutes } from "../../delivery/twilio.ts";
import { renderText } from "../../delivery/senders.ts";
import { destUnitPrice } from "../../delivery/destinations.ts";
import type { Caller, DeliveryJob } from "../../types.ts";
import { accountStub } from "../account.ts";
import { DEFAULT_DEAD_LETTER_PER_HOUR } from "../../model.ts";
import { ledgerRef } from "../../ledger-refs.ts";
import type { TopicDO } from "../topic.ts";
import { topicStub } from "./stub.ts";
import { type TraceRecord, PAID_PHONE, type DeadLetterInfo, type DeadLetterCount } from "./model.ts";
import * as config from "./config.ts";
import * as limits from "./limits.ts";
import * as money from "./money.ts";
import { managedBy } from "./profile.ts";
import * as traces from "./traces.ts";

/**
 * A delivery from this topic can't be made: publish a thin event on the owner's dead-letter topic,
 * at most `dead_letter_per_hour` per subscription (the rest are counted into the next event's
 * `suppressed`). Never throws: a dead letter that can't be sent is noted in the trace.
 */
export async function deadLetter(tdo: TopicDO, d: DeadLetterInfo): Promise<void> {
  await deadLetterInner(tdo, d).catch(async (e) => {
    await traces.recordDelivery(tdo, d.id, { sub: d.sub, result: "dead letter failed", error: String((e as Error)?.message ?? e) }).catch(() => {});
  });
}

async function deadLetterInner(tdo: TopicDO, d: DeadLetterInfo): Promise<void> {
  const meta = tdo.meta;
  const target = meta?.policy.dead_letter;
  if (!meta || !target || !(meta.policy.dead_letter_on ?? ["failed"]).includes(d.reason)) return;
  const hour = Math.floor(Date.now() / 3_600_000);
  const cap = meta.policy.dead_letter_per_hour ?? DEFAULT_DEAD_LETTER_PER_HOUR;
  const key = `dead_letter:${d.sub ?? d.reason}`;
  const st = tdo.kv.get<DeadLetterCount>(key) ?? { hour, n: 0, suppressed: 0 };
  if (st.hour !== hour) Object.assign(st, { hour, n: 0 });
  if (st.n >= cap) {
    const { held: _, ...open } = st;
    tdo.kv.put(key, { ...open, suppressed: st.suppressed + 1, ...(d.sub ? { sub: d.sub, endpoint: d.endpoint, transport: d.transport } : {}) });
    await tdo.ensureAlarm();
    await traces.recordDelivery(tdo, d.id, { sub: d.sub, result: "dead letter suppressed", error: `more than ${cap} this hour` });
    return;
  }
  const suppressed = st.suppressed;
  tdo.kv.put(key, { hour: st.hour, n: st.n + 1, suppressed: 0 });
  const giveBack = () => {
    const cur = tdo.kv.get<DeadLetterCount>(key);
    if (cur && suppressed) tdo.kv.put(key, { ...cur, suppressed: cur.suppressed + suppressed, held: true });
  };
  const stub = topicStub(tdo.env, target);
  const tm = await stub.getMeta();
  if (!tm || tm.owner !== meta.owner || managedBy(tm.policy)) {
    giveBack();
    await traces.recordDelivery(tdo, d.id, { sub: d.sub, result: "dead letter failed", error: `${target} is not a topic of this owner` });
    return;
  }
  const body = {
    topic: meta.name, id: d.id, ...(d.sub ? { subscription: d.sub, endpoint: d.endpoint, transport: d.transport } : {}), reason: d.reason,
    ...(d.error ? { error: d.error.slice(0, 500) } : {}), ...(d.attempts !== undefined ? { attempts: d.attempts } : {}),
    ...(d.steps !== undefined ? { steps: d.steps, delivered: d.delivered } : {}), suppressed,
  };
  const title = d.reason === "unacknowledged" ? "No acknowledgement" : `${d.reason === "failed" ? "Delivery failed" : "Not sent"}: ${d.transport}`;
  const tags = d.transport ? ["dead-letter", d.reason, d.transport] : ["dead-letter", d.reason];
  const r = await stub.publish({
    envelope: { topic: target, title, message: JSON.stringify(body), tags, content_type: "application/json" } as Envelope,
    caller: { accountId: meta.owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
    autoCreateOwner: null, idempotencyKey: `dl:${d.ref}`, bodyHash: `dl:${d.ref}`, dryRun: false,
    route: { mode: "any", maxCost: null, deny: [], allow: null }, deadLetter: true,
  });
  if (r.ok) {
    await traces.recordDelivery(tdo, d.id, { sub: d.sub, result: "dead-lettered", topic: target, message: r.value.message.id });
  } else {
    giveBack();
    await traces.recordDelivery(tdo, d.id, { sub: d.sub, result: "dead letter failed", error: r.error.code });
  }
}

/**
 * Sends the count of dead letters held back in an hour that has ended (the alarm calls this), one
 * event per subscription, unless a later dead letter already carried it. A count that can't be sent
 * waits for the next dead letter instead.
 */
export async function flushSuppressed(tdo: TopicDO, now: number): Promise<void> {
  const meta = tdo.meta;
  const target = meta?.policy.dead_letter;
  if (!meta || !target) return;
  const hour = Math.floor(now / 3_600_000);
  for (const { k, v } of tdo.sql.exec<{ k: string; v: string }>("SELECT k, v FROM kv WHERE k LIKE 'dead_letter:%'").toArray()) {
    const st = JSON.parse(v) as DeadLetterCount;
    if (!st.suppressed || st.held || st.hour >= hour) continue;
    tdo.kv.put(k, { ...st, suppressed: 0 });
    const restore = () => {
      const cur = tdo.kv.get<DeadLetterCount>(k);
      if (cur) tdo.kv.put(k, { ...cur, suppressed: cur.suppressed + st.suppressed, held: true });
    };
    try {
      const stub = topicStub(tdo.env, target);
      const tm = await stub.getMeta();
      if (!tm || tm.owner !== meta.owner || managedBy(tm.policy)) { restore(); continue; }
      const body = {
        topic: meta.name, ...(st.sub ? { subscription: st.sub, endpoint: st.endpoint, transport: st.transport } : {}),
        reason: "suppressed", suppressed: st.suppressed, hour: st.hour * 3600,
      };
      const ref = `dl:suppressed:${meta.name}:${k.slice("dead_letter:".length)}:${st.hour}`;
      const r = await stub.publish({
        envelope: { topic: target, title: `${st.suppressed} more dead letter${st.suppressed === 1 ? "" : "s"} not sent`, message: JSON.stringify(body), tags: ["dead-letter", "suppressed", ...(st.transport ? [st.transport] : [])], content_type: "application/json" } as Envelope,
        caller: { accountId: meta.owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
        autoCreateOwner: null, idempotencyKey: ref, bodyHash: ref, dryRun: false,
        route: { mode: "any", maxCost: null, deny: [], allow: null }, deadLetter: true,
      });
      if (!r.ok) restore();
    } catch (e) {
      restore();
      console.error("suppressed dead letters", e);
    }
  }
}

/** When the next held-back count is due (ms), or Infinity. */
export function suppressedDue(tdo: TopicDO): number {
  if (!tdo.meta?.policy.dead_letter) return Infinity;
  return tdo.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k LIKE 'dead_letter:%'").toArray()
    .map((r) => JSON.parse(r.v) as DeadLetterCount)
    .reduce((t, s) => (s.suppressed && !s.held ? Math.min(t, (s.hour + 1) * 3_600_000) : t), Infinity);
}

/**
 * Queue one new delivery of a stored message to one of this topic's endpoint subscriptions (the
 * replay for a dead letter: republishing the same id would be a duplicate). Owner only; charged an
 * API request plus the delivery, under the topic's current policy.
 */
export async function redeliver(tdo: TopicDO, id: string, subId: string, caller: Caller): Promise<RpcResult<{ queued: true; transport: Transport; cost_micros: number }>> {
  return asResult(async () => {
    const meta = tdo.meta;
    if (!meta || caller.accountId !== meta.owner) throw rpcError("forbidden", "only the topic owner can redeliver");
    const env = limits.messageById(tdo, id);
    if (!env || (env.expires !== undefined && env.expires <= Math.floor(Date.now() / 1000))) throw rpcError("not_found", "no such message on this topic (unknown or expired)");
    const sub = config.queuedSubs(tdo).find((q) => q.id === subId);
    if (!sub) throw rpcError("not_found", "no such endpoint subscription on this topic");
    if (tdo.accountPaused) throw rpcError("topic_paused", "account is paused");
    if (meta.policy.paused) throw rpcError("topic_paused");
    if (!tdo.env.DELIVERY) throw rpcError("provider_unavailable", "the delivery queue isn't configured");
    const tier = meta.tier ?? "standard";
    const dest = await config.destPrices(tdo);
    const plan = planDeliveries({
      liveSubscribers: [], queued: [{ ...sub, after_s: 0 }], mode: "any", priority: env.priority ?? 3,
      allowLists: [caller.transports, tdo.accountTransports.allow], denyLists: [caller.denyTransports, tdo.accountTransports.deny],
      policy: meta.policy, maxCostMicros: null, deadlineS: null, prices: PRICES, tier, nowMs: Date.now(),
      units: { sms: smsSegments(smsBody(env)), voice: voiceMinutes(renderText(env, 1500)) }, tags: env.tags ?? [],
      destPrice: (t, country) => (t === "sms" || t === "voice" ? destUnitPrice(dest, t, country, tier) : null),
      mms: mmsMedia(env) !== null,
    });
    const d = plan.deliveries[0];
    if (!d) throw rpcError("conflict", `this subscription wouldn't get the message now: ${plan.dropped[0]?.reason ?? "filtered"}`);
    const apiPrice = actionPriceMicros(PRICES, "api_request", tier);
    await money.chargeCaller(tdo, caller, apiPrice, ledgerRef("redeliver", id.toUpperCase(), ulid()));
    const payer = sub.payer ?? meta.owner;
    const ref = ledgerRef("dlv", id.toUpperCase(), sub.id, ulid());
    const r = await accountStub(tdo.env, payer).reserve(d.cost_micros, ref, null, {}, PAID_PHONE.has(d.transport) ? "telephony" : null, d.sku ? `sku=${d.sku}` : undefined);
    if (!r.ok) throw rpcError(r.code === "insufficient_balance" ? "insufficient_balance" : "spend_cap_exceeded", `the delivery couldn't be paid for: ${r.code}`);
    const job: DeliveryJob = { topic: meta.name, owner: payer, message: env, sub: { ...sub, after_s: 0 }, reservation: { ref, micros: d.cost_micros }, attempt: 0, sku: d.sku, mode: "any" };
    // A forward keeps the depth the message arrived with, so a redelivery can't reset the chain.
    if (d.transport === "topic") {
      const t = tdo.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
      const depth = t ? ((JSON.parse(t.json) as TraceRecord).forwarded as { depth?: number } | undefined)?.depth ?? 0 : 0;
      job.fwd = { depth, route: { mode: "any", maxCost: null, deny: [], allow: null } };
    }
    try {
      await tdo.env.DELIVERY.send(job);
    } catch (e) {
      await accountStub(tdo.env, payer).release(ref).catch(() => {});
      throw rpcError("internal", `couldn't queue the delivery: ${String((e as Error)?.message ?? e)}`);
    }
    await traces.recordDelivery(tdo, id, { sub: sub.id, transport: d.transport, result: "redelivery queued" });
    return { queued: true as const, transport: d.transport, cost_micros: apiPrice + d.cost_micros };
  });
}

export async function isAcked(tdo: TopicDO, id: string): Promise<boolean> {
  return tdo.sql.exec("SELECT 1 FROM acks WHERE id = ?", id.toUpperCase()).toArray().length > 0;
}
