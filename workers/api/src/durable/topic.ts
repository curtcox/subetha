// TopicDO: one per topic. Stores recent messages, holds live connections (WebSocket hibernation
// plus SSE / JSON / raw streams), plans fan-out, and pays for it from credit leases taken from the
// owner's AccountDO (PLAN §5, §7).
import { DurableObject } from "cloudflare:workers";
import { ulid, verifyEnvelope, type Envelope, type Transport } from "@subetha/sdk/protocol";
import { actionPriceMicros, rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { asResult, rpcError, type RpcResult } from "../errors.ts";
import { planDeliveries, tagsMatch, transportAllowed, type Plan } from "../routing.ts";
import { mmsMedia, smsBody, smsSegments, voiceMinutes } from "../delivery/twilio.ts";
import { renderText } from "../delivery/senders.ts";
import { DEST_PRICES_KEY, destUnitPrice, type DestinationPrices } from "../delivery/destinations.ts";
import type { Caller, DeliveryJob, Env, ForwardPlan, PublishInput, PublishResult, QueuedSubscription, SubscriptionFilter, TopicMeta, TransformSummary } from "../types.ts";
import { accountTier } from "../accounts.ts";
import { accountStub } from "./account.ts";
import { chatWho } from "../member.ts";
import { DEFAULT_DEAD_LETTER_PER_HOUR, MAX_DRY_RUN_FORWARDS, MAX_FORWARD_DEPTH, type DeadLetterReason, type PlannedDelivery } from "../model.ts";
import { emitMetric, estimatedCostMicros } from "../telemetry.ts";
import { applyChatEvent, archivedRow, CHAT_SCHEMA, CHAT_TABLES, chatMessage, CONTENT_KINDS, DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT, prepareChatEvent, type ChatRow } from "./topic-chat.ts";
import { exportPage, RoomArchive, roomHistory, roomMessage } from "./topic-archive.ts";
import { ackSearch, pendingSearch, queueSearchDel, queueSearchPut, queueSearchReput, SEARCH_INDEX_VERSION, SEARCH_OUTBOX_SCHEMA, SEARCH_TABLES, searchBatch, searchDocOf } from "./topic-search.ts";
import { searchStub } from "./search.ts";
import { CHAT_SYSTEM_FROM, type ChatAccess, type ChatActivity, type ChatHistoryParams, type ChatMessageView, type CommandResponse } from "../chat/types.ts";
import { CHAT_MARKDOWN, commandOf, parse, toPlainText, validateChatEvent } from "@subetha/sdk/chat";
import { layersOf, operatorPolicy, verdict } from "../chat/policy.ts";
import { Buckets, chatLimits } from "../chat/limits.ts";
import type { LayerPolicy } from "@subetha/sdk/chat";
import { ledgerRef } from "../ledger-refs.ts";

const PRICES = prices as unknown as PriceTable;
const LEASE_MICROS = 10_000; // 1¢
const LEASE_IDLE_MS = 60_000;
/** The owner's messages, or reads, in a row (none LEASE_IDLE_MS after the last) charged directly before a lease is opened. */
const DIRECT_SPENDS = 4;
const DEFAULT_RETENTION_S = 12 * 3600;
const MAX_RETENTION_S = 30 * 86400;
/** How long a trace outlives the last escalation step of its message. */
const TRACE_GRACE_S = 3600;
/** Minimum chat-archive rent (nano-dollars = 50 µ$) accrued before billing (TASKS.md ^rent-billing-ledger-writes). */
export const ARCHIVE_RENT_BATCH_NANOS = 50_000;
const LIVE_TRANSPORTS = new Set(["ws", "sse", "poll"]);

interface TraceRecord {
  plan?: PlannedDelivery[];
  /** A message with a cost cap: the cap, and what each topic's deliveries have claimed of it ([R14]). */
  chain?: { max_cost_micros: number; claims: Record<string, number> };
  events?: { sub?: string; transport?: string; result?: string; [k: string]: unknown }[];
  [k: string]: unknown;
}

const isOutcome = (r: string) => r === "delivered" || r === "failed" || r === "retrying" || r === "not sent" || r.startsWith("skipped");

/** The plan has a step that waits for an ack (`after_s`): an escalation that can run out. */
const isEscalation = (t: TraceRecord) => (t.plan ?? []).some((d) => !LIVE_TRANSPORTS.has(d.transport) && d.after_s > 0);

export type DeliveryStateName = "acknowledged" | "pending" | "unacknowledged" | "undelivered";

/**
 * A message's delivery state, from its trace (P2PMFA alert contract, docs/alerts.md). A provider
 * or connection receipt is never an acknowledgement: only an ack makes a message `acknowledged`.
 * `pending`: some escalation step has not run yet. `unacknowledged`: every step has run (the
 * escalation is exhausted), at least one reached a connection or a provider, and nobody acked.
 * `undelivered`: every step has run and none reached anyone (refused, failed or skipped).
 */
export function deliveryState(t: TraceRecord, acked: boolean): { state: DeliveryStateName; delivered: number; pending: number; failed: number; skipped: number; not_sent: number } {
  const plan = t.plan ?? [];
  const last = new Map<string, string>();
  // Only delivery outcomes count: notes such as "dead-lettered" or "redelivery queued" don't.
  for (const e of t.events ?? []) if (e.sub && e.result && isOutcome(e.result)) last.set(e.sub, e.result);
  let delivered = 0, pending = 0, failed = 0, skipped = 0, notSent = 0;
  for (const d of plan) {
    if (LIVE_TRANSPORTS.has(d.transport)) { delivered++; continue; }
    const r = last.get(d.subscriber);
    if (r === undefined || r === "retrying") pending++;
    else if (r === "delivered") delivered++;
    else if (r === "failed") failed++;
    else if (r === "not sent") notSent++;
    else if (r.startsWith("skipped")) skipped++;
    else pending++;
  }
  const state: DeliveryStateName = acked ? "acknowledged" : pending ? "pending" : delivered ? "unacknowledged" : "undelivered";
  return { state, delivered, pending, failed, skipped, not_sent: notSent };
}
const ALARM_MS = 60_000;
/** The search re-index (SEARCH_INDEX_VERSION): hot messages and archive segments each alarm takes. */
const REINDEX_HOT = 2000;
const REINDEX_SEGMENTS = 4;
/** Transports mechanism paid_escalation covers. */
const PAID_PHONE: ReadonlySet<string> = new Set(["sms", "voice", "whatsapp"]);

/** One delivery that can't be made (deadLetter). `ref` is its reservation, so retries are idempotent. */
export interface DeadLetterInfo {
  id: string;
  ref: string;
  reason: DeadLetterReason;
  /** The one delivery that failed (absent for `unacknowledged`, which is about the whole message). */
  sub?: string;
  endpoint?: string;
  transport?: Transport;
  error?: string;
  attempts?: number;
  /** `unacknowledged`: how many steps the plan had and how many reached someone. */
  steps?: number;
  delivered?: number;
}
/**
 * A subscription's dead letters this hour, and how many the cap held back. `held`: the hourly count
 * couldn't be sent, so it waits for the next dead letter.
 */
interface DeadLetterCount { hour: number; n: number; suppressed: number; held?: boolean; sub?: string; endpoint?: string; transport?: Transport }
const RENT_FLUSH_MICROS = 30;
const MAX_BACKLOG = 1000;
const MAX_CLOCK_SKEW_S = 300;
const MAX_MESSAGE_AGE_S = 7 * 86400;

/** `pub` and `n`: the part of it spent on the owner's own publishes, and how many. */
interface Lease { ref: string; granted: number; remaining: number; at: number; pub?: number; n?: number }
/** The capped token or DBA credential/month identity a connection's hourly rent also counts against. */
interface RentToken { id: string; account: string; daily: number | null; total: number | null }
/** One live connection. HTTP streams are held by the Worker (stream.ts), which reads the topic over a socket with `sse` set. `since`: rent is owed from here (ms). */
interface WsAttachment { id: string; since: number; sse?: boolean; filter: SubscriptionFilter; tokenId?: string | null; deviceId?: string | null; account?: string | null; rentToken?: RentToken | null }
/** As capTokenRead: capped tokens and every DBA credential identity carry what their connections cost. */
const rentTokenOf = (c: Caller): RentToken | null =>
  c.tokenId && c.accountId && (c.caps.daily != null || c.caps.total != null || c.tokenId.startsWith("dba:")) ? { id: c.tokenId, account: c.accountId, daily: c.caps.daily, total: c.caps.total } : null;

export interface SubscribeParams {
  format: "json" | "sse" | "raw" | "ws";
  since: string | null;
  filter: SubscriptionFilter;
  caller: Caller;
  poll: boolean;
  /** Optional transport override for policy/metering (e.g. "mcp" from the MCP worker). */
  transport?: "ws" | "sse" | "poll" | "mcp";
  /** Poll just this message (an app fetching what a trimmed push left out). */
  id?: string;
  /** Charge this account instead of the topic's owner (a member's personal feed; poll only). */
  payer?: string;
  /** Return, and charge for, only the newest this many messages (poll only). */
  newest?: number;
}

/** What a returned lease was spent on, for usage.ts and the operator's metering (leasePublishes). */
const leaseMeta = (l: Lease, topic: string) => `${l.pub ? `pub=${l.pub} n=${l.n ?? 0} ` : ""}topic=${topic}`;
const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => new Date().toISOString().slice(0, 7);

export function matchesFilter(m: Envelope, f: SubscriptionFilter): boolean {
  if (f.priority?.length && !f.priority.includes(m.priority ?? 3)) return false;
  return tagsMatch(f, m.tags);
}

function idMatch(list: string[] | undefined, c: Caller): boolean {
  if (!list) return false;
  return [c.accountId, c.tokenId, c.deviceId].some((x) => x !== null && list.includes(x));
}

export class TopicDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private meta: TopicMeta | null = null;
  // Kept apart from meta so PUT /v1/topics (configure) never drops it.
  private transform: TransformSummary | null = null;
  private accountTransports: { allow: Transport[] | null; deny: Transport[] | null } = { allow: null, deny: null };
  private accountPaused = false;
  private leases: Lease[] = [];
  private nanoDebt = 0;
  /** The owner's current run of messages here, and when the last one came (batchesPublish). */
  private ownerRun = 0;
  private ownerPublishedAt = 0;
  /** The same for reads the owner pays for (spendOwnerCapped). */
  private readRun = 0;
  private readAt = 0;
  private anonWindow = { minute: 0, count: 0 };
  private rateBucket: { tokens: number; at: number } | null = null;
  /** Chat abuse limits per member (chat/limits.ts): in memory, like the topic's own rate limit. */
  private readonly chatBuckets = new Buckets();
  /** Chat topics: who may read and post, pushed by the workspace (chat/types.ts). */
  private chatAccess: ChatAccess | null = null;
  private archiveObj: RoomArchive | null = null;
  private searchFlushing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, time INTEGER NOT NULL, expires INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS idem (key TEXT PRIMARY KEY, body_hash TEXT NOT NULL, message_id TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS acks (id TEXT PRIMARY KEY, time INTEGER NOT NULL, via TEXT);
      CREATE TABLE IF NOT EXISTS subs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS traces (id TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sent (ref TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
      ${CHAT_SCHEMA}
      ${SEARCH_OUTBOX_SCHEMA}`);
    ctx.blockConcurrencyWhile(async () => {
      this.meta = this.kvGet<TopicMeta>("meta");
      this.transform = this.kvGet<TransformSummary>("transform");
      this.accountTransports = this.kvGet<{ allow: Transport[] | null; deny: Transport[] | null }>("account_transports") ?? { allow: null, deny: null };
      this.accountPaused = this.kvGet<boolean>("account_paused") ?? false;
      this.leases = this.kvGet<Lease[]>("leases") ?? [];
      this.nanoDebt = this.kvGet<number>("nano_debt") ?? 0;
      this.chatAccess = this.kvGet<ChatAccess>("chat_access");
    });
  }

  // ---------- small storage helpers ----------
  private kvGet<T>(k: string): T | null {
    const r = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
    return r ? (JSON.parse(r.v) as T) : null;
  }
  private kvPut(k: string, v: unknown) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v));
  }
  /** Adds to a numeric kv counter synchronously (no await between read and write). */
  private bump(k: string, delta: number) {
    this.kvPut(k, Math.max(0, (this.kvGet<number>(k) ?? 0) + delta));
  }
  private persistMoney() {
    this.kvPut("leases", this.leases);
    this.kvPut("nano_debt", this.nanoDebt);
  }
  private async ensureAlarm() {
    // The alarm may be set for a message's expiry, hours away: leases and connections need it sooner.
    const at = await this.ctx.storage.getAlarm(), soon = Date.now() + ALARM_MS;
    if (at === null || at > soon) await this.ctx.storage.setAlarm(soon);
  }

  // ---------- configuration ----------
  async configure(meta: TopicMeta, accountTransports?: { allow: Transport[] | null; deny: Transport[] | null }): Promise<void> {
    if (this.meta?.policy.rate_per_min !== meta.policy.rate_per_min || this.meta?.policy.burst !== meta.policy.burst) {
      this.rateBucket = null;
    }
    this.meta = meta;
    this.kvPut("meta", meta);
    if (accountTransports) {
      this.accountTransports = accountTransports;
      this.kvPut("account_transports", accountTransports);
    }
    if (meta.policy.paused) this.closeAll(4403, "topic paused");
  }

  /** Tears down a deleted topic: closes live connections, returns credit leases, wipes state. */
  async destroy(): Promise<void> {
    await this.billRent(Date.now(), true);
    this.closeAll(4404, "topic deleted");
    await this.returnLeases(true);
    this.meta = null;
    this.transform = null;
    this.rateBucket = null;
    this.nanoDebt = 0;
    const room = this.chatAccess && (this.chatAccess.kind === "channel" || this.chatAccess.kind === "dm") ? this.chatAccess : null;
    this.chatAccess = null;
    if (this.archiveObj) await this.archiveObj.destroy().catch((e) => console.error("chat archive destroy", e));
    else if (this.sql.exec("SELECT 1 FROM chat_archive_segments LIMIT 1").toArray().length && this.env.FILES) await new RoomArchive(this.sql, this.env.FILES, "").destroy().catch(() => {});
    this.archiveObj = null;
    if (room) await searchStub(this.env, room.workspace).dropRoom(room.room).catch((e) => console.error("chat search drop", e));
    this.ctx.storage.transactionSync(() => {
      for (const tbl of ["messages", "idem", "acks", "subs", "traces", "kv", "sent", "seen", ...CHAT_TABLES, ...SEARCH_TABLES]) {
        this.sql.exec(`DELETE FROM ${tbl}`);
      }
    });
    await this.ctx.storage.deleteAlarm();
  }

  async setAccountTransports(allow: Transport[] | null, deny: Transport[] | null): Promise<void> {
    this.accountTransports = { allow, deny };
    this.kvPut("account_transports", this.accountTransports);
  }

  async setAccountPaused(paused: boolean): Promise<void> {
    this.accountPaused = paused;
    this.kvPut("account_paused", paused);
    if (paused) {
      this.closeAll(4403, "account paused");
      await this.returnLeases(true);
    }
  }

  async setTier(tier: string): Promise<void> {
    if (!this.meta) return;
    this.meta = { ...this.meta, tier };
    this.kvPut("meta", this.meta);
  }

  /** Turn the topic's model transform on (an approved one, transforms.ts) or off (null). */
  async setTransform(transform: TransformSummary | null): Promise<void> {
    this.transform = transform;
    if (transform) this.kvPut("transform", transform);
    else this.sql.exec("DELETE FROM kv WHERE k = 'transform'");
  }

  /**
   * Chat topics: the workspace's access snapshot (who may read and post, and their `from`).
   * Live connections of accounts that lost access are closed.
   */
  async setChatAccess(access: ChatAccess): Promise<void> {
    this.chatAccess = access;
    this.kvPut("chat_access", access);
    const allowed = (a: string | null | undefined) => !!a && ((access.kind !== "member" && a === this.meta?.owner) || !!access.members[a]);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as WsAttachment | null;
      if (a && !allowed(a.account)) { try { ws.close(4403, "no longer a member"); } catch { /* closed */ } }
    }
  }

  /** The room's history archive (topic-archive.ts). */
  private get archive(): RoomArchive {
    if (!this.archiveObj) this.archiveObj = new RoomArchive(this.sql, this.env.FILES, this.meta?.name ?? "");
    return this.archiveObj;
  }
  /** Reads past retention need the archive's rent paid. */
  private readonly allowArchive = () => {
    if (this.kvGet<boolean>("archive_unpaid")) throw rpcError("insufficient_balance", "the workspace owner's balance doesn't cover the history archive");
  };

  /**
   * A page of chat history (topic-chat.ts, and the archive beyond retention), read like a poll:
   * paid by the owner (D2), plus an archive page when it reaches into the archive.
   */
  async chatHistory(caller: Caller, params: ChatHistoryParams): Promise<RpcResult<{ messages: ChatMessageView[]; has_more: boolean }>> {
    return asResult(async () => {
      this.checkChat(caller);
      const reads = { n: 0 };
      let touched = false;
      const limit = Math.max(1, Math.min(params.limit ?? DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT));
      const page = await roomHistory(this.sql, this.archive, this.meta!.name, { ...params, limit }, reads, () => { this.allowArchive(); touched = true; });
      await this.chargeRead(caller, page.messages.length, touched ? 1 : 0);
      return page;
    });
  }

  /** One chat message's current view (hot or archived), or not_found. */
  async chatMessage(caller: Caller, id: string): Promise<RpcResult<ChatMessageView>> {
    return asResult(async () => {
      this.checkChat(caller);
      let touched = false;
      const m = await roomMessage(this.sql, this.archive, this.meta!.name, id, { n: 0 }, () => { this.allowArchive(); touched = true; });
      if (!m) throw rpcError("not_found", "no such message in this channel (unknown, deleted past retention, or expired)");
      await this.chargeRead(caller, 1, touched ? 1 : 0);
      return m;
    });
  }

  /** Up to `limit` (1000) posts, replies and system messages after `after` (a seq), oldest first: export. */
  async chatExport(caller: Caller, after: number, limit: number): Promise<RpcResult<{ messages: (ChatMessageView & { seq: number })[]; next: number | null }>> {
    return asResult(async () => {
      this.checkChat(caller);
      const reads = { n: 0 };
      let touched = false;
      const page = await exportPage(this.sql, this.archive, this.meta!.name, after, Math.max(1, Math.min(limit, 1000)), reads, () => { this.allowArchive(); touched = true; });
      // An export page is up to ten history pages.
      await this.chargeRead(caller, page.messages.length, touched ? Math.max(1, reads.n) : 0);
      return page;
    });
  }

  private checkChat(caller: Caller) {
    if (!this.meta?.policy.chat) throw rpcError("not_found", "not a chat topic");
    this.checkRead(caller, "poll");
  }

  private async chargeRead(caller: Caller, messages: number, archivePages = 0) {
    const cost = actionPriceMicros(PRICES, "api_request", this.tier()) + messages * actionPriceMicros(PRICES, "deliver_live", this.tier())
      + archivePages * actionPriceMicros(PRICES, "chat_history_page", this.tier());
    const tracked = await this.capTokenRead(caller, cost);
    const paid = await this.spendOwnerCapped(cost);
    if (paid !== "ok") {
      if (tracked) await this.refundTokenRead(caller, cost);
      throw this.spendFailureError(paid, false, cost);
    }
  }

  async getMeta(): Promise<TopicMeta | null> {
    return this.meta;
  }

  /** Aggregate subscriber counts for the topic owner (never reveals identities; PLAN §11). */
  async subscriberCounts(): Promise<{ live: number; queued: number }> {
    return { live: this.ctx.getWebSockets().length, queued: this.queuedSubs().length };
  }

  async setSubscriptions(subs: QueuedSubscription[]): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM subs");
      for (const s of subs) this.sql.exec("INSERT INTO subs (id, json) VALUES (?, ?)", s.id, JSON.stringify(s));
    });
  }

  private queuedSubs(): QueuedSubscription[] {
    return this.sql.exec<{ json: string }>("SELECT json FROM subs").toArray().map((r) => JSON.parse(r.json));
  }

  private destCache: { at: number; prices: DestinationPrices | null } | null = null;
  /** Live per-country SMS/voice prices, re-read from KV at most every five minutes. */
  private async destPrices(): Promise<DestinationPrices | null> {
    if (!this.queuedSubs().some((s) => s.country)) return null;
    const now = Date.now();
    if (!this.destCache || now - this.destCache.at > 300_000) {
      this.destCache = { at: now, prices: await this.env.CACHE.get<DestinationPrices>(DEST_PRICES_KEY, "json") };
    }
    return this.destCache.prices;
  }

  private tier(): string {
    return (this.meta as TopicMeta & { tier?: string })?.tier ?? "standard";
  }

  // ---------- money ----------
  /** What the topic has cost its owner today and this month, for its caps: one row, written on every spend. */
  private topicSpend(): { day: string; today: number; month: string; thisMonth: number } {
    const day = today(), month = thisMonth();
    // Until 2026-12-16 each day and month had a row of its own.
    const t = this.kvGet<{ day: string; today: number; month: string; thisMonth: number }>("topic_spend")
      ?? { day, today: this.kvGet<number>(`topic_spend:${day}`) ?? 0, month, thisMonth: this.kvGet<number>(`topic_spend_month:${month}`) ?? 0 };
    return { day, today: t.day === day ? t.today : 0, month, thisMonth: t.month === month ? t.thisMonth : 0 };
  }
  private addTopicSpend(micros: number) {
    const t = this.topicSpend();
    this.kvPut("topic_spend", { ...t, today: Math.max(0, t.today + micros), thisMonth: Math.max(0, t.thisMonth + micros) });
  }

  /**
   * Read-side spend (polls, streams, backlog) also counts toward the topic's daily and monthly caps.
   * Like the owner's publishes (batchesPublish), reads are charged directly until a run of them is
   * long enough to make up for a lease.
   */
  private async spendOwnerCapped(micros: number): Promise<"ok" | "cap_daily" | "cap_monthly" | "paused" | "account_daily" | "account_monthly" | "broke"> {
    const dailyCap = this.meta?.policy.daily_cap_micros;
    const monthlyCap = this.meta?.policy.monthly_cap_micros;
    const spent = this.topicSpend();
    if (dailyCap != null && spent.today + micros > dailyCap) return "cap_daily";
    if (monthlyCap != null && spent.thisMonth + micros > monthlyCap) return "cap_monthly";
    // Count it before awaiting, so concurrent requests can't all pass the same check.
    this.addTopicSpend(micros);
    const now = Date.now();
    this.readRun = now - this.readAt <= LEASE_IDLE_MS ? this.readRun + 1 : 1;
    this.readAt = now;
    const paid = await this.spendOwner(micros, 0, undefined, 0, this.readRun <= DIRECT_SPENDS);
    if (paid !== "ok") {
      this.addTopicSpend(-micros);
      return paid;
    }
    return "ok";
  }

  /**
   * Token (and OAuth client) spend caps cover everything the token causes, reads included,
   * even though the topic owner pays for reads.
   */
  private async capTokenRead(caller: Caller, micros: number): Promise<boolean> {
    if (!caller.tokenId || !caller.accountId || (caller.caps.daily == null && caller.caps.total == null && !caller.tokenId.startsWith("dba:"))) return false;
    const r = await accountStub(this.env, caller.accountId).trackTokenSpend(caller.tokenId, micros, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total });
    if (!r.ok && r.code === "spend_cap_exceeded") throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
    return true;
  }

  private async refundTokenRead(caller: Caller, micros: number): Promise<void> {
    if (!caller.tokenId || !caller.accountId || micros <= 0) return;
    await accountStub(this.env, caller.accountId).refundTokenSpend(caller.tokenId, micros).catch(() => {});
  }

  private spendFailureError(reason: Exclude<Awaited<ReturnType<TopicDO["spendOwnerCapped"]>>, "ok">, anonymous = false, required?: number): Error {
    if (reason === "paused") return rpcError("topic_paused", "account is paused");
    if (reason === "cap_daily") return rpcError("spend_cap_exceeded", "topic daily cap reached", { cap: "topic_daily" });
    if (reason === "cap_monthly") return rpcError("spend_cap_exceeded", "topic monthly cap reached", { cap: "topic_monthly" });
    if (reason === "account_daily" || reason === "account_monthly") return rpcError("spend_cap_exceeded", `spend cap reached: ${reason}`, { cap: reason });
    return rpcError(anonymous ? "no_funded_owner" : "insufficient_balance", "topic owner's balance cannot cover delivery", { payer: "topic_owner", ...(required === undefined ? {} : { required_microdollars: required }) });
  }

  /** Lease bookkeeping spans awaits (input gates stay open during RPC), so it is serialized. */
  private moneyLock: Promise<unknown> = Promise.resolve();
  private withMoney<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.moneyLock.then(fn, fn);
    this.moneyLock = run.catch(() => {});
    return run;
  }

  /**
   * Whether the owner's own publish is paid from a lease, with the rest of what it costs them. A
   * charge writes about 6 rows in the AccountDO; opening and returning a lease writes about 25
   * however many messages it pays for. So messages are charged directly until a run of them is
   * long enough to make up for a lease, or one is already open.
   */
  private batchesPublish(total: number): boolean {
    const now = Date.now();
    this.ownerRun = now - this.ownerPublishedAt <= LEASE_IDLE_MS ? this.ownerRun + 1 : 1;
    this.ownerPublishedAt = now;
    return this.ownerRun > DIRECT_SPENDS || this.leases.reduce((n, l) => n + l.remaining, 0) >= total;
  }

  /**
   * Spend µ$ from the owner's credit leases, taking a new lease if needed. `publishMicros` is the
   * part of `micros` that is the owner's own publish, recorded so usage can tell it from delivery.
   * `direct` charges the account instead of opening a lease, for a spend that stands alone.
   */
  private spendOwner(micros: number, nanos = 0, ownerOverride?: string, publishMicros = 0, direct = false): Promise<"ok" | "paused" | "account_daily" | "account_monthly" | "broke"> {
    if (!Number.isSafeInteger(micros) || micros < 0 || !Number.isFinite(nanos) || nanos < 0) throw new Error(`invalid spend: ${micros} µ$ ${nanos} n$`);
    return this.withMoney(() => this.spendOwnerLocked(micros, Math.ceil(nanos), ownerOverride, publishMicros, direct));
  }

  private async spendOwnerLocked(micros: number, nanos: number, ownerOverride?: string, publishMicros = 0, direct = false): Promise<"ok" | "paused" | "account_daily" | "account_monthly" | "broke"> {
    if (this.accountPaused) return "paused";
    this.nanoDebt += nanos;
    const fromNanos = Math.floor(this.nanoDebt / 1000);
    const total = micros + fromNanos;
    if (total === 0) {
      this.persistMoney();
      return "ok";
    }
    const have = this.leases.reduce((n, l) => n + l.remaining, 0);
    if (have < total && direct && this.meta) {
      const failed = await this.chargeOwner(this.meta, total);
      if (failed) this.nanoDebt -= nanos;
      else {
        this.nanoDebt -= fromNanos * 1000;
        if (nanos || fromNanos) this.kvPut("nano_debt", this.nanoDebt);
      }
      return failed ?? "ok";
    }
    if (have < total) {
      const leased = await this.takeLease(total - have, ownerOverride);
      if (leased !== "ok") {
        this.nanoDebt -= nanos;
        return leased;
      }
    }
    let need = total, pub = publishMicros;
    for (const l of this.leases) {
      const take = Math.min(l.remaining, need);
      if (pub > 0 && take > 0) {
        const p = Math.min(take, pub);
        if (pub === publishMicros) l.n = (l.n ?? 0) + 1;
        l.pub = (l.pub ?? 0) + p;
        pub -= p;
      }
      l.remaining -= take;
      l.at = Date.now();
      need -= take;
      if (!need) break;
    }
    if (need !== 0) throw new Error(`lease accounting error: ${need} µ$ unpaid`);
    this.nanoDebt -= fromNanos * 1000;
    this.persistMoney();
    await this.ensureAlarm();
    return "ok";
  }

  /** One charge for owner spend no lease covers: about 8 rows, where a lease takes about 25. */
  private async chargeOwner(meta: TopicMeta, micros: number): Promise<"paused" | "account_daily" | "account_monthly" | "broke" | null> {
    const r = await accountStub(this.env, meta.owner).charge(micros, ledgerRef("live", meta.name, ulid()), null, { tokenDaily: null, tokenTotal: null });
    if (r.ok) return null;
    if (r.code === "insufficient_balance") return "broke";
    return r.cap === "account_paused" ? "paused" : r.cap === "account_daily" ? "account_daily" : "account_monthly";
  }

  /** Give back owner spend for an action that didn't happen (spread across leases, newest first). */
  private refundOwner(micros: number, nanos = 0) {
    let left = micros;
    for (let i = this.leases.length - 1; i >= 0 && left > 0; i--) {
      const l = this.leases[i]!;
      const back = Math.min(left, l.granted - l.remaining);
      l.remaining += back;
      left -= back;
    }
    this.nanoDebt -= Math.ceil(nanos);
    this.persistMoney();
  }

  private async takeLease(min: number, ownerOverride?: string): Promise<"ok" | "paused" | "account_daily" | "account_monthly" | "broke"> {
    const owner = ownerOverride ?? this.meta?.owner;
    const name = this.meta?.name ?? "new";
    if (!owner) return "broke";
    const ref = ledgerRef("lease", name, ulid());
    const r = await accountStub(this.env, owner).lease(min, Math.max(min, LEASE_MICROS), ref);
    if (r.granted === 0) {
      if (r.reason === "paused") return "paused";
      if (r.reason === "account_daily") return "account_daily";
      if (r.reason === "account_monthly") return "account_monthly";
      return "broke";
    }
    this.leases.push({ ref, granted: r.granted, remaining: r.granted, at: Date.now() });
    this.persistMoney();
    return "ok";
  }

  private returnLeases(all: boolean): Promise<void> {
    return this.withMoney(async () => {
      if (!this.meta) return;
      const now = Date.now();
      // Detach first, so nothing can spend from a lease while its return is in flight.
      const out = this.leases.filter((l) => all || now - l.at > LEASE_IDLE_MS || l.remaining === 0);
      if (!out.length) return;
      this.leases = this.leases.filter((l) => !out.includes(l));
      this.persistMoney();
      for (const l of out) {
        try {
          await accountStub(this.env, this.meta.owner).returnLease(l.ref, l.remaining, leaseMeta(l, this.meta.name));
        } catch (e) {
          console.error("returnLease failed", e);
          this.leases.push(l);
          this.persistMoney();
        }
      }
    });
  }

  private async chargeCaller(caller: Caller, micros: number, ref: string): Promise<void> {
    if (!caller.accountId || micros === 0) return;
    const r = await accountStub(this.env, caller.accountId).charge(micros, ref, caller.tokenId, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total });
    if (!r.ok) {
      if (r.code === "insufficient_balance") throw rpcError("insufficient_balance", undefined, { shortfall_usd_micros: r.shortfall, required_microdollars: micros });
      if (r.cap === "account_paused") throw rpcError("topic_paused", "account is paused");
      throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
    }
  }

  /** Tells the room's workspace about a stored post, reply, edit, reaction or delete; failures are only logged. */
  private async reportActivity(
    meta: TopicMeta,
    env: Envelope,
    id: string,
    time: number,
    extra: { mentions?: string[]; targetAuthor?: string | null; targetThread?: string; targetText?: string } = {},
  ) {
    try {
      const ws = meta.policy.chat!.workspace.replace(/^@/, "");
      const c = env.chat!;
      const from = env.from as { account?: string; handle?: string } | undefined;
      let text = "";
      const emoji = c.kind === "react" ? (typeof env.message === "string" ? env.message : (typeof c.emoji === "string" ? c.emoji : "")) : "";
      if (c.kind === "react") {
        text = extra.targetText ? `${emoji} on "${extra.targetText}"`.trim() : emoji;
      } else if (env.enc !== undefined) {
        text = "(encrypted message)";
      } else if (typeof env.message === "string") {
        text = env.content_type === "text/plain" ? env.message : toPlainText(parse(env.message));
      }
      if (!text && Array.isArray(env.attachments)) text = env.attachments.map((a) => `[${(a as { name?: string }).name ?? "file"}]`).join(" ");
      const thread = c.thread ? c.thread.toUpperCase() : extra.targetThread;
      const a: ChatActivity = {
        room: meta.name.slice(meta.name.indexOf("/") + 1), id, kind: c.kind, time,
        ...(thread ? { thread } : {}), ...(c.broadcast ? { broadcast: true } : {}), ...(c.target ? { target: c.target.toUpperCase() } : {}),
        author: from?.account ?? null, ...(from?.handle ? { handle: from.handle } : {}),
        mentions: extra.mentions ?? (Array.isArray(c.mentions) ? c.mentions : []),
        text: [...text].length > 500 ? [...text].slice(0, 499).join("") + "…" : text,
        ...((c.kind === "post" || c.kind === "reply") && env.enc === undefined && typeof env.message === "string" ? { message: env.message, content_type: env.content_type ?? "text/plain" } : {}),
        ...(Array.isArray(c.deny) && c.deny.length ? { deny: c.deny } : {}),
        ...(extra.targetAuthor !== undefined ? { targetAuthor: extra.targetAuthor } : {}),
        ...(emoji ? { emoji } : {}),
      };
      const stub = this.env.WORKSPACE.get(this.env.WORKSPACE.idFromName(ws)) as unknown as { onChatEvent(a: ChatActivity): Promise<unknown> };
      await stub.onChatEvent(a);
    } catch (e) {
      console.error("chat activity", meta.name, e);
    }
  }

  /** Hands a stored response, with the invocation it answers, to the workspace (spec/chat.md §3.5). */
  private async routeResponse(meta: TopicMeta, env: Envelope, id: string) {
    try {
      const ws = meta.policy.chat!.workspace.replace(/^@/, "");
      const target = env.chat!.target!.toUpperCase();
      const cmd = chatMessage(this.sql, meta.name, target);
      const invocation = cmd ? commandOf({ message: cmd.message, chat: { kind: "command" } }) : null;
      if (!invocation) return;
      const from = env.from as { account?: string; handle?: string } | undefined;
      const stub = this.env.WORKSPACE.get(this.env.WORKSPACE.idFromName(ws)) as unknown as { onCommandResponse(r: CommandResponse): Promise<unknown> };
      await stub.onCommandResponse({
        command: target, invocation, id, by: from?.account ?? "", ...(from?.handle ? { handle: from.handle } : {}),
        message: String(env.message ?? ""), content_type: env.content_type === CHAT_MARKDOWN ? CHAT_MARKDOWN : "text/plain",
        visibility: env.chat!.visibility === "in_channel" ? "in_channel" : "ephemeral",
      });
    } catch (e) {
      console.error("chat command response", meta.name, e);
    }
  }

  // ---------- permissions ----------
  private canPublish(c: Caller, m: TopicMeta = this.meta!): boolean {
    return c.accountId === m.owner || !!m.policy.public_publish || idMatch(m.policy.allowed_publishers, c);
  }

  private canRead(c: Caller): boolean {
    const m = this.meta!;
    // Chat topics are read by the members in the workspace's snapshot (and the paying owner).
    // A member's inbox is theirs alone, not the paying owner's.
    // An AI client that is its own member (Caller.member), or is linked to an existing member here
    // (Caller.chatLinks), reads as that member, not as the owner.
    const who = chatWho(c, m.policy.chat?.workspace);
    if (m.policy.chat?.kind === "member") return !!who && !!this.chatAccess?.members[who];
    if (m.policy.chat?.kind === "channel" && this.chatAccess?.public_read && !this.chatAccess.private && !this.chatAccess.encrypted) return true;
    if (m.policy.chat) return !!who && ((who === c.accountId && c.accountId === m.owner) || !!this.chatAccess?.members[who]);
    return m.name.startsWith("t_") || c.accountId === m.owner || !!m.policy.public_read || idMatch(m.policy.allowed_readers, c);
  }

  // ---------- publish ----------
  async publish(input: PublishInput): Promise<RpcResult<PublishResult>> {
    return asResult(() => this.publishInner(input));
  }

  private async publishInner(input: PublishInput): Promise<PublishResult> {
    // Read before any check below: a KV read lets other requests interleave.
    const dest = await this.destPrices();
    // Chat topics check the operator's policy layer (cached per isolate; the kill switch).
    const operator = this.meta?.policy.chat && this.meta.policy.chat.kind !== "member" ? await operatorPolicy(this.env) : {};
    const pendingCreate = !this.meta;
    let meta: TopicMeta;
    let effectiveTransports = this.accountTransports;
    let effectiveAccountPaused = this.accountPaused;
    if (pendingCreate) {
      if (input.chatWorkspace) throw rpcError("not_found", "no such channel or DM in this workspace");
      if (!input.autoCreateOwner) throw rpcError("no_funded_owner", "topic has no owner; create it first");
      meta = { name: input.envelope.topic, owner: input.autoCreateOwner, policy: {}, created_at: Date.now(), tier: input.autoCreateTier ?? "standard" };
      if (input.autoCreateAccountTransports) effectiveTransports = input.autoCreateAccountTransports;
      if (input.autoCreateAccountPaused) effectiveAccountPaused = true;
    } else {
      meta = this.meta!;
    }
    const { caller } = input;
    if (effectiveAccountPaused) throw rpcError("topic_paused", "account is paused");
    if (meta.policy.paused) throw rpcError("topic_paused");
    // A forward (ROUTING_PLAN.md §4) comes only from another topic of this owner, never into a chat topic.
    const forward = input.forward;
    if (forward && (meta.owner !== input.caller.accountId || meta.policy.chat)) throw rpcError("forbidden", "forwards go only to the owner's own non-chat topics");

    // `from` is relay-attested (spec §2.1) and outside the signature, so a publisher's own is dropped.
    let env = { ...input.envelope };
    delete env.from;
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
    if (chat && !system && !invocation) prepareChatEvent(this.sql, env, caller, this.chatAccess, signed, { membershipOnly: true });
    else if (inbox || system || invocation) { /* the relay's own publish */ }
    else if (!this.canPublish(signer, meta)) throw rpcError("forbidden", "not allowed to publish to this topic");
    const anonymous = caller.accountId === null;
    const tier = meta.tier ?? "standard";

    // Idempotency.
    if (input.idempotencyKey && !pendingCreate) {
      const row = this.sql.exec<{ body_hash: string; message_id: string }>("SELECT body_hash, message_id FROM idem WHERE key = ?", input.idempotencyKey).toArray()[0];
      if (row) {
        if (row.body_hash !== input.bodyHash) throw rpcError("conflict", "Idempotency-Key reused with a different request");
        const msg = this.messageById(row.message_id);
        if (msg) {
          // A replay is still an API request: charged, and rate limited when anonymous.
          const price = actionPriceMicros(PRICES, "api_request", tier);
          if (anonymous) {
            this.anonRateLimit(Date.now());
            const paid = await this.spendOwnerCapped(price);
            if (paid !== "ok") throw this.spendFailureError(paid, true, price);
          } else {
            await this.chargeCaller(caller, price, ledgerRef("idem", row.message_id, ulid()));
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
      this.sql.exec("DELETE FROM seen WHERE until < ?", nowSec);
      if (signed && !this.messageById(idKey) && this.sql.exec("SELECT 1 FROM seen WHERE id = ?", idKey).toArray().length) {
        throw rpcError("conflict", "this signed message was already published");
      }
      const dup = this.messageById(idKey);
      if (dup && forward) return { message: dup, created_topic: false, duplicate: true, cost_micros: 0, plan: [], dry_run: input.dryRun, store_until: storeUntil };
      if (dup) {
        if (anonymous) {
          this.anonRateLimit(nowMs);
          const paid = await this.spendOwnerCapped(apiPrice);
          if (paid !== "ok") throw this.spendFailureError(paid, true, apiPrice);
        } else {
          await this.chargeCaller(caller, apiPrice, ledgerRef("dup", idKey, ulid()));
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
      env = prepareChatEvent(this.sql, env, caller, this.chatAccess, signed, { operator, scheduled: !!input.scheduled });
      this.chatLimit(env, input.dryRun);
    }
    else if (inbox) env = { ...env, from: { ...CHAT_SYSTEM_FROM } };
    // Reactions, edits, deletes and pins are delivered live but never escalate to paid transports.
    // A command topic's invocations and responses go to every subscriber (its handler may be a webhook).
    const liveOnly = chat && !commandTopic && !CONTENT_KINDS.has(env.chat!.kind);

    // A topic with a model transform hands the finalized envelope back to a caller that can run it
    // (only unsigned, unencrypted messages: a rewrite would break either). Nothing is charged yet.
    // Moderation only reads a message, so signed ones are screened too; other transforms rewrite it.
    const transformable = !pendingCreate && !!this.transform && (!signed || this.transform.kind === "moderate") && !env.enc && input.transform === "ask";
    if (transformable && !input.dryRun) {
      return { message: env, created_topic: false, duplicate: false, cost_micros: 0, plan: [], dry_run: false, store_until: storeUntil, needs_transform: { ...this.transform!, owner: meta.owner, tier } };
    }
    const transformMicros = transformable ? actionPriceMicros(PRICES, "transform", tier) : 0;

    // Plan. A forward shares the message's cost cap with every topic before it ([R14]).
    const chainRoot = forward?.chain && input.route.maxCost !== null ? topicStub(this.env, forward.chain.topic) : null;
    let maxCost = input.route.maxCost;
    if (chainRoot && !input.dryRun) maxCost = await chainRoot.chainLeft(idKey, meta.name);
    const live = pendingCreate ? [] : this.liveSubscribers(env);
    const planWithin = (cap: number | null) => planDeliveries({
      liveSubscribers: live,
      // An inbox notice paid_escalation doesn't apply to leaves out the phone transports.
      queued: pendingCreate || liveOnly ? [] : this.queuedSubs().filter((q) => !(inbox && input.noPaidTransports && PAID_PHONE.has(q.transport))),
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
    const subPayers = new Map(this.queuedSubs().map((s) => [s.id, s.payer ?? meta.owner]));
    const queuedCost = queued.filter((d) => (subPayers.get(d.subscriber) ?? meta.owner) === meta.owner).reduce((n, d) => n + d.cost_micros, 0);
    // What this publish costs the caller in whole µ$: a dry run's quote and X-Cost-Micros alike.
    // Retention is metered in nano-dollars to the owner, so it is quoted on its own.
    const callerOwns = caller.accountId === meta.owner;
    const callerCost = (anonymous ? 0 : publishPrice) + (callerOwns ? liveCost + queuedCost : 0);

    if (input.dryRun) {
      if (anonymous) throw rpcError("unauthorized", "dry runs need an account (they're charged as an API request)");
      await this.chargeCaller(caller, apiPrice, forward ? ledgerRef("dry", idKey, meta.name) : ledgerRef("dry", idKey));
      // The topics this would be forwarded to are the owner's too, so they're planned and priced here.
      const fwd = callerOwns && !forward ? await this.planForwards(env, plan, input, caller) : null;
      const forwardCost = fwd ? fwd.plans.reduce((n, f) => n + f.cost_micros, 0) : 0;
      // The owner also pays for the topic's transform (charged by runTransform, outside this object).
      return { message: env, created_topic: false, duplicate: false, cost_micros: callerCost + forwardCost + (callerOwns ? transformMicros : 0), plan: callerOwns ? plan.deliveries : [], dry_run: true, store_until: storeUntil, ...(callerOwns ? { retention_nanos: retentionNanos } : {}), ...(fwd?.plans.length ? { forwards: fwd.plans } : {}), ...(fwd?.truncated ? { forwards_truncated: true } : {}) };
    }

    // Owner-side spend: live deliveries (+ the publish when anonymous), queued reservations,
    // and retention. Both daily counters are checked and incremented with no await in between,
    // so concurrent publishes can't all pass the same check; failures below roll them back.
    this.topicRateLimit(nowMs, meta);
    const ownerCost = liveCost + (anonymous ? publishPrice : 0);
    const ownerTotal = ownerCost + queuedCost;
    const ownerAll = ownerTotal + retentionMicros;
    const topicCapDelta = ownerAll + (!anonymous && caller.accountId === meta.owner ? publishPrice : 0);
    const anonKey = `anon_spend:${today()}`;
    if (anonymous) {
      this.anonRateLimit(nowMs, meta);
      const spent = this.kvGet<number>(anonKey) ?? 0;
      const cap = meta.policy.anon_daily_cap_micros ?? 1_000_000;
      if (spent + ownerAll > cap) throw rpcError("spend_cap_exceeded", "anonymous daily cap reached for this topic");
    }
    const topicSpent = this.topicSpend();
    if (meta.policy.daily_cap_micros != null && topicSpent.today + topicCapDelta > meta.policy.daily_cap_micros) {
      throw rpcError("spend_cap_exceeded", "topic daily cap reached", { cap: "topic_daily" });
    }
    if (meta.policy.monthly_cap_micros != null && topicSpent.thisMonth + topicCapDelta > meta.policy.monthly_cap_micros) {
      throw rpcError("spend_cap_exceeded", "topic monthly cap reached", { cap: "topic_monthly" });
    }
    if (anonymous) this.bump(anonKey, ownerAll);
    this.addTopicSpend(topicCapDelta);
    let trackedTokenSpend = 0;
    const batched = callerOwns && this.batchesPublish(ownerCost + publishPrice + retentionMicros);
    const rollback = () => {
      if (anonymous) this.bump(anonKey, -ownerAll);
      this.addTopicSpend(-topicCapDelta);
    };
    try {

    // A token of the owner's own account is capped on everything it causes, not just the publish.
    if (caller.tokenId && caller.accountId === meta.owner) {
      const amt = ownerAll + publishPrice;
      const r = await accountStub(this.env, meta.owner).trackTokenSpend(caller.tokenId, amt, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total });
      if (!r.ok && r.code === "spend_cap_exceeded") throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
      trackedTokenSpend = amt;
    }

    // Pay: owner first (lease), then the publisher (direct, with token caps).
    // The owner's own publish comes out of the same lease when it can. If no lease covers it, the
    // two are paid apart, which answers with the exact refusal.
    const paidTogether = batched && (await this.spendOwner(ownerCost + publishPrice, retentionNanos, meta.owner, publishPrice)) === "ok";
    const paid = paidTogether ? "ok" : await this.spendOwner(ownerCost, retentionNanos, meta.owner);
    if (paid !== "ok") throw this.spendFailureError(paid, anonymous, ownerCost);
    if (!anonymous && !paidTogether) {
      try {
        // The owner's token already counted the publish above.
        await this.chargeCaller(callerOwns ? { ...caller, tokenId: null } : caller, publishPrice, ledgerRef("pub", idKey));
      } catch (e) {
        this.refundOwner(ownerCost, retentionNanos);
        throw e;
      }
    }
    } catch (e) {
      rollback();
      if (trackedTokenSpend > 0 && caller.tokenId) {
        await accountStub(this.env, meta.owner).refundTokenSpend(caller.tokenId, trackedTokenSpend).catch(() => {});
      }
      throw e;
    }

    let created = false;
    if (!this.meta) {
      await this.configure(meta, input.autoCreateAccountTransports);
      created = true;
    }

    // Store and fan out (store canonical uppercase id for case-insensitive dedupe/traces/since while preserving env.id verbatim in json).
    const json = JSON.stringify(env);
    let purged: string[] = [];
    // Snapshot target message metadata before applying edit/react so we can notify newly added
    // mentions on edits and notify target authors on reactions.
    let activityExtra: { mentions?: string[]; targetAuthor?: string | null; targetThread?: string; targetText?: string } | undefined;
    if (chat && !commandTopic && (env.chat?.kind === "edit" || env.chat?.kind === "react") && env.chat.target) {
      const targetMsg = chatMessage(this.sql, meta.name, env.chat.target.toUpperCase());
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
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO messages (id, time, expires, json) VALUES (?, ?, ?, ?)", idKey, time, storeUntil, json);
      if (chat) {
        const seq = this.sql.exec<{ seq: number }>("SELECT seq FROM messages WHERE id = ?", idKey).one().seq;
        purged = applyChatEvent(this.sql, { ...env, id: idKey }, seq, storeUntil);
        this.queueSearch({ ...env, id: idKey }, operator);
      }
      if (signed) this.sql.exec("INSERT OR IGNORE INTO seen (id, until) VALUES (?, ?)", idKey, time + MAX_MESSAGE_AGE_S + MAX_CLOCK_SKEW_S);
      if (input.idempotencyKey) this.sql.exec("INSERT OR REPLACE INTO idem (key, body_hash, message_id, created) VALUES (?, ?, ?, ?)", input.idempotencyKey, input.bodyHash, idKey, nowMs);
    });
    this.broadcast(env, liveAllowedIds);
    if (chat && pendingSearch(this.sql)) this.ctx.waitUntil(this.flushSearch());
    if (chat && env.chat?.kind === "delete" && purged.length && archivedRow(this.sql, purged[0])) this.ctx.waitUntil(this.archive.purgeDeleted(this.ctx.storage).catch((e) => console.error("chat archive purge", e)));
    // Unreads, thread follows and notifications are the workspace's (spec/chat.md §8).
    if (chat && !commandTopic && env.chat) {
      const k = env.chat.kind;
      const fromAcct = (env.from as { account?: string } | undefined)?.account ?? null;
      const shouldReport =
        ["post", "reply", "system", "delete"].includes(k) ||
        (k === "edit" && (activityExtra?.mentions?.length ?? 0) > 0) ||
        (k === "react" && !!activityExtra?.targetAuthor && activityExtra.targetAuthor !== fromAcct);
      if (shouldReport) this.ctx.waitUntil(this.reportActivity(meta, env, idKey, time, activityExtra));
    }
    // A response goes on to the person who ran the command, or to the room (the workspace posts it).
    if (commandTopic && env.chat?.kind === "response" && !input.dryRun) this.ctx.waitUntil(this.routeResponse(meta, env, idKey));

    // Queued (paid) transports: reserve per job; the delivery consumer settles.
    const jobs: { body: DeliveryJob; delaySeconds?: number }[] = [];
    const subs = new Map(this.queuedSubs().map((s) => [s.id, s]));
    const owner = accountStub(this.env, meta.owner);
    let sentCount = 0;
    // Stored before any forward is queued: the topics it reaches claim from this budget.
    const chain = forward?.chain ?? (input.route.maxCost !== null && queued.some((d) => d.transport === "topic") ? { topic: meta.name } : undefined);
    if (chain && !forward) this.trace(idKey, { chain: { max_cost_micros: input.route.maxCost, claims: { [meta.name]: plan.costMicros } } }, traceUntil);
    try {
      for (const d of queued) {
        const sub = subs.get(d.subscriber);
        if (!sub || !this.env.DELIVERY) continue;
        const ref = ledgerRef("dlv", idKey, sub.id, ulid());
        const payer = sub.payer ?? meta.owner;
        const r = await accountStub(this.env, payer).reserve(d.cost_micros, ref, null, {}, d.transport === "sms" || d.transport === "voice" || d.transport === "whatsapp" ? "telephony" : null, d.sku ? `sku=${d.sku}` : undefined);
        if (!r.ok) {
          this.trace(idKey, {}, traceUntil);
          await this.recordDelivery(idKey, { sub: sub.id, transport: d.transport, result: "not sent", error: r.code });
          if (!input.deadLetter) this.ctx.waitUntil(this.deadLetter({ id: idKey, ref, sub: sub.id, endpoint: sub.endpoint, transport: d.transport, reason: "not_sent", error: r.code }));
          continue;
        }
        const deadline_ms = input.route.deadlineS ? nowMs + input.route.deadlineS * 1000 : undefined;
        jobs.push({ body: { topic: meta.name, owner: payer, message: env, sub: { ...sub, after_s: d.after_s }, reservation: { ref, micros: d.cost_micros }, attempt: 0, sku: d.sku, mode: input.route.mode, ...(input.deadLetter ? { dl: true } : {}), ...(d.transport === "topic" ? { fwd: { depth: forward?.depth ?? 0, route: input.route, ...(chain ? { chain } : {}) } } : {}), ...(deadline_ms ? { deadline_ms } : {}), ...(publisherExpires !== undefined ? { expires_ms: publisherExpires * 1000 } : {}) }, delaySeconds: d.after_s || undefined });
      }
      if (jobs.length && this.env.DELIVERY) {
        // Cloudflare Queues sendBatch accepts at most 100 messages per call.
        for (let i = 0; i < jobs.length; i += 100) {
          await this.env.DELIVERY.sendBatch(jobs.slice(i, i + 100));
          sentCount = Math.min(jobs.length, i + 100);
        }
      }
    } catch (e) {
      // Give every unsent reservation back rather than leaving it stranded.
      for (const j of jobs.slice(sentCount)) await (j.body.owner === meta.owner ? owner : accountStub(this.env, j.body.owner)).release(j.body.reservation.ref).catch(() => {});
      await this.recordDelivery(idKey, { result: "queue failed", error: String((e as Error).message ?? e) });
    }

    emitMetric(this.env, {
      accountId: meta.owner, event: "publish", transport: livePlanned.length ? livePlanned[0]!.transport : "", sku: "publish",
      detail: meta.name, revenueMicros: publishPrice + liveCost,
      providerCostMicros: estimatedCostMicros("publish") + estimatedCostMicros("deliver_live", livePlanned.length),
      units: 1 + livePlanned.length,
    });
    this.trace(idKey, { published: nowMs, plan: plan.deliveries, dropped: plan.dropped, cost_micros: { publish: publishPrice, live: liveCost, queued: queuedCost, retention_nanos: retentionNanos }, publisher: caller.tokenId ?? caller.deviceId ?? caller.accountId ?? "anonymous", ...(input.transformed ? { transform: input.transformed } : {}), ...(input.deadLetter ? { dead_letter_event: true } : {}), ...(forward ? { forwarded: { from: forward.from, depth: forward.depth } } : {}), ...(input.traceContext ? { trace_context: input.traceContext } : {}) }, traceUntil);
    await this.ensureAlarm();
    return { message: env, created_topic: created, duplicate: false, cost_micros: callerCost, plan: caller.accountId === meta.owner ? plan.deliveries : [], dry_run: false, store_until: storeUntil, ...(purged.length ? { purged } : {}) };
  }

  /**
   * The plans of the topics a dry run's message would be forwarded to, nearest first. Each topic is
   * planned once, as a second copy there would be a duplicate, and within what's left of the cost cap.
   */
  private async planForwards(env: Envelope, plan: Plan, input: PublishInput, caller: Caller): Promise<{ plans: ForwardPlan[]; truncated: boolean }> {
    const seen = new Set([this.meta?.name ?? env.topic]);
    const plans: ForwardPlan[] = [];
    let left = input.route.maxCost === null ? null : Math.max(0, input.route.maxCost - plan.costMicros);
    let level = [{ from: env.topic, deliveries: plan.deliveries }];
    for (let depth = 1; level.length && depth <= MAX_FORWARD_DEPTH; depth++) {
      const next: typeof level = [];
      for (const { from, deliveries } of level) {
        const ids = deliveries.filter((d) => d.transport === "topic").map((d) => d.subscriber);
        for (const target of await this.forwardTargets(ids)) {
          if (seen.has(target)) continue;
          if (plans.length >= MAX_DRY_RUN_FORWARDS) return { plans, truncated: true };
          seen.add(target);
          const r = await topicStub(this.env, target).publish({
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
  private async forwardTargets(subs: string[]): Promise<string[]> {
    const byId = new Map<string, string>();
    for (let i = 0; i < subs.length; i += 50) {
      const ids = subs.slice(i, i + 50);
      const { results } = await this.env.DB.prepare(`SELECT s.id, e.address FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'topic' AND s.id IN (${ids.map(() => "?").join(",")})`)
        .bind(...ids).all<{ id: string; address: string }>();
      for (const r of results) byId.set(r.id, r.address);
    }
    return subs.flatMap((s) => byId.get(s) ?? []);
  }

  // ---------- a forwarded message's cost cap (ROUTING_PLAN.md [R14]) ----------
  private chainOf(id: string): TraceRecord["chain"] {
    const r = this.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
    return r ? (JSON.parse(r.json) as TraceRecord).chain : undefined;
  }

  /** What `topic` may still spend of the cap of a message first published here; 0 once its trace is gone. */
  async chainLeft(id: string, topic: string): Promise<number> {
    const c = this.chainOf(id);
    if (!c) return 0;
    const others = Object.entries(c.claims).reduce((n, [t, v]) => (t === topic ? n : n + v), 0);
    return Math.max(0, c.max_cost_micros - others);
  }

  /**
   * Claims `micros` of the cap for `topic`'s deliveries, replacing its earlier claim so a retried
   * forward counts once. False if that's over the cap, unless forced (live deliveries are always made).
   */
  async chainClaim(id: string, topic: string, micros: number, force: boolean): Promise<boolean> {
    const key = id.toUpperCase();
    const r = this.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", key).toArray()[0];
    const t = r ? (JSON.parse(r.json) as TraceRecord) : null;
    if (!t?.chain) return micros === 0 || force;
    const others = Object.entries(t.chain.claims).reduce((n, [k, v]) => (k === topic ? n : n + v), 0);
    if (micros > 0 && !force && others + micros > t.chain.max_cost_micros) return false;
    t.chain.claims[topic] = micros;
    this.sql.exec("UPDATE traces SET json = ? WHERE id = ?", JSON.stringify(t), key);
    return true;
  }

  private topicRateLimit(nowMs: number, meta: TopicMeta | null = this.meta) {
    const rate = meta?.policy.rate_per_min;
    if (!rate) return;
    const burst = meta?.policy.burst ?? rate;
    if (!this.rateBucket) this.rateBucket = { tokens: burst, at: nowMs };
    const elapsed = Math.max(0, nowMs - this.rateBucket.at);
    const tokens = Math.min(burst, this.rateBucket.tokens + (elapsed / 60_000) * rate);
    if (tokens < 1) throw rpcError("rate_limited", "topic rate limit exceeded");
    this.rateBucket = { tokens: tokens - 1, at: nowMs };
  }

  /** A member's chat event against the abuse limits (chat/limits.ts); a dry run only checks the message. */
  private chatLimit(env: Envelope, dryRun: boolean) {
    const L = chatLimits(this.env);
    const c = env.chat!;
    const from = env.from as { account?: string; kind?: string } | undefined;
    const mentions = Array.isArray(c.mentions) ? c.mentions : [];
    if (mentions.length > L.maxMentions) throw rpcError("invalid_message", `a message can mention at most ${L.maxMentions} people`);
    if (dryRun || !from?.account) return;
    const bot = from.kind === "bot" || from.kind === "agent";
    const mem = this.chatAccess?.members[from.account];
    const perMin = mem?.rate_per_min ?? (bot ? L.botPerMin : L.humanPerMin);
    const burst = mem?.burst ?? (bot ? L.botBurst : L.humanBurst);
    const r = this.chatBuckets.take(`m:${from.account}`, perMin / 60_000, burst);
    if (!r.ok) throw rpcError("rate_limited", `slow down: ${bot ? "bots and agents" : "members"} can send ${perMin} events a minute in a room`, { retry_after_s: r.retryAfterS });
    if ((c.kind === "post" || c.kind === "reply" || c.kind === "edit") && mentions.some((m) => m === "channel" || m === "here" || m === "everyone")) {
      const b = this.chatBuckets.take(`b:${from.account}`, L.broadPerHour / 3_600_000, L.broadPerHour);
      if (!b.ok) throw rpcError("rate_limited", `@channel, @here and @everyone: at most ${L.broadPerHour} an hour in a room`, { retry_after_s: b.retryAfterS });
    }
  }

  private anonRateLimit(nowMs: number, meta: TopicMeta | null = this.meta) {
    const minute = Math.floor(nowMs / 60000);
    if (this.anonWindow.minute !== minute) this.anonWindow = { minute, count: 0 };
    if (this.anonWindow.count >= (meta?.policy.anon_rate_per_min ?? 60)) throw rpcError("rate_limited");
    this.anonWindow.count++;
  }

  private messageById(id: string): Envelope | null {
    const r = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE id = ?", id.toUpperCase()).toArray()[0];
    return r ? JSON.parse(r.json) : null;
  }

  // ---------- traces & acks ----------
  private trace(id: string, data: Record<string, unknown>, expires: number) {
    const key = id.toUpperCase();
    const prev = this.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", key).toArray()[0];
    const merged = prev ? { ...JSON.parse(prev.json), ...data } : data;
    this.sql.exec("INSERT OR REPLACE INTO traces (id, json, expires) VALUES (?, ?, ?)", key, JSON.stringify(merged), expires);
  }

  async recordDelivery(id: string, event: Record<string, unknown>): Promise<void> {
    const key = id.toUpperCase();
    const prev = this.sql.exec<{ json: string; expires: number }>("SELECT json, expires FROM traces WHERE id = ?", key).toArray()[0];
    if (!prev) return;
    const t = JSON.parse(prev.json) as TraceRecord;
    (t.events ??= []).push({ at: Date.now(), ...event });
    // An escalation that just ran out with nobody acknowledging: dead-letter it once, if asked to.
    const policy = this.meta?.policy;
    const unacked = !t.unacked_dead_letter && !t.dead_letter_event && !!policy?.dead_letter && (policy.dead_letter_on ?? ["failed"]).includes("unacknowledged")
      && isEscalation(t) && deliveryState(t, this.sql.exec("SELECT 1 FROM acks WHERE id = ?", key).toArray().length > 0).state === "unacknowledged";
    if (unacked) t.unacked_dead_letter = true;
    this.sql.exec("UPDATE traces SET json = ? WHERE id = ?", JSON.stringify(t), key);
    if (unacked) {
      const s = deliveryState(t, false);
      // Awaited, like a failed delivery's: the flag above is already stored, so this runs once.
      await this.deadLetter({ id: key, ref: `unacked:${key}`, reason: "unacknowledged", steps: (t.plan ?? []).length, delivered: s.delivered });
    }
  }

  async getTrace(id: string, caller: Caller): Promise<RpcResult<Record<string, unknown> | null>> {
    return asResult(async () => this.getTraceInner(id, caller));
  }

  private getTraceInner(id: string, caller: Caller): Record<string, unknown> | null {
    if (!this.meta || caller.accountId !== this.meta.owner) throw rpcError("forbidden", "only the topic owner can see traces");
    const r = this.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
    if (!r) return null;
    const acked = this.sql.exec<{ time: number; via: string }>("SELECT time, via FROM acks WHERE id = ?", id.toUpperCase()).toArray()[0];
    const t = JSON.parse(r.json) as TraceRecord;
    return { id, ...t, ack: acked ?? null, delivery: deliveryState(t, !!acked) };
  }

  /** Ack from a subscriber: only callers who can read the topic may stop escalation. */
  async ackAs(id: string, via: string, caller: Caller): Promise<RpcResult<boolean>> {
    return asResult(async () => {
      this.checkRead(caller);
      return this.ack(id, via);
    });
  }

  /**
   * Records a human acknowledgement. Only a message this topic published (still stored, or still
   * traced) can be acked, so an id can't be acked before it is published; the first ack wins and a
   * repeat changes nothing. Returns false for an unknown or expired id.
   */
  async ack(id: string, via: string): Promise<boolean> {
    const key = id.toUpperCase();
    const now = Math.floor(Date.now() / 1000);
    const known = this.sql.exec("SELECT 1 FROM messages WHERE id = ? AND expires >= ? UNION ALL SELECT 1 FROM traces WHERE id = ? AND expires >= ?", key, now, key, now).toArray().length > 0;
    if (!known) return false;
    this.sql.exec("INSERT OR IGNORE INTO acks (id, time, via) VALUES (?, ?, ?)", key, Date.now(), via);
    return true;
  }

  async markSent(ref: string): Promise<void> {
    this.sql.exec("INSERT OR IGNORE INTO sent (ref, at) VALUES (?, ?)", ref, Date.now());
  }

  async wasSent(ref: string): Promise<boolean> {
    return this.sql.exec("SELECT 1 FROM sent WHERE ref = ?", ref).toArray().length > 0;
  }

  // ---------- dead letters (ROUTING_PLAN.md §3) ----------
  /**
   * A delivery from this topic can't be made: publish a thin event on the owner's dead-letter topic,
   * at most `dead_letter_per_hour` per subscription (the rest are counted into the next event's
   * `suppressed`). Never throws: a dead letter that can't be sent is noted in the trace.
   */
  async deadLetter(d: DeadLetterInfo): Promise<void> {
    await this.deadLetterInner(d).catch(async (e) => {
      await this.recordDelivery(d.id, { sub: d.sub, result: "dead letter failed", error: String((e as Error)?.message ?? e) }).catch(() => {});
    });
  }

  private async deadLetterInner(d: DeadLetterInfo): Promise<void> {
    const meta = this.meta;
    const target = meta?.policy.dead_letter;
    if (!meta || !target || !(meta.policy.dead_letter_on ?? ["failed"]).includes(d.reason)) return;
    const hour = Math.floor(Date.now() / 3_600_000);
    const cap = meta.policy.dead_letter_per_hour ?? DEFAULT_DEAD_LETTER_PER_HOUR;
    const key = `dead_letter:${d.sub ?? d.reason}`;
    const st = this.kvGet<DeadLetterCount>(key) ?? { hour, n: 0, suppressed: 0 };
    if (st.hour !== hour) Object.assign(st, { hour, n: 0 });
    if (st.n >= cap) {
      const { held: _, ...open } = st;
      this.kvPut(key, { ...open, suppressed: st.suppressed + 1, ...(d.sub ? { sub: d.sub, endpoint: d.endpoint, transport: d.transport } : {}) });
      await this.ensureAlarm();
      await this.recordDelivery(d.id, { sub: d.sub, result: "dead letter suppressed", error: `more than ${cap} this hour` });
      return;
    }
    const suppressed = st.suppressed;
    this.kvPut(key, { hour: st.hour, n: st.n + 1, suppressed: 0 });
    const giveBack = () => {
      const cur = this.kvGet<DeadLetterCount>(key);
      if (cur && suppressed) this.kvPut(key, { ...cur, suppressed: cur.suppressed + suppressed, held: true });
    };
    const stub = topicStub(this.env, target);
    const tm = await stub.getMeta();
    if (!tm || tm.owner !== meta.owner || tm.policy.chat) {
      giveBack();
      await this.recordDelivery(d.id, { sub: d.sub, result: "dead letter failed", error: `${target} is not a topic of this owner` });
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
      await this.recordDelivery(d.id, { sub: d.sub, result: "dead-lettered", topic: target, message: r.value.message.id });
    } else {
      giveBack();
      await this.recordDelivery(d.id, { sub: d.sub, result: "dead letter failed", error: r.error.code });
    }
  }

  /**
   * Sends the count of dead letters held back in an hour that has ended (the alarm calls this), one
   * event per subscription, unless a later dead letter already carried it. A count that can't be sent
   * waits for the next dead letter instead.
   */
  private async flushSuppressed(now: number): Promise<void> {
    const meta = this.meta;
    const target = meta?.policy.dead_letter;
    if (!meta || !target) return;
    const hour = Math.floor(now / 3_600_000);
    for (const { k, v } of this.sql.exec<{ k: string; v: string }>("SELECT k, v FROM kv WHERE k LIKE 'dead_letter:%'").toArray()) {
      const st = JSON.parse(v) as DeadLetterCount;
      if (!st.suppressed || st.held || st.hour >= hour) continue;
      this.kvPut(k, { ...st, suppressed: 0 });
      const restore = () => {
        const cur = this.kvGet<DeadLetterCount>(k);
        if (cur) this.kvPut(k, { ...cur, suppressed: cur.suppressed + st.suppressed, held: true });
      };
      try {
        const stub = topicStub(this.env, target);
        const tm = await stub.getMeta();
        if (!tm || tm.owner !== meta.owner || tm.policy.chat) { restore(); continue; }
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
  private suppressedDue(): number {
    if (!this.meta?.policy.dead_letter) return Infinity;
    return this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k LIKE 'dead_letter:%'").toArray()
      .map((r) => JSON.parse(r.v) as DeadLetterCount)
      .reduce((t, s) => (s.suppressed && !s.held ? Math.min(t, (s.hour + 1) * 3_600_000) : t), Infinity);
  }

  /**
   * Queue one new delivery of a stored message to one of this topic's endpoint subscriptions (the
   * replay for a dead letter: republishing the same id would be a duplicate). Owner only; charged an
   * API request plus the delivery, under the topic's current policy.
   */
  async redeliver(id: string, subId: string, caller: Caller): Promise<RpcResult<{ queued: true; transport: Transport; cost_micros: number }>> {
    return asResult(async () => {
      const meta = this.meta;
      if (!meta || caller.accountId !== meta.owner) throw rpcError("forbidden", "only the topic owner can redeliver");
      const env = this.messageById(id);
      if (!env || (env.expires !== undefined && env.expires <= Math.floor(Date.now() / 1000))) throw rpcError("not_found", "no such message on this topic (unknown or expired)");
      const sub = this.queuedSubs().find((q) => q.id === subId);
      if (!sub) throw rpcError("not_found", "no such endpoint subscription on this topic");
      if (this.accountPaused) throw rpcError("topic_paused", "account is paused");
      if (meta.policy.paused) throw rpcError("topic_paused");
      if (!this.env.DELIVERY) throw rpcError("provider_unavailable", "the delivery queue isn't configured");
      const tier = meta.tier ?? "standard";
      const dest = await this.destPrices();
      const plan = planDeliveries({
        liveSubscribers: [], queued: [{ ...sub, after_s: 0 }], mode: "any", priority: env.priority ?? 3,
        allowLists: [caller.transports, this.accountTransports.allow], denyLists: [caller.denyTransports, this.accountTransports.deny],
        policy: meta.policy, maxCostMicros: null, deadlineS: null, prices: PRICES, tier, nowMs: Date.now(),
        units: { sms: smsSegments(smsBody(env)), voice: voiceMinutes(renderText(env, 1500)) }, tags: env.tags ?? [],
        destPrice: (t, country) => (t === "sms" || t === "voice" ? destUnitPrice(dest, t, country, tier) : null),
        mms: mmsMedia(env) !== null,
      });
      const d = plan.deliveries[0];
      if (!d) throw rpcError("conflict", `this subscription wouldn't get the message now: ${plan.dropped[0]?.reason ?? "filtered"}`);
      const apiPrice = actionPriceMicros(PRICES, "api_request", tier);
      await this.chargeCaller(caller, apiPrice, ledgerRef("redeliver", id.toUpperCase(), ulid()));
      const payer = sub.payer ?? meta.owner;
      const ref = ledgerRef("dlv", id.toUpperCase(), sub.id, ulid());
      const r = await accountStub(this.env, payer).reserve(d.cost_micros, ref, null, {}, PAID_PHONE.has(d.transport) ? "telephony" : null, d.sku ? `sku=${d.sku}` : undefined);
      if (!r.ok) throw rpcError(r.code === "insufficient_balance" ? "insufficient_balance" : "spend_cap_exceeded", `the delivery couldn't be paid for: ${r.code}`);
      const job: DeliveryJob = { topic: meta.name, owner: payer, message: env, sub: { ...sub, after_s: 0 }, reservation: { ref, micros: d.cost_micros }, attempt: 0, sku: d.sku, mode: "any" };
      // A forward keeps the depth the message arrived with, so a redelivery can't reset the chain.
      if (d.transport === "topic") {
        const t = this.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
        const depth = t ? ((JSON.parse(t.json) as TraceRecord).forwarded as { depth?: number } | undefined)?.depth ?? 0 : 0;
        job.fwd = { depth, route: { mode: "any", maxCost: null, deny: [], allow: null } };
      }
      try {
        await this.env.DELIVERY.send(job);
      } catch (e) {
        await accountStub(this.env, payer).release(ref).catch(() => {});
        throw rpcError("internal", `couldn't queue the delivery: ${String((e as Error)?.message ?? e)}`);
      }
      await this.recordDelivery(id, { sub: sub.id, transport: d.transport, result: "redelivery queued" });
      return { queued: true as const, transport: d.transport, cost_micros: apiPrice + d.cost_micros };
    });
  }

  async isAcked(id: string): Promise<boolean> {
    return this.sql.exec("SELECT 1 FROM acks WHERE id = ?", id.toUpperCase()).toArray().length > 0;
  }

  // ---------- subscribe ----------
  private liveSubscribers(m: Envelope): { id: string; transport: "ws" | "sse" }[] {
    const out: { id: string; transport: "ws" | "sse" }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as WsAttachment | null;
      if (a && matchesFilter(m, a.filter)) out.push({ id: a.id, transport: a.sse ? "sse" : "ws" });
    }
    return out;
  }

  private backlog(since: string | null, filter: SubscriptionFilter): Envelope[] {
    if (!since) return [];
    const now = Math.floor(Date.now() / 1000);
    let rows: { json: string }[];
    if (since === "all") {
      rows = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE expires >= ? ORDER BY seq LIMIT ?", now, MAX_BACKLOG).toArray();
    } else if (/^\d+$/.test(since)) {
      rows = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE time >= ? AND expires >= ? ORDER BY seq LIMIT ?", Number(since), now, MAX_BACKLOG).toArray();
    } else if (/^\d+[smhd]$/.test(since)) {
      const mult = { s: 1, m: 60, h: 3600, d: 86400 }[since.slice(-1) as "s" | "m" | "h" | "d"];
      const from = now - Number(since.slice(0, -1)) * mult;
      rows = this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE time >= ? AND expires >= ? ORDER BY seq LIMIT ?", from, now, MAX_BACKLOG).toArray();
    } else {
      const seq = this.sql.exec<{ seq: number }>("SELECT seq FROM messages WHERE id = ?", since.toUpperCase()).toArray()[0]?.seq;
      rows = seq === undefined
        ? this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE expires >= ? ORDER BY seq LIMIT ?", now, MAX_BACKLOG).toArray()
        : this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE seq > ? AND expires >= ? ORDER BY seq LIMIT ?", seq, now, MAX_BACKLOG).toArray();
    }
    return rows.map((r) => JSON.parse(r.json) as Envelope).filter((m) => matchesFilter(m, filter));
  }

  private checkRead(caller: Caller, transport?: "ws" | "sse" | "poll" | "mcp") {
    if (!this.meta) throw rpcError("not_found", "no such topic");
    if (this.accountPaused) throw rpcError("topic_paused", "account is paused");
    if (this.meta.policy.paused) throw rpcError("topic_paused");
    if (!this.canRead(caller)) throw rpcError("forbidden", "not allowed to read this topic");
    if (transport && !transportAllowed(
      transport,
      [caller.transports, this.accountTransports.allow, this.meta.policy.allow_transports],
      [caller.denyTransports, this.accountTransports.deny, this.meta.policy.deny_transports],
    )) {
      throw rpcError("transport_denied", `transport ${transport} denied by policy`);
    }
  }

  /** Verifies that `caller` is permitted to read this topic (for ntfy `GET /{topics}/auth`). */
  async checkAuth(caller: Caller): Promise<RpcResult<true>> {
    return asResult(async () => {
      this.checkRead(caller);
      return true as const;
    });
  }

  /** Free owner-only export of unexpired retained messages (GET /v1/export; PRINCIPLES.md §3.1.1). */
  async exportMessages(ownerAccountId: string, limit = 500): Promise<Envelope[]> {
    if (!this.meta || this.meta.owner !== ownerAccountId) return [];
    const cap = Math.min(Math.max(Math.floor(limit) || 500, 1), 2000);
    return this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE expires >= ? ORDER BY id ASC LIMIT ?", Math.floor(Date.now() / 1000), cap)
      .toArray()
      .map((r) => JSON.parse(r.json) as Envelope);
  }

  /** Poll: cached messages since `since`. Charged to the topic owner (D2). */
  async poll(params: SubscribeParams): Promise<RpcResult<Envelope[]>> {
    return asResult(() => this.pollInner(params));
  }

  private async pollInner(params: SubscribeParams): Promise<Envelope[]> {
    const transport = params.transport ?? "poll";
    this.checkRead(params.caller, transport);
    const msgs = params.id
      ? this.sql.exec<{ json: string }>("SELECT json FROM messages WHERE id = ? AND expires >= ?", params.id.toUpperCase(), Math.floor(Date.now() / 1000)).toArray().map((r) => JSON.parse(r.json) as Envelope)
      : this.backlog(params.since ?? "all", params.filter).slice(params.newest ? -params.newest : 0);
    if (params.payer) {
      await this.chargeReader(params.payer, msgs.length);
      return msgs;
    }
    const deliverySku = transport === "mcp" ? "deliver_mcp" : "deliver_live";
    const cost = actionPriceMicros(PRICES, "api_request", this.tier()) + msgs.length * actionPriceMicros(PRICES, deliverySku, this.tier());
    const tracked = await this.capTokenRead(params.caller, cost);
    const paid = await this.spendOwnerCapped(cost);
    if (paid !== "ok") {
      if (tracked) await this.refundTokenRead(params.caller, cost);
      throw this.spendFailureError(paid, false, cost);
    }
    return msgs;
  }

  /** Charges `account`, not the topic's owner, for polling `messages` messages, under its own tier and caps. */
  private async chargeReader(account: string, messages: number) {
    const tier = await accountTier(this.env, account);
    const cost = actionPriceMicros(PRICES, "api_request", tier) + messages * actionPriceMicros(PRICES, "deliver_live", tier);
    const r = await accountStub(this.env, account).charge(cost, ledgerRef("chat_feed", ulid()), null, { tokenDaily: null, tokenTotal: null });
    if (r.ok) return;
    if (r.code === "insufficient_balance") throw rpcError("insufficient_balance", "your balance is too low to read this feed", { payer: "reader", shortfall_usd_micros: r.shortfall, required_microdollars: cost });
    if (r.cap === "account_paused") throw rpcError("topic_paused", "account is paused");
    throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap });
  }

  override async fetch(req: Request): Promise<Response> {
    const params = JSON.parse(req.headers.get("x-subetha-subscribe") ?? "null") as SubscribeParams | null;
    if (!params) return new Response("bad internal request", { status: 400 });
    const transport = params.transport ?? (params.format === "ws" ? "ws" : "sse");
    try {
      this.checkRead(params.caller, transport);
    } catch (e) {
      return new Response((e as Error).message, { status: 403 });
    }
    const backlog = this.backlog(params.since, params.filter);
    const deliverySku = transport === "mcp" ? "deliver_mcp" : "deliver_live";
    const cost = actionPriceMicros(PRICES, "api_request", this.tier()) + backlog.length * actionPriceMicros(PRICES, deliverySku, this.tier());
    let tracked = false;
    try {
      tracked = await this.capTokenRead(params.caller, cost);
    } catch (e) {
      return new Response((e as Error).message, { status: 403 });
    }
    const paid = await this.spendOwnerCapped(cost);
    if (paid !== "ok") {
      if (tracked) await this.refundTokenRead(params.caller, cost);
      const err = this.spendFailureError(paid, false, cost);
      return new Response(err.message, { status: paid === "broke" ? 402 : 403 });
    }
    const id = `c_${ulid()}`;
    const openEvt = { id: ulid(), time: Math.floor(Date.now() / 1000), event: "open", topic: this.meta!.name };
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id, since: Date.now(), ...(params.format === "ws" ? {} : { sse: true }), filter: params.filter, tokenId: params.caller.tokenId, deviceId: params.caller.deviceId, account: chatWho(params.caller, this.meta?.policy.chat?.workspace), rentToken: rentTokenOf(params.caller) } satisfies WsAttachment);
    const due = this.rentDueAt(Date.now());
    const at = await this.ctx.storage.getAlarm();
    // Moving the alarm costs a row, so it moves only when the topic would otherwise bill much too late.
    if (at === null || at - Date.now() > 2 * (due - Date.now())) await this.ctx.storage.setAlarm(due);
    server.send(JSON.stringify(openEvt));
    for (const m of backlog) server.send(JSON.stringify(m));
    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcast(m: Envelope, allowedIds: Set<string>) {
    const data = JSON.stringify(m);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as WsAttachment | null;
      if (a && allowedIds.has(a.id) && matchesFilter(m, a.filter)) {
        try { ws.send(data); } catch { /* closed */ }
      }
    }
  }

  private closeAll(code: number, reason: string) {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(code, reason); } catch { /* already closed */ }
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    try {
      const m = JSON.parse(message) as { event?: string; id?: string };
      if (m.event === "ack" && typeof m.id === "string") await this.ack(m.id, "ws");
      else if (m.event === "ping") ws.send(JSON.stringify({ event: "pong", time: Math.floor(Date.now() / 1000) }));
    } catch {
      /* ignore malformed frames */
    }
  }

  override async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code, "closing"); } catch { /* ignore */ }
    await this.settleClosed(ws);
  }

  override async webSocketError(ws: WebSocket) {
    await this.settleClosed(ws);
  }

  // ---------- housekeeping ----------
  override async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM messages WHERE expires < ?", Math.floor(now / 1000));
    this.sql.exec("DELETE FROM traces WHERE expires < ?", Math.floor(now / 1000));
    this.sql.exec("DELETE FROM idem WHERE created < ?", now - 86_400_000);
    this.sql.exec("DELETE FROM sent WHERE at < ?", now - 7 * 86_400_000);
    if (this.meta?.policy.chat) await this.chatHousekeeping(Math.floor(now / 1000));
    await this.flushSuppressed(now);
    const rentDue = await this.billRent(now);
    await this.returnLeases(false);
    // Every minute while there is a lease to return; otherwise only when connections owe enough rent
    // to bill or something stored expires, so a quiet topic doesn't cost rows every minute.
    let next = this.leases.length > 0 ? Math.min(now + ALARM_MS, rentDue) : rentDue;
    const expiry = this.sql.exec<{ t: number | null }>(`SELECT MIN(t) AS t FROM (SELECT MIN(expires) * 1000 AS t FROM messages
      UNION ALL SELECT MIN(expires) * 1000 FROM traces UNION ALL SELECT MIN(created) + 86400000 FROM idem)`).one().t;
    if (expiry !== null) next = Math.min(next, Math.max(now + ALARM_MS, expiry + 1000));
    if (this.meta?.policy.chat) {
      const due = this.sql.exec<{ t: number | null }>("SELECT MIN(expires) AS t FROM chat_messages").one().t;
      if (due !== null) next = Math.min(next, Math.max(now + ALARM_MS, due * 1000 + 1000));
      if (pendingSearch(this.sql) || this.reindexDue() || this.sql.exec("SELECT 1 FROM chat_archive_segments WHERE dirty = 1 LIMIT 1").toArray().length) next = Math.min(next, now + ALARM_MS);
      if (this.archive.has()) {
        const daily = rentNanos(PRICES, "chat_archive_mb_day", Math.max(this.archive.bytes(), 4096) / 1_048_576, this.tier());
        const days = this.kvGet<boolean>("archive_unpaid") ? 1 : Math.max(1, Math.min(30, Math.ceil(ARCHIVE_RENT_BATCH_NANOS / Math.max(1, daily))));
        next = Math.min(next, now + days * 86_400_000);
      }
    }
    const suppressedDue = this.suppressedDue();
    if (suppressedDue !== Infinity) next = Math.min(next, Math.max(now + 1000, suppressedDue));
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  // ---------- chat archive and search (spec/chat.md §10) ----------
  /** Whether `id` (a mechanism) applies to this room for a message denying `deny`. */
  private roomAllows(id: string, operator: LayerPolicy, deny?: readonly string[]): boolean {
    const a = this.chatAccess;
    if (!a || (a.kind !== "channel" && a.kind !== "dm")) return false;
    return verdict(id, layersOf(operator, a.policy, deny), a.policy, null).ok;
  }

  /** Queues the index change a stored chat event makes (inside the publish transaction). */
  private queueSearch(env: Envelope, operator: LayerPolicy) {
    const c = env.chat;
    const a = this.chatAccess;
    if (!c || !a || (a.kind !== "channel" && a.kind !== "dm")) return;
    if (c.kind === "delete") { if (c.target) queueSearchDel(this.sql, c.target.toUpperCase()); return; }
    const id = c.kind === "edit" ? c.target?.toUpperCase() : c.kind === "post" || c.kind === "reply" || c.kind === "system" ? env.id!.toUpperCase() : null;
    if (!id) return;
    const v = chatMessage(this.sql, this.meta!.name, id);
    if (!v) return;
    const doc = this.roomAllows("search", operator, v.deny) ? searchDocOf(a.room, v) : null;
    if (doc) queueSearchPut(this.sql, doc);
    else if (c.kind === "edit") queueSearchDel(this.sql, id);
  }

  /** Sends queued index changes to the workspace's SearchDO; each message new to the index is charged to the owner. */
  private async flushSearch(): Promise<void> {
    const ws = this.meta?.policy.chat?.workspace;
    if (!ws || this.searchFlushing) return;
    this.searchFlushing = true;
    try {
      for (let i = 0; i < 20; i++) {
        const b = searchBatch(this.sql);
        if (!b) break;
        const r = await searchStub(this.env, ws).index(this.meta!.owner, b.ops);
        if (!r.ok) throw new Error(JSON.stringify((r as { error?: unknown }).error));
        ackSearch(this.sql, b.last);
        // Only messages new to the index are charged: edits and re-index refreshes aren't.
        if (r.value.added) await this.spendOwner(r.value.added * actionPriceMicros(PRICES, "chat_search_index", this.tier()));
      }
    } catch (e) {
      console.error("chat search flush", this.meta?.name, e);
    } finally {
      this.searchFlushing = false;
    }
  }

  /** The version of what this room has sent the index: 0 never, 1 before mentions and file kinds. */
  private searchIndexVersion(): number {
    return this.kvGet<number>("search_index_version") ?? (this.kvGet<boolean>("search_backfilled") ? 1 : 0);
  }

  private reindexDue(): boolean {
    const a = this.chatAccess;
    return !!a && (a.kind === "channel" || a.kind === "dm") && this.searchIndexVersion() < SEARCH_INDEX_VERSION;
  }

  /**
   * Brings the room's part of the index up to SEARCH_INDEX_VERSION, a batch per alarm: hot messages
   * by id, then archive segments. A room never indexed puts its hot messages (charged as new); one
   * indexed before re-puts them, and its archived messages, which the index takes only where it
   * already has them, without charge. Deleted messages are skipped.
   */
  private async reindex(room: string, operator: LayerPolicy): Promise<void> {
    const version = this.searchIndexVersion();
    if (version >= SEARCH_INDEX_VERSION) return;
    const queue = (v: ChatMessageView | null) => {
      const doc = v && this.roomAllows("search", operator, v.deny) ? searchDocOf(room, v) : null;
      if (doc) (version === 0 ? queueSearchPut : queueSearchReput)(this.sql, doc);
    };
    let hot = this.kvGet<string>("search_reindex_hot") ?? "";
    if (hot !== "~") {
      this.ctx.storage.transactionSync(() => {
        const ids = this.sql.exec<{ id: string }>("SELECT id FROM chat_messages WHERE kind IN ('post', 'reply', 'system') AND deleted_at IS NULL AND id > ? ORDER BY id LIMIT ?", hot, REINDEX_HOT).toArray();
        for (const { id } of ids) queue(chatMessage(this.sql, this.meta!.name, id));
        hot = ids.length < REINDEX_HOT ? "~" : ids[ids.length - 1]!.id;
        this.kvPut("search_reindex_hot", hot);
      });
      if (hot !== "~") return;
    }
    let done = version === 0 || !this.archive.available || !this.archive.has();
    if (!done) {
      const after = this.kvGet<number>("search_reindex_seg") ?? 0;
      const segs = this.sql.exec<{ seg: number }>("SELECT seg FROM chat_archive_segments WHERE seg > ? ORDER BY seg LIMIT ?", after, REINDEX_SEGMENTS).toArray().map((r) => r.seg);
      for (const seg of segs) {
        // A segment that can't be read is passed over: its messages keep what the index had.
        const views = await this.archive.segment(seg).catch((e) => { console.error("chat search reindex segment", this.meta?.name, seg, e); return new Map<string, ChatMessageView>(); });
        this.ctx.storage.transactionSync(() => {
          const deleted = new Set(this.sql.exec<{ id: string }>("SELECT id FROM chat_archive WHERE seg = ? AND deleted_at IS NOT NULL", seg).toArray().map((r) => r.id));
          for (const v of views.values()) if (!deleted.has(v.id)) queue(v);
          this.kvPut("search_reindex_seg", seg);
        });
      }
      done = segs.length < REINDEX_SEGMENTS;
    }
    if (done) {
      this.kvPut("search_index_version", SEARCH_INDEX_VERSION);
      this.sql.exec("DELETE FROM kv WHERE k IN ('search_reindex_hot', 'search_reindex_seg', 'search_backfilled')");
    }
  }

  /**
   * The alarm's chat work: bring the room's index up to date, move messages past retention into
   * the archive (or drop them where history_archive is off), rewrite segments with deleted
   * messages, charge the archive's rent, and send queued index changes.
   */
  private async chatHousekeeping(nowSec: number) {
    const a = this.chatAccess;
    const room = a && (a.kind === "channel" || a.kind === "dm");
    const operator = room ? await operatorPolicy(this.env) : {};
    if (room) await this.reindex(a!.room, operator).catch((e) => console.error("chat search reindex", this.meta?.name, e));
    // Rent first: an unpaid archive takes nothing new (messages stay hot until it's paid).
    // Batch small archive rent to ARCHIVE_RENT_BATCH_NANOS (50 µ$) so billing never writes more rows than it bills.
    if (this.archive.has()) {
      const last = this.kvGet<number>("archive_rent_at");
      if (last === null) {
        this.kvPut("archive_rent_at", nowSec);
      } else {
        const days = Math.max(0, nowSec - last) / 86400;
        const nanos = days > 0 ? rentNanos(PRICES, "chat_archive_mb_day", (this.archive.bytes() / 1_048_576) * days, this.tier()) : 0;
        const unpaid = !!this.kvGet<boolean>("archive_unpaid");
        if (nanos >= ARCHIVE_RENT_BATCH_NANOS || (unpaid && days >= 1)) {
          const paid = nanos > 0 ? await this.spendOwner(0, nanos, undefined, 0, true) : "ok";
          const nowUnpaid = paid !== "ok";
          if (nowUnpaid !== unpaid) this.kvPut("archive_unpaid", nowUnpaid);
          if (!nowUnpaid) this.kvPut("archive_rent_at", nowSec);
        }
      }
    } else if (this.kvGet<number>("archive_rent_at") !== null) {
      this.sql.exec("DELETE FROM kv WHERE k = 'archive_rent_at'");
    }
    if (!this.kvGet<boolean>("archive_unpaid")) {
      for (let i = 0; i < 5; i++) {
        const r = await this.archive.archiveDue({
          now: nowSec, db: this.env.DB, storage: this.ctx.storage,
          archivable: (row) => !!room && this.roomAllows("history_archive", operator, (JSON.parse(row.body ?? "{}") as { deny?: string[] }).deny),
          nextSeg: () => { const n = (this.kvGet<number>("archive_seg") ?? 0) + 1; this.kvPut("archive_seg", n); return n; },
        });
        if (r.dropped.length && room) this.ctx.storage.transactionSync(() => { for (const id of r.dropped) queueSearchDel(this.sql, id); });
        if (!r.more) break;
      }
    }
    await this.archive.purgeDeleted(this.ctx.storage).catch((e) => console.error("chat archive purge", e));
    if (pendingSearch(this.sql)) await this.flushSearch();
  }

  /** Test/ops hook: run the chat housekeeping as if it were `nowSec`. */
  async chatHousekeepingAt(nowSec: number): Promise<void> {
    await this.chatHousekeeping(nowSec);
  }

  /** Test/ops hook: return all leases now. */
  async flushLeases(): Promise<void> {
    await this.returnLeases(true);
  }

  // ---------- connection rent ----------
  // Every open connection owes connection_hour from when it opened (its attachment's `since`) or was
  // last billed (`rent_at`). Billing writes about a dozen rows, so it waits until a topic's connections
  // owe RENT_FLUSH_MICROS together: ten connection-hours, the most an owner with no balance can run up
  // unpaid. What a closing connection owes joins the topic's nano-dollar debt, paid with its next spend.
  private rentOwed(ws: WebSocket, now: number, billedAt = this.kvGet<number>("rent_at") ?? 0): number {
    const since = (ws.deserializeAttachment() as WsAttachment | null)?.since ?? now;
    return Math.max(0, now - Math.max(since, billedAt));
  }
  private readonly rentNanosOf = (ms: number) => rentNanos(PRICES, "connection_hour", ms / 3_600_000, this.tier());

  /** When the open connections will owe enough to bill (Infinity with none open), at least a minute away. */
  private rentDueAt(now: number): number {
    const all = this.ctx.getWebSockets();
    if (!all.length) return Infinity;
    const billedAt = this.kvGet<number>("rent_at") ?? 0;
    const owed = this.rentNanosOf(all.reduce((n, ws) => n + this.rentOwed(ws, now, billedAt), 0));
    const perMs = this.rentNanosOf(all.length * 3_600_000) / 3_600_000;
    return now + Math.max(ALARM_MS, Math.ceil((RENT_FLUSH_MICROS * 1000 - owed) / perMs) + 1);
  }

  /** Bills the open connections if they owe enough (or `all`); returns when to look again. */
  private async billRent(now: number, all = false): Promise<number> {
    const open = this.ctx.getWebSockets();
    if (!open.length) return Infinity;
    const billedAt = this.kvGet<number>("rent_at") ?? 0;
    const owed = open.map((ws) => ({ ms: this.rentOwed(ws, now, billedAt), token: (ws.deserializeAttachment() as WsAttachment | null)?.rentToken }));
    const nanos = this.rentNanosOf(owed.reduce((n, o) => n + o.ms, 0));
    if (nanos >= RENT_FLUSH_MICROS * 1000 || all) {
      this.kvPut("rent_at", now); // before paying: a connection closing meanwhile owes only what comes after
      const paid = await this.spendOwner(0, nanos, undefined, 0, true);
      if (paid !== "ok") this.closeAll(paid === "paused" ? 4403 : 4402, paid === "paused" ? "account paused" : "topic owner's balance is empty");
      else await this.capConnectionRent(owed);
    }
    return this.rentDueAt(now);
  }

  /** A connection closed: what it still owes, unless that is less than recording it costs (a row, 1 µ$). */
  private async settleClosed(ws: WebSocket): Promise<void> {
    const a = ws.deserializeAttachment() as WsAttachment | null;
    if (!a || !this.meta) return;
    const now = Date.now(), ms = this.rentOwed(ws, now), nanos = this.rentNanosOf(ms);
    ws.serializeAttachment({ ...a, since: now });
    if (nanos < 1000) return;
    await this.withMoney(async () => {
      this.nanoDebt += Math.ceil(nanos);
      this.kvPut("nano_debt", this.nanoDebt);
    });
    if (this.nanoDebt >= RENT_FLUSH_MICROS * 1000) await this.spendOwner(0, 0, undefined, 0, true);
    await this.capConnectionRent([{ ms, token: a.rentToken }]);
  }

  /**
   * Connection rent is a recurring charge a token or DBA credential causes (DBA B11 J5): the
   * owner pays it, and it also counts against the opening caller's caps (a credential's approved
   * monthly budget), like reads. Fractions carry per identity; an exhausted cap closes its streams.
   */
  private async capConnectionRent(owed: { ms: number; token?: RentToken | null }[]) {
    const byToken = new Map<string, { token: RentToken; ms: number }>();
    for (const { ms, token } of owed) if (token) { const g = byToken.get(token.id) ?? { token, ms: 0 }; g.ms += ms; byToken.set(token.id, g); }
    for (const { token, ms } of byToken.values()) {
      const key = `rent_nanos:${token.id}`;
      const carry = (this.kvGet<number>(key) ?? 0) + this.rentNanosOf(ms);
      const micros = Math.floor(carry / 1000);
      // Batched like the rent itself: one counter update (≈2.15 µ$) per 30 µ$, which bounds a cap overrun.
      if (micros < RENT_FLUSH_MICROS) { this.kvPut(key, carry); continue; }
      const r = await accountStub(this.env, token.account).trackTokenSpend(token.id, micros, { tokenDaily: token.daily, tokenTotal: token.total }).catch(() => null);
      if (r && !r.ok) { this.kvPut(key, 0); this.closeRentToken(token.id); continue; }
      this.kvPut(key, carry - (r ? micros * 1000 : 0));
    }
  }

  private closeRentToken(tokenId: string) {
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as WsAttachment | null)?.rentToken?.id === tokenId) { try { ws.close(4402, "spend cap reached"); } catch { /* already closed */ } }
    }
  }

  /** Close live connections matching a specific device (e.g. on device pause/revocation). */
  async closeDevice(deviceId: string, code = 4403, reason = "device revoked"): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as WsAttachment | null;
      if (a?.deviceId === deviceId) {
        try { ws.close(code, reason); } catch { /* already closed */ }
      }
    }
  }

  /** Close live connections opened with a revoked API token (PRINCIPLES.md §10.2). */
  async closeToken(tokenId: string, code = 4403, reason = "token revoked"): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as WsAttachment | null;
      if (a?.tokenId === tokenId) {
        try { ws.close(code, reason); } catch { /* already closed */ }
      }
    }
  }

  /** Close live connections authenticated through devicebasedauth.org (on unlink/replace, PRINCIPLES.md §10.2). */
  async closeDbaDevices(code = 4403, reason = "devicebasedauth.org account unlinked"): Promise<void> {
    const isDba = (d?: string | null, t?: string | null) =>
      Boolean(d?.startsWith("dba:") || t?.startsWith("dba:"));
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as WsAttachment | null;
      if (a && isDba(a.deviceId, a.tokenId)) {
        try { ws.close(code, reason); } catch { /* already closed */ }
      }
    }
  }
}

/** Typed RPC surface (Envelope's index signature defeats the generated Rpc types). */
export type TopicRpc = Pick<TopicDO, "configure" | "setTransform" | "destroy" | "setAccountTransports" | "setAccountPaused" | "setTier" | "getMeta" | "subscriberCounts" | "setSubscriptions" | "publish" | "checkAuth" | "poll" | "exportMessages" | "fetch" | "recordDelivery" | "deadLetter" | "chainLeft" | "chainClaim" | "redeliver" | "getTrace" | "ack" | "ackAs" | "isAcked" | "markSent" | "wasSent" | "flushLeases" | "closeDevice" | "closeToken" | "closeDbaDevices" | "setChatAccess" | "chatHistory" | "chatMessage" | "chatExport">;

export function topicStub(env: Env, topic: string): TopicRpc {
  return env.TOPIC.get(env.TOPIC.idFromName(topic)) as unknown as TopicRpc;
}
