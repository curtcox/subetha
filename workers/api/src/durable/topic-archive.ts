// The history archive of a chat room (spec/chat.md §10.1, CHAT_PLAN.md §5.7 [C2]). When a message
// passes the room's retention, its view — text, from, reactions, pin, reply count — moves from the
// TopicDO's projection into an NDJSON segment in R2, and a small index row stays here so history,
// permalinks, threads and deletes find it without reading R2. Archived messages can be deleted
// (the index says so at once; the segment is rewritten after) but not edited or reacted to; their
// threads still take replies. Attachments are kept with them.
import type { ChatHistoryParams, ChatMessageView } from "../chat/types.ts";
import { rpcError } from "../errors.ts";
import { archivedRow, messageView, row, type ArchivedRow, type ChatRow } from "./topic-chat.ts";

/** Messages and bytes per segment (whichever comes first). */
export const SEGMENT_MAX_MESSAGES = 500;
export const SEGMENT_MAX_BYTES = 512 * 1024;
/** Messages one archive pass looks at; the alarm runs another pass if more are due. */
export const ARCHIVE_BATCH = 2000;
/** Archived attachments don't expire (D1 files.expires). */
export const FILE_FOREVER = 253402300799;
/** Parsed segments each room keeps in memory. */
const CACHE_SEGMENTS = 16;
const ARCHIVABLE = new Set(["post", "reply", "system"]);
/** Ids per D1 statement (D1 binds at most 100 parameters). */
const D1_IDS = 90;

export const segmentKey = (topic: string, seg: number) => `chat-archive/${encodeURIComponent(topic)}/${seg}.ndjson`;

type View = ChatMessageView & { seq: number };

/** A deleted archived message as history shows it: who and when, nothing of what it said. */
function tombstone(v: View, a: ArchivedRow): View {
  return {
    id: v.id, topic: v.topic, time: v.time, kind: v.kind, ...(v.thread ? { thread: v.thread } : {}), ...(v.broadcast ? { broadcast: true } : {}),
    ...(v.from ? { from: v.from } : {}), reply_count: v.reply_count, ...(v.last_reply_at !== undefined ? { last_reply_at: v.last_reply_at } : {}),
    reactions: [], deleted_at: a.deleted_at!, ...(a.deleted_by ? { deleted_by: a.deleted_by } : {}), seq: v.seq, archived: true,
  };
}

/** One room's archive: reads segments from R2 (cached), and writes and rewrites them. */
export class RoomArchive {
  private cache = new Map<number, Map<string, View>>();
  private readonly sql: SqlStorage;
  private readonly bucket: R2Bucket | undefined;
  private readonly topic: string;
  constructor(sql: SqlStorage, bucket: R2Bucket | undefined, topic: string) {
    this.sql = sql;
    this.bucket = bucket;
    this.topic = topic;
  }

  get available(): boolean {
    return !!this.bucket;
  }

  /** A segment's views by id (from memory when recently read). Counts R2 reads in `reads`. */
  async segment(seg: number, reads?: { n: number }): Promise<Map<string, View>> {
    const hit = this.cache.get(seg);
    if (hit) {
      this.cache.delete(seg);
      this.cache.set(seg, hit);
      return hit;
    }
    if (!this.bucket) throw rpcError("internal", "the archive isn't available");
    const key = this.sql.exec<{ key: string }>("SELECT key FROM chat_archive_segments WHERE seg = ?", seg).toArray()[0]?.key;
    const obj = key ? await this.bucket.get(key) : null;
    if (!obj) throw rpcError("internal", `archive segment ${seg} is missing`);
    if (reads) reads.n++;
    const map = new Map<string, View>();
    for (const line of new TextDecoder().decode(await obj.arrayBuffer()).split("\n")) if (line) { const v = JSON.parse(line) as View; map.set(v.id, v); }
    this.cache.set(seg, map);
    while (this.cache.size > CACHE_SEGMENTS) this.cache.delete(this.cache.keys().next().value!);
    return map;
  }

  /** Views of archived rows, in the order given, with deletes and current reply counts applied. */
  async views(rows: ArchivedRow[], reads?: { n: number }): Promise<View[]> {
    const segs = new Map<number, Map<string, View>>();
    for (const seg of new Set(rows.map((r) => r.seg))) segs.set(seg, await this.segment(seg, reads));
    return rows.map((a) => {
      const v = segs.get(a.seg)!.get(a.id);
      if (!v) throw rpcError("internal", `archived message ${a.id} is missing from its segment`);
      const out: View = a.deleted_at !== null ? tombstone(v, a) : { ...v, archived: true };
      // Replies to an archived thread can arrive (and be deleted) after it was archived.
      if (a.kind === "post") {
        const live = (table: string) => this.sql.exec<{ n: number; last: number | null }>(`SELECT COUNT(*) AS n, MAX(time) AS last FROM ${table} WHERE thread = ? AND deleted_at IS NULL`, a.id).one();
        const x = live("chat_archive"), h = live("chat_messages");
        out.reply_count = x.n + h.n;
        const last = Math.max(x.last ?? 0, h.last ?? 0);
        if (last) out.last_reply_at = last; else delete out.last_reply_at;
      }
      return out;
    });
  }

  /**
   * Moves up to `max` projection rows past `now` into the archive. `archivable(row)` says whether
   * this one may be kept (the history_archive mechanism); the rest are dropped as before. Returns
   * the ids dropped (gone for good) and whether more are due.
   */
  async archiveDue(o: {
    now: number; max?: number; archivable: (r: ChatRow) => boolean; db: D1Database; storage: DurableObjectStorage;
    nextSeg: () => number;
  }): Promise<{ archived: number; dropped: string[]; more: boolean }> {
    const max = o.max ?? ARCHIVE_BATCH;
    const due = this.sql.exec<ChatRow>("SELECT * FROM chat_messages WHERE expires < ? ORDER BY seq LIMIT ?", o.now, max + 1).toArray();
    const more = due.length > max;
    const batch = due.slice(0, max);
    const keep = this.bucket ? batch.filter((r) => ARCHIVABLE.has(r.kind) && o.archivable(r)) : [];
    const keepIds = new Set(keep.map((r) => r.id));
    const drop = batch.filter((r) => !keepIds.has(r.id));
    if (drop.length) o.storage.transactionSync(() => { for (const r of drop) this.removeHot(r.id); });

    let archived = 0;
    for (const chunk of chunks(keep.map((r) => ({ r, v: { ...messageView(this.sql, this.topic, r), seq: r.seq, archived: true } as View })))) {
      const lines = chunk.map((c) => JSON.stringify(c.v));
      const body = lines.join("\n") + "\n";
      const seg = o.nextSeg();
      const key = segmentKey(this.topic, seg);
      // Attachments stay as long as their messages: no expiry, paid as archive storage.
      const withFiles = chunk.filter((c) => (Array.isArray(c.v.attachments) && c.v.attachments.length > 0) || c.v.attachment !== undefined).map((c) => c.r.id);
      let fileBytes = 0;
      for (let i = 0; i < withFiles.length; i += D1_IDS) {
        const part = withFiles.slice(i, i + D1_IDS);
        const marks = part.map(() => "?").join(", ");
        const f = await o.db.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes FROM files WHERE topic = ? AND upper(message_id) IN (${marks})`).bind(this.topic, ...part).first<{ bytes: number }>();
        await o.db.prepare(`UPDATE files SET expires = ? WHERE topic = ? AND upper(message_id) IN (${marks})`).bind(FILE_FOREVER, this.topic, ...part).run();
        fileBytes += f?.bytes ?? 0;
      }
      await this.bucket!.put(key, body, { httpMetadata: { contentType: "application/x-ndjson" } });
      let committed = false;
      o.storage.transactionSync(() => {
        // Something changed a message while the segment was written (a reaction, an edit): leave
        // the chunk for the next pass rather than archive a stale copy.
        for (const c of chunk) {
          const now = row(this.sql, c.r.id);
          if (!now || JSON.stringify({ ...messageView(this.sql, this.topic, now), seq: now.seq, archived: true }) !== JSON.stringify(c.v)) return;
        }
        this.sql.exec("INSERT INTO chat_archive_segments (seg, key, first_seq, last_seq, count, bytes, file_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          seg, key, chunk[0]!.r.seq, chunk[chunk.length - 1]!.r.seq, chunk.length, body.length, fileBytes, o.now);
        for (const { r } of chunk) {
          this.sql.exec("INSERT OR REPLACE INTO chat_archive (id, seq, seg, kind, thread, main, author, time, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            r.id, r.seq, seg, r.kind, r.thread, r.thread === null || r.broadcast ? 1 : 0, r.author, r.time, r.deleted_at, r.deleted_by);
          this.removeHot(r.id);
        }
        committed = true;
      });
      if (committed) {
        archived += chunk.length;
        this.cache.set(seg, new Map(chunk.map((c) => [c.r.id, c.v])));
      } else {
        await this.bucket!.delete(key);
      }
    }
    return { archived, dropped: drop.map((r) => r.id), more };
  }

  private removeHot(id: string) {
    this.sql.exec("DELETE FROM chat_reactions WHERE target = ?", id);
    this.sql.exec("DELETE FROM chat_pins WHERE target = ?", id);
    this.sql.exec("DELETE FROM chat_versions WHERE target = ?", id);
    this.sql.exec("DELETE FROM chat_messages WHERE id = ?", id);
  }

  /** Rewrites segments holding deleted messages so R2 no longer has their text. */
  async purgeDeleted(storage: DurableObjectStorage, max = 20): Promise<number> {
    if (!this.bucket) return 0;
    const dirty = this.sql.exec<{ seg: number; key: string }>("SELECT seg, key FROM chat_archive_segments WHERE dirty = 1 LIMIT ?", max).toArray();
    for (const { seg, key } of dirty) {
      this.cache.delete(seg);
      const obj = await this.bucket.get(key);
      if (!obj) continue;
      const deleted = new Map(this.sql.exec<ArchivedRow>("SELECT * FROM chat_archive WHERE seg = ? AND deleted_at IS NOT NULL", seg).toArray().map((a) => [a.id, a]));
      const lines = new TextDecoder().decode(await obj.arrayBuffer()).split("\n").filter(Boolean).map((l) => {
        const v = JSON.parse(l) as View;
        const a = deleted.get(v.id);
        return JSON.stringify(a ? tombstone(v, a) : v);
      });
      const body = lines.join("\n") + "\n";
      await this.bucket.put(key, body, { httpMetadata: { contentType: "application/x-ndjson" } });
      storage.transactionSync(() => {
        // A delete that landed while rewriting marks it dirty again; only clear what we covered.
        const now = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_archive WHERE seg = ? AND deleted_at IS NOT NULL", seg).one().n;
        this.sql.exec("UPDATE chat_archive_segments SET bytes = ?, dirty = ? WHERE seg = ?", body.length, now > deleted.size ? 1 : 0, seg);
      });
    }
    return dirty.length;
  }

  /** Deletes every segment (the room is being deleted). */
  async destroy(): Promise<void> {
    if (!this.bucket) return;
    const keys = this.sql.exec<{ key: string }>("SELECT key FROM chat_archive_segments").toArray().map((r) => r.key);
    for (let i = 0; i < keys.length; i += 1000) await this.bucket.delete(keys.slice(i, i + 1000));
    this.cache.clear();
  }

  /** Bytes the archive holds (segments and their attachments), for rent. */
  bytes(): number {
    return this.sql.exec<{ b: number }>("SELECT COALESCE(SUM(bytes + file_bytes), 0) AS b FROM chat_archive_segments").one().b;
  }

  has(): boolean {
    return this.sql.exec("SELECT 1 FROM chat_archive_segments LIMIT 1").toArray().length > 0;
  }
}

function chunks<T extends { v: View }>(items: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [], size = 0;
  for (const it of items) {
    const n = JSON.stringify(it.v).length + 1;
    if (cur.length && (cur.length >= SEGMENT_MAX_MESSAGES || size + n > SEGMENT_MAX_BYTES)) { out.push(cur); cur = []; size = 0; }
    cur.push(it);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

type Source = { seq: number; hot?: ChatRow; arch?: ArchivedRow };

/**
 * A page of history across the hot projection and the archive, oldest first (the same contract
 * the history API has always had). `reads.n` counts segments fetched from R2.
 */
export async function roomHistory(sql: SqlStorage, archive: RoomArchive, topic: string, p: ChatHistoryParams & { limit: number }, reads: { n: number }, allowArchive: () => void): Promise<{ messages: ChatMessageView[]; has_more: boolean }> {
  const limit = p.limit;
  const seqOf = (id: string) => {
    const s = row(sql, id)?.seq ?? archivedRow(sql, id)?.seq;
    if (s === undefined) throw rpcError("not_found", `no message ${id} in this channel`);
    return s;
  };
  let hotWhere: string, archQuery: (cmp: string, dir: string) => [string, unknown[]];
  const hotArgs: unknown[] = [];
  if (p.thread) {
    const root = row(sql, p.thread) ?? archivedRow(sql, p.thread);
    if (!root || root.kind !== "post") throw rpcError("not_found", "no such thread in this channel");
    hotWhere = "(id = ? OR thread = ?)";
    hotArgs.push(root.id, root.id);
    archQuery = (cmp, dir) => [`SELECT * FROM (SELECT * FROM chat_archive WHERE id = ? AND seq ${cmp} ? UNION ALL SELECT * FROM chat_archive WHERE thread = ? AND seq ${cmp} ?) ORDER BY seq ${dir} LIMIT ?`, [root.id, root.id]];
  } else {
    hotWhere = "(thread IS NULL OR broadcast = 1)";
    archQuery = (cmp, dir) => [`SELECT * FROM chat_archive WHERE main = 1 AND seq ${cmp} ? ORDER BY seq ${dir} LIMIT ?`, []];
  }
  const after = p.after !== undefined;
  const bound = after ? seqOf(p.after!) : p.before ? seqOf(p.before) : Number.MAX_SAFE_INTEGER;
  const cmp = after ? ">" : "<", dir = after ? "ASC" : "DESC";
  const hot = sql.exec<ChatRow>(`SELECT * FROM chat_messages WHERE ${hotWhere} AND seq ${cmp} ? ORDER BY seq ${dir} LIMIT ?`, ...hotArgs, bound, limit + 1).toArray();
  const [q, ids] = archQuery(cmp, dir);
  const arch = sql.exec<ArchivedRow>(q, ...(p.thread ? [ids[0], bound, ids[1], bound] : [bound]), limit + 1).toArray();
  const merged: Source[] = [...hot.map((h) => ({ seq: h.seq, hot: h })), ...arch.map((a) => ({ seq: a.seq, arch: a }))]
    .sort((x, y) => (after ? x.seq - y.seq : y.seq - x.seq));
  const has_more = merged.length > limit;
  const page = merged.slice(0, limit);
  if (!after) page.reverse();
  const archRows = page.filter((s) => s.arch).map((s) => s.arch!);
  if (archRows.length) allowArchive();
  const archViews = new Map((await archive.views(archRows, reads)).map((v) => [v.id, v]));
  return { messages: page.map((s) => (s.hot ? messageView(sql, topic, s.hot) : stripSeq(archViews.get(s.arch!.id)!))), has_more };
}

/** One message, hot or archived. */
export async function roomMessage(sql: SqlStorage, archive: RoomArchive, topic: string, id: string, reads: { n: number }, allowArchive: () => void): Promise<ChatMessageView | null> {
  const h = row(sql, id);
  if (h) return messageView(sql, topic, h);
  const a = archivedRow(sql, id);
  if (!a) return null;
  allowArchive();
  return stripSeq((await archive.views([a], reads))[0]!);
}

/** Every post, reply and system message after `afterSeq`, oldest first, hot and archived. */
export async function exportPage(sql: SqlStorage, archive: RoomArchive, topic: string, afterSeq: number, limit: number, reads: { n: number }, allowArchive: () => void): Promise<{ messages: View[]; next: number | null }> {
  const hot = sql.exec<ChatRow>("SELECT * FROM chat_messages WHERE seq > ? AND kind IN ('post', 'reply', 'system') ORDER BY seq LIMIT ?", afterSeq, limit + 1).toArray();
  const arch = sql.exec<ArchivedRow>("SELECT * FROM chat_archive WHERE seq > ? ORDER BY seq LIMIT ?", afterSeq, limit + 1).toArray();
  const merged: Source[] = [...hot.map((h) => ({ seq: h.seq, hot: h })), ...arch.map((a) => ({ seq: a.seq, arch: a }))].sort((x, y) => x.seq - y.seq);
  const page = merged.slice(0, limit);
  const archRows = page.filter((s) => s.arch).map((s) => s.arch!);
  if (archRows.length) allowArchive();
  const archViews = new Map((await archive.views(archRows, reads)).map((v) => [v.id, v]));
  const messages = page.map((s) => (s.hot ? { ...messageView(sql, topic, s.hot), seq: s.seq } : archViews.get(s.arch!.id)!));
  return { messages, next: merged.length > limit ? page[page.length - 1]!.seq : null };
}

function stripSeq(v: View): ChatMessageView {
  const { seq: _seq, ...rest } = v;
  return rest;
}
