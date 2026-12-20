// Attention for SubEtha Chat (spec/chat.md §8, CHAT_PLAN §3.6–3.8): what each member follows,
// mutes or ignores, how far they've read, which threads they follow, the notifications the
// workspace published to their inbox, their reminders and their scheduled posts. The WorkspaceDO
// keeps all of it (one object per workspace, capped at 1,000 members) so a single call can work
// out who to notify about a message. These are its tables and the queries over them.

import { parseNaturalTime } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import { rpcError } from "../errors.ts";
import type { ChatActivity } from "../chat/types.ts";

export const ATTENTION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS room_prefs (account TEXT NOT NULL, room TEXT NOT NULL, level TEXT NOT NULL, PRIMARY KEY (account, room));
  CREATE TABLE IF NOT EXISTS read_cursors (account TEXT NOT NULL, room TEXT NOT NULL, last_read TEXT NOT NULL, PRIMARY KEY (account, room));
  CREATE TABLE IF NOT EXISTS room_log (room TEXT NOT NULL, id TEXT NOT NULL, author TEXT, time INTEGER NOT NULL, PRIMARY KEY (room, id));
  CREATE TABLE IF NOT EXISTS thread_follows (room TEXT NOT NULL, root TEXT NOT NULL, account TEXT NOT NULL, state TEXT NOT NULL, time INTEGER NOT NULL, PRIMARY KEY (room, root, account));
  CREATE TABLE IF NOT EXISTS notifications (account TEXT NOT NULL, inbox_id TEXT NOT NULL, room TEXT NOT NULL, message_id TEXT NOT NULL, thread TEXT, reason TEXT NOT NULL, time INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account, inbox_id));
  CREATE INDEX IF NOT EXISTS notifications_room ON notifications(account, room, acked);
  CREATE TABLE IF NOT EXISTS inboxes (account TEXT PRIMARY KEY, topic TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, account TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, room TEXT, message_id TEXT, target TEXT NOT NULL DEFAULT 'inbox', created_at INTEGER NOT NULL, state TEXT NOT NULL, fired_at INTEGER, inbox_id TEXT);
  CREATE INDEX IF NOT EXISTS reminders_due ON reminders(state, at);
  CREATE TABLE IF NOT EXISTS scheduled (id TEXT PRIMARY KEY, account TEXT NOT NULL, room TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL, message_id TEXT, error TEXT);
  CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled(state, at);
  CREATE TABLE IF NOT EXISTS saved_later (id TEXT PRIMARY KEY, account TEXT NOT NULL, room TEXT NOT NULL, message_id TEXT NOT NULL, text TEXT, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(account, room, message_id));
  CREATE INDEX IF NOT EXISTS saved_later_acct ON saved_later(account, status, created_at);`;
export const ATTENTION_TABLES = ["room_prefs", "read_cursors", "room_log", "thread_follows", "notifications", "inboxes", "reminders", "scheduled", "saved_later"];

/** follow: unreads and notifications; mute: unreads, notified only when mentioned by name; ignore: neither. */
export const LEVELS = ["follow", "mute", "ignore"] as const;
export type Level = (typeof LEVELS)[number];

/** Why a member is notified, strongest first; a message notifies each member once, for the strongest. */
export const REASONS = ["dm", "mention", "channel", "thread"] as const;
export type Reason = (typeof REASONS)[number] | "reminder" | "scheduled" | "reaction";
/** Mentions, DMs and reminders are priority 4 (high), so inbox subscriptions can escalate them on their own. */
export const REASON_PRIORITY: Record<Reason, number> = { dm: 4, mention: 4, reminder: 4, channel: 3, thread: 3, scheduled: 3, reaction: 2 };

/** Notifications and activity older than the rooms' retention are pruned. */
export const ATTENTION_KEEP_S = 30 * 86400;
export const MAX_REMINDERS = 200;
export const MAX_SCHEDULED = 100;
export const MAX_SAVED_LATER = 500;
/** Reminders and scheduled posts are at most a year ahead. */
const MAX_AHEAD_S = 366 * 86400;

export function levelOf(sql: SqlStorage, account: string, room: string): Level {
  return (sql.exec<{ level: Level }>("SELECT level FROM room_prefs WHERE account = ? AND room = ?", account, room).toArray()[0]?.level) ?? "follow";
}

/** Records a main-list message (posts, broadcast replies, system messages) for unread counts. */
export function logActivity(sql: SqlStorage, a: ChatActivity) {
  const nowS = Math.floor(Date.now() / 1000);
  if (a.kind === "delete" && a.target) {
    sql.exec("DELETE FROM room_log WHERE room = ? AND id = ?", a.room, a.target);
    sql.exec("DELETE FROM notifications WHERE room = ? AND message_id = ?", a.room, a.target);
    return;
  }
  if (a.kind === "post" || a.kind === "system" || (a.kind === "reply" && a.broadcast)) {
    sql.exec("INSERT OR IGNORE INTO room_log (room, id, author, time) VALUES (?, ?, ?, ?)", a.room, a.id, a.author, a.time);
  }
  sql.exec("DELETE FROM room_log WHERE time < ?", nowS - ATTENTION_KEEP_S);
  sql.exec("DELETE FROM notifications WHERE time < ?", nowS - ATTENTION_KEEP_S);
}

/** Auto-follows: authors follow their own posts' threads, repliers and members mentioned in a thread follow it. */
export function autoFollow(sql: SqlStorage, room: string, root: string, accounts: string[]) {
  const now = Math.floor(Date.now() / 1000);
  for (const a of accounts) sql.exec("INSERT OR IGNORE INTO thread_follows (room, root, account, state, time) VALUES (?, ?, ?, 'auto', ?)", room, root, a, now);
}

export function setFollow(sql: SqlStorage, room: string, root: string, account: string, on: boolean) {
  sql.exec("INSERT INTO thread_follows (room, root, account, state, time) VALUES (?, ?, ?, ?, ?) ON CONFLICT(room, root, account) DO UPDATE SET state = excluded.state, time = excluded.time",
    room, root, account, on ? "follow" : "unfollow", Math.floor(Date.now() / 1000));
}

export function threadFollowers(sql: SqlStorage, room: string, root: string): string[] {
  return sql.exec<{ account: string }>("SELECT account FROM thread_follows WHERE room = ? AND root = ? AND state != 'unfollow'", room, root).toArray().map((r) => r.account);
}

export function isFollowing(sql: SqlStorage, room: string, root: string, account: string): boolean {
  return sql.exec("SELECT 1 FROM thread_follows WHERE room = ? AND root = ? AND account = ? AND state != 'unfollow'", room, root, account).toArray().length > 0;
}

export interface Recipient { account: string; reason: Reason }

/**
 * Who a post or reply notifies, each once for the strongest reason (spec/chat.md §8.2):
 * DM members (`dm`); members named with `@handle` who can see the room (`mention`); with
 * `@here`, `@channel` or `@everyone`, the room's members who follow it (`channel`); and a
 * reply's thread followers (`thread`). Never the author; nobody who ignores the room; members
 * who mute it only for `@handle` mentions.
 */
export function recipients(sql: SqlStorage, a: ChatActivity, o: {
  roomKind: "channel" | "dm";
  /** Accounts who joined the room (channel members, DM members). */
  joined: string[];
  /** Accounts who may read the room. */
  canSee: (account: string) => boolean;
  accountOf: (handle: string) => string | null;
}): Recipient[] {
  const out = new Map<string, Reason>();
  const rank = (r: Reason) => REASONS.indexOf(r as (typeof REASONS)[number]);
  const add = (account: string | null, reason: Reason) => {
    if (!account || account === a.author || !o.canSee(account)) return;
    const prev = out.get(account);
    if (prev === undefined || rank(reason) < rank(prev)) out.set(account, reason);
  };
  if (o.roomKind === "dm") for (const m of o.joined) add(m, "dm");
  const keywords: string[] = a.mentions.filter((h) => h === "here" || h === "channel" || h === "everyone");
  for (const h of a.mentions) if (!keywords.includes(h)) add(o.accountOf(h), "mention");
  if (keywords.length && o.roomKind === "channel") for (const m of o.joined) add(m, "channel");
  if (a.kind === "reply" && a.thread) for (const m of threadFollowers(sql, a.room, a.thread)) add(m, "thread");
  const result: Recipient[] = [];
  for (const [account, reason] of out) {
    const level = levelOf(sql, account, a.room);
    if (level === "ignore") continue;
    if (level === "mute" && reason !== "mention") continue;
    result.push({ account, reason });
  }
  return result;
}

export interface RoomUnread {
  room: string;
  level: Level;
  /** Main-list messages after the read cursor, not counting the member's own. */
  unread: number;
  /** Unacknowledged mention, DM and @channel notifications (in the main list or a thread). */
  mentions: number;
  /** Unacknowledged notifications about replies in threads the member follows. */
  threads: number;
  last_read: string | null;
  last_id: string | null;
}

/** Unread state for one member's rooms (`joinedAt` in ms decides where a never-read room starts). */
export function unreadFor(sql: SqlStorage, account: string, rooms: { room: string; joinedAt: number }[]): RoomUnread[] {
  return rooms.map(({ room, joinedAt }) => {
    const level = levelOf(sql, account, room);
    const cursor = sql.exec<{ last_read: string }>("SELECT last_read FROM read_cursors WHERE account = ? AND room = ?", account, room).toArray()[0]?.last_read ?? null;
    const last = sql.exec<{ id: string }>("SELECT id FROM room_log WHERE room = ? ORDER BY id DESC LIMIT 1", room).toArray()[0]?.id ?? null;
    const unread = level === "ignore" ? 0 : cursor
      ? sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM room_log WHERE room = ? AND id > ? AND (author IS NULL OR author != ?)", room, cursor, account).one().n
      : sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM room_log WHERE room = ? AND time >= ? AND (author IS NULL OR author != ?)", room, Math.floor(joinedAt / 1000), account).one().n;
    const counts = sql.exec<{ threads: number; mains: number }>(
      "SELECT COALESCE(SUM(CASE WHEN reason = 'thread' THEN 1 ELSE 0 END), 0) AS threads, COALESCE(SUM(CASE WHEN reason IN ('dm', 'mention', 'channel') THEN 1 ELSE 0 END), 0) AS mains FROM notifications WHERE account = ? AND room = ? AND acked = 0",
      account, room).one();
    return { room, level, unread, mentions: counts.mains, threads: counts.threads, last_read: cursor, last_id: last };
  });
}

/**
 * Moves a member's read cursor forward (never back) and marks the notifications it covers as
 * read: main-list ones up to `id`, or with `thread`, that thread's up to `id`. Returns the inbox
 * message ids to acknowledge, which stops their escalation.
 */
export function markRead(sql: SqlStorage, account: string, room: string, id: string, thread?: string): string[] {
  const ids: string[] = [];
  if (thread) {
    for (const r of sql.exec<{ inbox_id: string }>("SELECT inbox_id FROM notifications WHERE account = ? AND room = ? AND acked = 0 AND (thread = ? OR message_id = ?) AND message_id <= ?", account, room, thread, thread, id)) ids.push(r.inbox_id);
  } else {
    sql.exec("INSERT INTO read_cursors (account, room, last_read) VALUES (?, ?, ?) ON CONFLICT(account, room) DO UPDATE SET last_read = MAX(last_read, excluded.last_read)", account, room, id);
    for (const r of sql.exec<{ inbox_id: string }>("SELECT inbox_id FROM notifications WHERE account = ? AND room = ? AND acked = 0 AND thread IS NULL AND message_id <= ? AND reason != 'reminder'", account, room, id)) ids.push(r.inbox_id);
  }
  for (const i of ids) sql.exec("UPDATE notifications SET acked = 1 WHERE account = ? AND inbox_id = ?", account, i);
  return ids;
}

// ---------- notification envelopes ----------

const ROOM_LABEL = (room: string, dmLabel: string) => (room.startsWith("c_") ? `#${room.slice(2)}` : dmLabel);

/** The title of a notification, e.g. "@bob mentioned you in #general". */
export function notificationTitle(reason: Reason, by: string | undefined, room: string, dmLabel = "a direct message", emoji?: string): string {
  const who = by ? `@${by}` : "Someone";
  const where = ROOM_LABEL(room, dmLabel);
  switch (reason) {
    case "dm": return `${who} sent you a direct message`;
    case "mention": return `${who} mentioned you in ${where}`;
    case "channel": return `${who} notified ${where}`;
    case "thread": return `${who} replied to a thread in ${where}`;
    case "reaction": return `${who} reacted${emoji ? ` ${emoji}` : ""} to your message in ${where}`;
    case "reminder": return "Reminder";
    case "scheduled": return `Scheduled message to ${where}`;
  }
}

/** The app's link to a message: `/chat/@ws/channel/ID`, `?reply=ID` for a thread reply, `~id` for DMs. */
export function messageUrl(base: string, ws: string, room: string, id: string, thread?: string): string {
  const r = room.startsWith("c_") ? room.slice(2) : `~${room.slice(2)}`;
  return thread ? `${base}/chat/@${ws}/${r}/${thread}?reply=${id}` : `${base}/chat/@${ws}/${r}/${id}`;
}

// ---------- reminders and scheduled posts ----------

export interface ReminderView { id: string; at: number; text: string; room: string | null; message_id: string | null; target: "inbox" | "channel"; created_at: number; state: "pending" | "fired" | "canceled"; fired_at: number | null }
export interface ScheduledView { id: string; room: string; at: number; message: string; created_at: number; state: "pending" | "sent" | "failed" | "canceled"; message_id: string | null; error: string | null }
export interface SavedLaterView { id: string; room: string; message_id: string; text: string | null; status: "open" | "done"; created_at: number; updated_at: number }

/** The next time the workspace's alarm must run: the earliest pending reminder or scheduled post. */
export function nextDue(sql: SqlStorage): number | null {
  const r = sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM (SELECT at FROM reminders WHERE state = 'pending' UNION ALL SELECT at FROM scheduled WHERE state = 'pending')").one().at;
  return r ?? null;
}

const icsText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsTime = (t: number) => new Date(t * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
/** Folds content lines at 75 octets (RFC 5545 §3.1). */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let cur = "", n = 0;
  for (const ch of line) {
    const len = new TextEncoder().encode(ch).length;
    if (n + len > (parts.length ? 74 : 75)) { parts.push(cur); cur = ""; n = 0; }
    cur += ch;
    n += len;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

/** A member's pending reminders as an iCalendar feed (RFC 5545), each an event with an alarm. */
export function remindersIcs(ws: string, list: ReminderView[], link: (r: ReminderView) => string | null, now = Math.floor(Date.now() / 1000)): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SubEtha//Chat reminders//EN", "CALSCALE:GREGORIAN", `X-WR-CALNAME:SubEtha Chat reminders (@${ws})`];
  for (const r of list) {
    const url = link(r);
    lines.push("BEGIN:VEVENT", `UID:${r.id}@${ws}.chat.subetha`, `DTSTAMP:${icsTime(now)}`, `DTSTART:${icsTime(r.at)}`, `DTEND:${icsTime(r.at + 900)}`,
      `SUMMARY:${icsText(r.text)}`, ...(url ? [`URL:${url}`, `DESCRIPTION:${icsText(url)}`] : []),
      "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsText(r.text)}`, "TRIGGER:PT0S", "END:VALARM", "END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

export function scheduledTime(o: { at?: unknown; in_s?: unknown }): number {
  const now = Math.floor(Date.now() / 1000);
  let at: number;
  if (o.in_s !== undefined && o.at !== undefined) throw rpcError("bad_request", "pass at or in_s, not both");
  if (o.in_s !== undefined) {
    if (!Number.isInteger(o.in_s) || (o.in_s as number) < 0) throw rpcError("bad_request", "in_s must be a whole number of seconds ≥ 0");
    at = now + (o.in_s as number);
  } else if (typeof o.at === "number" && Number.isInteger(o.at)) at = o.at;
  else if (typeof o.at === "string") {
    const natural = parseNaturalTime(o.at, now * 1000);
    if (natural !== null) at = natural;
    else if (!Number.isNaN(Date.parse(o.at))) at = Math.floor(Date.parse(o.at) / 1000);
    else throw rpcError("bad_request", "at must be Unix seconds, an RFC 3339 time, or a natural-language time (e.g. 'tomorrow at 9am', 'in 20m')");
  } else throw rpcError("bad_request", "at (Unix seconds, RFC 3339, or natural-language time) or in_s is required");
  if (at < now - 60) throw rpcError("bad_request", "that time has passed");
  if (at > now + MAX_AHEAD_S) throw rpcError("bad_request", "at most a year ahead");
  return Math.max(at, now);
}

export function reminderView(r: Record<string, SqlStorageValue>): ReminderView {
  return { id: r.id as string, at: r.at as number, text: r.text as string, room: (r.room as string | null) ?? null, message_id: (r.message_id as string | null) ?? null, target: (r.target === "channel" ? "channel" : "inbox"), created_at: r.created_at as number, state: r.state as ReminderView["state"], fired_at: (r.fired_at as number | null) ?? null };
}

export function laterView(r: Record<string, SqlStorageValue>): SavedLaterView {
  return {
    id: r.id as string,
    room: r.room as string,
    message_id: r.message_id as string,
    text: (r.text as string | null) ?? null,
    status: (r.status === "done" ? "done" : "open"),
    created_at: r.created_at as number,
    updated_at: r.updated_at as number,
  };
}

export function scheduledView(r: Record<string, SqlStorageValue>): ScheduledView {
  const body = JSON.parse(r.body as string) as Envelope;
  return { id: r.id as string, room: r.room as string, at: r.at as number, message: body.message ?? "", created_at: r.created_at as number, state: r.state as ScheduledView["state"], message_id: (r.message_id as string | null) ?? null, error: (r.error as string | null) ?? null };
}
