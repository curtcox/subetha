// TopicDO operations: configuration from the owner and the workspace, the subscriptions it
// fans out to, and chat history reads.
import type { ChatMessage } from "@subetha/sdk/chat";
import type { Transport } from "@subetha/sdk/protocol";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "../../price-table.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { DEST_PRICES_KEY, type DestinationPrices } from "../../delivery/destinations.ts";
import type { Caller, QueuedSubscription, TopicMeta, TransformSummary } from "../../types.ts";
import { CHAT_TABLES, DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from "../topic-chat.ts";
import { exportPage, RoomArchive, roomHistory, roomMessage } from "../topic-archive.ts";
import { SEARCH_TABLES } from "../topic-search.ts";
import { searchStub } from "../search.ts";
import type { ChatAccess, ChatHistoryParams } from "../../chat/types.ts";
import type { TopicDO } from "../topic.ts";
import type { WsAttachment } from "./model.ts";
import * as money from "./money.ts";
import * as rent from "./rent.ts";
import { REPORT_TABLES } from "./reports.ts";
import * as subscribe from "./subscribe.ts";

export async function configure(tdo: TopicDO, meta: TopicMeta, accountTransports?: { allow: Transport[] | null; deny: Transport[] | null }): Promise<void> {
  // Someone read the topic, it changed hands, and now they write it back.
  if (tdo.meta && tdo.meta.owner !== meta.owner) throw rpcError("conflict", `${meta.name} belongs to another account`);
  if (tdo.meta?.policy.rate_per_min !== meta.policy.rate_per_min || tdo.meta?.policy.burst !== meta.policy.burst) {
    tdo.rateBucket = null;
  }
  tdo.meta = meta;
  tdo.kv.put("meta", meta);
  if (accountTransports) {
    tdo.accountTransports = accountTransports;
    tdo.kv.put("account_transports", accountTransports);
  }
  if (meta.policy.paused) subscribe.closeAll(tdo, 4403, "topic paused");
}

/** Tears down a deleted topic (of `owner`, when given): closes live connections, returns credit leases, wipes state. */
export async function destroy(tdo: TopicDO, owner?: string): Promise<void> {
  if (owner !== undefined && tdo.meta && tdo.meta.owner !== owner) throw rpcError("conflict", `${tdo.meta.name} belongs to another account`);
  await rent.billRent(tdo, Date.now(), true);
  subscribe.closeAll(tdo, 4404, "topic deleted");
  await money.returnLeases(tdo, true);
  tdo.meta = null;
  tdo.transform = null;
  tdo.rateBucket = null;
  tdo.nanoDebt = 0;
  const room = tdo.chatAccess && (tdo.chatAccess.kind === "channel" || tdo.chatAccess.kind === "dm") ? tdo.chatAccess : null;
  tdo.chatAccess = null;
  if (tdo.archiveObj) await tdo.archiveObj.destroy().catch((e) => console.error("chat archive destroy", e));
  else if (tdo.sql.exec("SELECT 1 FROM chat_archive_segments LIMIT 1").toArray().length && tdo.env.FILES) await new RoomArchive(tdo.sql, tdo.env.FILES, "").destroy().catch(() => {});
  tdo.archiveObj = null;
  if (room) await searchStub(tdo.env, room.workspace).dropRoom(room.room).catch((e) => console.error("chat search drop", e));
  tdo.ctx.storage.transactionSync(() => {
    for (const tbl of ["messages", "idem", "acks", "subs", "traces", "kv", "sent", "seen", ...REPORT_TABLES, ...CHAT_TABLES, ...SEARCH_TABLES]) {
      tdo.sql.exec(`DELETE FROM ${tbl}`);
    }
  });
  await tdo.ctx.storage.deleteAlarm();
}

export async function setAccountTransports(tdo: TopicDO, allow: Transport[] | null, deny: Transport[] | null): Promise<void> {
  tdo.accountTransports = { allow, deny };
  tdo.kv.put("account_transports", tdo.accountTransports);
}

export async function setAccountPaused(tdo: TopicDO, paused: boolean): Promise<void> {
  tdo.accountPaused = paused;
  tdo.kv.put("account_paused", paused);
  if (paused) {
    subscribe.closeAll(tdo, 4403, "account paused");
    await money.returnLeases(tdo, true);
  }
}

export async function setTier(tdo: TopicDO, tier: string): Promise<void> {
  if (!tdo.meta) return;
  tdo.meta = { ...tdo.meta, tier };
  tdo.kv.put("meta", tdo.meta);
}

/** Turn the topic's model transform on (an approved one, transforms.ts) or off (null). */
export async function setTransform(tdo: TopicDO, transform: TransformSummary | null): Promise<void> {
  tdo.transform = transform;
  if (transform) tdo.kv.put("transform", transform);
  else tdo.sql.exec("DELETE FROM kv WHERE k = 'transform'");
}

/**
 * Chat topics: the workspace's access snapshot (who may read and post, and their `from`).
 * Live connections of accounts that lost access are closed.
 */
export async function setChatAccess(tdo: TopicDO, access: ChatAccess): Promise<void> {
  tdo.chatAccess = access;
  tdo.kv.put("chat_access", access);
  const allowed = (a: string | null | undefined) => !!a && ((access.kind !== "member" && a === tdo.meta?.owner) || !!access.members[a]);
  for (const ws of tdo.ctx.getWebSockets()) {
    const a = ws.deserializeAttachment() as WsAttachment | null;
    if (a && !allowed(a.account)) { try { ws.close(4403, "no longer a member"); } catch { /* closed */ } }
  }
}

/**
 * A page of chat history (topic-chat.ts, and the archive beyond retention), read like a poll:
 * paid by the owner (D2), plus an archive page when it reaches into the archive.
 */
export async function chatHistory(tdo: TopicDO, caller: Caller, params: ChatHistoryParams): Promise<RpcResult<{ messages: ChatMessage[]; has_more: boolean }>> {
  return asResult(async () => {
    checkChat(tdo, caller);
    const reads = { n: 0 };
    let touched = false;
    const limit = Math.max(1, Math.min(params.limit ?? DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT));
    const page = await roomHistory(tdo.sql, tdo.archive, tdo.meta!.name, { ...params, limit }, reads, () => { tdo.allowArchive(); touched = true; });
    await chargeRead(tdo, caller, page.messages.length, touched ? 1 : 0);
    return page;
  });
}

/** One chat message's current view (hot or archived), or not_found. */
export async function chatMessage(tdo: TopicDO, caller: Caller, id: string): Promise<RpcResult<ChatMessage>> {
  return asResult(async () => {
    checkChat(tdo, caller);
    let touched = false;
    const m = await roomMessage(tdo.sql, tdo.archive, tdo.meta!.name, id, { n: 0 }, () => { tdo.allowArchive(); touched = true; });
    if (!m) throw rpcError("not_found", "no such message in this channel (unknown, deleted past retention, or expired)");
    await chargeRead(tdo, caller, 1, touched ? 1 : 0);
    return m;
  });
}

/** Up to `limit` (1000) posts, replies and system messages after `after` (a seq), oldest first: export. */
export async function chatExport(tdo: TopicDO, caller: Caller, after: number, limit: number): Promise<RpcResult<{ messages: (ChatMessage & { seq: number })[]; next: number | null }>> {
  return asResult(async () => {
    checkChat(tdo, caller);
    const reads = { n: 0 };
    let touched = false;
    const page = await exportPage(tdo.sql, tdo.archive, tdo.meta!.name, after, Math.max(1, Math.min(limit, 1000)), reads, () => { tdo.allowArchive(); touched = true; });
    // An export page is up to ten history pages.
    await chargeRead(tdo, caller, page.messages.length, touched ? Math.max(1, reads.n) : 0);
    return page;
  });
}

function checkChat(tdo: TopicDO, caller: Caller) {
  if (!tdo.meta?.policy.chat) throw rpcError("not_found", "not a chat topic");
  subscribe.checkRead(tdo, caller, "poll");
}

async function chargeRead(tdo: TopicDO, caller: Caller, messages: number, archivePages = 0) {
  const cost = actionPriceMicros(PRICES, "api_request", tier(tdo)) + messages * actionPriceMicros(PRICES, "deliver_live", tier(tdo))
    + archivePages * actionPriceMicros(PRICES, "chat_history_page", tier(tdo));
  const tracked = await money.capTokenRead(tdo, caller, cost);
  const paid = await money.spendOwnerCapped(tdo, cost);
  if (paid !== "ok") {
    if (tracked) await money.refundTokenRead(tdo, caller, cost);
    throw money.spendFailureError(tdo, paid, false, cost);
  }
}

export async function getMeta(tdo: TopicDO): Promise<TopicMeta | null> {
  return tdo.meta;
}

/** Aggregate subscriber counts for the topic owner (never reveals identities; PLAN §11). */
export async function subscriberCounts(tdo: TopicDO): Promise<{ live: number; queued: number }> {
  return { live: tdo.ctx.getWebSockets().length, queued: queuedSubs(tdo).length };
}

export async function setSubscriptions(tdo: TopicDO, subs: QueuedSubscription[]): Promise<void> {
  tdo.ctx.storage.transactionSync(() => {
    tdo.sql.exec("DELETE FROM subs");
    for (const s of subs) tdo.sql.exec("INSERT INTO subs (id, json) VALUES (?, ?)", s.id, JSON.stringify(s));
  });
}

export function queuedSubs(tdo: TopicDO): QueuedSubscription[] {
  return tdo.sql.exec<{ json: string }>("SELECT json FROM subs").toArray().map((r) => JSON.parse(r.json));
}

/** Live per-country SMS/voice prices, re-read from KV at most every five minutes. */
export async function destPrices(tdo: TopicDO): Promise<DestinationPrices | null> {
  if (!queuedSubs(tdo).some((s) => s.country)) return null;
  const now = Date.now();
  if (!tdo.destCache || now - tdo.destCache.at > 300_000) {
    tdo.destCache = { at: now, prices: await tdo.env.CACHE.get<DestinationPrices>(DEST_PRICES_KEY, "json") };
  }
  return tdo.destCache.prices;
}

export function tier(tdo: TopicDO): string {
  return (tdo.meta as TopicMeta & { tier?: string })?.tier ?? "standard";
}
