// TopicDO operations for subscribers: backlog, polls, streams and WebSockets.
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "../../price-table.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { transportAllowed } from "../../routing.ts";
import type { Caller, SubscriptionFilter } from "../../types.ts";
import { accountTier } from "../../accounts.ts";
import { accountStub } from "../account.ts";
import { ledgerRef } from "../../ledger-refs.ts";
import type { TopicDO } from "../topic.ts";
import { MAX_BACKLOG, type WsAttachment, rentTokenOf, type SubscribeParams, matchesFilter } from "./model.ts";
import * as config from "./config.ts";
import * as money from "./money.ts";
import * as rent from "./rent.ts";
import * as traces from "./traces.ts";

export function liveSubscribers(tdo: TopicDO, m: Envelope): { id: string; transport: "ws" | "sse" }[] {
  const out: { id: string; transport: "ws" | "sse" }[] = [];
  for (const ws of tdo.ctx.getWebSockets()) {
    const a = ws.deserializeAttachment() as WsAttachment | null;
    if (a && matchesFilter(m, a.filter)) out.push({ id: a.id, transport: a.sse ? "sse" : "ws" });
  }
  return out;
}

function backlogSince(tdo: TopicDO, since: string | null, filter: SubscriptionFilter): Envelope[] {
  if (!since) return [];
  const now = Math.floor(Date.now() / 1000);
  let rows: { json: string }[];
  if (since === "all") {
    rows = tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE expires >= ? ORDER BY seq LIMIT ?", now, MAX_BACKLOG).toArray();
  } else if (/^\d+$/.test(since)) {
    rows = tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE time >= ? AND expires >= ? ORDER BY seq LIMIT ?", Number(since), now, MAX_BACKLOG).toArray();
  } else if (/^\d+[smhd]$/.test(since)) {
    const mult = { s: 1, m: 60, h: 3600, d: 86400 }[since.slice(-1) as "s" | "m" | "h" | "d"];
    const from = now - Number(since.slice(0, -1)) * mult;
    rows = tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE time >= ? AND expires >= ? ORDER BY seq LIMIT ?", from, now, MAX_BACKLOG).toArray();
  } else {
    const seq = tdo.sql.exec<{ seq: number }>("SELECT seq FROM messages WHERE id = ?", since.toUpperCase()).toArray()[0]?.seq;
    rows = seq === undefined
      ? tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE expires >= ? ORDER BY seq LIMIT ?", now, MAX_BACKLOG).toArray()
      : tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE seq > ? AND expires >= ? ORDER BY seq LIMIT ?", seq, now, MAX_BACKLOG).toArray();
  }
  return rows.map((r) => JSON.parse(r.json) as Envelope).filter((m) => matchesFilter(m, filter));
}

export function checkRead(tdo: TopicDO, caller: Caller, transport?: "ws" | "sse" | "poll" | "mcp") {
  if (!tdo.meta) throw rpcError("not_found", "no such topic");
  if (tdo.accountPaused) throw rpcError("topic_paused", "account is paused");
  if (tdo.meta.policy.paused) throw rpcError("topic_paused");
  if (!tdo.canRead(caller)) throw rpcError("forbidden", "not allowed to read this topic");
  if (transport && !transportAllowed(
    transport,
    [caller.transports, tdo.accountTransports.allow, tdo.meta.policy.allow_transports],
    [caller.denyTransports, tdo.accountTransports.deny, tdo.meta.policy.deny_transports],
  )) {
    throw rpcError("transport_denied", `transport ${transport} denied by policy`);
  }
}

/** Verifies that `caller` is permitted to read this topic (for ntfy `GET /{topics}/auth`). */
export async function checkAuth(tdo: TopicDO, caller: Caller): Promise<RpcResult<true>> {
  return asResult(async () => {
    checkRead(tdo, caller);
    return true as const;
  });
}

/**
 * Free owner-only export of unexpired retained messages (GET /v1/export; PRINCIPLES.md §3.1.1). Nothing
 * from a topic the owner pays for but can't read, such as the inbox of another member of a workspace.
 */
export async function exportMessages(tdo: TopicDO, ownerAccountId: string, limit = 500): Promise<Envelope[]> {
  const owner: Caller = { accountId: ownerAccountId, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
  if (tdo.meta?.owner !== ownerAccountId || !tdo.canRead(owner)) return [];
  const cap = Math.min(Math.max(Math.floor(limit) || 500, 1), 2000);
  return tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE expires >= ? ORDER BY id ASC LIMIT ?", Math.floor(Date.now() / 1000), cap)
    .toArray()
    .map((r) => JSON.parse(r.json) as Envelope);
}

/** Poll: cached messages since `since`. Charged to the topic owner (D2). */
export async function poll(tdo: TopicDO, params: SubscribeParams): Promise<RpcResult<Envelope[]>> {
  return asResult(() => pollInner(tdo, params));
}

async function pollInner(tdo: TopicDO, params: SubscribeParams): Promise<Envelope[]> {
  const transport = params.transport ?? "poll";
  checkRead(tdo, params.caller, transport);
  const msgs = params.id
    ? tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE id = ? AND expires >= ?", params.id.toUpperCase(), Math.floor(Date.now() / 1000)).toArray().map((r) => JSON.parse(r.json) as Envelope)
    : backlogSince(tdo, params.since ?? "all", params.filter).slice(params.newest ? -params.newest : 0);
  if (params.payer) {
    await chargeReader(tdo, params.payer, msgs.length);
    return msgs;
  }
  const deliverySku = transport === "mcp" ? "deliver_mcp" : "deliver_live";
  const cost = actionPriceMicros(PRICES, "api_request", config.tier(tdo)) + msgs.length * actionPriceMicros(PRICES, deliverySku, config.tier(tdo));
  await money.payRead(tdo, params.caller, cost);
  return msgs;
}

/** Charges `account`, not the topic's owner, for polling `messages` messages, under its own tier and caps. */
async function chargeReader(tdo: TopicDO, account: string, messages: number) {
  const tier = await accountTier(tdo.env, account);
  const cost = actionPriceMicros(PRICES, "api_request", tier) + messages * actionPriceMicros(PRICES, "deliver_live", tier);
  const r = await accountStub(tdo.env, account).charge(cost, ledgerRef("chat_feed", ulid()), null, { tokenDaily: null, tokenTotal: null });
  if (r.ok) return;
  if (r.code === "insufficient_balance") throw rpcError("insufficient_balance", "your balance is too low to read this feed", { payer: "reader", shortfall_usd_micros: r.shortfall, required_microdollars: cost });
  if (r.cap === "account_paused") throw rpcError("topic_paused", "account is paused");
  throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap });
}

export async function fetch(tdo: TopicDO, req: Request): Promise<Response> {
  const params = JSON.parse(req.headers.get("x-subetha-subscribe") ?? "null") as SubscribeParams | null;
  if (!params) return new Response("bad internal request", { status: 400 });
  const transport = params.transport ?? (params.format === "ws" ? "ws" : "sse");
  try {
    checkRead(tdo, params.caller, transport);
  } catch (e) {
    return new Response((e as Error).message, { status: 403 });
  }
  const backlog = backlogSince(tdo, params.since, params.filter);
  const deliverySku = transport === "mcp" ? "deliver_mcp" : "deliver_live";
  const cost = actionPriceMicros(PRICES, "api_request", config.tier(tdo)) + backlog.length * actionPriceMicros(PRICES, deliverySku, config.tier(tdo));
  let tracked = false;
  try {
    tracked = await money.capTokenRead(tdo, params.caller, cost);
  } catch (e) {
    return new Response((e as Error).message, { status: 403 });
  }
  const paid = await money.spendOwnerCapped(tdo, cost);
  if (paid !== "ok") {
    if (tracked) await money.refundTokenRead(tdo, params.caller, cost);
    const err = money.spendFailureError(paid, false, cost);
    return new Response(err.message, { status: paid === "broke" ? 402 : 403 });
  }
  const id = `c_${ulid()}`;
  const openEvt = { id: ulid(), time: Math.floor(Date.now() / 1000), event: "open", topic: tdo.meta!.name };
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  tdo.ctx.acceptWebSocket(server);
  server.serializeAttachment({ id, since: Date.now(), ...(params.format === "ws" ? {} : { sse: true }), filter: params.filter, tokenId: params.caller.tokenId, deviceId: params.caller.deviceId, ...(params.caller.signin ? { signin: params.caller.signin } : {}), account: tdo.identity(params.caller), rentToken: rentTokenOf(params.caller) } satisfies WsAttachment);
  const due = rent.rentDueAt(tdo, Date.now());
  const at = await tdo.ctx.storage.getAlarm();
  // Moving the alarm costs a row, so it moves only when the topic would otherwise bill much too late.
  if (at === null || at - Date.now() > 2 * (due - Date.now())) await tdo.ctx.storage.setAlarm(due);
  server.send(JSON.stringify(openEvt));
  for (const m of backlog) server.send(JSON.stringify(m));
  return new Response(null, { status: 101, webSocket: client });
}

export function broadcast(tdo: TopicDO, m: Envelope, allowedIds: Set<string>) {
  const data = JSON.stringify(m);
  for (const ws of tdo.ctx.getWebSockets()) {
    const a = ws.deserializeAttachment() as WsAttachment | null;
    if (a && allowedIds.has(a.id) && matchesFilter(m, a.filter)) {
      try { ws.send(data); } catch { /* closed */ }
    }
  }
}

export function closeAll(tdo: TopicDO, code: number, reason: string) {
  for (const ws of tdo.ctx.getWebSockets()) {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }
}

export async function webSocketMessage(tdo: TopicDO, ws: WebSocket, message: string | ArrayBuffer) {
  if (typeof message !== "string") return;
  try {
    const m = JSON.parse(message) as { event?: string; id?: string };
    if (m.event === "ack" && typeof m.id === "string") await traces.ack(tdo, m.id, "ws");
    else if (m.event === "ping") ws.send(JSON.stringify({ event: "pong", time: Math.floor(Date.now() / 1000) }));
  } catch {
    /* ignore malformed frames */
  }
}

export async function webSocketClose(tdo: TopicDO, ws: WebSocket, code: number) {
  try { ws.close(code, "closing"); } catch { /* ignore */ }
  await rent.settleClosed(tdo, ws);
}

export async function webSocketError(tdo: TopicDO, ws: WebSocket) {
  await rent.settleClosed(tdo, ws);
}
