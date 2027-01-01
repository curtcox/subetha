// Personal feeds (spec/chat.md §9.1.1, CHAT_PLAN.md F1–F7): one URL for a person's notifications,
// or for a search, in every workspace they are in. The token in the URL is the only credential. A
// feed reads as the person who made it, and that person pays for every read: no workspace's owner
// is charged for someone else's feed reader.
import type { Hono } from "hono";
import { parseSearchQuery, searchIsEmpty } from "@subetha/sdk/chat";
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { audit } from "../accounts.ts";
import { actorOf, requireAccount, requireTopics } from "../auth.ts";
import { randomBase32, sha256Hex } from "../crypto.ts";
import { topicStub, workspaceStub, feedTitle, MAX_FEED_QUERY, MAX_FEEDS_PER_MEMBER } from "./durable.ts";
import { ApiError, type RpcResult } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { Caller, Env, Principal } from "../types.ts";
import { isFeedFormat, type FeedFormat, type FeedItem } from "./feeds.ts";
import { inPool, MAX_SEARCH_WORKSPACES, searchAcross } from "./history.ts";
import { FEED_ITEMS, feedResponse, inboxItem, searchItem } from "./integrations.ts";
import { chatOrigin } from "./site.ts";
import { body, memberWorkspaces } from "./route-helpers.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

interface Row {
  id: string; hash: string; account_id: string; scope: "inbox" | "search"; query: string | null;
  title: string; created_at: number; last_read_at: number | null; revoked: number;
}
const TOKEN_RE = /^pfeed_[a-z2-7]{32}$/;
/** `last_read_at` is written at most this often (seconds), so a busy reader doesn't cost a write a read. */
const READ_STAMP_S = 600;
/** Workspaces asked at once. */
const FANOUT = 8;

const now = () => Math.floor(Date.now() / 1000);
const viewOf = (f: Row) => ({
  id: f.id, scope: f.scope, ...(f.query ? { query: f.query } : {}), title: f.title,
  created_at: f.created_at, last_read_at: f.last_read_at, revoked: !!f.revoked,
});

/** The saved query, or bad_request saying what's wrong with it. */
function savedQuery(v: unknown): string {
  if (typeof v !== "string" || !v.trim() || v.length > MAX_FEED_QUERY) throw new ApiError("bad_request", `query must be a search of 1-${MAX_FEED_QUERY} characters`);
  const q = parseSearchQuery(v);
  if (q.errors.length) throw new ApiError("bad_request", `can't search for that: ${q.errors.join("; ")}`);
  if (searchIsEmpty(q)) throw new ApiError("bad_request", "query must search for something");
  return v.trim();
}

function titleOf(v: unknown, fallback: string): string {
  try { return feedTitle(v, fallback); } catch { throw new ApiError("bad_request", "title must be 1-80 characters"); }
}

type Left = Map<string, string>;

/** Their newest notifications in each workspace, merged. `left` gains the workspaces it couldn't read. */
async function inboxItems(env: Env, account: string, topics: { workspace: string; topic: string }[], left: Left): Promise<FeedItem[]> {
  const caller: Caller = { accountId: account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
  const pages = await inPool(topics, FANOUT, async ({ workspace, topic }): Promise<{ workspace: string; r: RpcResult<Envelope[]> }> =>
    ({ workspace, r: await topicStub(env, topic).poll({ format: "json", since: "all", filter: {}, caller, poll: true, payer: account, newest: FEED_ITEMS }) as RpcResult<Envelope[]> }));
  const items: FeedItem[] = [];
  let unpaid: { code: "insufficient_balance" | "spend_cap_exceeded"; message: string } | null = null;
  for (const { workspace, r } of pages) {
    if (!r.ok) {
      const code = r.error.code;
      if (code === "insufficient_balance" || code === "spend_cap_exceeded") { unpaid = { code, message: r.error.message }; left.set(workspace, "not paid for"); } else left.set(workspace, "unavailable");
      continue;
    }
    for (const e of r.value) if (e.event === undefined || e.event === "message") {
      const i = inboxItem(e, env);
      items.push({ ...i, title: `@${workspace}: ${i.title}` });
    }
  }
  if (unpaid && pages.every((p) => !p.r.ok)) throw new ApiError(unpaid.code, unpaid.message);
  return items.sort((a, b) => b.published - a.published).slice(0, FEED_ITEMS);
}

async function searchItems(env: Env, p: Principal, account: string, query: string, left: Left): Promise<FeedItem[]> {
  const page = await searchAcross(env, p, { q: query, sort: "recent", limit: FEED_ITEMS, payer: account, leaveOut: new Set(left.keys()) });
  const unpaid = page.skipped.find((s) => s.reason === "insufficient_balance" || s.reason === "spend_cap_exceeded");
  if (unpaid && !page.searched.length) throw new ApiError(unpaid.reason as "insufficient_balance" | "spend_cap_exceeded", "this search couldn't be paid for in any of your workspaces");
  const why: Record<string, string> = { search_off: "search is off", insufficient_balance: "not paid for", spend_cap_exceeded: "not paid for", too_many: "too many workspaces", unavailable: "unavailable" };
  for (const s of page.skipped) left.set(s.workspace, why[s.reason] ?? s.reason);
  return page.results.map((r) => { const i = searchItem(r, env); return { ...i, title: `@${r.workspace}: ${i.title}` }; });
}

/** Registered before the /v1/chat/:ws routes: `me` is a reserved handle, so it is never a workspace. */
export function registerPersonalFeedRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const urlOf = (c: C, token: string, f: FeedFormat) => `${c.env.BASE_URL}/v1/chat/me/feeds/${token}/${f}`;

  app.post("/v1/chat/me/feeds", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meterApiRequest(c.env, id, p, "chat", "chat_change");
    const scope = b.scope ?? (b.query !== undefined ? "search" : "inbox");
    if (scope !== "inbox" && scope !== "search") throw new ApiError("bad_request", "scope must be inbox or search (rooms and threads have feeds in their own workspace)");
    const query = scope === "search" ? savedQuery(b.query) : null;
    const short = query && ([...query].length > 50 ? [...query].slice(0, 49).join("") + "…" : query);
    const title = titleOf(b.title, query ? `"${short}" in my workspaces` : "My notifications");
    const token = `pfeed_${randomBase32(20)}`;
    const row: Row = { id: ulid(), hash: await sha256Hex(token), account_id: id, scope, query, title, created_at: now(), last_read_at: null, revoked: 0 };
    // The limit is checked by the insert itself, so two requests at once can't both pass it.
    const r = await c.env.DB.prepare(
      "INSERT INTO personal_feeds (id, hash, account_id, scope, query, title, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE (SELECT COUNT(*) FROM personal_feeds WHERE account_id = ?3 AND revoked = 0) < ?8",
    ).bind(row.id, row.hash, id, scope, query, title, row.created_at, MAX_FEEDS_PER_MEMBER).run();
    if (!r.meta.changes) throw new ApiError("conflict", `at most ${MAX_FEEDS_PER_MEMBER} personal feeds each: revoke one first`);
    await audit(c.env, id, actorOf(p), "chat.personal_feed.create", { feed: row.id, scope });
    return c.json({ ...viewOf(row), token, urls: { rss: urlOf(c, token, "rss"), atom: urlOf(c, token, "atom"), json: urlOf(c, token, "json") } }, 201);
  });

  app.get("/v1/chat/me/feeds", async (c) => {
    const p = await principal(c);
    const id = p.kind === "token" ? requireTopics(p) : requireAccount(p);
    await meterApiRequest(c.env, id, p, "chat");
    const { results } = await c.env.DB.prepare("SELECT * FROM personal_feeds WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 200").bind(id).all<Row>();
    return c.json({ feeds: results.map(viewOf) });
  });

  app.delete("/v1/chat/me/feeds/:id", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meterApiRequest(c.env, id, p, "chat", "chat_change");
    const row = await c.env.DB.prepare("UPDATE personal_feeds SET revoked = 1 WHERE id = ? AND account_id = ? RETURNING *").bind(c.req.param("id"), id).first<Row>();
    if (!row) throw new ApiError("not_found", "no such feed");
    await audit(c.env, id, actorOf(p), "chat.personal_feed.revoke", { feed: row.id });
    return c.json(viewOf(row));
  });

  app.get("/v1/chat/me/feeds/:token/:format", async (c) => {
    const token = c.req.param("token");
    const format = c.req.param("format").replace(/\.(xml|json)$/, "");
    if (!TOKEN_RE.test(token) || !isFeedFormat(format)) throw new ApiError("not_found", "no such feed");
    const f = await c.env.DB.prepare("SELECT * FROM personal_feeds WHERE hash = ? AND revoked = 0").bind(await sha256Hex(token)).first<Row>();
    if (!f) throw new ApiError("not_found", "no such feed (or it was revoked)");
    const me: Principal = { kind: "user", accountId: f.account_id, clerkId: "feed" };
    // One request, charged before any work: a maker who can't pay gets a 402, not an empty feed.
    await meterApiRequest(c.env, f.account_id, me, "chat_feed");

    // Each workspace says whether the `feeds` mechanism applies to this member there.
    const left: Left = new Map();
    const all = (await memberWorkspaces(c.env, me)).map((w) => w.workspace);
    for (const w of all.slice(MAX_SEARCH_WORKSPACES)) left.set(w, "too many workspaces");
    const open: { workspace: string; topic: string }[] = [];
    const asked = await inPool(all.slice(0, MAX_SEARCH_WORKSPACES), FANOUT, async (w) => ({ w, r: await workspaceStub(c.env, w).personalFeed(f.account_id) }));
    for (const { w, r } of asked) {
      if (r.ok) open.push({ workspace: w, topic: r.value.inbox }); else left.set(w, r.error.code === "mechanism_off" ? "feeds are off" : "unavailable");
    }
    const items = f.scope === "inbox" ? await inboxItems(c.env, f.account_id, open, left) : await searchItems(c.env, me, f.account_id, f.query!, left);
    if ((f.last_read_at ?? 0) < now() - READ_STAMP_S) await c.env.DB.prepare("UPDATE personal_feeds SET last_read_at = ? WHERE id = ?").bind(now(), f.id).run();

    const what = f.scope === "inbox" ? "Your notifications in every workspace you're in" : `Messages matching "${f.query}" in every workspace you're in`;
    const without = [...left].sort(([a], [b]) => a.localeCompare(b)).map(([w, why]) => `@${w} (${why})`).join(", ");
    return feedResponse(c, format, {
      title: f.title, description: `${what}${without ? `. Left out: ${without}` : ""}`,
      home: `${chatOrigin(c.env)}/chat/`, self: urlOf(c, token, format), items,
    });
  });
}

/** Queries on personal_feeds used outside this module. */
export const personalFeedQueries = {
  changeAccount: (db: D1Database) => db.prepare("UPDATE personal_feeds SET account_id = ?2 WHERE account_id = ?1"),
  exportForAccount: (db: D1Database) => db.prepare("SELECT id, scope, query, title, created_at, last_read_at, revoked FROM personal_feeds WHERE account_id = ? ORDER BY created_at DESC"),
};
