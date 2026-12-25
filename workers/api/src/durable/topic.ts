// TopicDO: one per topic. Stores recent messages, holds live connections (WebSocket hibernation
// plus SSE / JSON / raw streams), plans fan-out, and pays for it from credit leases taken from the
// owner's AccountDO (PLAN §5, §7).
//
// The class keeps state, the small shared helpers and one line per RPC or runtime method; each
// method's work is in durable/topic/<section>.ts, a function taking the TopicDO first. Pure helpers
// with no state of their own stay in durable/topic-<section>.ts.
import type { ChatMessage } from "@subetha/sdk/chat";
import { DurableObject } from "cloudflare:workers";
import { JSON_KV_SCHEMA, JsonKv } from "./json-kv.ts";
import type { Envelope, Transport } from "@subetha/sdk/protocol";
import { rentNanos } from "@subetha/pricing";
import { PRICES } from "../price-table.ts";
import { rpcError, type RpcResult } from "../errors.ts";
import type { DestinationPrices } from "../delivery/destinations.ts";
import type { Caller, Env, PublishInput, PublishResult, QueuedSubscription, TopicMeta, TopicPolicy, TransformSummary } from "../types.ts";
import { chatWho } from "../member.ts";
import { CHAT_SCHEMA } from "./topic-chat.ts";
import { RoomArchive } from "./topic-archive.ts";
import { SEARCH_OUTBOX_SCHEMA } from "./topic-search.ts";
import type { ChatAccess, ChatHistoryParams } from "../chat/types.ts";
import { Buckets } from "../chat/limits.ts";
import { ALARM_MS, type DeadLetterInfo, type Lease, type SubscribeParams, idMatch } from "./topic/model.ts";
import * as config from "./topic/config.ts";
import * as deadletters from "./topic/deadletters.ts";
import * as housekeeping from "./topic/housekeeping.ts";
import * as limits from "./topic/limits.ts";
import { changeOwner, type OwnerChange } from "./topic/owner.ts";
import * as publish from "./topic/publish.ts";
import * as rent from "./topic/rent.ts";
import * as reports from "./topic/reports.ts";
import * as subscribe from "./topic/subscribe.ts";
import * as traces from "./topic/traces.ts";

export class TopicDO extends DurableObject<Env> {
  // Operation modules (durable/topic/*.ts) reach the bindings and state through these.
  declare env: Env;
  declare ctx: DurableObjectState<{}>;
  readonly sql: SqlStorage;
  readonly kv: JsonKv;
  meta: TopicMeta | null = null;
  // Kept apart from meta so PUT /v1/topics (configure) never drops it.
  transform: TransformSummary | null = null;
  accountTransports: { allow: Transport[] | null; deny: Transport[] | null } = { allow: null, deny: null };
  accountPaused = false;
  leases: Lease[] = [];
  nanoDebt = 0;
  /** The owner's current run of messages here, and when the last one came (batchesPublish). */
  ownerRun = 0;
  ownerPublishedAt = 0;
  /** The same for reads the owner pays for (spendOwnerCapped). */
  readRun = 0;
  readAt = 0;
  anonWindow = { minute: 0, count: 0 };
  rateBucket: { tokens: number; at: number } | null = null;
  /** Chat abuse limits per member (chat/limits.ts): in memory, like the topic's own rate limit. */
  readonly chatBuckets = new Buckets();
  /** Chat topics: who may read and post, pushed by the workspace (chat/types.ts). */
  chatAccess: ChatAccess | null = null;
  archiveObj: RoomArchive | null = null;
  searchFlushing = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.kv = new JsonKv(this.sql);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, time INTEGER NOT NULL, expires INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS idem (key TEXT PRIMARY KEY, body_hash TEXT NOT NULL, message_id TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS acks (id TEXT PRIMARY KEY, time INTEGER NOT NULL, via TEXT);
      CREATE TABLE IF NOT EXISTS subs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS traces (id TEXT PRIMARY KEY, json TEXT NOT NULL, expires INTEGER NOT NULL);
      ${JSON_KV_SCHEMA}
      CREATE TABLE IF NOT EXISTS sent (ref TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
      ${reports.REPORTS_SCHEMA}
      ${CHAT_SCHEMA}
      ${SEARCH_OUTBOX_SCHEMA}`);
    ctx.blockConcurrencyWhile(async () => {
      this.meta = this.kv.get<TopicMeta>("meta");
      this.transform = this.kv.get<TransformSummary>("transform");
      this.accountTransports = this.kv.get<{ allow: Transport[] | null; deny: Transport[] | null }>("account_transports") ?? { allow: null, deny: null };
      this.accountPaused = this.kv.get<boolean>("account_paused") ?? false;
      this.leases = this.kv.get<Lease[]>("leases") ?? [];
      this.nanoDebt = this.kv.get<number>("nano_debt") ?? 0;
      this.chatAccess = this.kv.get<ChatAccess>("chat_access");
    });
  }

  // ---------- small storage helpers ----------
  /** Adds to a numeric kv counter synchronously (no await between read and write). */
  bump(k: string, delta: number) {
    this.kv.put(k, Math.max(0, (this.kv.get<number>(k) ?? 0) + delta));
  }
  persistMoney() {
    this.kv.put("leases", this.leases);
    this.kv.put("nano_debt", this.nanoDebt);
  }
  async ensureAlarm() {
    // The alarm may be set for a message's expiry, hours away: leases and connections need it sooner.
    const at = await this.ctx.storage.getAlarm(), soon = Date.now() + ALARM_MS;
    if (at === null || at > soon) await this.ctx.storage.setAlarm(soon);
  }

  // ---------- configuration ----------
  async configure(meta: TopicMeta, accountTransports?: { allow: Transport[] | null; deny: Transport[] | null }): Promise<void> { return config.configure(this, meta, accountTransports); }
  async changeOwner(change: OwnerChange): Promise<RpcResult<TopicPolicy | null>> { return changeOwner(this, change); }
  async destroy(owner?: string): Promise<void> { return config.destroy(this, owner); }
  async setAccountTransports(allow: Transport[] | null, deny: Transport[] | null): Promise<void> { return config.setAccountTransports(this, allow, deny); }
  async setAccountPaused(paused: boolean): Promise<void> { return config.setAccountPaused(this, paused); }
  async setTier(tier: string): Promise<void> { return config.setTier(this, tier); }
  async setTransform(transform: TransformSummary | null): Promise<void> { return config.setTransform(this, transform); }
  async setChatAccess(access: ChatAccess): Promise<void> { return config.setChatAccess(this, access); }

  /** The room's history archive (topic-archive.ts). */
  get archive(): RoomArchive {
    if (!this.archiveObj) this.archiveObj = new RoomArchive(this.sql, this.env.FILES, this.meta?.name ?? "");
    return this.archiveObj;
  }
  /** Reads past retention need the archive's rent paid. */
  readonly allowArchive = () => {
    if (this.kv.get<boolean>("archive_unpaid")) throw rpcError("insufficient_balance", "the workspace owner's balance doesn't cover the history archive");
  };

  async chatHistory(caller: Caller, params: ChatHistoryParams): Promise<RpcResult<{ messages: ChatMessage[]; has_more: boolean }>> { return config.chatHistory(this, caller, params); }
  async chatMessage(caller: Caller, id: string): Promise<RpcResult<ChatMessage>> { return config.chatMessage(this, caller, id); }
  async chatExport(caller: Caller, after: number, limit: number): Promise<RpcResult<{ messages: (ChatMessage & { seq: number })[]; next: number | null }>> { return config.chatExport(this, caller, after, limit); }
  async getMeta(): Promise<TopicMeta | null> { return config.getMeta(this); }
  async subscriberCounts(): Promise<{ live: number; queued: number }> { return config.subscriberCounts(this); }
  async setSubscriptions(subs: QueuedSubscription[]): Promise<void> { return config.setSubscriptions(this, subs); }

  destCache: { at: number; prices: DestinationPrices | null } | null = null;

  // ---------- changing hands (topic/owner.ts) ----------
  /** Publishes under way. */
  publishing = 0;
  /** Set while the topic changes hands; publishes wait for it. */
  handingOver: Promise<void> | null = null;

  // ---------- money ----------
  /** Lease bookkeeping spans awaits (input gates stay open during RPC), so it is serialized. */
  moneyLock: Promise<unknown> = Promise.resolve();

  // ---------- permissions ----------
  canPublish(c: Caller, m: TopicMeta = this.meta!): boolean {
    return c.accountId === m.owner || !!m.policy.public_publish || idMatch(m.policy.allowed_publishers, c);
  }

  canRead(c: Caller): boolean {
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
  async publish(input: PublishInput): Promise<RpcResult<PublishResult>> { return publish.publish(this, input); }

  // ---------- a forwarded message's cost cap (ROUTING_PLAN.md [R14]) ----------
  async chainLeft(id: string, topic: string): Promise<number> { return limits.chainLeft(this, id, topic); }
  async chainClaim(id: string, topic: string, micros: number, force: boolean): Promise<boolean> { return limits.chainClaim(this, id, topic, micros, force); }

  // ---------- traces & acks ----------
  async recordDelivery(id: string, event: Record<string, unknown>): Promise<void> { return traces.recordDelivery(this, id, event); }
  async getTrace(id: string, caller: Caller, admin = true): Promise<RpcResult<Record<string, unknown> | null>> { return traces.getTrace(this, id, caller, admin); }
  async ackAs(id: string, via: string, caller: Caller): Promise<RpcResult<boolean>> { return traces.ackAs(this, id, via, caller); }
  async ack(id: string, via: string): Promise<boolean> { return traces.ack(this, id, via); }
  async markSent(ref: string): Promise<void> { return traces.markSent(this, ref); }
  async wasSent(ref: string): Promise<boolean> { return traces.wasSent(this, ref); }

  // ---------- dead letters (ROUTING_PLAN.md §3) ----------
  async deadLetter(d: DeadLetterInfo): Promise<void> { return deadletters.deadLetter(this, d); }
  async redeliver(id: string, subId: string, caller: Caller): Promise<RpcResult<{ queued: true; transport: Transport; cost_micros: number }>> { return deadletters.redeliver(this, id, subId, caller); }
  async isAcked(id: string): Promise<boolean> { return deadletters.isAcked(this, id); }

  // ---------- subscribe ----------
  async checkAuth(caller: Caller): Promise<RpcResult<true>> { return subscribe.checkAuth(this, caller); }
  async exportMessages(ownerAccountId: string, limit = 500): Promise<Envelope[]> { return subscribe.exportMessages(this, ownerAccountId, limit); }
  async poll(params: SubscribeParams): Promise<RpcResult<Envelope[]>> { return subscribe.poll(this, params); }
  override async fetch(req: Request): Promise<Response> { return subscribe.fetch(this, req); }
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) { return subscribe.webSocketMessage(this, ws, message); }
  override async webSocketClose(ws: WebSocket, code: number) { return subscribe.webSocketClose(this, ws, code); }
  override async webSocketError(ws: WebSocket) { return subscribe.webSocketError(this, ws); }

  // ---------- problem reports (REPORTS_PLAN.md) ----------
  async sendReport(input: reports.ReportInput): Promise<RpcResult<{ id: string; expires: number }>> { return reports.sendReport(this, input); }
  async listReports(caller: Caller, before: number | null, limit: number): Promise<RpcResult<{ reports: reports.ReportRow[]; next: number | null }>> { return reports.listReports(this, caller, before, limit); }
  async getReport(caller: Caller, id: string): Promise<RpcResult<reports.ReportRow>> { return reports.getReport(this, caller, id); }
  async markReport(caller: Caller, id: string, handled: boolean): Promise<RpcResult<{ id: string; handled: boolean }>> { return reports.markReport(this, caller, id, handled); }
  async deleteReport(caller: Caller, id: string): Promise<RpcResult<{ deleted: true }>> { return reports.deleteReport(this, caller, id); }
  async exportReports(ownerAccountId: string, limit: number): Promise<reports.ReportRow[]> { return reports.exportReports(this, ownerAccountId, limit); }

  // ---------- housekeeping ----------
  override async alarm() { return housekeeping.alarm(this); }

  // ---------- chat archive and search (spec/chat.md §10) ----------
  async chatHousekeepingAt(nowSec: number): Promise<void> { return housekeeping.chatHousekeepingAt(this, nowSec); }
  async flushLeases(): Promise<void> { return housekeeping.flushLeases(this); }

  // ---------- connection rent ----------
  readonly rentNanosOf = (ms: number) => rentNanos(PRICES, "connection_hour", ms / 3_600_000, config.tier(this));

  async closeDevice(deviceId: string, code = 4403, reason = "device revoked"): Promise<void> { return rent.closeDevice(this, deviceId, code, reason); }
  async closeToken(tokenId: string, code = 4403, reason = "token revoked"): Promise<void> { return rent.closeToken(this, tokenId, code, reason); }
  async closeSignin(signin: string): Promise<void> { return rent.closeSignin(this, signin); }
  async closeDbaDevices(code = 4403, reason = "devicebasedauth.org account unlinked"): Promise<void> { return rent.closeDbaDevices(this, code, reason); }
}

export { topicStub, type TopicRpc } from "./topic/stub.ts";
export type { SubscribeParams } from "./topic/model.ts";
