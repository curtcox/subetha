// History beyond retention, search and export over REST (spec/chat.md §10, CHAT_PLAN.md §5 item 9,
// decisions S1–S11). Search asks the WorkspaceDO which rooms the member may search (they can
// read them and the search mechanism applies there), then asks the workspace's SearchDO; the
// workspace owner pays. A search across workspaces does that in each of the member's workspaces
// and merges the pages. Export pages through a room's hot and archived messages, oldest first, as
// JSON pages or one NDJSON stream.
import type { Hono } from "hono";
import { CHANNEL_NAME_RE, CHAT_MARKDOWN, channelTopic, parseSearchQuery, searchIsEmpty, searchMatch, searchPlacesIn, WORKSPACE_RE, type ChatSearchQuery } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import { callerOf, chatMember, requireAccount, scopeAllows } from "../auth.ts";
import { requireDbaGrant } from "../dba.ts";
import { MAX_RELEVANT_OFFSET, MAX_SEARCH_LIMIT, searchStub, type SearchHit } from "../durable/search.ts";
import { topicStub } from "../durable/topic.ts";
import { workspaceStub } from "../durable/workspace.ts";
import { messageUrl } from "../durable/workspace-attention.ts";
import { ApiError, unwrap, type RpcResult } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { Env, Principal } from "../types.ts";
import { memberWorkspaces, requireReader, roomTopic, ROUTE, wsParam, type C, type PrincipalFn, type Vars } from "./routes.ts";

export interface SearchResultView {
  workspace?: string; id: string; channel?: string; dm?: string; thread?: string; kind: string; time: number;
  from: { account: string | null; handle?: string }; snippet: string; marks: [number, number][]; permalink: string;
}
export interface SearchPageView { results: SearchResultView[]; has_more: boolean; cursor?: string; sort: "recent" | "relevant" | "semantic"; query: string }
/** Why a workspace wasn't searched: its search is off for the member, its owner can't pay, there were too many, or it failed. */
export type SearchSkipReason = "search_off" | "insufficient_balance" | "spend_cap_exceeded" | "too_many" | "unavailable";
export interface CrossSearchPageView extends SearchPageView {
  /** The workspaces this search covers (whether or not they matched). */
  searched: string[];
  skipped: { workspace: string; reason: SearchSkipReason }[];
}

/** Export pages are at most this many messages; the NDJSON stream reads them in turn. */
export const EXPORT_PAGE = 1000;
/**
 * Most workspaces one search covers; the rest are skipped as `too_many`. Measured in
 * test-scale/chat-fanout.scale.ts (CHAT_PLAN.md S11): about 120 ms median for 50.
 */
export const MAX_SEARCH_WORKSPACES = 50;
/** Workspaces asked at once. */
const SEARCH_FANOUT = 8;

type Sort = "recent" | "relevant";
/** Searching one workspace can also rank by meaning (spec/chat.md §10.2.2). */
type WorkspaceSort = Sort | "semantic";
/** A SearchDO hit as it crosses RPC (tuples arrive as arrays). */
type Hit = Omit<SearchHit, "marks"> & { marks: number[][] };
type Scope = {
  owner: string; rooms: { room: string; kind: "channel" | "dm"; channel?: string }[]; from: string[]; off: string[]; unknown: string[];
  mentions: string[]; to?: { handle: string; rooms: string[] };
};

function readQuery(q: string): ChatSearchQuery {
  const query = parseSearchQuery(q);
  if (query.errors.length) throw new ApiError("bad_request", `can't search for that: ${query.errors.join("; ")}`);
  return query;
}

/** Asks the workspace which rooms the member's search covers. */
function scopeOf(env: Env, account: string, ws: string, query: ChatSearchQuery, places: { everywhere: true } | { channels: string[] }, lenient: boolean) {
  const kinds = query.is.filter((i): i is "channel" | "dm" => i === "channel" || i === "dm");
  return workspaceStub(env, ws).searchScope(account, { in: "channels" in places ? places.channels : [], from: query.from, with: query.with, mentions: query.mentions, toMe: !!query.toMe, kinds, lenient });
}

/** The query with its handles as the workspace resolved them. */
function resolved(query: ChatSearchQuery, scope: Scope): ChatSearchQuery {
  return { ...query, from: scope.from, mentions: scope.mentions };
}

function viewOf(env: Env, ws: string, h: Hit, withWorkspace: boolean): SearchResultView {
  return {
    ...(withWorkspace ? { workspace: ws } : {}), id: h.id, ...(h.room.startsWith("c_") ? { channel: h.room.slice(2) } : { dm: h.room.slice(2) }), ...(h.thread ? { thread: h.thread } : {}),
    kind: h.kind, time: h.time, from: { account: h.author, ...(h.handle ? { handle: h.handle } : {}) }, snippet: h.snippet, marks: h.marks as [number, number][],
    permalink: messageUrl(env.BASE_URL, ws, h.room, h.id, h.thread),
  };
}

/**
 * One page of a member's workspace search. `canRead(topic)` narrows rooms further (a token's
 * scopes). Errors in the query are bad_request, with what couldn't be read.
 */
export async function searchWorkspace(env: Env, account: string, ws: string, o: {
  q: string; sort?: WorkspaceSort; limit?: number; cursor?: string; canRead?: (topic: string) => boolean;
}): Promise<SearchPageView> {
  const query = readQuery(o.q);
  const sort = o.sort ?? "recent";
  if (searchIsEmpty(query)) return { results: [], has_more: false, sort, query: o.q };
  const places = searchPlacesIn(query, ws);
  if (!places) throw new ApiError("bad_request", `this search is in @${ws}: ${[...query.workspaces, ...query.places.map((p) => p.workspace)].filter((w) => w !== ws).map((w) => `in:@${w}`).join(", ")} names another workspace`);
  const scope: Scope = unwrap(await scopeOf(env, account, ws, query, places, false));
  if (query.in.length && scope.off.length) throw new ApiError("mechanism_off", `search is off in ${scope.off.map((n) => `#${n}`).join(", ")}`);
  const rooms = scope.rooms.filter((r) => !o.canRead || o.canRead(`@${ws}/${r.room}`));
  if (sort === "semantic") {
    const may = new Set(unwrap(await workspaceStub(env, ws).semanticRooms()));
    const near = unwrap(await searchStub(env, ws).semantic({
      rooms: rooms.map((r) => r.room).filter((r) => may.has(r)), query: resolved(query, scope), ...(scope.to ? { to: scope.to } : {}), sort: "relevant", limit: o.limit ?? 20, ...(o.cursor ? { cursor: o.cursor } : {}), payer: scope.owner,
    }));
    return { results: near.results.map((h) => viewOf(env, ws, h, false)), has_more: near.has_more, sort, query: o.q };
  }
  const page = unwrap(await searchStub(env, ws).search({
    rooms: rooms.map((r) => r.room), query: resolved(query, scope), ...(scope.to ? { to: scope.to } : {}), sort, limit: o.limit ?? 20, ...(o.cursor ? { cursor: o.cursor } : {}), payer: scope.owner,
  }));
  return { results: page.results.map((h) => viewOf(env, ws, h, false)), has_more: page.has_more, ...(page.cursor ? { cursor: page.cursor } : {}), sort, query: o.q };
}

// ---------- across workspaces ----------

/**
 * Where a search across workspaces stands: each workspace's position (`""` from the start,
 * `r<rowid>` newest-first, `o<offset>` by relevance), the ones it has finished, the ones it
 * skipped and why, and how many results it has given (relevance pages stop at 1,000).
 */
interface CrossCursor { v: 1; h: string; at: Record<string, string>; done: string[]; skip: Record<string, SearchSkipReason>; n: number }

/** FNV-1a: ties a cursor to its query and order (not a secret: access is checked on every page). */
function queryHash(q: string, sort: Sort): string {
  let h = 0x811c9dc5;
  for (const ch of `${sort}\n${q}`) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}
const POSITION_RE = /^(r\d{1,20}|o\d{1,4})?$/;
const SKIP_REASONS: readonly string[] = ["search_off", "insufficient_balance", "spend_cap_exceeded", "too_many", "unavailable"];

function encodeCursor(c: CrossCursor): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeCursor(s: string, h: string): CrossCursor {
  const bad = () => new ApiError("bad_request", "cursor isn't from this search");
  let c: CrossCursor;
  try { c = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/"))) as CrossCursor; } catch { throw bad(); }
  const names = (xs: unknown) => Array.isArray(xs) && xs.every((w) => typeof w === "string" && WORKSPACE_RE.test(w));
  if (!c || typeof c !== "object" || c.v !== 1 || c.h !== h || !Number.isInteger(c.n) || c.n < 0) throw bad();
  if (!c.at || typeof c.at !== "object" || !names(Object.keys(c.at)) || !Object.values(c.at).every((p) => typeof p === "string" && POSITION_RE.test(p))) throw bad();
  if (!names(c.done) || !c.skip || typeof c.skip !== "object" || !names(Object.keys(c.skip)) || !Object.values(c.skip).every((r) => SKIP_REASONS.includes(r))) throw bad();
  return c;
}

/** Runs `fn` over `items`, at most `n` at a time, keeping their order. */
export async function inPool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const k = next++; out[k] = await fn(items[k]!); }
  }));
  return out;
}

/**
 * One page of a search across every workspace the principal reads as a member (spec/chat.md
 * §10.2): narrowed by in:@workspace, by a token's scopes (workspaces it has no scope for aren't
 * searched or named), and to MAX_SEARCH_WORKSPACES. Each workspace decides its own rooms and its
 * owner pays for its part, unless `payer` does. Newest first merges exactly by time; by relevance merges BM25 scores
 * from separate indexes, so it's approximate. A qualifier naming nothing in any workspace is a 400.
 */
export async function searchAcross(env: Env, p: Principal, o: {
  q: string; sort?: Sort; limit?: number; cursor?: string;
  /** Charge this account for every workspace's part, rather than each workspace's owner (personal feeds). */
  payer?: string;
  /** Workspaces not to search, which the caller accounts for itself. */
  leaveOut?: ReadonlySet<string>;
}): Promise<CrossSearchPageView> {
  const query = readQuery(o.q);
  const sort = o.sort ?? "recent";
  const limit = o.limit ?? 20;
  const empty: CrossSearchPageView = { results: [], has_more: false, sort, query: o.q, searched: [], skipped: [] };
  if (searchIsEmpty(query)) return empty;
  const h = queryHash(o.q, sort);
  const prev = o.cursor ? decodeCursor(o.cursor, h) : null;

  // The member's workspaces this credential may read, as the member it acts as in each.
  const mine = new Map<string, string>();
  for (const w of await memberWorkspaces(env, p)) {
    try { mine.set(w.workspace, requireReader(p, w.workspace)); } catch (e) { if (!(e instanceof ApiError && e.code === "forbidden")) throw e; }
  }
  const named = [...new Set([...query.workspaces, ...query.places.map((x) => x.workspace)])].filter((w) => !mine.has(w));
  if (named.length) throw new ApiError("bad_request", `can't search for that: ${named.map((w) => `in:@${w} isn't a workspace you're in`).join("; ")}`);

  let candidates: string[];
  const skip: Record<string, SearchSkipReason> = {};
  const at: Record<string, string> = {};
  const done = new Set<string>();
  let n = 0;
  if (prev) {
    // Later pages: the workspaces the first page covered that the member still reads.
    for (const [w, r] of Object.entries(prev.skip)) if (mine.has(w)) skip[w] = r;
    for (const w of prev.done) if (mine.has(w)) done.add(w);
    for (const [w, pos] of Object.entries(prev.at)) if (mine.has(w) && !done.has(w)) at[w] = pos;
    candidates = Object.keys(at).sort();
    n = prev.n;
  } else {
    const all = [...mine.keys()].filter((w) => !o.leaveOut?.has(w) && searchPlacesIn(query, w));
    for (const w of all.slice(MAX_SEARCH_WORKSPACES)) skip[w] = "too_many";
    candidates = all.slice(0, MAX_SEARCH_WORKSPACES);
    for (const w of candidates) at[w] = "";
  }

  // Each workspace's rooms (no charge). Workspaces where nothing can match are finished.
  const scopes = await inPool(candidates, SEARCH_FANOUT, async (w) => ({ w, r: await scopeOf(env, mine.get(w)!, w, query, searchPlacesIn(query, w)!, true) }));
  const live: { w: string; scope: Scope; rooms: string[] }[] = [];
  const unknownIn: Set<string>[] = [];
  for (const { w, r } of scopes) {
    if (!r.ok) { skip[w] = "unavailable"; delete at[w]; continue; }
    unknownIn.push(new Set(r.value.unknown));
    const rooms = r.value.rooms.filter((x) => p.kind !== "token" || scopeAllows(p.scopes, "subscribe", `@${w}/${x.room}`)).map((x) => x.room);
    if (!rooms.length) {
      if (!r.value.rooms.length && r.value.off.length) { skip[w] = "search_off"; delete at[w]; } else { done.add(w); delete at[w]; }
      continue;
    }
    live.push({ w, scope: r.value, rooms });
  }
  if (!prev && unknownIn.length) {
    const nowhere = [...unknownIn[0]!].filter((u) => unknownIn.every((s) => s.has(u)));
    if (nowhere.length) throw new ApiError("bad_request", `can't search for that: ${nowhere.map((u) => `${u} names nothing in any workspace you're in`).join("; ")}`);
  }

  // Each workspace's next page, charged to its owner; then the merge.
  const relevant = sort === "relevant" && searchMatch(query.terms).match !== null;
  const pages = await inPool(live, SEARCH_FANOUT, async ({ w, scope, rooms }): Promise<{ w: string; r: RpcResult<{ results: Hit[]; has_more: boolean }> }> => {
    const pos = at[w] ?? "";
    return { w, r: await searchStub(env, w).search({ rooms, query: resolved(query, scope), ...(scope.to ? { to: scope.to } : {}), sort, limit, ...(pos ? { cursor: pos } : {}), payer: o.payer ?? scope.owner }) };
  });
  const pool: { w: string; hit: Hit }[] = [];
  const got = new Map<string, { hits: Hit[]; has_more: boolean }>();
  for (const { w, r } of pages) {
    if (!r.ok) {
      const code = r.error.code;
      skip[w] = code === "insufficient_balance" || code === "spend_cap_exceeded" ? code : "unavailable";
      delete at[w];
      continue;
    }
    got.set(w, { hits: r.value.results, has_more: r.value.has_more });
    for (const hit of r.value.results) pool.push({ w, hit });
  }
  pool.sort(relevant
    ? (a, b) => (a.hit.score ?? 0) - (b.hit.score ?? 0) || b.hit.rid - a.hit.rid || a.w.localeCompare(b.w)
    : (a, b) => b.hit.rid - a.hit.rid || a.w.localeCompare(b.w));
  const take = relevant ? Math.max(0, Math.min(limit, MAX_RELEVANT_OFFSET - n)) : limit;
  const page = pool.slice(0, take);

  // Where each workspace goes on from.
  for (const [w, g] of got) {
    const taken = page.filter((x) => x.w === w);
    if (taken.length === g.hits.length && !g.has_more) { done.add(w); delete at[w]; continue; }
    if (relevant) {
      const offset = Number((at[w] ?? "").slice(1) || 0) + taken.length;
      if (offset >= MAX_RELEVANT_OFFSET) { done.add(w); delete at[w]; } else at[w] = `o${offset}`;
    } else if (taken.length) at[w] = `r${taken[taken.length - 1]!.hit.rid}`;
  }
  n += page.length;
  const more = Object.keys(at).length > 0 && (!relevant || n < MAX_RELEVANT_OFFSET);
  const cursor: CrossCursor = { v: 1, h, at, done: [...done].sort(), skip, n };
  const searched = [...new Set([...Object.keys(at), ...done])].sort();
  return {
    results: page.map((x) => viewOf(env, x.w, x.hit, true)),
    has_more: more, ...(more ? { cursor: encodeCursor(cursor) } : {}), sort, query: o.q,
    searched, skipped: Object.entries(skip).sort(([a], [b]) => a.localeCompare(b)).map(([workspace, reason]) => ({ workspace, reason })),
  };
}

/** What a token may read (a subscribe scope on the room's topic); sessions read everything they're a member of. */
export const tokenCanRead = (p: Principal) => (topic: string) => p.kind !== "token" || scopeAllows(p.scopes, "subscribe", topic);

/** `q`, `sort`, `limit` and `cursor` from a search request. */
function searchParams<S extends WorkspaceSort>(c: C, sorts: readonly S[]): { q: string; sort: S; limit: number; cursor?: string } {
  const q = c.req.query("q") ?? "";
  if (q.length > 1000) throw new ApiError("bad_request", "q is at most 1000 characters");
  const sort = (c.req.query("sort") ?? "recent") as S;
  if (!sorts.includes(sort)) throw new ApiError("bad_request", `sort is ${sorts.join(" or ")}${c.req.query("sort") === "semantic" ? " across workspaces: search one workspace by meaning at a time" : ""}`);
  const limit = c.req.query("limit") === undefined ? 20 : Number(c.req.query("limit"));
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= MAX_SEARCH_LIMIT)) throw new ApiError("bad_request", `limit must be 1–${MAX_SEARCH_LIMIT}`);
  const cursor = c.req.query("cursor") || undefined;
  return { q, sort, limit, ...(cursor ? { cursor } : {}) };
}

/**
 * GET /v1/chat/search, every workspace the caller is in. Registered before /v1/chat/:ws, which
 * would otherwise take `search` for a workspace name (it's a reserved handle).
 */
export function registerCrossSearchRoute(app: Hono<Vars>, principal: PrincipalFn) {
  app.get("/v1/chat/search", async (c) => {
    const p = await principal(c);
    const id = chatMember(p, requireAccount(p));
    await meterApiRequest(c.env, id, p, "chat");
    return c.json(await searchAcross(c.env, p, searchParams(c, ["recent", "relevant"])));
  });
}

export function registerHistoryRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.get("/v1/chat/:ws/search", async (c) => {
    const p = await principal(c);
    const ws = wsParam(c);
    const id = requireReader(p, ws);
    await meterApiRequest(c.env, id, p, "chat");
    return c.json(await searchWorkspace(c.env, id, ws, { ...searchParams(c, ["recent", "relevant", "semantic"]), canRead: tokenCanRead(p) }));
  });

  /**
   * A room's posts, replies and system messages, oldest first, hot and archived: `format=json`
   * for pages ({messages, cursor}), `format=ndjson` (the default) for all of it in one stream.
   */
  const exportRoom = async (c: C) => {
    const p = await principal(c);
    const topic = roomTopic(c, wsParam(c));
    if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
    requireDbaGrant(p, "subscribe", topic);
    const format = c.req.query("format") ?? "ndjson";
    if (format !== "json" && format !== "ndjson") throw new ApiError("bad_request", "format is json or ndjson");
    const cur = c.req.query("cursor");
    if (cur !== undefined && !/^\d{1,15}$/.test(cur)) throw new ApiError("bad_request", "cursor isn't from an export");
    const after = cur ? Number(cur) : 0;
    const stub = topicStub(c.env, topic);
    const caller = callerOf(p);
    if (format === "json") {
      const limit = c.req.query("limit") === undefined ? EXPORT_PAGE : Number(c.req.query("limit"));
      if (!(Number.isInteger(limit) && limit >= 1 && limit <= EXPORT_PAGE)) throw new ApiError("bad_request", `limit must be 1–${EXPORT_PAGE}`);
      const page = unwrap(await stub.chatExport(caller, after, limit));
      return c.json({ messages: page.messages, has_more: page.next !== null, ...(page.next !== null ? { cursor: String(page.next) } : {}) });
    }
    // The first page is read before answering, so access and balance errors are plain errors.
    const first = unwrap(await stub.chatExport(caller, after, EXPORT_PAGE));
    const enc = new TextEncoder();
    const lines = (ms: unknown[]) => enc.encode(ms.map((m) => JSON.stringify(m)).join("\n") + (ms.length ? "\n" : ""));
    let next = first.next;
    const body = new ReadableStream<Uint8Array>({
      start(ctl) { ctl.enqueue(lines(first.messages)); if (next === null) ctl.close(); },
      async pull(ctl) {
        if (next === null) return;
        const r = await stub.chatExport(caller, next, EXPORT_PAGE);
        if (!r.ok) { ctl.enqueue(enc.encode(JSON.stringify({ error: r.error }) + "\n")); ctl.close(); return; }
        ctl.enqueue(lines(r.value.messages));
        next = r.value.next;
        if (next === null) ctl.close();
      },
    });
    const name = topic.slice(topic.indexOf("/") + 1);
    return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${wsParam(c)}-${name}.ndjson"` } });
  };
  /**
   * Everything the member can read in the workspace, as one NDJSON stream: each room's messages in
   * turn, oldest first, each line naming its `channel` or `dm`. Rooms they can't read are skipped.
   */
  app.get("/v1/chat/:ws/export", async (c) => {
    const p = await principal(c);
    const ws = wsParam(c);
    const id = requireReader(p, ws);
    await meterApiRequest(c.env, id, p, "chat");
    const w = workspaceStub(c.env, ws);
    const [channels, dms] = [unwrap(await w.listChannels(id)), unwrap(await w.listDms(id))];
    const canRead = tokenCanRead(p);
    const rooms = [
      ...channels.map((ch) => ({ topic: ch.topic, label: { channel: ch.name } as Record<string, string> })),
      ...dms.map((d) => ({ topic: d.topic, label: { dm: d.id } as Record<string, string> })),
    ].filter((r) => canRead(r.topic));
    const caller = callerOf(p);
    const enc = new TextEncoder();
    let i = 0, next: number | null = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        for (;;) {
          const room = rooms[i];
          if (!room) { ctl.close(); return; }
          const r = await topicStub(c.env, room.topic).chatExport(caller, next ?? 0, EXPORT_PAGE);
          if (!r.ok) {
            // Not readable (not joined, a private channel left since) or unpaid: say so and move on.
            ctl.enqueue(enc.encode(JSON.stringify({ ...room.label, error: r.error.code, message: r.error.message }) + "\n"));
            i++; next = 0;
            continue;
          }
          next = r.value.next;
          if (next === null) { i++; next = 0; }
          if (r.value.messages.length) { ctl.enqueue(enc.encode(r.value.messages.map((m) => JSON.stringify({ ...room.label, ...m })).join("\n") + "\n")); return; }
        }
      },
    });
    return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${ws}.ndjson"` } });
  });

  app.get("/v1/chat/:ws/channels/:c/export", exportRoom);
  app.get("/v1/chat/:ws/dms/:dm/export", exportRoom);

  /**
   * Restores a workspace or room export (NDJSON from GET /v1/chat/:ws/export, or JSON `{ messages }`)
   * into an existing workspace (admins/owners). Creates missing channels by default, remaps thread
   * roots to restored message IDs, and preserves original author/time attribution without forging `from`.
   */
  const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  const MAX_IMPORT_LINES = 5000;
  app.post("/v1/chat/:ws/import", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    const me = chatMember(p, id);
    const ws = wsParam(c);
    await meterApiRequest(c.env, id, p, "chat");

    const w = workspaceStub(c.env, ws);
    const members = unwrap(await w.members(me));
    const self = members.find((m) => m.account === me);
    if (!self || (self.role !== "owner" && self.role !== "admin")) {
      throw new ApiError("forbidden", "only workspace owners and admins can restore an export");
    }

    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > MAX_IMPORT_BYTES) throw new ApiError("message_too_large", "import body exceeds 5 MB");
    const raw = await c.req.text();
    if (raw.length > MAX_IMPORT_BYTES) throw new ApiError("message_too_large", "import body exceeds 5 MB");

    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    const boolQ = (name: string, def: boolean) => {
      const v = c.req.query(name);
      if (v === undefined) return def;
      return v !== "0" && v.toLowerCase() !== "false";
    };
    let defaultChannel = c.req.query("channel")?.replace(/^#/, "");
    let createChannels = boolQ("create_channels", true);
    let preserveAttribution = boolQ("preserve_attribution", true);
    let dryRun = boolQ("dry_run", false) || c.req.header("x-dry-run") === "1";

    type ExportLine = Record<string, unknown>;
    let items: ExportLine[] = [];
    if (ct.includes("application/json")) {
      let body: unknown;
      try { body = raw ? JSON.parse(raw) : {}; } catch { throw new ApiError("bad_request", "invalid JSON body"); }
      if (Array.isArray(body)) {
        items = body as ExportLine[];
      } else if (body && typeof body === "object") {
        const o = body as Record<string, unknown>;
        if (typeof o.default_channel === "string") defaultChannel = o.default_channel.replace(/^#/, "");
        if (typeof o.channel === "string") defaultChannel = o.channel.replace(/^#/, "");
        if (typeof o.create_channels === "boolean") createChannels = o.create_channels;
        if (typeof o.preserve_attribution === "boolean") preserveAttribution = o.preserve_attribution;
        if (typeof o.dry_run === "boolean") dryRun = o.dry_run;
        if (Array.isArray(o.messages)) items = o.messages as ExportLine[];
        else if (typeof o.ndjson === "string") {
          for (const line of o.ndjson.split(/\r?\n/)) {
            const s = line.trim();
            if (!s) continue;
            try { items.push(JSON.parse(s) as ExportLine); } catch { throw new ApiError("bad_request", "invalid NDJSON line in ndjson field"); }
          }
        } else {
          throw new ApiError("bad_request", "JSON import body must include messages array or ndjson string");
        }
      } else {
        throw new ApiError("bad_request", "invalid JSON import body");
      }
    } else {
      for (const line of raw.split(/\r?\n/)) {
        const s = line.trim();
        if (!s) continue;
        try { items.push(JSON.parse(s) as ExportLine); } catch { throw new ApiError("bad_request", "invalid NDJSON line"); }
      }
    }
    if (items.length > MAX_IMPORT_LINES) throw new ApiError("bad_request", `at most ${MAX_IMPORT_LINES} messages per import request`);
    if (defaultChannel !== undefined && !CHANNEL_NAME_RE.test(defaultChannel)) {
      throw new ApiError("bad_request", `invalid default channel name: ${defaultChannel}`);
    }

    const existing = new Set(unwrap(await w.listChannels(me)).map((ch) => ch.name));
    const createdChannels: string[] = [];
    const wouldCreate = new Set<string>();
    const idMapByChannel = new Map<string, Map<string, string>>();
    const caller = callerOf(p);
    let imported = 0;
    let threadsRestored = 0;
    const skipped = { deleted: 0, dms: 0, system: 0, errors: 0, invalid: 0, missing_channel: 0 };

    const formatAttribution = (item: ExportLine): string => {
      const from = item.from && typeof item.from === "object" ? (item.from as { handle?: unknown; name?: unknown }) : null;
      const handle = typeof from?.handle === "string" && from.handle ? `@${from.handle}` : (typeof from?.name === "string" && from.name ? from.name : null);
      const t = typeof item.time === "number" && Number.isFinite(item.time) ? new Date(item.time > 1e11 ? item.time : item.time * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
      if (!handle && !t) return "";
      const parts = [handle, t].filter(Boolean).join(", ");
      return `> *[Imported from ${parts}]*\n`;
    };

    for (const item of items) {
      if (!item || typeof item !== "object") { skipped.invalid++; continue; }
      if (item.error) { skipped.errors++; continue; }
      if (item.deleted) { skipped.deleted++; continue; }
      const kind = typeof item.kind === "string" ? item.kind : (item.chat && typeof item.chat === "object" ? String((item.chat as { kind?: unknown }).kind ?? "post") : "post");
      if (kind === "system") { skipped.system++; continue; }
      if (kind !== "post" && kind !== "reply") { skipped.invalid++; continue; }
      if (item.dm && !item.channel && !defaultChannel) { skipped.dms++; continue; }
      const chRaw = typeof item.channel === "string" ? item.channel.replace(/^#/, "") : defaultChannel;
      if (!chRaw || !CHANNEL_NAME_RE.test(chRaw)) { skipped.invalid++; continue; }
      const msgText = typeof item.message === "string" ? item.message : "";
      if (!msgText.trim()) { skipped.invalid++; continue; }

      if (!existing.has(chRaw) && !wouldCreate.has(chRaw)) {
        if (!createChannels) { skipped.missing_channel++; continue; }
        if (dryRun) {
          wouldCreate.add(chRaw);
          createdChannels.push(chRaw);
        } else {
          unwrap(await w.createChannel(me, { name: chRaw }));
          existing.add(chRaw);
          createdChannels.push(chRaw);
        }
      }

      const topic = channelTopic(ws, chRaw);
      if (p.kind === "token" && !scopeAllows(p.scopes, "publish", topic)) {
        throw new ApiError("forbidden", `token lacks publish scope for ${topic}`);
      }
      requireDbaGrant(p, "publish", topic);

      let idMap = idMapByChannel.get(chRaw);
      if (!idMap) { idMap = new Map(); idMapByChannel.set(chRaw, idMap); }
      const oldId = typeof item.id === "string" ? item.id : null;
      const oldThread = typeof item.thread === "string"
        ? item.thread
        : (item.chat && typeof item.chat === "object" && typeof (item.chat as { thread?: unknown }).thread === "string"
          ? (item.chat as { thread: string }).thread
          : null);
      const mappedThread = kind === "reply" && oldThread ? idMap.get(oldThread) : undefined;
      if (mappedThread) threadsRestored++;

      if (dryRun) {
        if (oldId) idMap.set(oldId, oldId);
        imported++;
        continue;
      }

      const prefix = preserveAttribution ? formatAttribution(item) : "";
      const bodyText = `${prefix}${msgText}`;
      const contentType = item.content_type === "text/plain" && !prefix ? "text/plain" : CHAT_MARKDOWN;
      const envelope: Envelope = {
        topic,
        message: bodyText,
        content_type: contentType,
        tags: ["imported"],
        chat: mappedThread
          ? { v: 1, kind: "reply", thread: mappedThread, ...(item.broadcast ? { broadcast: true } : {}) }
          : { v: 1, kind: "post" },
      };
      const published = unwrap(await topicStub(c.env, topic).publish({
        envelope,
        caller,
        autoCreateOwner: null,
        idempotencyKey: null,
        bodyHash: "",
        dryRun: false,
        route: ROUTE,
      }));
      if (oldId && published.message.id) idMap.set(oldId, published.message.id);
      imported++;
    }

    return c.json({
      workspace: ws,
      dry_run: dryRun,
      created_channels: createdChannels,
      imported,
      threads_restored: threadsRestored,
      skipped,
    });
  });
}
