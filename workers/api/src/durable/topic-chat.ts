// The chat profile inside a TopicDO (spec/chat.md §2–§3, CHAT_PLAN.md §4.2): checks chat events
// before they are paid for, attests `from`, and keeps the projection (threads, reply counts,
// reactions, pins, edit history, delete tombstones) that the history API reads.
import { validateChatEvent, withMentions } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import { rpcError } from "../errors.ts";
import type { Caller } from "../types.ts";
import { chatWho, topicWorkspace } from "../member.ts";
import type { ChatAccess, ChatHistoryParams, ChatMessageView } from "../chat/types.ts";
import { layersOf, mediaMechanisms, mentionMechanisms, requireMechanism } from "../chat/policy.ts";
import type { LayerPolicy } from "@subetha/sdk/chat";

export const CHAT_TABLES = ["chat_messages", "chat_reactions", "chat_pins", "chat_versions", "chat_archive", "chat_archive_segments"];

export const CHAT_SCHEMA = `CREATE TABLE IF NOT EXISTS chat_messages (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT, from_json TEXT, thread TEXT, broadcast INTEGER NOT NULL DEFAULT 0, time INTEGER NOT NULL, expires INTEGER NOT NULL, body TEXT, edited_at INTEGER, deleted_at INTEGER, deleted_by TEXT, reply_count INTEGER NOT NULL DEFAULT 0, last_reply_at INTEGER);
  CREATE INDEX IF NOT EXISTS chat_messages_seq ON chat_messages(seq);
  CREATE INDEX IF NOT EXISTS chat_messages_thread ON chat_messages(thread, seq);
  CREATE TABLE IF NOT EXISTS chat_reactions (target TEXT NOT NULL, emoji TEXT NOT NULL, account TEXT NOT NULL, time INTEGER NOT NULL, PRIMARY KEY (target, emoji, account));
  CREATE TABLE IF NOT EXISTS chat_pins (target TEXT PRIMARY KEY, by TEXT NOT NULL, time INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_versions (target TEXT NOT NULL, event_id TEXT NOT NULL, time INTEGER NOT NULL, body TEXT, PRIMARY KEY (target, event_id));
  CREATE TABLE IF NOT EXISTS chat_archive_segments (seg INTEGER PRIMARY KEY, key TEXT NOT NULL, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, count INTEGER NOT NULL, bytes INTEGER NOT NULL, file_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, dirty INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS chat_archive (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, seg INTEGER NOT NULL, kind TEXT NOT NULL, thread TEXT, main INTEGER NOT NULL, author TEXT, time INTEGER NOT NULL, deleted_at INTEGER, deleted_by TEXT) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS chat_archive_seq ON chat_archive(seq);
  CREATE INDEX IF NOT EXISTS chat_archive_main ON chat_archive(seq) WHERE main = 1;
  CREATE INDEX IF NOT EXISTS chat_archive_thread ON chat_archive(thread, seq) WHERE thread IS NOT NULL;`;

/**
 * A message in the room's archive (spec/chat.md §10.1): past retention, its view kept in an R2
 * segment, indexed here so history, permalinks and deletes find it without reading R2.
 */
export type ArchivedRow = {
  id: string; seq: number; seg: number; kind: string; thread: string | null; main: number; author: string | null; time: number;
  deleted_at: number | null; deleted_by: string | null;
};

export function archivedRow(sql: SqlStorage, id: string | undefined): ArchivedRow | null {
  if (!id) return null;
  return sql.exec<ArchivedRow>("SELECT * FROM chat_archive WHERE id = ?", id.toUpperCase()).toArray()[0] ?? null;
}

const CHANGE_WORDS: Record<string, string> = { edit: "edited", react: "reacted to", unreact: "reacted to", pin: "pinned", unpin: "unpinned" };

/** A command takes responses for this long after it's run, and at most this many (spec/chat.md §3.5). */
export const RESPONSE_WINDOW_S = 30 * 60;
export const MAX_RESPONSES = 5;
/** Distinct emoji one message can carry (CHAT_PLAN.md §10: reactions are the hottest event). */
export const MAX_REACTION_EMOJI = 50;
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 100;
/** Kinds that carry content and may escalate to paid transports; the rest are delivered live only. */
export const CONTENT_KINDS = new Set(["post", "reply", "system"]);
const ADMIN_ROLES = new Set(["owner", "admin"]);
const BODY_FIELDS = ["message", "title", "content_type", "attachments", "attachment", "enc"] as const;

export type ChatRow = {
  id: string; seq: number; kind: string; author: string | null; from_json: string | null; thread: string | null; broadcast: number;
  time: number; expires: number; body: string | null; edited_at: number | null; deleted_at: number | null; deleted_by: string | null;
  reply_count: number; last_reply_at: number | null;
};

type Body = Partial<Record<(typeof BODY_FIELDS)[number], unknown>> & { mentions?: string[]; deny?: string[]; sealed?: Record<string, unknown> };

function bodyOf(env: Envelope): Body {
  const b: Body = {};
  for (const k of BODY_FIELDS) if (env[k] !== undefined) b[k] = env[k];
  // An encrypted event's associated data (README §5) is the event as published: keep it, so
  // members can decrypt `{ ...sealed, enc, message }` from history.
  if (env.enc !== undefined) {
    const { message: _m, enc: _e, sender: _s, sig: _g, hops: _h, event: _v, from: _f, ...sealed } = env as Envelope & Record<string, unknown>;
    b.sealed = sealed;
  }
  if (env.chat?.mentions?.length) b.mentions = env.chat.mentions;
  if (env.chat?.deny?.length) b.deny = env.chat.deny;
  return b;
}

export function row(sql: SqlStorage, id: string | undefined): ChatRow | null {
  if (!id) return null;
  return sql.exec<ChatRow>("SELECT * FROM chat_messages WHERE id = ?", id.toUpperCase()).toArray()[0] ?? null;
}

/** The message an edit, delete, reaction or pin acts on: a live post or reply in this topic. */
function liveTarget(sql: SqlStorage, id: string | undefined, kind: string): ChatRow {
  const t = row(sql, id);
  if (!t && archivedRow(sql, id)) throw rpcError("conflict", `that message is in the channel's archive: it can be deleted, not ${CHANGE_WORDS[kind] ?? "changed"}`);
  if (!t || (t.kind !== "post" && t.kind !== "reply")) throw rpcError("invalid_message", `chat: ${kind} target must be a post or reply in this topic`);
  if (t.deleted_at !== null) throw rpcError("conflict", "that message was deleted");
  return t;
}

/**
 * Checks a chat event from `caller` against the topic's access snapshot and projection, and
 * returns the envelope to store: `from` attested, a missing header on an unsigned plain publish
 * read as a `post`, and missing mentions filled (spec/chat.md §3.2). Throws on anything the
 * relay rejects. Nothing is written here: the caller pays first, then calls applyChatEvent.
 */
export function prepareChatEvent(sql: SqlStorage, input: Envelope, caller: Caller, access: ChatAccess | null, signed: boolean, opts: { membershipOnly?: boolean; operator?: LayerPolicy; scheduled?: boolean } = {}): Envelope {
  if (!access) throw rpcError("forbidden", "this chat topic isn't set up");
  if (access.archived) throw rpcError("topic_paused", "this channel is archived");
  // The member posting: the account, an AI client that is its own member (Caller.member), or the
  // existing member its connection is linked to in this workspace (Caller.chatLinks).
  const acct = chatWho(caller, topicWorkspace(input.topic));
  if (!acct) throw rpcError("forbidden", "anonymous posting isn't enabled in this channel");
  const member = access.members[acct];
  if (!member) throw rpcError("forbidden", "not a member of this channel");
  if (opts.membershipOnly) return input;

  let env = input;
  // ntfy-style publishes (`curl -d hi …/@acme/c_general`) are posts.
  if (env.chat === undefined && !signed && env.enc === undefined) env = { ...env, chat: { v: 1, kind: "post" } };
  env = withMentions(env);
  const problems = validateChatEvent(env);
  if (problems.length) throw rpcError("invalid_message", problems.join("; "));
  const c = env.chat!;
  // An encrypted room (spec/chat.md §5) takes content only as ciphertext; any other room only in the clear.
  if (access.encrypted) {
    if ((c.kind === "post" || c.kind === "reply" || c.kind === "edit") && env.enc === undefined) throw rpcError("encryption_required", `this room is end-to-end encrypted: a ${c.kind} must be encrypted with the room's key`);
  } else if (env.enc !== undefined) throw rpcError("invalid_message", "this room isn't end-to-end encrypted: post in the clear");
  // A command topic takes its handler's responses to commands run in the last half hour.
  if (access.kind === "command") {
    if (c.kind !== "response") throw rpcError("invalid_message", "chat: a command topic takes responses (the relay publishes the commands)");
    const t = row(sql, c.target);
    if (!t || t.kind !== "command") throw rpcError("invalid_message", "chat: response target must be a command in this topic");
    if (Math.floor(Date.now() / 1000) - t.time > RESPONSE_WINDOW_S) throw rpcError("conflict", "that command was run more than 30 minutes ago");
    if (t.reply_count >= MAX_RESPONSES) throw rpcError("conflict", `a command takes at most ${MAX_RESPONSES} responses`);
  } else if (c.kind === "response") {
    throw rpcError("invalid_message", "chat: responses go to the command's topic (k_<name>)");
  }
  // Policy (spec/chat.md §6): every mechanism this event uses must apply to its author here.
  const snap = access.policy;
  const layers = layersOf(opts.operator ?? {}, snap, Array.isArray(c.deny) ? c.deny : undefined);
  const need = (id: string) => requireMechanism(id, layers, snap, acct);
  if (member.kind === "bot") need("bots_post");
  if (member.kind === "agent") need("agents_post");
  if (opts.scheduled) need("scheduled_messages");
  if (c.kind === "post" || c.kind === "reply" || c.kind === "edit") {
    for (const id of mentionMechanisms(c.mentions)) need(id);
    const atts = [...(Array.isArray(env.attachments) ? env.attachments : []), ...(env.attachment ? [env.attachment] : [])] as { type?: unknown; size?: unknown }[];
    for (const id of mediaMechanisms(atts)) need(id);
  }
  switch (c.kind) {
    case "reply": {
      const root = row(sql, c.thread);
      // A thread whose root was archived still takes replies; they stay hot.
      const archived = root ? null : archivedRow(sql, c.thread);
      if (archived?.kind === "post") {
        if (archived.deleted_at !== null) throw rpcError("conflict", "that thread's root was deleted");
        break;
      }
      if (!root || root.kind !== "post") throw rpcError("invalid_message", "chat: thread must be a post in this topic (replies are one level deep)");
      if (root.deleted_at !== null) throw rpcError("conflict", "that thread's root was deleted");
      break;
    }
    case "edit": {
      const t = liveTarget(sql, c.target, "edit");
      if (t.author !== acct) throw rpcError("forbidden", "only the author can edit a message");
      if (t.reply_count > 0) need("edit_after_reply");
      break;
    }
    case "delete": {
      const a = row(sql, c.target) ? null : archivedRow(sql, c.target);
      if (a && (a.kind === "post" || a.kind === "reply")) {
        if (a.deleted_at !== null) throw rpcError("conflict", "that message was deleted");
        if (a.author !== acct && !ADMIN_ROLES.has(member.role)) throw rpcError("forbidden", "only the author or an admin can delete a message");
        if (a.author !== acct) need("delete_others");
        break;
      }
      const t = liveTarget(sql, c.target, "delete");
      if (t.author !== acct && !ADMIN_ROLES.has(member.role)) throw rpcError("forbidden", "only the author or an admin can delete a message");
      if (t.author !== acct) need("delete_others");
      break;
    }
    case "react": {
      const t = liveTarget(sql, c.target, "react");
      const emoji = String(env.message);
      const kinds = sql.exec<{ emoji: string }>("SELECT DISTINCT emoji FROM chat_reactions WHERE target = ?", t.id).toArray().map((r) => r.emoji);
      if (!kinds.includes(emoji) && kinds.length >= MAX_REACTION_EMOJI) throw rpcError("invalid_message", `chat: a message can carry at most ${MAX_REACTION_EMOJI} different reactions`);
      break;
    }
    case "unreact": case "pin": case "unpin":
      liveTarget(sql, c.target, c.kind);
      break;
  }
  const device = signed ? (env.sender as string | undefined) : caller.deviceId ?? undefined;
  env = { ...env, from: { account: acct, handle: member.handle, ...(member.name ? { name: member.name } : {}), kind: member.kind, ...(member.agent ? { agent: member.agent } : {}), ...(device ? { device } : {}) } };
  return env;
}

/**
 * Updates the projection for a stored chat event (inside the publish transaction). Returns the
 * ids of stored messages a delete purged, so the caller can drop their attachments too.
 */
export function applyChatEvent(sql: SqlStorage, env: Envelope, seq: number, expires: number): string[] {
  const c = env.chat;
  if (!c) return [];
  const id = env.id!.toUpperCase();
  const time = env.time!;
  const acct = (env.from?.account as string | undefined) ?? null;
  switch (c.kind) {
    case "post": case "reply": case "system": {
      const thread = c.kind === "reply" ? c.thread!.toUpperCase() : null;
      sql.exec(
        "INSERT OR IGNORE INTO chat_messages (id, seq, kind, author, from_json, thread, broadcast, time, expires, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, seq, c.kind, acct, env.from ? JSON.stringify(env.from) : null, thread, c.broadcast ? 1 : 0, time, expires, JSON.stringify(bodyOf(env)),
      );
      if (thread) sql.exec("UPDATE chat_messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?", time, thread);
      return [];
    }
    case "command": case "response": {
      // Responses hang off their command, which counts them.
      const target = c.kind === "response" ? c.target!.toUpperCase() : null;
      sql.exec(
        "INSERT OR IGNORE INTO chat_messages (id, seq, kind, author, from_json, thread, broadcast, time, expires, body) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
        id, seq, c.kind, acct, env.from ? JSON.stringify(env.from) : null, target, time, expires, JSON.stringify(bodyOf(env)),
      );
      if (target) sql.exec("UPDATE chat_messages SET reply_count = reply_count + 1, last_reply_at = ? WHERE id = ?", time, target);
      return [];
    }
    case "edit": {
      const t = row(sql, c.target);
      if (!t || t.deleted_at !== null) return [];
      const prev = JSON.parse(t.body ?? "{}") as Body;
      const next = bodyOf(env);
      // An edit carries the full new text; attachments stay unless it replaces them.
      const merged: Body = { ...next };
      if (next.attachments === undefined && prev.attachments !== undefined) merged.attachments = prev.attachments;
      if (next.attachment === undefined && prev.attachment !== undefined) merged.attachment = prev.attachment;
      sql.exec("INSERT OR IGNORE INTO chat_versions (target, event_id, time, body) VALUES (?, ?, ?, ?)", t.id, id, time, t.body);
      sql.exec("UPDATE chat_messages SET body = ?, edited_at = ? WHERE id = ?", JSON.stringify(merged), time, t.id);
      return [];
    }
    case "delete": {
      const t = row(sql, c.target);
      if (!t) {
        // An archived message: the index says it's gone at once; its segment is rewritten after.
        const a = archivedRow(sql, c.target);
        if (!a || a.deleted_at !== null) return [];
        sql.exec("UPDATE chat_archive SET deleted_at = ?, deleted_by = ? WHERE id = ?", time, acct, a.id);
        sql.exec("UPDATE chat_archive_segments SET dirty = 1 WHERE seg = ?", a.seg);
        if (a.thread) sql.exec("UPDATE chat_messages SET reply_count = MAX(0, reply_count - 1) WHERE id = ?", a.thread);
        return [a.id];
      }
      if (t.deleted_at !== null) return [];
      // Purge: the original, every edit of it, its edit history, reactions and pin (spec/chat.md §3.3).
      const purged = [t.id, ...sql.exec<{ event_id: string }>("SELECT event_id FROM chat_versions WHERE target = ?", t.id).toArray().map((r) => r.event_id)];
      for (const p of purged) sql.exec("DELETE FROM messages WHERE id = ?", p);
      sql.exec("DELETE FROM chat_versions WHERE target = ?", t.id);
      sql.exec("DELETE FROM chat_reactions WHERE target = ?", t.id);
      sql.exec("DELETE FROM chat_pins WHERE target = ?", t.id);
      sql.exec("UPDATE chat_messages SET body = NULL, deleted_at = ?, deleted_by = ? WHERE id = ?", time, acct, t.id);
      if (t.thread) sql.exec("UPDATE chat_messages SET reply_count = MAX(0, reply_count - 1) WHERE id = ?", t.thread);
      return purged;
    }
    case "react":
      sql.exec("INSERT OR IGNORE INTO chat_reactions (target, emoji, account, time) VALUES (?, ?, ?, ?)", c.target!.toUpperCase(), String(env.message), acct, time);
      return [];
    case "unreact":
      sql.exec("DELETE FROM chat_reactions WHERE target = ? AND emoji = ? AND account = ?", c.target!.toUpperCase(), String(env.message), acct);
      return [];
    case "pin":
      sql.exec("INSERT OR REPLACE INTO chat_pins (target, by, time) VALUES (?, ?, ?)", c.target!.toUpperCase(), acct, time);
      return [];
    case "unpin":
      sql.exec("DELETE FROM chat_pins WHERE target = ?", c.target!.toUpperCase());
      return [];
  }
  return [];
}

/** A projection row as the history API shows it. */
export function messageView(sql: SqlStorage, topic: string, r: ChatRow): ChatMessageView {
  const v: ChatMessageView = { id: r.id, topic, time: r.time, kind: r.kind, reply_count: r.reply_count, reactions: [] };
  if (r.thread) v.thread = r.thread;
  if (r.broadcast) v.broadcast = true;
  if (r.from_json) v.from = JSON.parse(r.from_json);
  if (r.body) Object.assign(v, JSON.parse(r.body));
  if (r.last_reply_at !== null) v.last_reply_at = r.last_reply_at;
  if (r.edited_at !== null) v.edited_at = r.edited_at;
  if (r.deleted_at !== null) {
    v.deleted_at = r.deleted_at;
    if (r.deleted_by) v.deleted_by = r.deleted_by;
  }
  const reactions = new Map<string, string[]>();
  for (const x of sql.exec<{ emoji: string; account: string }>("SELECT emoji, account FROM chat_reactions WHERE target = ? ORDER BY time, emoji", r.id)) {
    reactions.set(x.emoji, [...(reactions.get(x.emoji) ?? []), x.account]);
  }
  v.reactions = [...reactions].map(([emoji, accounts]) => ({ emoji, count: accounts.length, accounts }));
  const pin = sql.exec<{ by: string; time: number }>("SELECT by, time FROM chat_pins WHERE target = ?", r.id).toArray()[0];
  if (pin) { v.pinned_by = pin.by; v.pinned_at = pin.time; }
  return v;
}

/** One message's view, or null. */
export function chatMessage(sql: SqlStorage, topic: string, id: string): ChatMessageView | null {
  const r = row(sql, id);
  return r ? messageView(sql, topic, r) : null;
}
