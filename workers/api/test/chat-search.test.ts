// SubEtha Chat workspace search (spec/chat.md §10.2, CHAT_PLAN.md C8, Phase 8): rooms queue index
// changes in the publish transaction and send them to the workspace's SearchDO; a member searches
// only rooms they can read where the search mechanism applies.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionPriceMicros, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import type { Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const OPERATOR = { "x-operator-token": "operator-test", "content-type": "application/json" };

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}
const operator = (mechanisms: Record<string, string | null>) => SELF.fetch(`${BASE}/v1/chat/operator/policy`, { method: "PUT", headers: OPERATOR, body: JSON.stringify({ mechanisms }) });
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 3000, interval: 25 });
const search = (token: string, ws: string, q: string, extra = "") => call(token, "GET", `/v1/chat/${ws}/search?q=${encodeURIComponent(q)}${extra}`);
const texts = (r: { body: Json }) => (r.body.results as Json[]).map((x) => x.snippet as string);

afterEach(async () => {
  await E.DB.prepare("DELETE FROM chat_operator_policy").run();
});

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  return { owner, bob };
}
const post = async (token: string, ws: string, room: string, body: Json) => {
  const r = await call(token, "POST", `/v1/chat/${ws}/${room}/messages`, body);
  expect(r.status, r.text).toBe(200);
  return r.body;
};

describe("workspace search", () => {
  it("finds words, phrases, prefixes and exclusions, newest first or by relevance", async () => {
    const { owner, bob } = await workspace("srch1");
    const g = "channels/general";
    const deploy = await post(bob.token, "srch1", g, { message: "Deployed the **relay** to staging :rocket: https://ci.example.com/1" });
    await post(owner.token, "srch1", g, { message: "deploy failed again, rolling back the deployment", thread: deploy.id });
    await post(owner.token, "srch1", g, { message: "Café menu is up" });
    await post(bob.token, "srch1", g, { message: "lunch? the relay team is buying" });

    await until(async () => expect(texts(await search(bob.token, "srch1", "relay"))).toHaveLength(2));
    const r = await search(bob.token, "srch1", "relay");
    expect(r.body).toMatchObject({ has_more: false, sort: "recent", query: "relay" });
    const top = r.body.results[0];
    expect(top).toMatchObject({ channel: "general", kind: "post", from: { account: bob.account_id, handle: "bob" } });
    expect(top.snippet).toBe("lunch? the relay team is buying");
    expect(top.marks).toEqual([[11, 16]]);
    expect(top.permalink).toBe(`${E.BASE_URL}/chat/@srch1/general/${top.id}`);
    // Markdown is searched as its text.
    expect(texts(r)[1]).toContain("Deployed the relay to staging");

    expect(texts(await search(bob.token, "srch1", "cafe"))).toEqual(["Café menu is up"]);
    expect(texts(await search(bob.token, "srch1", "deploy*"))).toHaveLength(2);
    expect(texts(await search(bob.token, "srch1", '"rolling back"'))).toHaveLength(1);
    expect(texts(await search(bob.token, "srch1", "relay -lunch"))).toEqual([expect.stringContaining("Deployed")]);
    expect(texts(await search(bob.token, "srch1", "from:@bob"))).toHaveLength(2);
    expect(texts(await search(owner.token, "srch1", "from:me deploy*"))).toEqual([expect.stringContaining("rolling back")]);
    expect(texts(await search(bob.token, "srch1", "has:link"))).toEqual([expect.stringContaining("Deployed")]);
    const reply = (await search(bob.token, "srch1", "is:thread")).body.results as Json[];
    expect(reply).toHaveLength(1);
    expect(reply[0]!).toMatchObject({ kind: "reply", thread: deploy.id });
    expect(reply[0]!.permalink).toBe(`${E.BASE_URL}/chat/@srch1/general/${deploy.id}?reply=${reply[0]!.id}`);
    expect(texts(await search(bob.token, "srch1", "in:#general relay"))).toHaveLength(2);
    expect(texts(await search(bob.token, "srch1", "relay before:2001-01-01"))).toHaveLength(0);
    expect(texts(await search(bob.token, "srch1", "relay on:today"))).toHaveLength(2);

    // Relevance: the message with "deploy" thrice ranks above the one that has it once.
    const rel = await search(bob.token, "srch1", "deploy*", "&sort=relevant");
    expect(rel.body.sort).toBe("relevant");
    expect(texts(rel)[0]).toContain("rolling back");

    // Paging: newest first with a cursor, nothing repeated.
    const p1 = await search(bob.token, "srch1", "in:#general", "&limit=2");
    expect(p1.body.has_more).toBe(true);
    const p2 = await search(bob.token, "srch1", "in:#general", `&limit=2&cursor=${p1.body.cursor}`);
    const ids = [...p1.body.results, ...p2.body.results].map((x: Json) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(4);

    // Mistakes are 400s that say what's wrong; an empty box finds nothing.
    const bad = await search(bob.token, "srch1", "has:pdf on:yesterweek in:#nope!");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("has:pdf");
    expect((await search(bob.token, "srch1", "in:#missing")).body.message).toContain("no such channel");
    expect((await search(bob.token, "srch1", "from:@nobody")).status).toBe(400);
    expect((await search(bob.token, "srch1", "   ")).body.results).toEqual([]);
  });

  it("keeps the index current: edits, deletes, and messages that deny search", async () => {
    const { bob } = await workspace("srch2");
    const g = "channels/general";
    const m = await post(bob.token, "srch2", g, { message: "the quarterly numbers" });
    await post(bob.token, "srch2", g, { message: "quarterly but private", deny: ["search"] });
    await until(async () => expect(texts(await search(bob.token, "srch2", "quarterly"))).toEqual(["the quarterly numbers"]));
    expect((await call(bob.token, "PATCH", `/v1/chat/srch2/${g}/messages/${m.id}`, { message: "the annual numbers" })).status).toBe(200);
    await until(async () => expect(texts(await search(bob.token, "srch2", "annual"))).toEqual(["the annual numbers"]));
    expect(texts(await search(bob.token, "srch2", "quarterly"))).toEqual([]);
    expect((await call(bob.token, "DELETE", `/v1/chat/srch2/${g}/messages/${m.id}`)).status).toBe(200);
    await until(async () => expect(texts(await search(bob.token, "srch2", "annual"))).toEqual([]));
  });

  it("searches only rooms the member can read", async () => {
    const { owner, bob } = await workspace("srch3");
    expect((await call(owner.token, "POST", "/v1/chat/srch3/channels", { name: "secret", private: true })).status).toBe(201);
    await post(owner.token, "srch3", "channels/secret", { message: "launch codes are pineapple" });
    const dm = (await call(owner.token, "POST", "/v1/chat/srch3/dms", { members: ["bob"] })).body;
    await post(owner.token, "srch3", `dms/${dm.id}`, { message: "pineapple pizza tonight?" });
    await until(async () => expect(texts(await search(owner.token, "srch3", "pineapple"))).toHaveLength(2));
    const own = (await search(owner.token, "srch3", "pineapple")).body.results as Json[];
    expect(own.map((r) => r.channel ?? `dm:${r.dm}`).sort()).toEqual([`dm:${dm.id}`, "secret"]);
    expect(own.find((r) => r.dm)!.permalink).toBe(`${E.BASE_URL}/chat/@srch3/~${dm.id}/${own.find((r) => r.dm)!.id}`);
    // Bob is in the DM, not the private channel.
    expect(texts(await search(bob.token, "srch3", "pineapple"))).toEqual(["pineapple pizza tonight?"]);
    expect((await search(bob.token, "srch3", "in:#secret pineapple")).status).toBe(400);
    // Outsiders can't search at all.
    const eve = await bootstrap("srch3-eve", 5);
    expect([403, 404]).toContain((await search(eve.token, "srch3", "pineapple")).status);
  });

  it("stops where the search mechanism is off", async () => {
    const { bob } = await workspace("srch4");
    await post(bob.token, "srch4", "channels/general", { message: "findable words" });
    await until(async () => expect(texts(await search(bob.token, "srch4", "findable"))).toHaveLength(1));
    expect((await operator({ search: "forbid" })).status).toBe(200);
    expect(texts(await search(bob.token, "srch4", "findable"))).toEqual([]);
    const off = await search(bob.token, "srch4", "in:#general findable");
    expect(off.status).toBe(403);
    expect(off.body.error).toBe("mechanism_off");
    // Messages posted meanwhile aren't indexed, so lifting it doesn't surface them.
    await post(bob.token, "srch4", "channels/general", { message: "findable later" });
    await operator({ search: null });
    await new Promise((r) => setTimeout(r, 100));
    expect(texts(await search(bob.token, "srch4", "findable"))).toEqual(["findable words"]);
  });

  it("charges the workspace owner per query, and still finds archived messages", async () => {
    const { owner, bob } = await workspace("srch5");
    await post(bob.token, "srch5", "channels/general", { message: "an old decision about kumquats" });
    await until(async () => expect(texts(await search(bob.token, "srch5", "kumquats"))).toHaveLength(1));
    const bal = () => balance(owner.token);
    const bobBal = () => balance(bob.token);
    const [o0, b0] = [await bal(), await bobBal()];
    await search(bob.token, "srch5", "kumquats");
    // The query is the owner's; Bob pays only the API request, as for any directory call.
    const P = prices as unknown as PriceTable;
    expect(o0 - (await bal())).toBe(actionPriceMicros(P, "chat_search_query", tierFor(P, 0)));
    expect(b0 - (await bobBal())).toBe(actionPriceMicros(P, "api_request", tierFor(P, 0)));

    const stub = E.TOPIC.get(E.TOPIC.idFromName("@srch5/c_general")) as unknown as { chatHousekeepingAt(n: number): Promise<void> };
    await stub.chatHousekeepingAt(Math.floor(Date.now() / 1000) + 400 * 86400);
    const r = (await search(bob.token, "srch5", "kumquats")).body.results as Json[];
    expect(r).toHaveLength(1);
    expect((await call(bob.token, "GET", `/v1/chat/srch5/channels/general/messages/${r[0]!.id}`)).body).toMatchObject({ archived: true });
  });
});

describe("narrowing qualifiers", () => {
  it("narrows by workspace, room kind, DM partner and message kind", async () => {
    const { owner, bob } = await workspace("srch7");
    const carol = await bootstrap("srch7-carol", 5);
    const inv = await call(owner.token, "POST", "/v1/chat/srch7/invites", { max_uses: 1 });
    expect((await call(carol.token, "POST", "/v1/chat/srch7/join", { code: inv.body.code, handle: "carol" })).status).toBe(201);
    const g = "channels/general";
    const root = await post(owner.token, "srch7", g, { message: "kiwi in general" });
    await post(bob.token, "srch7", g, { message: "kiwi reply", thread: root.id });
    const dm = async (members: string[], message: string) => {
      const d = (await call(owner.token, "POST", "/v1/chat/srch7/dms", { members })).body;
      await post(owner.token, "srch7", `dms/${d.id}`, { message });
      return d.id as string;
    };
    const withBob = await dm(["bob"], "kiwi dm with bob");
    const group = await dm(["bob", "carol"], "kiwi group dm");
    await dm(["carol"], "kiwi dm with carol");
    await until(async () => expect(texts(await search(owner.token, "srch7", "kiwi"))).toHaveLength(5));
    const sorted = async (token: string, q: string) => {
      const r = await search(token, "srch7", q);
      expect(r.status, r.text).toBe(200);
      return texts(r).sort();
    };

    // Room kind.
    expect(await sorted(owner.token, "kiwi is:dm")).toEqual(["kiwi dm with bob", "kiwi dm with carol", "kiwi group dm"]);
    expect(await sorted(owner.token, "kiwi is:channel")).toEqual(["kiwi in general", "kiwi reply"]);
    expect(await sorted(owner.token, "kiwi is:dm is:channel")).toHaveLength(5);
    expect(await sorted(owner.token, "kiwi in:#general is:dm")).toEqual([]);
    // DM partner: DMs that include every one named; never DMs the searcher isn't in.
    expect(await sorted(owner.token, "kiwi with:@bob")).toEqual(["kiwi dm with bob", "kiwi group dm"]);
    expect(await sorted(owner.token, "kiwi with:@bob with:@carol")).toEqual(["kiwi group dm"]);
    expect(await sorted(bob.token, "kiwi with:@carol")).toEqual(["kiwi group dm"]);
    expect(await sorted(bob.token, "kiwi with:me")).toEqual(["kiwi dm with bob", "kiwi group dm"]);
    expect(((await search(owner.token, "srch7", "kiwi with:@bob")).body.results as Json[]).map((r) => r.dm).sort()).toEqual([withBob, group].sort());
    expect((await search(owner.token, "srch7", "with:@nobody")).body.message).toContain("with:@nobody: no such member");
    // Replies or not.
    expect(await sorted(owner.token, "kiwi is:root in:#general")).toEqual(["kiwi in general"]);
    expect(await sorted(owner.token, "kiwi is:thread")).toEqual(["kiwi reply"]);
    expect(await sorted(owner.token, "kiwi is:thread is:root")).toHaveLength(5);
    // System messages (a channel's policy change is announced in it).
    expect((await call(owner.token, "PUT", "/v1/chat/srch7/channels/general/policy", { mechanisms: { scheduled_messages: "deny" } })).status).toBe(200);
    await until(async () => expect(texts(await search(owner.token, "srch7", "deny is:system"))).toHaveLength(1));
    const sys = (await search(owner.token, "srch7", "is:system")).body.results as Json[];
    expect(sys.length).toBeGreaterThan(0);
    expect(sys.every((r) => r.kind === "system")).toBe(true);
    expect(texts(await search(owner.token, "srch7", "kiwi is:system"))).toEqual([]);
    // The workspace itself: in:@srch7 is everything; in:@srch7/#general is that channel; another workspace is a 400.
    expect(await sorted(owner.token, "kiwi in:@srch7")).toHaveLength(5);
    expect(await sorted(owner.token, "kiwi in:@srch7/#general")).toEqual(["kiwi in general", "kiwi reply"]);
    expect(await sorted(owner.token, "kiwi in:@elsewhere in:#general")).toEqual(["kiwi in general", "kiwi reply"]);
    const other = await search(owner.token, "srch7", "kiwi in:@elsewhere");
    expect(other.status).toBe(400);
    expect(other.body.message).toContain("in:@elsewhere names another workspace");
    expect((await search(owner.token, "srch7", "kiwi in:@srch7/#nope")).body.message).toContain("no such channel");
    expect((await call(owner.token, "POST", "/v1/chat/srch7/feeds", { scope: "search", query: "kiwi in:@elsewhere" })).status).toBe(400);
  });
});

describe("search everywhere, and export", () => {
  it("answers /search, chat_search and search feeds", async () => {
    const { bob } = await workspace("srch6");
    const m = await post(bob.token, "srch6", "channels/general", { message: "the *zebra* migration starts monday" });
    await until(async () => expect(texts(await search(bob.token, "srch6", "zebra"))).toHaveLength(1));

    const slash = await call(bob.token, "POST", "/v1/chat/srch6/channels/general/commands", { text: "/search zebra" });
    expect(slash.status).toBe(200);
    expect(slash.body.ephemeral).toBe(`**Search: zebra**\n- [#general](${E.BASE_URL}/chat/@srch6/general/${m.id}) @bob: the zebra migration starts monday`);

    const rpc = await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(bob.token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_search", arguments: { workspace: "srch6", query: "zebra" } } }) });
    const out = ((await rpc.json()) as { result: Json }).result;
    expect(out.isError).toBeFalsy();
    expect(out.structuredContent.results).toEqual([expect.objectContaining({ id: m.id, channel: "general", snippet: "the zebra migration starts monday" })]);

    const feed = await call(bob.token, "POST", "/v1/chat/srch6/feeds", { scope: "search", query: "zebra in:#general" });
    expect(feed.status).toBe(201);
    expect(feed.body).toMatchObject({ scope: "search", query: "zebra in:#general", title: '"zebra in:#general" in @srch6' });
    expect((await call(bob.token, "POST", "/v1/chat/srch6/feeds", { scope: "search", query: "has:nothing" })).status).toBe(400);
    const json = await SELF.fetch(feed.body.urls.json, { headers: { "cf-connecting-ip": "203.0.113.77" } });
    expect(json.status).toBe(200);
    const doc = (await json.json()) as { items: Json[]; home_page_url: string };
    expect(doc.items).toEqual([expect.objectContaining({ url: `${E.BASE_URL}/chat/@srch6/general/${m.id}`, content_html: expect.stringContaining("<mark>zebra</mark>") })]);
  });

  it("exports a room, hot and archived, as JSON pages or NDJSON", async () => {
    const { owner, bob } = await workspace("exp1");
    for (let i = 0; i < 3; i++) await post(bob.token, "exp1", "channels/general", { message: `old ${i}` });
    const stub = E.TOPIC.get(E.TOPIC.idFromName("@exp1/c_general")) as unknown as { chatHousekeepingAt(n: number): Promise<void> };
    await stub.chatHousekeepingAt(Math.floor(Date.now() / 1000) + 400 * 86400);
    const root = await post(bob.token, "exp1", "channels/general", { message: "new 0" });
    await post(owner.token, "exp1", "channels/general", { message: "new reply", thread: root.id });
    await call(owner.token, "PUT", `/v1/chat/exp1/channels/general/messages/${root.id}/reactions/${encodeURIComponent(":tada:")}`);

    const r = await SELF.fetch(`${BASE}/v1/chat/exp1/channels/general/export`, { headers: auth(bob.token) });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^application\/x-ndjson/);
    expect(r.headers.get("content-disposition")).toContain('filename="exp1-c_general.ndjson"');
    const lines = new TextDecoder().decode(await r.arrayBuffer()).trim().split("\n").map((l) => JSON.parse(l) as Json);
    const posts = lines.filter((m) => /^(old|new)/.test(m.message ?? ""));
    expect(posts.map((m) => [m.message, !!m.archived])).toEqual([["old 0", true], ["old 1", true], ["old 2", true], ["new 0", false], ["new reply", false]]);
    expect(posts[3]!.reactions).toEqual([{ emoji: ":tada:", count: 1, accounts: [owner.account_id] }]);
    // Reactions are folded into their messages, not exported as events.
    expect(lines.every((m) => ["post", "reply", "system"].includes(m.kind))).toBe(true);
    const seqs = lines.map((m) => m.seq as number);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

    // JSON pages walk the same list.
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(bob.token, "GET", `/v1/chat/exp1/channels/general/export?format=json&limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.status).toBe(200);
      seen.push(...(page.body.messages as Json[]).map((m) => m.id as string));
      cursor = page.body.cursor;
      expect(page.body.has_more).toBe(!!cursor);
    } while (cursor);
    expect(seen).toEqual(lines.map((m) => m.id));
    expect((await call(bob.token, "GET", "/v1/chat/exp1/channels/general/export?format=xml")).status).toBe(400);
    expect((await call(bob.token, "GET", "/v1/chat/exp1/channels/general/export?cursor=abc")).status).toBe(400);
    // The workspace export: every room Bob can read, each line naming its room.
    expect((await call(owner.token, "POST", "/v1/chat/exp1/channels", { name: "secret", private: true })).status).toBe(201);
    await post(owner.token, "exp1", "channels/secret", { message: "not for bob" });
    expect((await call(owner.token, "POST", "/v1/chat/exp1/channels", { name: "random" })).status).toBe(201);
    await post(owner.token, "exp1", "channels/random", { message: "public, unjoined" });
    const dm = (await call(owner.token, "POST", "/v1/chat/exp1/dms", { members: ["bob"] })).body;
    await post(owner.token, "exp1", `dms/${dm.id}`, { message: "psst" });
    const all = await SELF.fetch(`${BASE}/v1/chat/exp1/export`, { headers: auth(bob.token) });
    expect(all.status).toBe(200);
    const wl = new TextDecoder().decode(await all.arrayBuffer()).trim().split("\n").map((l) => JSON.parse(l) as Json);
    const where = (m: Json) => m.channel ? `#${m.channel}` : `dm`;
    expect(wl.filter((m) => !m.error && m.kind !== "system").map((m) => `${where(m)} ${m.message}`)).toEqual([
      "#general old 0", "#general old 1", "#general old 2", "#general new 0", "#general new reply", "#random public, unjoined", "dm psst",
    ]);
    expect(wl.some((m) => m.channel === "secret")).toBe(false);

    const eve = await bootstrap("exp1-eve", 5);
    expect((await call(eve.token, "GET", "/v1/chat/exp1/channels/general/export")).status).toBe(403);
  });
});
