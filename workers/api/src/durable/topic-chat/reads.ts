// Chat's own operations on its topics: the workspace's access snapshot, and history reads.
import type { ChatMessage } from "@subetha/sdk/chat";
import { actionPriceMicros } from "@subetha/pricing";
import type { ChatAccess, ChatHistoryParams } from "../../chat/types.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { PRICES } from "../../price-table.ts";
import type { Caller } from "../../types.ts";
import { exportPage, roomHistory, roomMessage } from "../topic-archive.ts";
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT } from "../topic-chat.ts";
import { tier } from "../topic/config.ts";
import type { WsAttachment } from "../topic/model.ts";
import * as money from "../topic/money.ts";
import * as subscribe from "../topic/subscribe.ts";
import type { ChatTopicDO } from "./topic.ts";

/**
 * Chat topics: the workspace's access snapshot (who may read and post, and their `from`).
 * Live connections of accounts that lost access are closed.
 */
export async function setChatAccess(tdo: ChatTopicDO, access: ChatAccess): Promise<void> {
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
export async function chatHistory(tdo: ChatTopicDO, caller: Caller, params: ChatHistoryParams): Promise<RpcResult<{ messages: ChatMessage[]; has_more: boolean }>> {
  return asResult(async () => {
    checkChat(tdo, caller);
    const reads = { n: 0 };
    let touched = false;
    const limit = Math.max(1, Math.min(params.limit ?? DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT));
    const page = await roomHistory(tdo.sql, tdo.archive, tdo.meta!.name, { ...params, limit }, reads, () => { tdo.allowArchive(); touched = true; });
    await payRead(tdo, caller, page.messages.length, touched ? 1 : 0);
    return page;
  });
}

/** One chat message's current view (hot or archived), or not_found. */
export async function chatMessage(tdo: ChatTopicDO, caller: Caller, id: string): Promise<RpcResult<ChatMessage>> {
  return asResult(async () => {
    checkChat(tdo, caller);
    let touched = false;
    const m = await roomMessage(tdo.sql, tdo.archive, tdo.meta!.name, id, { n: 0 }, () => { tdo.allowArchive(); touched = true; });
    if (!m) throw rpcError("not_found", "no such message in this channel (unknown, deleted past retention, or expired)");
    await payRead(tdo, caller, 1, touched ? 1 : 0);
    return m;
  });
}

/** Up to `limit` (1000) posts, replies and system messages after `after` (a seq), oldest first: export. */
export async function chatExport(tdo: ChatTopicDO, caller: Caller, after: number, limit: number): Promise<RpcResult<{ messages: (ChatMessage & { seq: number })[]; next: number | null }>> {
  return asResult(async () => {
    checkChat(tdo, caller);
    const reads = { n: 0 };
    let touched = false;
    const page = await exportPage(tdo.sql, tdo.archive, tdo.meta!.name, after, Math.max(1, Math.min(limit, 1000)), reads, () => { tdo.allowArchive(); touched = true; });
    // An export page is up to ten history pages.
    await payRead(tdo, caller, page.messages.length, touched ? Math.max(1, reads.n) : 0);
    return page;
  });
}

function checkChat(tdo: ChatTopicDO, caller: Caller) {
  if (!tdo.meta?.policy.chat) throw rpcError("not_found", "not a chat topic");
  subscribe.checkRead(tdo, caller, "poll");
}

async function payRead(tdo: ChatTopicDO, caller: Caller, messages: number, archivePages = 0) {
  await money.payRead(tdo, caller, actionPriceMicros(PRICES, "api_request", tier(tdo)) + messages * actionPriceMicros(PRICES, "deliver_live", tier(tdo))
    + archivePages * actionPriceMicros(PRICES, "chat_history_page", tier(tdo)));
}
