// A chat room's side of workspace search (spec/chat.md §10.2, CHAT_PLAN.md C8): what to index,
// queued in an outbox inside the publish transaction so nothing is lost, and sent to the
// workspace's SearchDO after (and from the alarm, until it gets through).
import { parse, toPlainText } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import type { ChatAccess, ChatMessageView } from "../chat/types.ts";
import type { RoomArchive } from "./topic-archive.ts";
import { chatMessage } from "./topic-chat.ts";

export const SEARCH_OUTBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS chat_search_outbox (n INTEGER PRIMARY KEY AUTOINCREMENT, op TEXT NOT NULL, id TEXT NOT NULL, doc TEXT);`;
export const SEARCH_TABLES = ["chat_search_outbox"];
/** Outbox rows sent per SearchDO call. */
export const SEARCH_FLUSH_BATCH = 500;
/** Characters of a message the index keeps. */
export const SEARCH_TEXT_MAX = 8000;

export const SEARCH_FLAG_LINK = 1;
export const SEARCH_FLAG_FILE = 2;
export const SEARCH_FLAG_REPLY = 4;
/** Attachment kinds (spec/chat.md §10.2): has:image, has:video, has:audio, has:pdf. */
export const SEARCH_FLAG_IMAGE = 8;
export const SEARCH_FLAG_VIDEO = 16;
export const SEARCH_FLAG_AUDIO = 32;
export const SEARCH_FLAG_PDF = 64;
/** Its author denied AI features (`chat.deny: ["ai_transforms"]`): never embedded for search by meaning. */
export const SEARCH_FLAG_NO_AI = 128;
/**
 * What the index holds of each message. Version 2 added mentions and attachment kinds, version 3
 * whether its author denied AI features; rooms
 * indexed before re-send their messages (TopicDO chatHousekeeping), which the index takes only for
 * messages it already has.
 */
export const SEARCH_INDEX_VERSION = 3;

/** One message as the index stores it. */
export interface SearchDoc {
  id: string; room: string; thread?: string; kind: string; author: string | null; handle?: string; time: number; text: string; flags: number;
  /** Handles the message mentions, and the keywords here, channel and everyone (spec/chat.md §3.2). */
  mentions?: string[];
}
/** `reput` refreshes a message the index already has (and does nothing otherwise). */
export type SearchOp = { op: "put"; doc: SearchDoc } | { op: "reput"; doc: SearchDoc } | { op: "del"; id: string };

const LINK_RE = /\bhttps?:\/\/\S/i;
const KIND_BY_EXT: Record<string, number> = {
  png: SEARCH_FLAG_IMAGE, jpg: SEARCH_FLAG_IMAGE, jpeg: SEARCH_FLAG_IMAGE, gif: SEARCH_FLAG_IMAGE, webp: SEARCH_FLAG_IMAGE, avif: SEARCH_FLAG_IMAGE, heic: SEARCH_FLAG_IMAGE, svg: SEARCH_FLAG_IMAGE, bmp: SEARCH_FLAG_IMAGE,
  mp4: SEARCH_FLAG_VIDEO, mov: SEARCH_FLAG_VIDEO, webm: SEARCH_FLAG_VIDEO, mkv: SEARCH_FLAG_VIDEO, m4v: SEARCH_FLAG_VIDEO,
  mp3: SEARCH_FLAG_AUDIO, m4a: SEARCH_FLAG_AUDIO, wav: SEARCH_FLAG_AUDIO, ogg: SEARCH_FLAG_AUDIO, oga: SEARCH_FLAG_AUDIO, opus: SEARCH_FLAG_AUDIO, flac: SEARCH_FLAG_AUDIO, aac: SEARCH_FLAG_AUDIO,
  pdf: SEARCH_FLAG_PDF,
};

/** An attachment's kind flag: from its media type, else from its name's extension. */
export function attachmentKind(a: { type?: unknown; name?: unknown }): number {
  const type = typeof a.type === "string" ? a.type.toLowerCase().split(";")[0]!.trim() : "";
  if (type.startsWith("image/")) return SEARCH_FLAG_IMAGE;
  if (type.startsWith("video/")) return SEARCH_FLAG_VIDEO;
  if (type.startsWith("audio/")) return SEARCH_FLAG_AUDIO;
  if (type === "application/pdf") return SEARCH_FLAG_PDF;
  if (type && type !== "application/octet-stream") return 0;
  const ext = typeof a.name === "string" ? /\.([a-z0-9]{1,5})$/i.exec(a.name)?.[1]?.toLowerCase() : undefined;
  return ext ? KIND_BY_EXT[ext] ?? 0 : 0;
}

/** The indexable form of a message, or null (deleted, encrypted, nothing to find). */
export function searchDocOf(room: string, v: ChatMessageView): SearchDoc | null {
  if (v.deleted_at !== undefined || v.enc !== undefined) return null;
  if (v.kind !== "post" && v.kind !== "reply" && v.kind !== "system") return null;
  const msg = typeof v.message === "string" ? v.message : "";
  let text = v.content_type === "text/plain" ? msg : msg ? toPlainText(parse(msg)) : "";
  const files = (Array.isArray(v.attachments) ? v.attachments : []) as { name?: string; type?: string }[];
  const names = files.map((a) => a.name).filter((n): n is string => typeof n === "string");
  if (typeof v.title === "string" && v.title) text = `${v.title}\n${text}`;
  if (names.length) text = `${text}${text ? "\n" : ""}${names.join(" ")}`;
  text = text.trim();
  if (!text) return null;
  const from = v.from as { account?: string; handle?: string } | undefined;
  let flags = (LINK_RE.test(msg) ? SEARCH_FLAG_LINK : 0) | (files.length ? SEARCH_FLAG_FILE : 0) | (v.kind === "reply" ? SEARCH_FLAG_REPLY : 0);
  for (const f of files) flags |= attachmentKind(f);
  if (v.deny?.includes("ai_transforms")) flags |= SEARCH_FLAG_NO_AI;
  const mentions = [...new Set((Array.isArray(v.mentions) ? v.mentions : []).filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase()))].slice(0, 60);
  return {
    id: v.id, room, ...(v.thread ? { thread: v.thread } : {}), kind: v.kind, author: from?.account ?? null, ...(from?.handle ? { handle: from.handle } : {}),
    time: v.time, text: [...text].slice(0, SEARCH_TEXT_MAX).join(""), flags, ...(mentions.length ? { mentions } : {}),
  };
}

export function queueSearchPut(sql: SqlStorage, doc: SearchDoc) {
  sql.exec("INSERT INTO chat_search_outbox (op, id, doc) VALUES ('put', ?, ?)", doc.id, JSON.stringify(doc));
}
/** A refresh for a message the index may already have (the version 2 backfill). */
function queueSearchReput(sql: SqlStorage, doc: SearchDoc) {
  sql.exec("INSERT INTO chat_search_outbox (op, id, doc) VALUES ('reput', ?, ?)", doc.id, JSON.stringify(doc));
}
export function queueSearchDel(sql: SqlStorage, id: string) {
  sql.exec("INSERT INTO chat_search_outbox (op, id, doc) VALUES ('del', ?, NULL)", id);
}

export function pendingSearch(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM chat_search_outbox LIMIT 1").toArray().length > 0;
}

/** The next batch to send, oldest first. */
export function searchBatch(sql: SqlStorage): { last: number; ops: SearchOp[] } | null {
  const rows = sql.exec<{ n: number; op: string; id: string; doc: string | null }>("SELECT * FROM chat_search_outbox ORDER BY n LIMIT ?", SEARCH_FLUSH_BATCH).toArray();
  if (!rows.length) return null;
  return {
    last: rows[rows.length - 1]!.n,
    ops: rows.map((r): SearchOp => (r.op === "put" || r.op === "reput" ? { op: r.op, doc: JSON.parse(r.doc!) as SearchDoc } : { op: "del", id: r.id })),
  };
}

export function ackSearch(sql: SqlStorage, last: number) {
  sql.exec("DELETE FROM chat_search_outbox WHERE n <= ?", last);
}

const REINDEX_HOT = 2000;
const REINDEX_SEGMENTS = 4;

interface ReindexChatSearch {
  storage: DurableObjectStorage;
  topic: string;
  room: string;
  version: number;
  canIndex(deny?: readonly string[]): boolean;
  archive(): RoomArchive;
  read<T>(key: string): T | null;
  write(key: string, value: unknown): void;
}

/** Queues the index change a stored chat event makes (inside the publish transaction). */
export function queueChatSearchChange(
  sql: SqlStorage, topic: string, a: ChatAccess | null, env: Envelope, canIndex: (deny?: readonly string[]) => boolean,
) {
  const c = env.chat;
  if (!c || !a || (a.kind !== "channel" && a.kind !== "dm")) return;
  if (c.kind === "delete") { if (c.target) queueSearchDel(sql, c.target.toUpperCase()); return; }
  const id = c.kind === "edit" ? c.target?.toUpperCase() : c.kind === "post" || c.kind === "reply" || c.kind === "system" ? env.id!.toUpperCase() : null;
  if (!id) return;
  const v = chatMessage(sql, topic, id);
  if (!v) return;
  const doc = canIndex(v.deny) ? searchDocOf(a.room, v) : null;
  if (doc) queueSearchPut(sql, doc);
  else if (c.kind === "edit") queueSearchDel(sql, id);
}

/**
 * Brings the room's part of the index up to SEARCH_INDEX_VERSION, a batch per alarm: hot messages
 * by id, then archive segments. A room never indexed puts its hot messages (charged as new); one
 * indexed before re-puts them, and its archived messages, which the index takes only where it
 * already has them, without charge. Deleted messages are skipped.
 */
export async function reindexChatSearch(options: ReindexChatSearch): Promise<void> {
  const { storage, topic, room, version, canIndex, read, write } = options;
  const { sql } = storage;
  if (version >= SEARCH_INDEX_VERSION) return;
  const queue = (v: ChatMessageView | null) => {
    const doc = v && canIndex(v.deny) ? searchDocOf(room, v) : null;
    if (doc) (version === 0 ? queueSearchPut : queueSearchReput)(sql, doc);
  };
  let hot = read<string>("search_reindex_hot") ?? "";
  if (hot !== "~") {
    storage.transactionSync(() => {
      const ids = sql.exec<{ id: string }>("SELECT id FROM chat_messages WHERE kind IN ('post', 'reply', 'system') AND deleted_at IS NULL AND id > ? ORDER BY id LIMIT ?", hot, REINDEX_HOT).toArray();
      for (const { id } of ids) queue(chatMessage(sql, topic, id));
      hot = ids.length < REINDEX_HOT ? "~" : ids[ids.length - 1]!.id;
      write("search_reindex_hot", hot);
    });
    if (hot !== "~") return;
  }
  const archive = version === 0 ? null : options.archive();
  let done = !archive?.available || !archive.has();
  if (archive && !done) {
    const after = read<number>("search_reindex_seg") ?? 0;
    const segs = sql.exec<{ seg: number }>("SELECT seg FROM chat_archive_segments WHERE seg > ? ORDER BY seg LIMIT ?", after, REINDEX_SEGMENTS).toArray().map((r) => r.seg);
    for (const seg of segs) {
      // A segment that can't be read is passed over: its messages keep what the index had.
      const views = await archive.segment(seg).catch((e) => { console.error("chat search reindex segment", topic, seg, e); return new Map<string, ChatMessageView>(); });
      storage.transactionSync(() => {
        const deleted = new Set(sql.exec<{ id: string }>("SELECT id FROM chat_archive WHERE seg = ? AND deleted_at IS NOT NULL", seg).toArray().map((r) => r.id));
        for (const v of views.values()) if (!deleted.has(v.id)) queue(v);
        write("search_reindex_seg", seg);
      });
    }
    done = segs.length < REINDEX_SEGMENTS;
  }
  if (done) {
    write("search_index_version", SEARCH_INDEX_VERSION);
    sql.exec("DELETE FROM kv WHERE k IN ('search_reindex_hot', 'search_reindex_seg', 'search_backfilled')");
  }
}
