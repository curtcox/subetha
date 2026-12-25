// TopicDO operations: publishing a message, from checks and pricing to fan-out and forwards.
import { endpointQueries } from "../../endpoint-queries.ts";
import { ulid, verifyEnvelope, type Envelope } from "@subetha/sdk/protocol";
import { actionPriceMicros, rentNanos } from "@subetha/pricing";
import { PRICES } from "../../price-table.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { planDeliveries, type Plan } from "../../routing.ts";
import { mmsMedia, smsBody, smsSegments, voiceMinutes } from "../../delivery/twilio.ts";
import { renderText } from "../../delivery/senders.ts";
import { destUnitPrice } from "../../delivery/destinations.ts";
import type { Caller, DeliveryJob, ForwardPlan, PublishInput, PublishResult, TopicMeta } from "../../types.ts";
import { accountStub } from "../account.ts";
import { MAX_DRY_RUN_FORWARDS, MAX_FORWARD_DEPTH } from "../../model.ts";
import { emitMetric, estimatedCostMicros } from "../../telemetry.ts";
import { applyChatEvent, archivedRow, chatMessage as toChatMessage, CONTENT_KINDS, prepareChatEvent } from "../topic-chat.ts";
import { pendingSearch, queueChatSearchChange } from "../topic-search.ts";
import { CHAT_SYSTEM_FROM } from "../../chat/types.ts";
import { parse, toPlainText, validateChatEvent } from "@subetha/sdk/chat";
import { operatorPolicy } from "../../chat/policy.ts";
import { ledgerRef } from "../../ledger-refs.ts";
import type { TopicDO } from "../topic.ts";
import { topicStub } from "./stub.ts";
import { DEFAULT_RETENTION_S, MAX_RETENTION_S, TRACE_GRACE_S, PAID_PHONE, MAX_CLOCK_SKEW_S, MAX_MESSAGE_AGE_S, today } from "./model.ts";
import * as config from "./config.ts";
import * as deadletters from "./deadletters.ts";
import * as housekeeping from "./housekeeping.ts";
import * as limits from "./limits.ts";
import * as money from "./money.ts";
import { whileOwned } from "./owner.ts";
import * as subscribe from "./subscribe.ts";
import * as traces from "./traces.ts";

export async function publish(tdo: TopicDO, input: PublishInput): Promise<RpcResult<PublishResult>> {
  return asResult(() => whileOwned(tdo, () => publishInner(tdo, input)));
}

async function publishInner(tdo: TopicDO, input: PublishInput): Promise<PublishResult> {
  // Read before any check below: a KV read lets other requests interleave.
  const dest = await config.destPrices(tdo);
  // Chat topics check the operator's policy layer (cached per isolate; the kill switch).
  const operator = tdo.meta?.policy.chat && tdo.meta.policy.chat.kind !== "member" ? await operatorPolicy(tdo.env) : {};
  const pendingCreate = !tdo.meta;
  let meta: TopicMeta;
  let effectiveTransports = tdo.accountTransports;
  let effectiveAccountPaused = tdo.accountPaused;
  if (pendingCreate) {
    if (input.chatWorkspace) throw rpcError("not_found", "no such channel or DM in this workspace");
    if (!input.autoCreateOwner) throw rpcError("no_funded_owner", "topic has no owner; create it first");
    meta = { name: input.envelope.topic, owner: input.autoCreateOwner, policy: {}, created_at: Date.now(), tier: input.autoCreateTier ?? "standard" };
    if (input.autoCreateAccountTransports) effectiveTransports = input.autoCreateAccountTransports;
    if (input.autoCreateAccountPaused) effectiveAccountPaused = true;
  } else {
    meta = tdo.meta!;
  }
  const { caller } = input;
  if (effectiveAccountPaused) throw rpcError("topic_paused", "account is paused");
  if (meta.policy.paused) throw rpcError("topic_paused");
  // A forward (ROUTING_PLAN.md §4) comes only from another topic of this owner, never into a chat topic.
  const forward = input.forward;
  if (forward && (meta.owner !== input.caller.accountId || meta.policy.chat)) throw rpcError("forbidden", "forwards go only to the owner's own non-chat topics");

  // `from` is relay-attested (spec §2.1) and outside the signature, so a publisher's own is dropped.
  let env = { ...input.envelope };
  if (input.attestedFrom && !meta.policy.chat) env.from = { ...input.attestedFrom }; else delete env.from;
  // Signatures (spec §4).
  if (env.sig !== undefined || meta.policy.require_signature) {
    if (env.sig === undefined) throw rpcError("signature_required");
    if (!(await verifyEnvelope(env))) throw rpcError("bad_signature");
  }
  const signed = env.sig !== undefined;
  if (env.sender !== undefined && !signed) throw rpcError("invalid_message", "sender is only accepted on signed messages");
  const signer: Caller = signed ? { ...caller, deviceId: env.sender as string } : caller;
  // Chat topics (spec/chat.md §2): members only, events checked against the projection, `from` attested.
  // The membership check comes first; the event itself is checked after duplicate detection,
  // so a retried edit or delete is answered as a duplicate rather than refused.
  // A member topic (an inbox, spec/chat.md §8) takes only what the relay publishes there.
  const inbox = !pendingCreate && meta.policy.chat?.kind === "member";
  if (inbox && !input.chatSystem) throw rpcError("forbidden", "only the relay publishes to a member's inbox");
  const chat = !!meta.policy.chat && !pendingCreate && !inbox;
  // The relay's own `system` events in a channel (policy changes), paid by the owner.
  const system = chat && !!input.chatSystem;
  // A command topic (spec/chat.md §3.5): the relay publishes invocations for whoever ran the
  // command; its handler answers with responses.
  const commandTopic = chat && meta.policy.chat!.kind === "command";
  const invocation = commandTopic && !!input.chatCommand;
  if (chat && !system && !invocation) prepareChatEvent(tdo.sql, env, caller, tdo.chatAccess, signed, { membershipOnly: true });
  else if (inbox || system || invocation) { /* the relay's own publish */ }
  else if (!tdo.canPublish(signer, meta)) throw rpcError("forbidden", "not allowed to publish to this topic");
  const anonymous = caller.accountId === null;
  const tier = meta.tier ?? "standard";

  // Idempotency.
  if (input.idempotencyKey && !pendingCreate) {
    const row = tdo.sql.exec<{ body_hash: string; message_id: string }>("SELECT body_hash, message_id FROM idem WHERE key = ?", input.idempotencyKey).toArray()[0];
    if (row) {
      if (row.body_hash !== input.bodyHash) throw rpcError("conflict", "Idempotency-Key reused with a different request");
      const msg = limits.messageById(tdo, row.message_id);
      if (msg) {
        // A replay is still an API request: charged, and rate limited when anonymous.
        const price = actionPriceMicros(PRICES, "api_request", tier);
        if (anonymous) {
          limits.anonRateLimit(tdo, Date.now());
          const paid = await money.spendOwnerCapped(tdo, price);
          if (paid !== "ok") throw money.spendFailureError(tdo, paid, true, price);
        } else {
          await money.chargeCaller(tdo, caller, price, ledgerRef("idem", row.message_id, ulid()));
        }
        return { message: msg, created_topic: false, duplicate: true, cost_micros: anonymous ? 0 : price, plan: [], dry_run: input.dryRun };
      }
    }
  }

  // Finalize the envelope. Times come from clients, so bound them: they drive retention charges.
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  if (env.time !== undefined && (env.time > nowSec + MAX_CLOCK_SKEW_S || env.time < nowSec - MAX_MESSAGE_AGE_S)) {
    throw rpcError("invalid_message", "time must be within 5 minutes in the future and 7 days in the past");
  }
  if (env.expires !== undefined && env.expires <= nowSec) throw rpcError("invalid_message", "message has already expired");
  // The publisher's own expiry (not the storage expiry): escalation steps never run after it.
  const publisherExpires = env.expires;
  const time = env.time ?? nowSec;
  const retention = Math.min(meta.policy.retention_s ?? DEFAULT_RETENTION_S, MAX_RETENTION_S);
  // Storage expiry: never longer than the topic's retention from now.
  const storeUntil = Math.min(env.expires ?? nowSec + retention, nowSec + retention);
  if (signed || env.enc) {
    // Signed or encrypted envelopes are delivered exactly as sent: any rewrite would break the
    // signature or the E2EE associated data (event is outside both).
    if (!env.id || env.time === undefined) throw rpcError("invalid_message", "signed and encrypted messages must carry id and time");
    env = { ...env, event: "message" };
  } else {
    env = { ...env, id: (env.id ?? ulid(nowMs)).toUpperCase(), time, event: "message", expires: storeUntil };
    if (env.priority === 3) delete env.priority;
  }

  const idKey = env.id!.toUpperCase();
  const apiPrice = actionPriceMicros(PRICES, "api_request", tier);
  // Signed messages are accepted for MAX_MESSAGE_AGE_S but stored only for the retention
  // period: remember their ids for the whole window so a captured one can't be replayed.
  if (!pendingCreate) {
    tdo.sql.exec("DELETE FROM seen WHERE until < ?", nowSec);
    if (signed && !limits.messageById(tdo, idKey) && tdo.sql.exec("SELECT 1 FROM seen WHERE id = ?", idKey).toArray().length) {
      throw rpcError("conflict", "this signed message was already published");
    }
    const dup = limits.messageById(tdo, idKey);
    if (dup && forward) return { message: dup, created_topic: false, duplicate: true, cost_micros: 0, plan: [], dry_run: input.dryRun, store_until: storeUntil };
    if (dup) {
      if (anonymous) {
        limits.anonRateLimit(tdo, nowMs);
        const paid = await money.spendOwnerCapped(tdo, apiPrice);
        if (paid !== "ok") throw money.spendFailureError(tdo, paid, true, apiPrice);
      } else {
        await money.chargeCaller(tdo, caller, apiPrice, ledgerRef("dup", idKey, ulid()));
      }
      return { message: dup, created_topic: false, duplicate: true, cost_micros: anonymous ? 0 : apiPrice, plan: [], dry_run: input.dryRun, store_until: storeUntil };
    }
  }

  if (system) {
    const problems = validateChatEvent(env, { relay: true });
    if (problems.length || env.chat?.kind !== "system") throw rpcError("invalid_message", problems.join("; ") || "the relay publishes system events only");
    env = { ...env, from: { ...CHAT_SYSTEM_FROM } };
  } else if (invocation) {
    const problems = validateChatEvent(env, { relay: true });
    if (problems.length || env.chat?.kind !== "command") throw rpcError("invalid_message", problems.join("; ") || "the relay publishes command events only");
    env = { ...env, from: { ...input.chatCommand!.from } as Envelope["from"] };
  } else if (chat) {
    env = prepareChatEvent(tdo.sql, env, caller, tdo.chatAccess, signed, { operator, scheduled: !!input.scheduled });
    limits.chatLimit(tdo, env, input.dryRun);
  }
  else if (inbox) env = { ...env, from: { ...CHAT_SYSTEM_FROM } };
  // Reactions, edits, deletes and pins are delivered live but never escalate to paid transports.
  // A command topic's invocations and responses go to every subscriber (its handler may be a webhook).
  const liveOnly = chat && !commandTopic && !CONTENT_KINDS.has(env.chat!.kind);

  // A topic with a model transform hands the finalized envelope back to a caller that can run it
  // (only unsigned, unencrypted messages: a rewrite would break either). Nothing is charged yet.
  // Moderation only reads a message, so signed ones are screened too; other transforms rewrite it.
  const transformable = !pendingCreate && !!tdo.transform && (!signed || tdo.transform.kind === "moderate") && !env.enc && input.transform === "ask";
  if (transformable && !input.dryRun) {
    return { message: env, created_topic: false, duplicate: false, cost_micros: 0, plan: [], dry_run: false, store_until: storeUntil, needs_transform: { ...tdo.transform!, owner: meta.owner, tier } };
  }
  const transformMicros = transformable ? actionPriceMicros(PRICES, "transform", tier) : 0;

  // Plan. A forward shares the message's cost cap with every topic before it ([R14]).
  const chainRoot = forward?.chain && input.route.maxCost !== null ? topicStub(tdo.env, forward.chain.topic) : null;
  let maxCost = input.route.maxCost;
  if (chainRoot && !input.dryRun) maxCost = await chainRoot.chainLeft(idKey, meta.name);
  const live = pendingCreate ? [] : subscribe.liveSubscribers(tdo, env);
  const planWithin = (cap: number | null) => planDeliveries({
    liveSubscribers: live,
    // An inbox notice paid_escalation doesn't apply to leaves out the phone transports.
    queued: pendingCreate || liveOnly ? [] : config.queuedSubs(tdo).filter((q) => !(inbox && input.noPaidTransports && PAID_PHONE.has(q.transport))),
    mode: input.route.mode,
    priority: env.priority ?? 3,
    allowLists: [input.route.allow, caller.transports, effectiveTransports.allow],
    denyLists: [input.route.deny, caller.denyTransports, effectiveTransports.deny],
    policy: meta.policy,
    maxCostMicros: cap,
    deadlineS: input.route.deadlineS ?? null,
    prices: PRICES,
    tier,
    nowMs,
    units: { sms: smsSegments(smsBody(env)), voice: voiceMinutes(renderText(env, 1500)) },
    tags: env.tags ?? [],
    destPrice: (t, country) => (t === "sms" || t === "voice" ? destUnitPrice(dest, t, country, tier) : null),
    mms: mmsMedia(env) !== null,
  });
  let plan = planWithin(maxCost);
  if (chainRoot && !input.dryRun) {
    // Another branch may have claimed since: plan again within what's left, then with no paid steps.
    for (let i = 0; !(await chainRoot.chainClaim(idKey, meta.name, plan.costMicros, i === 2)); i++) {
      plan = planWithin(i === 0 ? await chainRoot.chainLeft(idKey, meta.name) : 0);
    }
  }
  // A forward was paid for on the source topic (deliver_topic); fan-out and retention here are charged as usual.
  let publishPrice = forward ? 0 : actionPriceMicros(PRICES, "publish", tier);
  if (chat) publishPrice += actionPriceMicros(PRICES, "chat_event", tier);
  if (input.attachmentBytes) {
    const mbDays = (input.attachmentBytes / 1_048_576) * ((storeUntil - nowSec) / 86400);
    publishPrice += actionPriceMicros(PRICES, "attachment_upload", tier) * (input.attachmentCount ?? 1) + Math.ceil(rentNanos(PRICES, "attachment_mb_day", mbDays, tier) / 1000);
  }
  const liveAll = new Set(live.map((l) => l.id));
  const livePlanned = plan.deliveries.filter((d) => liveAll.has(d.subscriber));
  const liveAllowedIds = new Set(livePlanned.map((d) => d.subscriber));
  const liveCost = livePlanned.reduce((n, d) => n + d.cost_micros, 0);
  const queued = plan.deliveries.filter((d) => !liveAll.has(d.subscriber));
  // The trace (and so acks and the delivery state) outlives a short retention until an hour
  // after the last escalation step, so a late step can still be acknowledged.
  const lastStep = queued.reduce((n, d) => Math.max(n, d.after_s), 0);
  const traceUntil = queued.length ? Math.max(storeUntil, nowSec + lastStep + TRACE_GRACE_S) : storeUntil;
  const retentionNanos = rentNanos(PRICES, "retention_message_day", (storeUntil - nowSec) / 86400, tier);
  const retentionMicros = Math.ceil(retentionNanos / 1000);

  // A chat member's paid transports on their own inbox are theirs to pay (QueuedSubscription.payer).
  const subPayers = new Map(config.queuedSubs(tdo).map((s) => [s.id, s.payer ?? meta.owner]));
  const queuedCost = queued.filter((d) => (subPayers.get(d.subscriber) ?? meta.owner) === meta.owner).reduce((n, d) => n + d.cost_micros, 0);
  // What this publish costs the caller in whole µ$: a dry run's quote and X-Cost-Micros alike.
  // Retention is metered in nano-dollars to the owner, so it is quoted on its own.
  const callerOwns = caller.accountId === meta.owner;
  const callerCost = (anonymous ? 0 : publishPrice) + (callerOwns ? liveCost + queuedCost : 0);

  if (input.dryRun) {
    if (anonymous) throw rpcError("unauthorized", "dry runs need an account (they're charged as an API request)");
    await money.chargeCaller(tdo, caller, apiPrice, forward ? ledgerRef("dry", idKey, meta.name) : ledgerRef("dry", idKey));
    // The topics this would be forwarded to are the owner's too, so they're planned and priced here.
    const fwd = callerOwns && !forward ? await planForwards(tdo, env, plan, input, caller) : null;
    const forwardCost = fwd ? fwd.plans.reduce((n, f) => n + f.cost_micros, 0) : 0;
    // The owner also pays for the topic's transform (charged by runTransform, outside this object).
    return { message: env, created_topic: false, duplicate: false, cost_micros: callerCost + forwardCost + (callerOwns ? transformMicros : 0), plan: callerOwns ? plan.deliveries : [], dry_run: true, store_until: storeUntil, ...(callerOwns ? { retention_nanos: retentionNanos } : {}), ...(fwd?.plans.length ? { forwards: fwd.plans } : {}), ...(fwd?.truncated ? { forwards_truncated: true } : {}) };
  }

  // Owner-side spend: live deliveries (+ the publish when anonymous), queued reservations,
  // and retention. Both daily counters are checked and incremented with no await in between,
  // so concurrent publishes can't all pass the same check; failures below roll them back.
  limits.topicRateLimit(tdo, nowMs, meta);
  const ownerCost = liveCost + (anonymous ? publishPrice : 0);
  const ownerTotal = ownerCost + queuedCost;
  const ownerAll = ownerTotal + retentionMicros;
  const topicCapDelta = ownerAll + (!anonymous && caller.accountId === meta.owner ? publishPrice : 0);
  const anonKey = `anon_spend:${today()}`;
  if (anonymous) {
    limits.anonRateLimit(tdo, nowMs, meta);
    const spent = tdo.kv.get<number>(anonKey) ?? 0;
    const cap = meta.policy.anon_daily_cap_micros ?? 1_000_000;
    if (spent + ownerAll > cap) throw rpcError("spend_cap_exceeded", "anonymous daily cap reached for this topic");
  }
  const topicSpent = money.topicSpend(tdo);
  if (meta.policy.daily_cap_micros != null && topicSpent.today + topicCapDelta > meta.policy.daily_cap_micros) {
    throw rpcError("spend_cap_exceeded", "topic daily cap reached", { cap: "topic_daily" });
  }
  if (meta.policy.monthly_cap_micros != null && topicSpent.thisMonth + topicCapDelta > meta.policy.monthly_cap_micros) {
    throw rpcError("spend_cap_exceeded", "topic monthly cap reached", { cap: "topic_monthly" });
  }
  if (anonymous) tdo.bump(anonKey, ownerAll);
  money.addTopicSpend(tdo, topicCapDelta);
  let trackedTokenSpend = 0;
  const batched = callerOwns && money.batchesPublish(tdo, ownerCost + publishPrice + retentionMicros);
  const rollback = () => {
    if (anonymous) tdo.bump(anonKey, -ownerAll);
    money.addTopicSpend(tdo, -topicCapDelta);
  };
  try {

  // A token of the owner's own account is capped on everything it causes, not just the publish.
  if (caller.tokenId && caller.accountId === meta.owner) {
    const amt = ownerAll + publishPrice;
    const r = await accountStub(tdo.env, meta.owner).trackTokenSpend(caller.tokenId, amt, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total });
    if (!r.ok && r.code === "spend_cap_exceeded") throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
    trackedTokenSpend = amt;
  }

  // Pay: owner first (lease), then the publisher (direct, with token caps).
  // The owner's own publish comes out of the same lease when it can. If no lease covers it, the
  // two are paid apart, which answers with the exact refusal.
  const paidTogether = batched && (await money.spendOwner(tdo, ownerCost + publishPrice, retentionNanos, meta.owner, publishPrice)) === "ok";
  const paid = paidTogether ? "ok" : await money.spendOwner(tdo, ownerCost, retentionNanos, meta.owner);
  if (paid !== "ok") throw money.spendFailureError(tdo, paid, anonymous, ownerCost);
  if (!anonymous && !paidTogether) {
    try {
      // The owner's token already counted the publish above.
      await money.chargeCaller(tdo, callerOwns ? { ...caller, tokenId: null } : caller, publishPrice, ledgerRef("pub", idKey));
    } catch (e) {
      money.refundOwner(tdo, ownerCost, retentionNanos);
      throw e;
    }
  }
  } catch (e) {
    rollback();
    if (trackedTokenSpend > 0 && caller.tokenId) {
      await accountStub(tdo.env, meta.owner).refundTokenSpend(caller.tokenId, trackedTokenSpend).catch(() => {});
    }
    throw e;
  }

  let created = false;
  if (!tdo.meta) {
    await config.configure(tdo, meta, input.autoCreateAccountTransports);
    created = true;
  }

  // Store and fan out (store canonical uppercase id for case-insensitive dedupe/traces/since while preserving env.id verbatim in json).
  const json = JSON.stringify(env);
  let purged: string[] = [];
  // Snapshot target message metadata before applying edit/react so we can notify newly added
  // mentions on edits and notify target authors on reactions.
  let activityExtra: { mentions?: string[]; targetAuthor?: string | null; targetThread?: string; targetText?: string } | undefined;
  if (chat && !commandTopic && (env.chat?.kind === "edit" || env.chat?.kind === "react") && env.chat.target) {
    const targetMsg = toChatMessage(tdo.sql, meta.name, env.chat.target.toUpperCase());
    if (targetMsg) {
      if (env.chat.kind === "edit") {
        const prev = new Set(targetMsg.mentions ?? []);
        const added = (Array.isArray(env.chat.mentions) ? env.chat.mentions : []).filter((m) => !prev.has(m));
        activityExtra = { mentions: added, ...(targetMsg.thread ? { targetThread: targetMsg.thread } : {}) };
      } else {
        const targetAuthor = (targetMsg.from as { account?: string } | undefined)?.account ?? null;
        let targetText = "";
        if (targetMsg.enc !== undefined) targetText = "(encrypted message)";
        else if (typeof targetMsg.message === "string") targetText = targetMsg.content_type === "text/plain" ? targetMsg.message : toPlainText(parse(targetMsg.message));
        if ([...targetText].length > 120) targetText = [...targetText].slice(0, 119).join("") + "…";
        activityExtra = { targetAuthor, ...(targetMsg.thread ? { targetThread: targetMsg.thread } : {}), ...(targetText ? { targetText } : {}) };
      }
    }
  }
  tdo.ctx.storage.transactionSync(() => {
    tdo.sql.exec("INSERT INTO messages (id, time, expires, json) VALUES (?, ?, ?, ?)", idKey, time, storeUntil, json);
    if (chat) {
      const seq = tdo.sql.exec<{ seq: number }>("SELECT seq FROM messages WHERE id = ?", idKey).one().seq;
      purged = applyChatEvent(tdo.sql, { ...env, id: idKey }, seq, storeUntil);
      queueChatSearchChange(tdo.sql, meta.name, tdo.chatAccess, { ...env, id: idKey },
        (deny) => housekeeping.roomAllows(tdo, "search", operator, deny));
    }
    if (signed) tdo.sql.exec("INSERT OR IGNORE INTO seen (id, until) VALUES (?, ?)", idKey, time + MAX_MESSAGE_AGE_S + MAX_CLOCK_SKEW_S);
    if (input.idempotencyKey) tdo.sql.exec("INSERT OR REPLACE INTO idem (key, body_hash, message_id, created) VALUES (?, ?, ?, ?)", input.idempotencyKey, input.bodyHash, idKey, nowMs);
  });
  subscribe.broadcast(tdo, env, liveAllowedIds);
  if (chat && pendingSearch(tdo.sql)) tdo.ctx.waitUntil(housekeeping.flushSearch(tdo));
  if (chat && env.chat?.kind === "delete" && purged.length && archivedRow(tdo.sql, purged[0])) tdo.ctx.waitUntil(tdo.archive.purgeDeleted(tdo.ctx.storage).catch((e) => console.error("chat archive purge", e)));
  // Unreads, thread follows and notifications are the workspace's (spec/chat.md §8).
  if (chat && !commandTopic && env.chat) {
    const k = env.chat.kind;
    const fromAcct = (env.from as { account?: string } | undefined)?.account ?? null;
    const shouldReport =
      ["post", "reply", "system", "delete"].includes(k) ||
      (k === "edit" && (activityExtra?.mentions?.length ?? 0) > 0) ||
      (k === "react" && !!activityExtra?.targetAuthor && activityExtra.targetAuthor !== fromAcct);
    if (shouldReport) tdo.ctx.waitUntil(money.reportActivity(tdo, meta, env, idKey, time, activityExtra));
  }
  // A response goes on to the person who ran the command, or to the room (the workspace posts it).
  if (commandTopic && env.chat?.kind === "response" && !input.dryRun) tdo.ctx.waitUntil(money.routeResponse(tdo, meta, env, idKey));

  // Queued (paid) transports: reserve per job; the delivery consumer settles.
  const jobs: { body: DeliveryJob; delaySeconds?: number }[] = [];
  const subs = new Map(config.queuedSubs(tdo).map((s) => [s.id, s]));
  const owner = accountStub(tdo.env, meta.owner);
  let sentCount = 0;
  // Stored before any forward is queued: the topics it reaches claim from this budget.
  const chain = forward?.chain ?? (input.route.maxCost !== null && queued.some((d) => d.transport === "topic") ? { topic: meta.name } : undefined);
  if (chain && !forward) traces.trace(tdo, idKey, { chain: { max_cost_micros: input.route.maxCost, claims: { [meta.name]: plan.costMicros } } }, traceUntil);
  try {
    for (const d of queued) {
      const sub = subs.get(d.subscriber);
      if (!sub || !tdo.env.DELIVERY) continue;
      const ref = ledgerRef("dlv", idKey, sub.id, ulid());
      const payer = sub.payer ?? meta.owner;
      const r = await accountStub(tdo.env, payer).reserve(d.cost_micros, ref, null, {}, d.transport === "sms" || d.transport === "voice" || d.transport === "whatsapp" ? "telephony" : null, d.sku ? `sku=${d.sku}` : undefined);
      if (!r.ok) {
        traces.trace(tdo, idKey, {}, traceUntil);
        await traces.recordDelivery(tdo, idKey, { sub: sub.id, transport: d.transport, result: "not sent", error: r.code });
        if (!input.deadLetter) tdo.ctx.waitUntil(deadletters.deadLetter(tdo, { id: idKey, ref, sub: sub.id, endpoint: sub.endpoint, transport: d.transport, reason: "not_sent", error: r.code }));
        continue;
      }
      const deadline_ms = input.route.deadlineS ? nowMs + input.route.deadlineS * 1000 : undefined;
      jobs.push({ body: { topic: meta.name, owner: payer, message: env, sub: { ...sub, after_s: d.after_s }, reservation: { ref, micros: d.cost_micros }, attempt: 0, sku: d.sku, mode: input.route.mode, ...(input.deadLetter ? { dl: true } : {}), ...(d.transport === "topic" ? { fwd: { depth: forward?.depth ?? 0, route: input.route, ...(chain ? { chain } : {}) } } : {}), ...(deadline_ms ? { deadline_ms } : {}), ...(publisherExpires !== undefined ? { expires_ms: publisherExpires * 1000 } : {}) }, delaySeconds: d.after_s || undefined });
    }
    if (jobs.length && tdo.env.DELIVERY) {
      // Cloudflare Queues sendBatch accepts at most 100 messages per call.
      for (let i = 0; i < jobs.length; i += 100) {
        await tdo.env.DELIVERY.sendBatch(jobs.slice(i, i + 100));
        sentCount = Math.min(jobs.length, i + 100);
      }
    }
  } catch (e) {
    // Give every unsent reservation back rather than leaving it stranded.
    for (const j of jobs.slice(sentCount)) await (j.body.owner === meta.owner ? owner : accountStub(tdo.env, j.body.owner)).release(j.body.reservation.ref).catch(() => {});
    await traces.recordDelivery(tdo, idKey, { result: "queue failed", error: String((e as Error).message ?? e) });
  }

  emitMetric(tdo.env, {
    accountId: meta.owner, event: "publish", transport: livePlanned.length ? livePlanned[0]!.transport : "", sku: "publish",
    detail: meta.name, revenueMicros: publishPrice + liveCost,
    providerCostMicros: estimatedCostMicros("publish") + estimatedCostMicros("deliver_live", livePlanned.length),
    units: 1 + livePlanned.length,
  });
  traces.trace(tdo, idKey, { published: nowMs, plan: plan.deliveries, dropped: plan.dropped, cost_micros: { publish: publishPrice, live: liveCost, queued: queuedCost, retention_nanos: retentionNanos }, publisher: caller.tokenId ?? caller.deviceId ?? caller.accountId ?? "anonymous", ...(input.transformed ? { transform: input.transformed } : {}), ...(input.deadLetter ? { dead_letter_event: true } : {}), ...(forward ? { forwarded: { from: forward.from, depth: forward.depth } } : {}), ...(input.traceContext ? { trace_context: input.traceContext } : {}) }, traceUntil);
  await tdo.ensureAlarm();
  return { message: env, created_topic: created, duplicate: false, cost_micros: callerCost, plan: caller.accountId === meta.owner ? plan.deliveries : [], dry_run: false, store_until: storeUntil, ...(purged.length ? { purged } : {}) };
}

/**
 * The plans of the topics a dry run's message would be forwarded to, nearest first. Each topic is
 * planned once, as a second copy there would be a duplicate, and within what's left of the cost cap.
 */
async function planForwards(tdo: TopicDO, env: Envelope, plan: Plan, input: PublishInput, caller: Caller): Promise<{ plans: ForwardPlan[]; truncated: boolean }> {
  const seen = new Set([tdo.meta?.name ?? env.topic]);
  const plans: ForwardPlan[] = [];
  let left = input.route.maxCost === null ? null : Math.max(0, input.route.maxCost - plan.costMicros);
  let level = [{ from: env.topic, deliveries: plan.deliveries }];
  for (let depth = 1; level.length && depth <= MAX_FORWARD_DEPTH; depth++) {
    const next: typeof level = [];
    for (const { from, deliveries } of level) {
      const ids = deliveries.filter((d) => d.transport === "topic").map((d) => d.subscriber);
      for (const target of await forwardTargets(tdo, ids)) {
        if (seen.has(target)) continue;
        if (plans.length >= MAX_DRY_RUN_FORWARDS) return { plans, truncated: true };
        seen.add(target);
        const r = await topicStub(tdo.env, target).publish({
          envelope: env, caller: { ...caller, transports: null, denyTransports: null }, autoCreateOwner: null, idempotencyKey: null, bodyHash: "",
          dryRun: true, route: { ...input.route, maxCost: left }, forward: { from, depth },
        });
        if (!r.ok) {
          // The caller can't pay for more of the dry run: say so, rather than quote part of it.
          if (r.error.code === "insufficient_balance" || r.error.code === "spend_cap_exceeded") throw rpcError(r.error.code, r.error.message, r.error.extra);
          plans.push({ topic: target, depth, cost_micros: 0, plan: [], error: r.error.code });
          continue;
        }
        const cost = r.value.plan.reduce((n, d) => n + d.cost_micros, 0);
        if (left !== null) left = Math.max(0, left - cost);
        plans.push({ topic: target, depth, cost_micros: r.value.cost_micros, plan: r.value.plan, ...(r.value.retention_nanos !== undefined ? { retention_nanos: r.value.retention_nanos } : {}) });
        next.push({ from: target, deliveries: r.value.plan });
      }
    }
    level = next;
  }
  return { plans, truncated: false };
}

/** The topics that `topic` subscriptions forward to, in the order given. */
async function forwardTargets(tdo: TopicDO, subs: string[]): Promise<string[]> {
  const byId = new Map<string, string>();
  for (let i = 0; i < subs.length; i += 50) {
    const ids = subs.slice(i, i + 50);
    const { results } = await endpointQueries.topicForwardDestinations(tdo.env.DB, ids).bind(...ids).all<{ id: string; address: string }>();
    for (const r of results) byId.set(r.id, r.address);
  }
  return subs.flatMap((s) => byId.get(s) ?? []);
}
