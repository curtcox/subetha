// WorkspaceDO operations for feeds and webhooks (spec/chat.md §9, CHAT_PLAN.md §8), outgoing
// deliveries included.
import { parseSearchQuery, searchIsEmpty, searchPlacesIn, type ChatFeed, type ChatWebhook, type ChatMember } from "@subetha/sdk/chat";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "../../price-table.ts";
import { ULID_RE, ulid, type Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { accountTier } from "../../accounts.ts";
import { randomBase32, sha256Hex } from "../../crypto.ts";
import { topicStub } from "../topic.ts";
import { accountStub } from "../account.ts";
import { memberAccount } from "../../auth.ts";
import { signWebhook } from "../../delivery/webhook.ts";
import { FEED_SCOPES, MAX_FEED_QUERY, MAX_FEEDS_PER_MEMBER, MAX_WEBHOOKS, HOOK_DISABLE_AFTER, HOOK_RETRIES_S, checkIncomingName, checkOutgoing, feedTitle, outgoingAnswer, outgoingBody, triggerOf, type FeedRow, type FeedScope, type OutgoingMessage, type ResolvedFeed, type ResolvedIncoming, type WebhookRow } from "../workspace-integrations.ts";
import type { ChatActivity } from "../../chat/types.ts";
import type { Caller } from "../../types.ts";
import { messageUrl } from "../workspace-attention.ts";
import { layersOf, verdict } from "../../chat/policy.ts";
import { ledgerRef } from "../../ledger-refs.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { ADMIN, type RoomRow } from "./model.ts";
import * as attention from "./attention.ts";
import * as policy from "./policy.ts";
import * as reminders from "./reminders.ts";

class HookRefused extends Error {}

function feedView(wdo: WorkspaceDO, f: FeedRow): ChatFeed {
  const r = f.room ? wdo.room(f.room) : null;
  return {
    id: f.id, scope: f.scope, ...(r?.kind === "channel" ? { channel: r.name! } : f.room?.startsWith("d_") ? { dm: f.room.slice(2) } : {}), ...(f.thread ? { thread: f.thread } : {}), ...(f.query ? { query: f.query } : {}),
    title: f.title, created_by: wdo.member(f.account)?.handle ?? null, created_at: f.created_at, last_read_at: f.last_read_at, revoked: !!f.revoked,
  };
}

/** A room named by a request: `channel` (a name) or `dm` (an id). */
function namedRoom(wdo: WorkspaceDO, me: ChatMember, o: { channel?: unknown; dm?: unknown }): RoomRow {
  if (typeof o.channel === "string" && o.channel) return wdo.visibleChannel(me, o.channel.replace(/^#/, ""));
  if (typeof o.dm === "string" && /^[a-z2-7]{26}$/.test(o.dm)) return attention.readableRoom(wdo, me, `d_${o.dm}`);
  throw rpcError("bad_request", "name a channel (or a dm)");
}

/** Makes a feed token for a room, a thread or the caller's inbox. The token is returned only now. */
export async function createFeed(wdo: WorkspaceDO, actor: string, o: Record<string, unknown>): Promise<RpcResult<ChatFeed & { token: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const scope = (o.scope ?? (o.thread ? "thread" : o.channel || o.dm ? "room" : undefined)) as FeedScope | undefined;
    if (!scope || !FEED_SCOPES.includes(scope)) throw rpcError("bad_request", "scope must be room, thread, inbox or search");
    let r: RoomRow | null = null, thread: string | null = null, query: string | null = null;
    if (scope === "search") {
      if (typeof o.query !== "string" || !o.query.trim() || o.query.length > MAX_FEED_QUERY) throw rpcError("bad_request", `query must be a search of 1-${MAX_FEED_QUERY} characters`);
      const q = parseSearchQuery(o.query);
      if (q.errors.length) throw rpcError("bad_request", `can't search for that: ${q.errors.join("; ")}`);
      if (searchIsEmpty(q)) throw rpcError("bad_request", "query must search for something");
      if (!searchPlacesIn(q, wdo.info().workspace)) throw rpcError("bad_request", `a search feed is in @${wdo.info().workspace}; in:@ names another workspace`);
      query = o.query.trim();
      await policy.need(wdo, "feeds", actor, null);
    } else if (scope !== "inbox") {
      r = namedRoom(wdo, me, o);
      if (r.encrypted) throw rpcError("encryption_required", "feeds are off in end-to-end encrypted rooms: the relay can't read them");
      await policy.need(wdo, "feeds", actor, r.kind === "channel" ? r.room : null);
      if (scope === "thread") {
        if (typeof o.thread !== "string" || !ULID_RE.test(o.thread)) throw rpcError("bad_request", "thread must be the id of its first message");
        thread = o.thread.toUpperCase();
      }
    } else await policy.need(wdo, "feeds", actor, null);
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM feeds WHERE account = ? AND revoked = 0", actor).one().n >= MAX_FEEDS_PER_MEMBER) throw rpcError("conflict", `at most ${MAX_FEEDS_PER_MEMBER} feeds each: revoke one first`);
    const ws = wdo.info().workspace;
    const fallback = scope === "inbox" ? `@${me.handle}'s notifications in @${ws}` : scope === "search" ? `"${[...query!].length > 60 ? [...query!].slice(0, 59).join("") + "…" : query}" in @${ws}` : r!.kind === "channel" ? `#${r!.name}${thread ? " thread" : ""} in @${ws}` : `Direct message in @${ws}`;
    const title = feedTitle(o.title, fallback);
    const token = `sfeed_${randomBase32(20)}`;
    const id = ulid();
    wdo.sql.exec("INSERT INTO feeds (id, hash, account, scope, room, thread, query, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, await sha256Hex(token), actor, scope, r?.room ?? null, thread, query, title, Math.floor(Date.now() / 1000));
    return { ...feedView(wdo, wdo.sql.exec<FeedRow>("SELECT * FROM feeds WHERE id = ?", id).one()), token };
  });
}

/** The caller's feeds (admins: everyone's with `all`). */
export async function listFeeds(wdo: WorkspaceDO, actor: string, all = false): Promise<RpcResult<ChatFeed[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    if (all && !ADMIN.has(me.role)) throw rpcError("forbidden", "workspace admins only");
    const rows = all ? wdo.sql.exec<FeedRow>("SELECT * FROM feeds ORDER BY created_at DESC").toArray() : wdo.sql.exec<FeedRow>("SELECT * FROM feeds WHERE account = ? ORDER BY created_at DESC", actor).toArray();
    return rows.map((f) => feedView(wdo, f));
  });
}

export async function revokeFeed(wdo: WorkspaceDO, actor: string, id: string): Promise<RpcResult<ChatFeed>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const f = wdo.sql.exec<FeedRow>("SELECT * FROM feeds WHERE id = ?", id).toArray()[0];
    if (!f || (f.account !== actor && !ADMIN.has(me.role))) throw rpcError("not_found", "no such feed");
    wdo.sql.exec("UPDATE feeds SET revoked = 1 WHERE id = ?", id);
    return feedView(wdo, { ...f, revoked: 1 });
  });
}

/**
 * Serving a feed (internal): its token's hash → what to read, as whom. Refused once revoked, or
 * when its member can no longer read the room or the feeds mechanism no longer applies to them.
 */
export async function resolveFeed(wdo: WorkspaceDO, hash: string): Promise<RpcResult<ResolvedFeed>> {
  return asResult(async () => {
    const f = wdo.sql.exec<FeedRow>("SELECT * FROM feeds WHERE hash = ? AND revoked = 0", hash).toArray()[0];
    const me = f ? wdo.member(f.account) : null;
    if (!f || !me) throw rpcError("not_found", "no such feed (revoked, or its member left)");
    const ws = wdo.info().workspace;
    let out: ResolvedFeed;
    if (f.scope === "search") {
      await policy.need(wdo, "feeds", me.account, null);
      out = { id: f.id, scope: f.scope, title: f.title, workspace: ws, account: me.account, topic: "", query: f.query!, description: `Messages matching "${f.query}" in @${ws}` };
    } else if (f.scope === "inbox") {
      await policy.need(wdo, "feeds", me.account, null);
      out = { id: f.id, scope: f.scope, title: f.title, workspace: ws, account: me.account, topic: await attention.ensureInbox(wdo, me), description: `Notifications for @${me.handle} in @${ws}` };
    } else {
      const r = attention.readableRoom(wdo, me, f.room!);
      await policy.need(wdo, "feeds", me.account, r.kind === "channel" ? r.room : null);
      out = {
        id: f.id, scope: f.scope, title: f.title, workspace: ws, account: me.account, topic: wdo.topicOf(r.room),
        ...(r.kind === "channel" ? { channel: r.name! } : { dm: r.room.slice(2) }), ...(f.thread ? { thread: f.thread } : {}),
        description: r.kind === "channel" ? r.description || r.topic_line || `#${r.name} in @${ws}` : `A direct message in @${ws}`,
      };
    }
    wdo.sql.exec("UPDATE feeds SET last_read_at = ? WHERE id = ?", Math.floor(Date.now() / 1000), f.id);
    return out;
  });
}

/**
 * A member's personal feed reading this workspace (chat/personal-feeds.ts): refused where the
 * feeds mechanism doesn't apply to them, otherwise the topic their notifications are in.
 */
export async function personalFeed(wdo: WorkspaceDO, account: string): Promise<RpcResult<{ inbox: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(account);
    await policy.need(wdo, "feeds", account, null);
    return { inbox: await attention.ensureInbox(wdo, me) };
  });
}

function webhookRow(wdo: WorkspaceDO, id: string): WebhookRow | null {
  return wdo.sql.exec<WebhookRow>("SELECT * FROM webhooks WHERE id = ?", id).toArray()[0] ?? null;
}

function webhookView(wdo: WorkspaceDO, w: WebhookRow): ChatWebhook {
  return {
    id: w.id, direction: w.direction, name: w.name, channel: wdo.room(w.room)?.name ?? w.room.slice(2), bot: wdo.member(w.bot)?.handle ?? null,
    ...(w.direction === "outgoing" ? { url: w.url!, format: w.format!, kinds: JSON.parse(w.kinds ?? "[]") as ChatWebhook["kinds"], triggers: JSON.parse(w.triggers ?? "[]") as string[] } : {}),
    created_by: wdo.member(w.created_by)?.handle ?? null, created_at: w.created_at, last_at: w.last_at, last_status: w.last_status, failures: w.failures, disabled: !!w.disabled,
  };
}

/** Who may manage a channel's webhooks: admins, the channel's creator, and the webhook's creator. */
function canEditHook(wdo: WorkspaceDO, me: ChatMember, r: RoomRow, w: WebhookRow | null): boolean {
  return ADMIN.has(me.role) || r.created_by === me.account || (!!w && w.created_by === me.account);
}

function hookBot(wdo: WorkspaceDO, actor: string, o: Record<string, unknown>, prev: string | null): string {
  if (o.bot === undefined) return prev ?? actor;
  const b = wdo.memberByHandle(String(o.bot));
  if (b.account !== actor && b.role !== "bot") throw rpcError("forbidden", "a webhook posts as you or as a member with the bot role");
  return b.account;
}

/**
 * Adds a webhook to a channel. Incoming: returns its secret token once (the URL embeds it).
 * Outgoing: returns its signing secret once.
 */
export async function createWebhook(wdo: WorkspaceDO, actor: string, o: Record<string, unknown>): Promise<RpcResult<ChatWebhook & { token?: string; secret?: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    if (typeof o.channel !== "string") throw rpcError("bad_request", "channel is required (webhooks belong to channels)");
    const r = wdo.visibleChannel(me, o.channel.replace(/^#/, ""));
    if (!canEditHook(wdo, me, r, null)) throw rpcError("forbidden", "only the channel's creator or an admin adds webhooks to it");
    if (r.encrypted) throw rpcError("encryption_required", "webhooks are off in end-to-end encrypted channels: the relay can't read or write their messages");
    if (r.archived) throw rpcError("topic_paused", "this channel is archived");
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks").one().n >= MAX_WEBHOOKS) throw rpcError("conflict", `a workspace has at most ${MAX_WEBHOOKS} webhooks`);
    const bot = hookBot(wdo, actor, o, null);
    const id = ulid();
    const now = Math.floor(Date.now() / 1000);
    if (o.direction === "incoming") {
      await policy.need(wdo, "incoming_webhooks", actor, r.room);
      const token = `shook_${randomBase32(20)}`;
      wdo.sql.exec("INSERT INTO webhooks (id, direction, hash, room, name, bot, created_by, created_at) VALUES (?, 'incoming', ?, ?, ?, ?, ?, ?)", id, await sha256Hex(token), r.room, checkIncomingName(o), bot, actor, now);
      return { ...webhookView(wdo, webhookRow(wdo, id)!), token };
    }
    if (o.direction !== "outgoing") throw rpcError("bad_request", "direction must be incoming or outgoing");
    // Outgoing webhooks send the channel's messages out of SubEtha: they need the channel's
    // consent (spec/chat.md §6), checked again at every delivery.
    await policy.need(wdo, "outgoing_webhooks", null, r.room);
    const def = checkOutgoing(o, null);
    const secret = `whsec_${randomBase32(20)}`;
    wdo.sql.exec("INSERT INTO webhooks (id, direction, room, name, bot, url, secret, format, kinds, triggers, created_by, created_at) VALUES (?, 'outgoing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, r.room, def.name, bot, def.url, secret, def.format, JSON.stringify(def.kinds), JSON.stringify(def.triggers), actor, now);
    return { ...webhookView(wdo, webhookRow(wdo, id)!), secret };
  });
}

/** Webhooks of the channels the caller can see (or of one channel). */
export async function listWebhooks(wdo: WorkspaceDO, actor: string, channel?: string | null): Promise<RpcResult<ChatWebhook[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const only = channel ? wdo.visibleChannel(me, channel.replace(/^#/, "")).room : null;
    return wdo.sql.exec<WebhookRow>("SELECT * FROM webhooks ORDER BY created_at").toArray()
      .filter((w) => { const r = wdo.room(w.room); return !!r && (only ? w.room === only : wdo.canSee(me, r)); })
      .map((w) => webhookView(wdo, w));
  });
}

/** Changes a webhook: name, bot, enabled; for outgoing ones url, format, kinds, triggers; rotate its secret or token. */
export async function updateWebhook(wdo: WorkspaceDO, actor: string, id: string, o: Record<string, unknown>): Promise<RpcResult<ChatWebhook & { token?: string; secret?: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const w = webhookRow(wdo, id);
    const r = w ? wdo.room(w.room) : null;
    if (!w || !r || !wdo.canSee(me, r)) throw rpcError("not_found", "no such webhook");
    if (!canEditHook(wdo, me, r, w)) throw rpcError("forbidden", "only its creator, the channel's creator or an admin can change a webhook");
    const bot = hookBot(wdo, actor, o, w.bot);
    if (o.disabled !== undefined && typeof o.disabled !== "boolean") throw rpcError("bad_request", "disabled must be a boolean");
    const disabled = o.disabled === undefined ? w.disabled : o.disabled ? 1 : 0;
    const failures = disabled ? w.failures : 0;
    const extra: { token?: string; secret?: string } = {};
    if (w.direction === "incoming") {
      if (o.url !== undefined || o.format !== undefined || o.kinds !== undefined || o.triggers !== undefined) throw rpcError("bad_request", "incoming webhooks take only name, bot and disabled");
      const name = o.name === undefined ? w.name : checkIncomingName(o);
      let hash = w.hash;
      if (o.rotate === true) { extra.token = `shook_${randomBase32(20)}`; hash = await sha256Hex(extra.token); }
      wdo.sql.exec("UPDATE webhooks SET name = ?, bot = ?, disabled = ?, failures = ?, hash = ? WHERE id = ?", name, bot, disabled, failures, hash, id);
    } else {
      const def = checkOutgoing(o, w);
      if (!disabled) await policy.need(wdo, "outgoing_webhooks", null, r.room);
      const secret = o.rotate === true ? (extra.secret = `whsec_${randomBase32(20)}`) : w.secret;
      wdo.sql.exec("UPDATE webhooks SET name = ?, bot = ?, disabled = ?, failures = ?, url = ?, format = ?, kinds = ?, triggers = ?, secret = ? WHERE id = ?",
        def.name, bot, disabled, failures, def.url, def.format, JSON.stringify(def.kinds), JSON.stringify(def.triggers), secret, id);
    }
    return { ...webhookView(wdo, webhookRow(wdo, id)!), ...extra };
  });
}

export async function deleteWebhook(wdo: WorkspaceDO, actor: string, id: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const w = webhookRow(wdo, id);
    const r = w ? wdo.room(w.room) : null;
    if (!w || !r || !wdo.canSee(me, r)) throw rpcError("not_found", "no such webhook");
    if (!canEditHook(wdo, me, r, w)) throw rpcError("forbidden", "only its creator, the channel's creator or an admin can remove a webhook");
    wdo.sql.exec("DELETE FROM webhooks WHERE id = ?", id);
    wdo.sql.exec("DELETE FROM hook_queue WHERE hook = ?", id);
    return { deleted: true as const };
  });
}

/** Posting through an incoming webhook (internal): its token's hash → the channel and the bot that posts. */
export async function resolveIncoming(wdo: WorkspaceDO, hash: string): Promise<RpcResult<ResolvedIncoming>> {
  return asResult(async () => {
    const w = wdo.sql.exec<WebhookRow>("SELECT * FROM webhooks WHERE hash = ? AND direction = 'incoming'", hash).toArray()[0];
    if (!w) throw rpcError("not_found", "no_service");
    if (w.disabled) throw rpcError("forbidden", "no_active_hooks");
    const r = wdo.room(w.room);
    const bot = wdo.member(w.bot);
    if (!r || !bot) throw rpcError("not_found", r ? "no_service" : "channel_not_found");
    if (r.archived) throw rpcError("topic_paused", "channel_is_archived");
    if (r.encrypted) throw rpcError("encryption_required", "channel_is_encrypted");
    await policy.need(wdo, "incoming_webhooks", w.created_by, r.room);
    wdo.sql.exec("UPDATE webhooks SET last_at = ? WHERE id = ?", Math.floor(Date.now() / 1000), w.id);
    return { id: w.id, workspace: wdo.info().workspace, topic: wdo.topicOf(r.room), channel: r.name!, bot: { account: bot.account, handle: bot.handle } };
  });
}

/** Queues a post or reply for the channel's outgoing webhooks it matches, then delivers what's due. */
export async function queueOutgoing(wdo: WorkspaceDO, a: ChatActivity, r: RoomRow) {
  if (r.kind !== "channel" || a.message === undefined || r.encrypted) return;
  const hooks = wdo.sql.exec<WebhookRow>("SELECT * FROM webhooks WHERE room = ? AND direction = 'outgoing' AND disabled = 0", r.room).toArray();
  if (!hooks.length) return;
  // Bots don't trigger outgoing webhooks (as on Slack, so answers can't loop); nor do messages that opt out.
  const author = a.author ? wdo.member(a.author) : null;
  if (a.deny?.includes("outgoing_webhooks") || author?.role === "bot" || author?.kind === "bot") return;
  const ws = wdo.info().workspace;
  const now = Math.floor(Date.now() / 1000);
  for (const w of hooks) {
    if (!(JSON.parse(w.kinds ?? "[]") as string[]).includes(a.kind)) continue;
    const trigger = triggerOf(a.text, JSON.parse(w.triggers ?? "[]") as string[]);
    if (trigger === null) continue;
    const m: OutgoingMessage = {
      workspace: ws, channel: r.name!, id: a.id, kind: a.kind, ...(a.thread ? { thread: a.thread } : {}), time: a.time,
      user: { account: a.author, ...(a.handle ? { handle: a.handle } : {}) }, message: a.message, content_type: a.content_type ?? "text/plain",
      permalink: messageUrl(wdo.env.BASE_URL, ws, r.room, a.id, a.thread),
    };
    wdo.sql.exec("INSERT OR IGNORE INTO hook_queue (id, hook, due, attempt, body) VALUES (?, ?, ?, 0, ?)", `${w.id}:${a.id}`, w.id, now, JSON.stringify({ m, trigger }));
  }
  await deliverHooks(wdo);
}

/** Sends due outgoing deliveries; failures retry with backoff (HOOK_RETRIES_S), then count against the webhook. */
export async function deliverHooks(wdo: WorkspaceDO) {
  const now = Math.floor(Date.now() / 1000);
  const due = wdo.sql.exec<{ id: string; hook: string; attempt: number; body: string }>("SELECT * FROM hook_queue WHERE due <= ? ORDER BY due LIMIT 20", now).toArray();
  await Promise.all(due.map(async (j) => {
    const w = webhookRow(wdo, j.hook);
    const r = w ? wdo.room(w.room) : null;
    if (!w || !r || w.disabled) { wdo.sql.exec("DELETE FROM hook_queue WHERE id = ?", j.id); return; }
    // Claim it, so a concurrent run doesn't send it again.
    wdo.sql.exec("UPDATE hook_queue SET due = ? WHERE id = ?", now + 3600, j.id);
    const { m, trigger } = JSON.parse(j.body) as { m: OutgoingMessage; trigger: string };
    let status: string, retry = false;
    try {
      status = await sendOutgoing(wdo, w, r, m, trigger, j.attempt === 0);
    } catch (e) {
      status = e instanceof Error ? e.message : String(e);
      retry = !(e instanceof HookRefused);
    }
    const ok = status.startsWith("ok");
    if (!ok && retry && j.attempt < HOOK_RETRIES_S.length) {
      wdo.sql.exec("UPDATE hook_queue SET due = ?, attempt = ? WHERE id = ?", now + HOOK_RETRIES_S[j.attempt]!, j.attempt + 1, j.id);
    } else wdo.sql.exec("DELETE FROM hook_queue WHERE id = ?", j.id);
    const failures = ok ? 0 : w.failures + (retry && j.attempt < HOOK_RETRIES_S.length ? 0 : 1);
    wdo.sql.exec("UPDATE webhooks SET last_at = ?, last_status = ?, failures = ?, disabled = CASE WHEN ? >= ? THEN 1 ELSE disabled END WHERE id = ?",
      now, status.slice(0, 200), failures, failures, HOOK_DISABLE_AFTER, w.id);
  }));
  await reminders.rearm(wdo);
}

/** One delivery: checks policy, charges the webhook's creator, POSTs, and posts any answer as the bot. */
async function sendOutgoing(wdo: WorkspaceDO, w: WebhookRow, r: RoomRow, m: OutgoingMessage, trigger: string, first: boolean): Promise<string> {
  const snap = policy.policySnap(wdo, r.room);
  const v = verdict("outgoing_webhooks", layersOf(await policy.opLayer(wdo), snap), snap, null);
  if (!v.ok) throw new HookRefused(`not sent: ${v.reason}`);
  if (first) {
    const price = actionPriceMicros(PRICES, "deliver_webhook", await accountTier(wdo.env, w.created_by));
    const c = await accountStub(wdo.env, memberAccount(w.created_by)).charge(price, ledgerRef("chat_webhook", w.id, m.id), null, { tokenDaily: null, tokenTotal: null });
    if (!c.ok) throw new HookRefused(`not sent: ${c.code === "insufficient_balance" ? "its creator's balance is too low" : "its creator's account is paused or capped"}`);
  }
  const { body, contentType } = outgoingBody(w.format!, w.id, w.secret!, m, trigger);
  let res: Response;
  try {
    res = await fetch(w.url!, {
      method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(10_000),
      headers: { "content-type": contentType, "user-agent": "SubEtha-Webhook/1", "x-subetha-webhook": w.id, "x-subetha-message-id": m.id, "x-subetha-signature": await signWebhook(w.secret!, body) },
    });
  } catch (e) {
    throw new Error((e as Error).name === "TimeoutError" ? "timed out after 10 s" : `unreachable: ${(e as Error).message}`);
  }
  if (res.status >= 300 && res.status < 400) throw new HookRefused(`redirected (HTTP ${res.status}); use the final URL`);
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new HookRefused(`HTTP ${res.status}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const answer = text.length <= 16384 ? outgoingAnswer(text, res.headers.get("content-type")) : null;
  if (!answer) return `ok (HTTP ${res.status})`;
  const bot = wdo.member(w.bot);
  if (!bot) return `ok (HTTP ${res.status}); its answer wasn't posted: the bot is no longer a member`;
  const topic = wdo.topicOf(r.room);
  const caller: Caller = { accountId: memberAccount(bot.account), member: bot.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
  const out = await topicStub(wdo.env, topic).publish({
    envelope: { topic, message: answer.message, content_type: answer.content_type, chat: m.thread ? { v: 1, kind: "reply", thread: m.thread } : { v: 1, kind: "post" } } as Envelope,
    caller, autoCreateOwner: null, chatWorkspace: true, idempotencyKey: `hook:${w.id}:${m.id}`, bodyHash: m.id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
  });
  return out.ok ? `ok (HTTP ${res.status}); answer posted` : `ok (HTTP ${res.status}); its answer wasn't posted: ${out.error.message ?? out.error.code}`;
}
