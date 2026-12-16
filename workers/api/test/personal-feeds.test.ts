// Personal feeds (spec/chat.md §9.1.1, CHAT_PLAN.md F1–F7): one URL over every workspace its maker
// is in, read as the maker and paid for by the maker.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
let ip = 0;
async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  // Anonymous requests are rate limited per IP: give each its own.
  const h = token ? auth(token, { "content-type": "application/json", ...headers }) : { "cf-connecting-ip": `198.51.100.${(ip++ % 250) + 1}`, ...headers };
  const r = await SELF.fetch(path.startsWith("http") ? path.replace(E.BASE_URL, BASE) : `${BASE}${path}`, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text, headers: r.headers };
}
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 5000, interval: 50 });

/** Two workspaces with different owners, and Bob (with $5, or `funds`) in both. */
async function two(n: string, funds = 5) {
  const a = await bootstrap(`${n}a`, 5), b = await bootstrap(`${n}b`, 5), bob = await bootstrap(`${n}bob`, funds);
  for (const [o, ws] of [[a, `${n}a`], [b, `${n}b`]] as const) {
    expect((await call(o.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = await call(o.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  }
  const post = (o: { token: string }, ws: string, message: string) => call(o.token, "POST", `/v1/chat/${ws}/channels/general/messages`, { message });
  return { a, b, bob, post };
}

describe("personal feeds", () => {
  it("merge the maker's notifications from every workspace, newest first, until revoked", async () => {
    const { a, b, bob, post } = await two("pfa");
    const made = await call(bob.token, "POST", "/v1/chat/me/feeds", {});
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ scope: "inbox", title: "My notifications", revoked: false, last_read_at: null });
    expect(made.body.token).toMatch(/^pfeed_[a-z2-7]{32}$/);
    expect(made.body.urls.rss).toBe(`${E.BASE_URL}/v1/chat/me/feeds/${made.body.token}/rss`);
    await post(a, "pfaa", "@bob from the first");
    await post(b, "pfab", "@bob from the second");
    await post(b, "pfab", "not for him");
    await until(async () => {
      const f = await call(null, "GET", made.body.urls.json);
      expect(f.status).toBe(200);
      expect(f.body.items.map((i: Json) => i.content_text).sort()).toEqual(["@bob from the first", "@bob from the second"]);
    });
    const f = await call(null, "GET", made.body.urls.json);
    expect(f.body.items.map((i: Json) => i.title.split(":")[0]).sort()).toEqual(["@pfaa", "@pfab"]);
    const times = f.body.items.map((i: Json) => Date.parse(i.date_published));
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect(f.headers.get("cache-control")).toBe("private, max-age=60");
    expect((await call(null, "GET", made.body.urls.json, undefined, { "if-none-match": f.headers.get("etag")! })).status).toBe(304);
    expect((await call(null, "GET", made.body.urls.rss)).text).toContain("<rss version=\"2.0\"");

    const list = await call(bob.token, "GET", "/v1/chat/me/feeds");
    expect(list.body.feeds).toMatchObject([{ id: made.body.id, last_read_at: expect.any(Number) }]);
    expect(list.text).not.toContain("pfeed_");
    // Someone else's feed can't be seen or revoked.
    expect((await call(a.token, "GET", "/v1/chat/me/feeds")).body.feeds).toEqual([]);
    expect((await call(a.token, "DELETE", `/v1/chat/me/feeds/${made.body.id}`)).status).toBe(404);
    const out = await call(bob.token, "GET", "/v1/export");
    expect(out.body.personal_feeds).toMatchObject([{ id: made.body.id, scope: "inbox" }]);
    expect(JSON.stringify(out.body.personal_feeds)).not.toContain("hash");
    expect((await call(bob.token, "DELETE", `/v1/chat/me/feeds/${made.body.id}`)).body.revoked).toBe(true);
    expect((await call(null, "GET", made.body.urls.json)).status).toBe(404);
  });

  it("search every workspace, leaving out those that turned feeds off or that the maker left", async () => {
    const { a, b, bob, post } = await two("pfs");
    await post(a, "pfsa", "the falcon launch is friday");
    await post(b, "pfsb", "falcon budget attached");
    const made = await call(bob.token, "POST", "/v1/chat/me/feeds", { scope: "search", query: "falcon" });
    expect(made.body).toMatchObject({ scope: "search", query: "falcon", title: "\"falcon\" in my workspaces" });
    const texts = async () => ((await call(null, "GET", made.body.urls.json)).body.items as Json[]).map((i) => i.title.split(":")[0]).sort();
    await until(async () => expect(await texts()).toEqual(["@pfsa", "@pfsb"]));

    expect((await call(b.token, "PUT", "/v1/chat/pfsb/policy", { mechanisms: { feeds: "deny" } })).status).toBe(200);
    const f = await call(null, "GET", made.body.urls.json);
    expect(f.body.items).toHaveLength(1);
    expect(f.body.description).toContain("Left out: @pfsb (feeds are off)");
    expect((await call(a.token, "DELETE", "/v1/chat/pfsa/members/bob")).status).toBe(200);
    expect(await texts()).toEqual([]);
  });

  it("charge the maker, and no workspace's owner", async () => {
    const { a, b, bob, post } = await two("pfc");
    await post(a, "pfca", "@bob hello falcon");
    const inbox = await call(bob.token, "POST", "/v1/chat/me/feeds", {});
    const search = await call(bob.token, "POST", "/v1/chat/me/feeds", { scope: "search", query: "falcon" });
    for (const u of [inbox.body.urls.json, search.body.urls.json]) await until(async () => expect((await call(null, "GET", u)).body.items).toHaveLength(1));
    const all = () => Promise.all([a, b, bob].map((x) => balance(x.token)));
    // Asking for a balance is itself free or a constant, so compare a round with reads to one without.
    const one = await all(), two_ = await all();
    for (let i = 0; i < 5; i++) for (const u of [inbox.body.urls.json, search.body.urls.json]) expect((await call(null, "GET", u)).status).toBe(200);
    const after = await all();
    const spent = after.map((x, i) => two_[i]! - x - (one[i]! - two_[i]!));
    expect(spent[0]).toBe(0);
    expect(spent[1]).toBe(0);
    expect(spent[2]).toBeGreaterThan(0);
  });

  it("answer an error when the maker's cap is reached, not an empty feed", async () => {
    const { a, bob, post } = await two("pfp");
    await post(a, "pfpa", "@bob hello");
    const made = await call(bob.token, "POST", "/v1/chat/me/feeds", {});
    expect((await call(bob.token, "PATCH", "/v1/account", { daily_cap_micros: 1 })).status).toBe(200);
    const r = await call(null, "GET", made.body.urls.json);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("spend_cap_exceeded");
  });

  it("refuse bad requests, unknown tokens and narrow credentials", async () => {
    const { bob } = await two("pfr");
    for (const b of [{ scope: "room" }, { scope: "search" }, { scope: "search", query: "  " }, { scope: "search", query: "has:nonsense" }, { title: "x".repeat(81) }]) {
      expect((await call(bob.token, "POST", "/v1/chat/me/feeds", b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await call(null, "POST", "/v1/chat/me/feeds", {})).status).toBe(401);
    expect((await call(null, "GET", `/v1/chat/me/feeds/pfeed_${"a".repeat(32)}/rss`)).status).toBe(404);
    expect((await call(null, "GET", "/v1/chat/me/feeds/nope/rss")).status).toBe(404);
    const narrow = await call(bob.token, "POST", "/v1/tokens", { name: "n", scopes: ["subscribe:*"] });
    expect((await call(narrow.body.token, "POST", "/v1/chat/me/feeds", {})).status).toBe(403);
  });
});
