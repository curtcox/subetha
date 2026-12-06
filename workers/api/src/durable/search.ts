// SearchDO: one per workspace, the keyword index of its rooms (spec/chat.md §10.2, CHAT_PLAN.md
// C8). SQLite FTS5 over an external-content table of messages' plain text; rooms send it their
// posts, replies, edits and deletes (topic-search.ts). It doesn't decide who may read what: the
// relay passes the rooms the searcher can read, and only those are searched. Rowids follow
// message time (from the ULID), so "newest first" walks the index backwards without sorting.
import { DurableObject } from "cloudflare:workers";
import { searchMatch, type ChatSearchQuery } from "@subetha/sdk/chat";
import { ulidTime } from "@subetha/sdk/protocol";
import { actionPriceMicros, rentNanos, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { asResult, rpcError, type RpcResult } from "../errors.ts";
import { accountTier } from "../accounts.ts";
import { accountStub } from "./account.ts";
import {
  SEARCH_FLAG_AUDIO, SEARCH_FLAG_FILE, SEARCH_FLAG_IMAGE, SEARCH_FLAG_LINK, SEARCH_FLAG_PDF, SEARCH_FLAG_REPLY, SEARCH_FLAG_VIDEO, type SearchDoc, type SearchOp,
} from "./topic-search.ts";
import type { Env } from "../types.ts";

const PRICES = prices as unknown as PriceTable;
const DAY_MS = 86_400_000;
/** Most results a page returns, and how deep relevance-ordered paging goes. */
export const MAX_SEARCH_LIMIT = 100;
export const MAX_RELEVANT_OFFSET = 1000;
const MARK_OPEN = "", MARK_CLOSE = "";
const HAS_FLAG: Record<string, number> = {
  link: SEARCH_FLAG_LINK, file: SEARCH_FLAG_FILE, image: SEARCH_FLAG_IMAGE, video: SEARCH_FLAG_VIDEO, audio: SEARCH_FLAG_AUDIO, pdf: SEARCH_FLAG_PDF,
};
const KEYWORDS = ["here", "channel", "everyone"];

const SCHEMA = `CREATE TABLE IF NOT EXISTS docs (rowid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, room TEXT NOT NULL, thread TEXT, kind TEXT NOT NULL, author TEXT, handle TEXT, time INTEGER NOT NULL, flags INTEGER NOT NULL, text TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS docs_room ON docs(room, rowid);
  CREATE INDEX IF NOT EXISTS docs_handle ON docs(handle, rowid);
  CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, content='docs', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
  CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS doc_mentions (rowid INTEGER NOT NULL, handle TEXT NOT NULL, PRIMARY KEY (handle, rowid)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS doc_mentions_rowid ON doc_mentions(rowid);`;

export interface SearchHit {
  id: string; room: string; thread?: string; kind: string; author: string | null; handle?: string; time: number; snippet: string; marks: [number, number][];
  /** The index's rowid: message time in ms × 1024, so it orders hits from any workspace's index by time. */
  rid: number;
  /** BM25 (lower ranks higher), when ordered by relevance. */
  score?: number;
}
export interface SearchParams {
  /** Rooms the searcher may read (and where search is on). */
  rooms: string[];
  /** `mentions` holds handles as the workspace resolved them (keywords as they are). */
  query: ChatSearchQuery;
  /** For to:me: the searcher's handle, and the rooms they're in, where @here/@channel/@everyone count. */
  to?: { handle: string; rooms: string[] };
  sort: "recent" | "relevant";
  limit: number;
  cursor?: string;
  /** Charged for the query (the workspace owner). */
  payer: string;
}

/** A rowid that sorts like the message's time: ULID milliseconds × 1024 plus a little of the id. */
function rowidOf(id: string): number {
  let h = 0;
  for (const ch of id.slice(10)) h = (h * 31 + ch.charCodeAt(0)) & 1023;
  let ms: number;
  try { ms = ulidTime(id); } catch { ms = 0; }
  return ms * 1024 + h;
}

/** Turns FTS5 snippet markers into plain text and [start, end) ranges. */
export function marksOf(s: string): { snippet: string; marks: [number, number][] } {
  let out = "";
  const marks: [number, number][] = [];
  let open = -1;
  for (const ch of s) {
    if (ch === MARK_OPEN) open = out.length;
    else if (ch === MARK_CLOSE) { if (open >= 0) marks.push([open, out.length]); open = -1; }
    else out += ch;
  }
  return { snippet: out, marks };
}

/** The start of a long message, for results matched only by filters. */
function head(text: string): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > 200 ? chars.slice(0, 199).join("") + "…" : chars.join("");
}

export class SearchDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(SCHEMA);
  }

  private kvGet<T>(k: string): T | null {
    const r = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
    return r ? (JSON.parse(r.v) as T) : null;
  }
  private kvPut(k: string, v: unknown) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v));
  }

  /**
   * Applies a room's puts (insert or replace, keeping the rowid), re-puts (replace only: a room
   * refreshing what it sent before) and deletes. `added` counts ids the index didn't have, which
   * are what the room is charged for. `owner` pays the index's rent.
   */
  async index(owner: string, ops: SearchOp[]): Promise<RpcResult<{ put: number; added: number; deleted: number }>> {
    return asResult(async () => {
      let put = 0, added = 0, deleted = 0;
      this.ctx.storage.transactionSync(() => {
        for (const o of ops) {
          if (o.op === "del") { if (this.remove(o.id.toUpperCase())) deleted++; continue; }
          const r = this.put(o.doc, o.op === "reput");
          if (r !== "skipped") put++;
          if (r === "added") added++;
        }
        this.kvPut("owner", owner);
      });
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
      return { put, added, deleted };
    });
  }

  private remove(id: string): boolean {
    const old = this.sql.exec<{ rowid: number; text: string }>("SELECT rowid, text FROM docs WHERE id = ?", id).toArray()[0];
    if (!old) return false;
    this.unlink(old.rowid, old.text);
    return true;
  }

  /** Takes a doc's row, its text and its mentions out of the index. */
  private unlink(rowid: number, text: string) {
    this.sql.exec("INSERT INTO fts (fts, rowid, text) VALUES ('delete', ?, ?)", rowid, text);
    this.sql.exec("DELETE FROM docs WHERE rowid = ?", rowid);
    this.sql.exec("DELETE FROM doc_mentions WHERE rowid = ?", rowid);
  }

  private put(d: SearchDoc, onlyIfThere = false): "added" | "replaced" | "skipped" {
    const id = d.id.toUpperCase();
    const old = this.sql.exec<{ rowid: number; text: string }>("SELECT rowid, text FROM docs WHERE id = ?", id).toArray()[0];
    if (!old && onlyIfThere) return "skipped";
    let rowid = old?.rowid;
    if (old) {
      this.unlink(old.rowid, old.text);
    } else {
      rowid = rowidOf(id);
      while (this.sql.exec("SELECT 1 FROM docs WHERE rowid = ?", rowid).toArray().length) rowid++;
    }
    this.sql.exec("INSERT INTO docs (rowid, id, room, thread, kind, author, handle, time, flags, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      rowid!, id, d.room, d.thread ?? null, d.kind, d.author, d.handle ?? null, d.time, d.flags, d.text);
    this.sql.exec("INSERT INTO fts (rowid, text) VALUES (?, ?)", rowid!, d.text);
    for (const m of new Set(d.mentions ?? [])) this.sql.exec("INSERT OR IGNORE INTO doc_mentions (rowid, handle) VALUES (?, ?)", rowid!, m.toLowerCase());
    return old ? "replaced" : "added";
  }

  /** Removes a room's messages (the room was deleted). */
  async dropRoom(room: string): Promise<number> {
    const ids = this.sql.exec<{ id: string }>("SELECT id FROM docs WHERE room = ?", room).toArray();
    this.ctx.storage.transactionSync(() => { for (const { id } of ids) this.remove(id); });
    return ids.length;
  }

  /** Forgets everything (the workspace was deleted). */
  async destroy(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM docs");
      this.sql.exec("DELETE FROM doc_mentions");
      this.sql.exec("INSERT INTO fts (fts) VALUES ('delete-all')");
      this.sql.exec("DELETE FROM kv");
    });
    await this.ctx.storage.deleteAlarm();
  }

  async stats(): Promise<{ docs: number; bytes: number; unpaid: boolean }> {
    return { docs: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM docs").one().n, bytes: this.sql.databaseSize, unpaid: !!this.kvGet<boolean>("unpaid") };
  }

  /** One page of results, newest first or by relevance (BM25). */
  async search(p: SearchParams): Promise<RpcResult<{ results: SearchHit[]; has_more: boolean; cursor?: string }>> {
    return asResult(async () => {
      if (this.kvGet<boolean>("unpaid")) throw rpcError("insufficient_balance", "the workspace owner's balance doesn't cover the search index");
      const price = actionPriceMicros(PRICES, "chat_search_query", await accountTier(this.env, p.payer));
      const c = await accountStub(this.env, p.payer).charge(price, `chat_search:${crypto.randomUUID()}`, null, { tokenDaily: null, tokenTotal: null });
      if (!c.ok) throw rpcError(c.code === "insufficient_balance" ? "insufficient_balance" : "spend_cap_exceeded", c.code === "insufficient_balance" ? "the workspace owner's balance is too low to search" : "the workspace owner's spending is capped or paused");
      return this.query(p);
    });
  }

  /** The query itself (no charge): used by search() and by tests and benchmarks. */
  query(p: Omit<SearchParams, "payer">): { results: SearchHit[]; has_more: boolean; cursor?: string } {
    const limit = Math.max(1, Math.min(p.limit, MAX_SEARCH_LIMIT));
    if (!p.rooms.length || (p.query.toMe && !p.to)) return { results: [], has_more: false };
    const q = p.query;
    const { match, exclude } = searchMatch(q.terms);
    const where: string[] = [], args: unknown[] = [];
    where.push(`d.room IN (${p.rooms.map(() => "?").join(", ")})`);
    args.push(...p.rooms);
    if (q.from.length) { where.push(`d.handle IN (${q.from.map(() => "?").join(", ")})`); args.push(...q.from); }
    if (q.since !== undefined) { where.push("d.time >= ?"); args.push(q.since); }
    if (q.until !== undefined) { where.push("d.time < ?"); args.push(q.until); }
    for (const h of q.has) if (HAS_FLAG[h]) where.push(`(d.flags & ${HAS_FLAG[h]}) != 0`);
    const mentions = q.mentions ?? [];
    if (mentions.length) { where.push(`d.rowid IN (SELECT rowid FROM doc_mentions WHERE handle IN (${mentions.map(() => "?").join(", ")}))`); args.push(...mentions.map((m) => m.toLowerCase())); }
    if (q.toMe && p.to) {
      const near = p.to.rooms.length
        ? ` OR (d.room IN (${p.to.rooms.map(() => "?").join(", ")}) AND d.rowid IN (SELECT rowid FROM doc_mentions WHERE handle IN (${KEYWORDS.map(() => "?").join(", ")})))`
        : "";
      where.push(`(d.rowid IN (SELECT rowid FROM doc_mentions WHERE handle = ?)${near})`);
      args.push(p.to.handle.toLowerCase(), ...(p.to.rooms.length ? [...p.to.rooms, ...KEYWORDS] : []));
    }
    // is:thread and is:root are one group (both: no narrowing); is:system narrows on its own.
    const replies = q.is.includes("thread"), roots = q.is.includes("root");
    if (replies && !roots) where.push(`(d.flags & ${SEARCH_FLAG_REPLY}) != 0`);
    if (roots && !replies) where.push(`(d.flags & ${SEARCH_FLAG_REPLY}) = 0`);
    if (q.is.includes("system")) where.push("d.kind = 'system'");
    const relevant = p.sort === "relevant" && !!match;
    let offset = 0;
    if (p.cursor) {
      if (relevant) {
        offset = /^o\d{1,4}$/.test(p.cursor) ? Number(p.cursor.slice(1)) : NaN;
        if (!Number.isInteger(offset) || offset > MAX_RELEVANT_OFFSET) throw rpcError("bad_request", "cursor isn't from this search");
      } else {
        if (!/^r\d{1,20}$/.test(p.cursor)) throw rpcError("bad_request", "cursor isn't from this search");
        where.push("d.rowid < ?");
        args.push(Number(p.cursor.slice(1)));
      }
    }
    const cols = "d.rowid AS rid, d.id, d.room, d.thread, d.kind, d.author, d.handle, d.time";
    let rows: (Omit<SearchHit, "snippet" | "marks" | "score"> & { snip: string; thread: string | null; handle: string | null; score?: number })[];
    if (match) {
      rows = this.sql.exec<never>(
        `SELECT ${cols}, snippet(fts, 0, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 24) AS snip${relevant ? ", bm25(fts) AS score" : ""} FROM fts JOIN docs d ON d.rowid = fts.rowid
         WHERE fts MATCH ? AND ${where.join(" AND ")} ORDER BY ${relevant ? "bm25(fts), fts.rowid DESC" : "fts.rowid DESC"} LIMIT ? OFFSET ?`,
        match, ...args, limit + 1, offset,
      ).toArray();
    } else {
      if (exclude) { where.push("d.rowid NOT IN (SELECT rowid FROM fts WHERE fts MATCH ?)"); args.push(exclude); }
      rows = this.sql.exec<never>(`SELECT ${cols}, d.text AS snip FROM docs d WHERE ${where.join(" AND ")} ORDER BY d.rowid DESC LIMIT ?`, ...args, limit + 1).toArray();
    }
    const has_more = rows.length > limit;
    const page = rows.slice(0, limit);
    const results = page.map((r) => {
      const { snippet, marks } = match ? marksOf(r.snip) : { snippet: head(r.snip), marks: [] as [number, number][] };
      return { id: r.id, room: r.room, ...(r.thread ? { thread: r.thread } : {}), kind: r.kind, author: r.author, ...(r.handle ? { handle: r.handle } : {}), time: r.time, snippet, marks, rid: r.rid, ...(typeof r.score === "number" ? { score: r.score } : {}) };
    });
    const cursor = has_more ? (relevant ? (offset + limit <= MAX_RELEVANT_OFFSET ? `o${offset + limit}` : undefined) : `r${page[page.length - 1]!.rid}`) : undefined;
    return { results, has_more: has_more && cursor !== undefined, ...(cursor ? { cursor } : {}) };
  }

  /** Daily: the index's storage rent, paid by the workspace owner. */
  override async alarm() {
    const owner = this.kvGet<string>("owner");
    const docs = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM docs").one().n;
    if (!owner || !docs) return;
    const now = Date.now();
    const last = this.kvGet<number>("rent_at") ?? now;
    const days = Math.max(0, now - last) / DAY_MS;
    if (days > 0) {
      const tier = await accountTier(this.env, owner).catch(() => tierFor(PRICES, 0));
      const micros = Math.ceil(rentNanos(PRICES, "chat_search_mb_day", (this.sql.databaseSize / 1_048_576) * days, tier) / 1000);
      if (micros > 0) {
        const c = await accountStub(this.env, owner).charge(micros, `chat_search_rent:${this.ctx.id.toString()}:${now}`, null, { tokenDaily: null, tokenTotal: null });
        this.kvPut("unpaid", !c.ok);
      }
    }
    this.kvPut("rent_at", now);
    await this.ctx.storage.setAlarm(now + DAY_MS);
  }
}

export function searchStub(env: Env, workspace: string) {
  return env.SEARCH.get(env.SEARCH.idFromName(workspace.replace(/^@/, "")));
}
