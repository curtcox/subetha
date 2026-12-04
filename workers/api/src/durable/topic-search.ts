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

/** One message as the index stores it. */
export interface SearchDoc {
  id: string; room: string; thread?: string; kind: string; author: string | null; handle?: string; time: number; text: string; flags: number;
}
export type SearchOp = { op: "put"; doc: SearchDoc } | { op: "del"; id: string };

const LINK_RE = /\bhttps?:\/\/\S/i;

/** The indexable form of a message, or null (deleted, encrypted, nothing to find). */
export function searchDocOf(room: string, v: ChatMessageView): SearchDoc | null {
  if (v.deleted_at !== undefined || v.enc !== undefined) return null;
  if (v.kind !== "post" && v.kind !== "reply" && v.kind !== "system") return null;
  const msg = typeof v.message === "string" ? v.message : "";
  let text = v.content_type === "text/plain" ? msg : msg ? toPlainText(parse(msg)) : "";
  const files = (Array.isArray(v.attachments) ? v.attachments : []) as { name?: string }[];
  const names = files.map((a) => a.name).filter((n): n is string => typeof n === "string");
  if (typeof v.title === "string" && v.title) text = `${v.title}\n${text}`;
  if (names.length) text = `${text}${text ? "\n" : ""}${names.join(" ")}`;
  text = text.trim();
  if (!text) return null;
  const from = v.from as { account?: string; handle?: string } | undefined;
  const flags = (LINK_RE.test(msg) ? SEARCH_FLAG_LINK : 0) | (files.length ? SEARCH_FLAG_FILE : 0) | (v.kind === "reply" ? SEARCH_FLAG_REPLY : 0);
  return {
    id: v.id, room, ...(v.thread ? { thread: v.thread } : {}), kind: v.kind, author: from?.account ?? null, ...(from?.handle ? { handle: from.handle } : {}),
    time: v.time, text: [...text].slice(0, SEARCH_TEXT_MAX).join(""), flags,
  };
}

export function queueSearchPut(sql: SqlStorage, doc: SearchDoc) {
  sql.exec("INSERT INTO chat_search_outbox (op, id, doc) VALUES ('put', ?, ?)", doc.id, JSON.stringify(doc));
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
    ops: rows.map((r) => (r.op === "put" ? { op: "put", doc: JSON.parse(r.doc!) as SearchDoc } : { op: "del", id: r.id })),
  };
}

export function ackSearch(sql: SqlStorage, last: number) {
  sql.exec("DELETE FROM chat_search_outbox WHERE n <= ?", last);
}
