// WorkspaceDO operations for attention (spec/chat.md §8): each member's inbox, notifications,
// unreads, levels and thread follows.
import { memberTopic } from "@subetha/sdk/chat";
import { ULID_RE, type Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { topicStub } from "../topic.ts";
import type { ChatAccess, ChatActivity } from "../../chat/types.ts";
import type { Caller, PublishInput } from "../../types.ts";
import { LEVELS, REASON_PRIORITY, autoFollow, isFollowing, levelOf, logActivity, markRead as markRoomRead, messageUrl, notificationTitle, recipients, setFollow, unreadFor, type Level, type Reason, type RoomUnread } from "../workspace-attention.ts";
import { layersOf, verdict } from "../../chat/policy.ts";
import type { WorkspaceDO } from "../workspace.ts";
import type { MemberRecord, RoomRow } from "./model.ts";
import * as integrations from "./integrations.ts";
import * as policy from "./policy.ts";

/** A channel or DM the member can read: `c_<name>` or `d_<id>`. */
export function readableRoom(wdo: WorkspaceDO, me: MemberRecord, room: string): RoomRow {
  const r = wdo.room(room);
  if (!r || (r.kind === "channel" ? !wdo.canSee(me, r) : !wdo.inRoom(room, me.account))) throw rpcError("not_found", room.startsWith("c_") ? `no channel #${room.slice(2)}` : "no such DM");
  return r;
}

/** Tells an inbox topic whose it is. */
export async function syncInbox(wdo: WorkspaceDO, m: MemberRecord, topic: string): Promise<void> {
  const access: ChatAccess = { workspace: wdo.info().workspace, room: topic.slice(topic.indexOf("/") + 1), kind: "member", private: true, archived: false, members: { [m.account]: { handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind } } };
  await topicStub(wdo.env, topic).setChatAccess(access);
}

/** The member's inbox topic (`@ws/m-<handle>_inbox`), created on first use: read by them alone, published to by the relay. */
export async function ensureInbox(wdo: WorkspaceDO, m: MemberRecord): Promise<string> {
  const known = wdo.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", m.account).toArray()[0]?.topic;
  if (known) return known;
  let p = wdo.inboxCreating.get(m.account);
  if (!p) {
    p = (async () => {
      const ws = wdo.info().workspace;
      const topic = memberTopic(ws, m.handle);
      const room = topic.slice(topic.indexOf("/") + 1);
      await wdo.createTopic(room, "member", m.account);
      await syncInbox(wdo, m, topic);
      wdo.sql.exec("INSERT OR IGNORE INTO inboxes (account, topic) VALUES (?, ?)", m.account, topic);
      return topic;
    })().finally(() => wdo.inboxCreating.delete(m.account));
    wdo.inboxCreating.set(m.account, p);
  }
  return p;
}

/** The relay's publish to a member's inbox, paid by the workspace owner (D2). Returns the inbox message id. */
export async function publishToInbox(wdo: WorkspaceDO, m: MemberRecord, env: Omit<Envelope, "topic">, idem: string, paid: boolean): Promise<string | null> {
  const topic = await ensureInbox(wdo, m);
  const owner = wdo.info().owner;
  const caller: Caller = { accountId: owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
  const input: PublishInput = {
    envelope: { ...env, topic } as Envelope, caller, autoCreateOwner: null, chatSystem: true, noPaidTransports: !paid, idempotencyKey: idem, bodyHash: idem, dryRun: false,
    route: { mode: "any", maxCost: null, deny: [], allow: null },
  };
  const r = await topicStub(wdo.env, topic).publish(input);
  if (!r.ok) { console.error("chat inbox publish", topic, r.error); return null; }
  return r.value.message.id ?? null;
}

/** Publishes one notification and records it for unread counts and ack-on-read. */
async function notify(wdo: WorkspaceDO, m: MemberRecord, n: { reason: Reason; room: string; message_id: string; event_id?: string; thread?: string; by?: string; emoji?: string; text: string }, paid: boolean) {
  const r = wdo.room(n.room);
  if (!r) return;
  const ws = wdo.info().workspace;
  const id = await publishToInbox(wdo, m, {
    title: notificationTitle(n.reason, n.by, n.room, "a direct message", n.emoji),
    message: n.text || "(no text)",
    content_type: "text/plain",
    priority: REASON_PRIORITY[n.reason],
    tags: ["chat", n.reason],
    click: messageUrl(wdo.env.BASE_URL, ws, n.room, n.message_id, n.thread),
    chat: { v: 1, kind: "notify", reason: n.reason, room: n.room, target: n.message_id, ...(n.thread ? { thread: n.thread } : {}), ...(n.by ? { by: n.by } : {}), ...(n.emoji ? { emoji: n.emoji } : {}) },
  }, `n:${n.event_id ?? n.message_id}:${m.account}`, paid);
  if (id) wdo.sql.exec("INSERT OR IGNORE INTO notifications (account, inbox_id, room, message_id, thread, reason, time) VALUES (?, ?, ?, ?, ?, ?, ?)",
    m.account, id, n.room, n.message_id, n.thread ?? null, n.reason, Math.floor(Date.now() / 1000));
}

/** Acknowledges inbox messages (stopping their escalation). */
async function ackInbox(wdo: WorkspaceDO, account: string, ids: string[]) {
  if (!ids.length) return;
  const topic = wdo.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", account).toArray()[0]?.topic;
  if (!topic) return;
  const stub = topicStub(wdo.env, topic);
  for (const id of ids) await stub.ack(id, "read").catch((e) => console.error("chat ack", topic, e));
}

/**
 * Called by a room's topic after it stores a post, reply, system message or delete (never by
 * a client): records unread state and thread follows, and notifies the members it concerns.
 */
export async function onChatEvent(wdo: WorkspaceDO, a: ChatActivity): Promise<void> {
  if (!wdo.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return;
  const r = wdo.room(a.room);
  if (!r) return;
  logActivity(wdo.sql, a);
  if (a.kind === "react") {
    if (!a.targetAuthor || a.targetAuthor === a.author) return;
    const access = wdo.access(r);
    if (!access.members[a.targetAuthor]) return;
    if (levelOf(wdo.sql, a.targetAuthor, a.room) !== "follow") return;
    const m = wdo.member(a.targetAuthor);
    if (!m) return;
    const snap = access.policy!;
    const layers = layersOf(await policy.opLayer(wdo), snap);
    const paid = verdict("paid_escalation", layers, snap, a.targetAuthor).ok;
    try {
      await notify(wdo, m, {
        reason: "reaction", room: a.room, message_id: a.target ?? a.id, event_id: a.id,
        ...(a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), ...(a.emoji ? { emoji: a.emoji } : {}), text: a.text,
      }, paid);
    } catch (e) {
      console.error("chat react notify", a.room, a.targetAuthor, e);
    }
    return;
  }
  if (a.kind === "edit") {
    if (!a.mentions.length) return;
    const access = wdo.access(r);
    const accountOf = (h: string) => wdo.sql.exec<{ account: string }>("SELECT account FROM members WHERE handle = ?", h).toArray()[0]?.account ?? null;
    const joined = wdo.sql.exec<{ account: string }>("SELECT account FROM room_members WHERE room = ?", a.room).toArray().map((x) => x.account);
    const out = new Map<string, Reason>();
    const keywords: string[] = a.mentions.filter((h) => h === "here" || h === "channel" || h === "everyone");
    for (const h of a.mentions) {
      if (keywords.includes(h)) continue;
      const acct = accountOf(h);
      if (acct && acct !== a.author && access.members[acct]) out.set(acct, "mention");
    }
    if (keywords.length && r.kind === "channel") {
      for (const acct of joined) if (acct !== a.author && access.members[acct] && !out.has(acct)) out.set(acct, "channel");
    }
    if (a.thread) {
      const newlyMentioned = [...out.entries()].filter(([, reason]) => reason === "mention").map(([acct]) => acct);
      if (newlyMentioned.length) autoFollow(wdo.sql, a.room, a.thread, newlyMentioned);
    }
    const snap = access.policy!;
    const layers = layersOf(await policy.opLayer(wdo), snap);
    const broad = a.mentions.some((x) => x === "channel" || x === "everyone") ? "mention_channel" : "mention_here";
    const sendTo: { account: string; reason: Reason }[] = [];
    for (const [account, reason] of out) {
      const level = levelOf(wdo.sql, account, a.room);
      if (level === "ignore") continue;
      if (level === "mute" && reason !== "mention") continue;
      if (reason === "channel" && !verdict(broad, layers, snap, account).ok) continue;
      sendTo.push({ account, reason });
    }
    for (let i = 0; i < sendTo.length; i += 16) {
      await Promise.all(sendTo.slice(i, i + 16).map(async ({ account, reason }) => {
        const m = wdo.member(account);
        if (!m) return;
        try {
          const paid = verdict("paid_escalation", layers, snap, account).ok;
          await notify(wdo, m, {
            reason, room: a.room, message_id: a.target ?? a.id, event_id: a.id,
            ...(a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), text: a.text,
          }, paid);
        } catch (e) {
          console.error("chat edit notify", a.room, account, e);
        }
      }));
    }
    return;
  }
  if (a.kind !== "post" && a.kind !== "reply") return;
  await integrations.queueOutgoing(wdo, a, r).catch((e) => console.error("chat outgoing webhooks", a.room, e));
  const root = a.kind === "reply" && a.thread ? a.thread : a.id;
  const mentioned = a.mentions.map((h) => wdo.member(wdo.sql.exec<{ account: string }>("SELECT account FROM members WHERE handle = ?", h).toArray()[0]?.account ?? "")).filter((m): m is MemberRecord => !!m);
  if (a.author) {
    // Posting (or replying) follows the thread and means you've read up to there.
    autoFollow(wdo.sql, a.room, root, [a.author]);
    const seen = a.kind === "post" || a.broadcast ? markRoomRead(wdo.sql, a.author, a.room, a.id) : markRoomRead(wdo.sql, a.author, a.room, a.id, a.thread);
    await ackInbox(wdo, a.author, seen);
  }
  const access = wdo.access(r);
  const list = recipients(wdo.sql, a, {
    roomKind: r.kind,
    joined: wdo.sql.exec<{ account: string }>("SELECT account FROM room_members WHERE room = ?", a.room).toArray().map((x) => x.account),
    canSee: (acct) => !!access.members[acct],
    accountOf: (h) => wdo.sql.exec<{ account: string }>("SELECT account FROM members WHERE handle = ?", h).toArray()[0]?.account ?? null,
  });
  if (a.kind === "reply") autoFollow(wdo.sql, a.room, root, mentioned.filter((m) => !!access.members[m.account]).map((m) => m.account));
  // Policy at fan-out (spec/chat.md §6): @here/@channel reach only members the mechanism
  // applies to, and only members paid_escalation applies to get SMS, voice or WhatsApp.
  const snap = access.policy!;
  const layers = layersOf(await policy.opLayer(wdo), snap);
  const broad = a.mentions.some((x) => x === "channel" || x === "everyone") ? "mention_channel" : "mention_here";
  const sendTo = list.filter((x) => x.reason !== "channel" || verdict(broad, layers, snap, x.account).ok);
  for (let i = 0; i < sendTo.length; i += 16) {
    await Promise.all(sendTo.slice(i, i + 16).map(async ({ account, reason }) => {
      const m = wdo.member(account);
      if (!m) return;
      try {
        const paid = verdict("paid_escalation", layers, snap, account).ok;
        await notify(wdo, m, { reason, room: a.room, message_id: a.id, ...(a.kind === "reply" && a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), text: a.text }, paid);
      } catch (e) {
        console.error("chat notify", a.room, account, e);
      }
    }));
  }
}

/** The member's rooms with unread counts and levels, and their inbox topic (to subscribe to). */
export async function unreads(wdo: WorkspaceDO, actor: string): Promise<RpcResult<{ inbox: string; rooms: (RoomUnread & { kind: "channel" | "dm"; channel?: string; dm?: string })[] }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const inbox = await ensureInbox(wdo, me);
    const rows = wdo.sql.exec<{ room: string; kind: "channel" | "dm"; name: string | null; joined_at: number }>(
      "SELECT r.room, r.kind, r.name, rm.joined_at FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE rm.account = ? ORDER BY r.kind, r.name, r.created_at", actor).toArray();
    const u = unreadFor(wdo.sql, actor, rows.map((r) => ({ room: r.room, joinedAt: r.joined_at })));
    return { inbox, rooms: u.map((x, i) => ({ ...x, kind: rows[i]!.kind, ...(rows[i]!.kind === "channel" ? { channel: rows[i]!.name! } : { dm: rows[i]!.room.slice(2) }) })) };
  });
}

/** Marks a room read up to `id` (or, with `thread`, that thread), acknowledging the notifications it covers. */
export async function markRead(wdo: WorkspaceDO, actor: string, room: string, id: string, thread?: string | null): Promise<RpcResult<{ acked: number }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    readableRoom(wdo, me, room);
    if (!ULID_RE.test(id) || (thread && !ULID_RE.test(thread))) throw rpcError("bad_request", "id and thread are message ids");
    const ids = markRoomRead(wdo.sql, actor, room, id.toUpperCase(), thread ? thread.toUpperCase() : undefined);
    await ackInbox(wdo, actor, ids);
    return { acked: ids.length };
  });
}

/** follow (the default), mute (notified only for @-mentions of you) or ignore (no unreads, no notifications). */
export async function setLevel(wdo: WorkspaceDO, actor: string, room: string, level: unknown): Promise<RpcResult<{ level: Level }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    readableRoom(wdo, me, room);
    if (!LEVELS.includes(level as Level)) throw rpcError("bad_request", "level must be follow, mute or ignore");
    if (level === "follow") wdo.sql.exec("DELETE FROM room_prefs WHERE account = ? AND room = ?", actor, room);
    else wdo.sql.exec("INSERT INTO room_prefs (account, room, level) VALUES (?, ?, ?) ON CONFLICT(account, room) DO UPDATE SET level = excluded.level", actor, room, level);
    return { level: level as Level };
  });
}

/** Follows or unfollows a thread (`root` is its first message); `on` omitted reads the state. */
export async function followThread(wdo: WorkspaceDO, actor: string, room: string, root: string, on?: boolean): Promise<RpcResult<{ following: boolean }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    readableRoom(wdo, me, room);
    if (on !== undefined) setFollow(wdo.sql, room, root, actor, on);
    return { following: isFollowing(wdo.sql, room, root, actor) };
  });
}
