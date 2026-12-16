// A chat room's side of workspace search (spec/chat.md §10.2, CHAT_PLAN.md C8): what to index,
// queued in an outbox inside the publish transaction so nothing is lost, and sent to the
// workspace's SearchDO after (and from the alarm, until it gets through).
import { parse, toPlainText } from "@subetha/sdk/chat";
import type { ChatMessageView } from "../chat/types.ts";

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
export function queueSearchReput(sql: SqlStorage, doc: SearchDoc) {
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
