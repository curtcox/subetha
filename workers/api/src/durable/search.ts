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
  SEARCH_FLAG_AUDIO, SEARCH_FLAG_FILE, SEARCH_FLAG_IMAGE, SEARCH_FLAG_LINK, SEARCH_FLAG_NO_AI, SEARCH_FLAG_PDF, SEARCH_FLAG_REPLY, SEARCH_FLAG_VIDEO, type SearchDoc, type SearchOp,
} from "./topic-search.ts";
import { embed, EMBED_BATCH, EMBED_CALLS, EMBED_MODEL, EMBED_RETRY_MS, MAX_VECTORS, SEMANTIC_SCHEMA, similarity } from "./search-semantic.ts";
import { workspaceStub } from "./workspace.ts";
import type { Env } from "../types.ts";
import { ledgerRef } from "../ledger-refs.ts";

const PRICES = prices as unknown as PriceTable;
const DAY_MS = 86_400_000;
/** Minimum search-index rent (µ$) accrued before charging the owner (TASKS.md ^rent-billing-ledger-writes). */
export const SEARCH_RENT_BATCH_MICROS = 50;
const SEARCH_RENT_MAX_DAYS = 30;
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
    this.sql.exec(SEMANTIC_SCHEMA);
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
      await this.schedule();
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
    this.sql.exec("DELETE FROM vecs WHERE rowid = ?", rowid);
    this.sql.exec("DELETE FROM vec_todo WHERE doc = ?", rowid);
  }

  private put(d: SearchDoc, onlyIfThere = false): "added" | "replaced" | "skipped" {
    const id = d.id.toUpperCase();
    const old = this.sql.exec<{ rowid: number; text: string }>("SELECT rowid, text FROM docs WHERE id = ?", id).toArray()[0];
    if (!old && onlyIfThere) return "skipped";
    let rowid = old?.rowid;
    const embeddable = !!this.kvGet<boolean>("semantic") && !(d.flags & SEARCH_FLAG_NO_AI);
    // The same text keeps its embedding: a refresh isn't charged again.
    const vec = old && embeddable && old.text === d.text ? this.sql.exec<{ v: ArrayBuffer }>("SELECT v FROM vecs WHERE rowid = ?", old.rowid).toArray()[0]?.v : undefined;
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
    if (vec) this.sql.exec("INSERT INTO vecs (rowid, v) VALUES (?, ?)", rowid!, vec);
    else if (embeddable) this.sql.exec("INSERT OR REPLACE INTO vec_todo (doc) VALUES (?)", rowid!);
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
      this.sql.exec("DELETE FROM vecs");
      this.sql.exec("DELETE FROM vec_todo");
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
      const c = await accountStub(this.env, p.payer).charge(price, ledgerRef("chat_search", crypto.randomUUID()), null, { tokenDaily: null, tokenTotal: null });
      if (!c.ok) throw rpcError(c.code === "insufficient_balance" ? "insufficient_balance" : "spend_cap_exceeded", c.code === "insufficient_balance" ? "the workspace owner's balance is too low to search" : "the workspace owner's spending is capped or paused");
      return this.query(p);
    });
  }

  /**
   * Turns semantic search on (queueing the newest messages for embedding) or off (forgetting every
   * embedding at once). The workspace decides who may; `owner` pays for the embeddings.
   */
  async setSemantic(on: boolean, owner: string, workspace: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.kvPut("workspace", workspace);
      this.kvPut("owner", owner);
      this.kvPut("semantic", on);
      this.kvPut("embed_after", 0);
      if (on) this.queueMissing();
      else { this.sql.exec("DELETE FROM vecs"); this.sql.exec("DELETE FROM vec_todo"); }
    });
    await this.schedule();
  }

  async semanticStats(): Promise<{ on: boolean; embedded: number; waiting: number }> {
    const n = (t: string) => this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`).one().n;
    return { on: !!this.kvGet<boolean>("semantic"), embedded: n("vecs"), waiting: n("vec_todo") };
  }

  /** Queues the newest messages that have no embedding, all of them if the model changed. */
  private queueMissing() {
    if (this.kvGet<string>("embed_model") !== EMBED_MODEL) { this.sql.exec("DELETE FROM vecs"); this.kvPut("embed_model", EMBED_MODEL); }
    this.sql.exec(`INSERT OR IGNORE INTO vec_todo (doc) SELECT rowid FROM (SELECT rowid FROM docs WHERE (flags & ${SEARCH_FLAG_NO_AI}) = 0 ORDER BY rowid DESC LIMIT ?) WHERE rowid NOT IN (SELECT rowid FROM vecs) ORDER BY rowid DESC`, MAX_VECTORS);
  }

  /** The next alarm: when accrued rent reaches SEARCH_RENT_BATCH_MICROS (capped at 30 d), or sooner for embedding/unpaid retries. */
  private async schedule() {
    const now = Date.now();
    const docs = this.sql.exec("SELECT 1 FROM docs LIMIT 1").toArray().length > 0;
    const waiting = this.kvGet<boolean>("semantic") && this.sql.exec("SELECT 1 FROM vec_todo LIMIT 1").toArray().length > 0;
    let at: number | null = null;
    if (docs || this.kvGet<string>("owner")) {
      const last = this.kvGet<number>("rent_at") ?? now;
      let days = 1;
      if (!this.kvGet<boolean>("unpaid")) {
        const accrued = this.kvGet<number>("rent_nanos") ?? 0;
        const daily = rentNanos(PRICES, "chat_search_mb_day", Math.max(this.sql.databaseSize, 4096) / 1_048_576, "standard");
        days = Math.max(1, Math.min(SEARCH_RENT_MAX_DAYS, Math.ceil(Math.max(0, SEARCH_RENT_BATCH_MICROS * 1000 - accrued) / Math.max(1, daily))));
      }
      at = last + days * DAY_MS;
    }
    if (waiting) at = Math.min(at ?? Infinity, Math.max(now + 2000, this.kvGet<number>("embed_after") ?? 0));
    if (at === null) return;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(Math.max(at, now + 1));
  }

  /**
   * Embeds waiting messages, in the rooms the workspace says may be. The owner pays for each batch
   * before the model sees it, and gets it back if the model fails.
   */
  private async embedWaiting(): Promise<void> {
    const owner = this.kvGet<string>("owner");
    const ws = this.kvGet<string>("workspace");
    if (!this.kvGet<boolean>("semantic") || !owner || !ws || Date.now() < (this.kvGet<number>("embed_after") ?? 0)) return;
    const later = () => this.kvPut("embed_after", Date.now() + EMBED_RETRY_MS);
    const allowed = await workspaceStub(this.env, ws).semanticRooms().catch(() => null);
    if (!allowed?.ok) return later();
    const rooms = JSON.stringify(allowed.value);
    // Rooms that were since encrypted, or turned search off, lose their embeddings.
    const outside = "SELECT rowid FROM docs WHERE room NOT IN (SELECT value FROM json_each(?))";
    this.sql.exec(`DELETE FROM vecs WHERE rowid IN (${outside})`, rooms);
    this.sql.exec(`DELETE FROM vec_todo WHERE doc IN (${outside})`, rooms);
    for (let call = 0; call < EMBED_CALLS; call++) {
      const batch = this.sql.exec<{ n: number; doc: number; text: string }>("SELECT t.n, t.doc, d.text FROM vec_todo t JOIN docs d ON d.rowid = t.doc ORDER BY t.n LIMIT ?", EMBED_BATCH).toArray();
      if (!batch.length) break;
      const price = batch.length * actionPriceMicros(PRICES, "chat_semantic_index", await accountTier(this.env, owner));
      const ref = ledgerRef("chat_semantic_index", crypto.randomUUID());
      const account = accountStub(this.env, owner);
      if (!(await account.reserve(price, ref, null, {}, null, "sku=chat_semantic_index")).ok) return later();
      let vectors: Int8Array[];
      try { vectors = await embed(this.env, batch.map((b) => b.text)); } catch (e) {
        console.error("semantic index", ws, e);
        await account.release(ref);
        return later();
      }
      await account.settle(ref, price);
      this.ctx.storage.transactionSync(() => {
        batch.forEach((b, i) => {
          // Gone from the queue, or queued anew: the message was deleted or edited, or the feature turned off, meanwhile.
          if (!this.sql.exec("SELECT 1 FROM vec_todo WHERE n = ?", b.n).toArray().length) return;
          this.sql.exec("INSERT OR REPLACE INTO vecs (rowid, v) VALUES (?, ?)", b.doc, vectors[i]!.buffer as ArrayBuffer);
          this.sql.exec("DELETE FROM vec_todo WHERE n = ?", b.n);
        });
      });
    }
    this.sql.exec("DELETE FROM vecs WHERE rowid <= (SELECT rowid FROM vecs ORDER BY rowid DESC LIMIT 1 OFFSET ?)", MAX_VECTORS);
  }

  /**
   * The messages closest in meaning to the query's words, closest first: one page, at most `limit`.
   * The query's filters and exclusions apply as they do to a keyword search.
   */
  async semantic(p: SearchParams): Promise<RpcResult<{ results: SearchHit[]; has_more: boolean }>> {
    return asResult(async () => {
      const words = p.query.terms.filter((t) => !t.negate).map((t) => t.text).join(" ").trim();
      if (!words) throw rpcError("bad_request", "searching by meaning needs some words, not only filters");
      if (p.cursor) throw rpcError("bad_request", "searching by meaning gives one page: raise limit instead");
      if (!this.kvGet<boolean>("semantic")) throw rpcError("mechanism_off", "searching by meaning is off in this workspace");
      if (this.kvGet<boolean>("unpaid")) throw rpcError("insufficient_balance", "the workspace owner's balance doesn't cover the search index");
      const price = actionPriceMicros(PRICES, "chat_semantic_query", await accountTier(this.env, p.payer));
      const ref = ledgerRef("chat_semantic_query", crypto.randomUUID());
      const account = accountStub(this.env, p.payer);
      const paid = await account.reserve(price, ref, null, {}, null, "sku=chat_semantic_query");
      if (!paid.ok) throw rpcError(paid.code, paid.code === "insufficient_balance" ? "the workspace owner's balance is too low to search" : "the workspace owner's spending is capped or paused");
      let q: Int8Array;
      try { [q] = (await embed(this.env, [words])) as [Int8Array]; } catch (e) {
        console.error("semantic query", e);
        await account.release(ref);
        throw rpcError("provider_unavailable", "searching by meaning isn't available right now: try a keyword search");
      }
      await account.settle(ref, price);
      const { where, args } = this.filters(p);
      const { exclude } = searchMatch(p.query.terms);
      if (exclude) { where.push("d.rowid NOT IN (SELECT rowid FROM fts WHERE fts MATCH ?)"); args.push(exclude); }
      const limit = Math.max(1, Math.min(p.limit, MAX_SEARCH_LIMIT));
      let best: { rid: number; score: number }[] = [];
      if (p.rooms.length && !(p.query.toMe && !p.to)) {
        for (const r of this.sql.exec<{ rid: number; v: ArrayBuffer }>(`SELECT d.rowid AS rid, v.v FROM vecs v JOIN docs d ON d.rowid = v.rowid WHERE ${where.join(" AND ")}`, ...args)) {
          const score = similarity(q, new Int8Array(r.v));
          if (score !== null) best.push({ rid: r.rid, score });
        }
      }
      best.sort((a, b) => b.score - a.score || b.rid - a.rid);
      const has_more = best.length > limit;
      best = best.slice(0, limit);
      const results = best.map(({ rid, score }): SearchHit => {
        const d = this.sql.exec<{ id: string; room: string; thread: string | null; kind: string; author: string | null; handle: string | null; time: number; text: string }>("SELECT id, room, thread, kind, author, handle, time, text FROM docs WHERE rowid = ?", rid).one();
        return { id: d.id, room: d.room, ...(d.thread ? { thread: d.thread } : {}), kind: d.kind, author: d.author, ...(d.handle ? { handle: d.handle } : {}), time: d.time, snippet: head(d.text), marks: [], rid, score };
      });
      return { results, has_more };
    });
  }

  /** SQL conditions for everything in a query but its words. */
  private filters(p: Pick<SearchParams, "rooms" | "query" | "to">): { where: string[]; args: unknown[] } {
    const q = p.query;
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
    return { where, args };
  }

  /** The query itself (no charge): used by search() and by tests and benchmarks. */
  query(p: Omit<SearchParams, "payer">): { results: SearchHit[]; has_more: boolean; cursor?: string } {
    const limit = Math.max(1, Math.min(p.limit, MAX_SEARCH_LIMIT));
    if (!p.rooms.length || (p.query.toMe && !p.to)) return { results: [], has_more: false };
    const q = p.query;
    const { match, exclude } = searchMatch(q.terms);
    const { where, args } = this.filters(p);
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

  /** Embeds waiting messages; and daily, the index's storage rent, paid by the workspace owner. */
  override async alarm() {
    await this.embedWaiting().catch((e) => { console.error("semantic index", e); this.kvPut("embed_after", Date.now() + EMBED_RETRY_MS); });
    const now = Date.now();
    const last = this.kvGet<number>("rent_at");
    if (last === null) this.kvPut("rent_at", now);
    else if (now - last >= DAY_MS - 60_000) await this.chargeRent(now, last);
    const docs = this.sql.exec("SELECT 1 FROM docs LIMIT 1").toArray().length > 0;
    if (docs || this.kvGet<boolean>("semantic")) await this.schedule();
  }

  private async chargeRent(now: number, last: number) {
    const owner = this.kvGet<string>("owner");
    const docs = this.sql.exec("SELECT 1 FROM docs LIMIT 1").toArray().length > 0;
    if (owner && docs) {
      const tier = await accountTier(this.env, owner).catch(() => tierFor(PRICES, 0));
      const elapsed = Math.max(0, now - last);
      const accrued = (this.kvGet<number>("rent_nanos") ?? 0) + rentNanos(PRICES, "chat_search_mb_day", (this.sql.databaseSize / 1_048_576) * (elapsed / DAY_MS), tier);
      const unpaid = !!this.kvGet<boolean>("unpaid");
      const batchNanos = SEARCH_RENT_BATCH_MICROS * 1000;
      if (accrued >= batchNanos || (unpaid && accrued >= 1000)) {
        const micros = Math.floor(accrued / 1000);
        const c = await accountStub(this.env, owner).charge(micros, ledgerRef("chat_search_rent", this.ctx.id.toString(), now), null, { tokenDaily: null, tokenTotal: null });
        if (unpaid !== !c.ok) this.kvPut("unpaid", !c.ok);
        if (c.ok) {
          this.kvPut("rent_nanos", Math.max(0, accrued - micros * 1000));
          this.kvPut("rent_at", now);
        }
      } else if (elapsed >= SEARCH_RENT_MAX_DAYS * DAY_MS) {
        // Checkpoint size-weighted accrual monthly without writing a ledger entry.
        this.kvPut("rent_nanos", accrued);
        this.kvPut("rent_at", now);
      }
    } else {
      this.kvPut("rent_at", now);
    }
    // Rooms whose search came back, and whatever else was missed.
    if (this.kvGet<boolean>("semantic")) this.queueMissing();
  }
}

export function searchStub(env: Env, workspace: string) {
  return env.SEARCH.get(env.SEARCH.idFromName(workspace.replace(/^@/, "")));
}
