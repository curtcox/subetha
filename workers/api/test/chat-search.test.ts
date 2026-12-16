// SubEtha Chat workspace search (spec/chat.md §10.2, CHAT_PLAN.md C8, Phase 8): rooms queue index
// changes in the publish transaction and send them to the workspace's SearchDO; a member searches
// only rooms they can read where the search mechanism applies.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionPriceMicros, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { ulid } from "@subetha/sdk/protocol";
import { parseSearchQuery } from "@subetha/sdk/chat";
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
    const bad = await search(bob.token, "srch1", "has:gif on:yesterweek in:#nope!");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("has:gif");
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

describe("mentions and file kinds", () => {
  const P = prices as unknown as PriceTable;
  type Topic = { chatHousekeepingAt(n: number): Promise<void> };
  const mentionsOf = (ws: string) => runInDurableObject(E.SEARCH.get(E.SEARCH.idFromName(ws)), async (_o, state) =>
    state.storage.sql.exec<{ id: string; handle: string }>("SELECT d.id, m.handle FROM doc_mentions m JOIN docs d ON d.rowid = m.rowid ORDER BY m.handle").toArray().map((r) => `${r.id}:${r.handle}`));

  it("finds mentions, to:me and attachment kinds, and keeps mentions current through edits and deletes", async () => {
    const { owner, bob } = await workspace("srch8");
    const carol = await bootstrap("srch8-carol", 5);
    const inv = await call(owner.token, "POST", "/v1/chat/srch8/invites", { max_uses: 1 });
    expect((await call(carol.token, "POST", "/v1/chat/srch8/join", { code: inv.body.code, handle: "carol" })).status).toBe(201);
    expect((await call(owner.token, "POST", "/v1/chat/srch8/channels", { name: "side" })).status).toBe(201);
    const g = "channels/general";
    const toBob = await post(owner.token, "srch8", g, { message: "plum for @bob" });
    await post(owner.token, "srch8", g, { message: "plum for @carol and @bob" });
    await post(owner.token, "srch8", g, { message: "plum for @here" });
    await post(owner.token, "srch8", "channels/side", { message: "plum for @here in side" });
    await post(owner.token, "srch8", g, { message: "plum photo", attachments: [{ name: "plum.jpg", url: "https://cdn.example.com/plum.jpg", size: 10, type: "image/jpeg" }] });
    await post(owner.token, "srch8", g, { message: "plum report", attachments: [{ name: "Plum Report.PDF", url: "https://cdn.example.com/r.pdf", size: 10 }] });
    await post(owner.token, "srch8", g, { message: "plum clip", attachments: [{ name: "clip", url: "https://cdn.example.com/c", size: 10, type: "audio/ogg; codecs=opus" }] });
    await until(async () => expect(texts(await search(owner.token, "srch8", "plum"))).toHaveLength(7));
    const sorted = async (token: string, q: string) => {
      const r = await search(token, "srch8", q);
      expect(r.status, r.text).toBe(200);
      return texts(r).sort();
    };

    expect(await sorted(owner.token, "mentions:@bob")).toEqual(["plum for @carol and @bob", "plum for @bob"].sort());
    expect(await sorted(bob.token, "plum mentions:me")).toEqual(["plum for @carol and @bob", "plum for @bob"].sort());
    expect(await sorted(owner.token, "mentions:@bob mentions:@carol")).toHaveLength(2);
    expect(await sorted(owner.token, "mentions:@here")).toEqual(["plum for @here", "plum for @here in side"].sort());
    // to:me: mentions of me, and @here/@channel/@everyone only in rooms I'm in (Bob isn't in #side).
    expect(await sorted(bob.token, "to:me")).toEqual(["plum for @bob", "plum for @carol and @bob", "plum for @here"].sort());
    expect(await sorted(carol.token, "plum to:me")).toEqual(["plum for @carol and @bob", "plum for @here"].sort());
    expect(await sorted(bob.token, "to:me mentions:@carol")).toEqual(["plum for @carol and @bob"]);
    expect((await search(owner.token, "srch8", "mentions:@nobody")).body.message).toContain("mentions:@nobody: no such member");
    expect((await search(owner.token, "srch8", "to:bob")).body.message).toContain("to:bob");
    // Attachment kinds: from the media type, else the name's extension.
    expect(await sorted(owner.token, "has:image")).toEqual(["plum photo plum.jpg"]);
    expect(await sorted(owner.token, "has:pdf")).toEqual([expect.stringContaining("plum report")]);
    expect(await sorted(owner.token, "has:audio")).toEqual([expect.stringContaining("plum clip")]);
    expect(await sorted(owner.token, "has:video")).toEqual([]);
    expect(await sorted(owner.token, "has:file plum")).toHaveLength(3);

    // An edit that changes who's mentioned replaces the message's mentions; a delete removes them.
    expect((await call(owner.token, "PATCH", `/v1/chat/srch8/${g}/messages/${toBob.id}`, { message: "plum for @carol now" })).status).toBe(200);
    await until(async () => expect(await sorted(owner.token, "mentions:@carol")).toEqual(["plum for @carol and @bob", "plum for @carol now"].sort()));
    expect(await sorted(owner.token, "mentions:@bob")).toEqual(["plum for @carol and @bob"]);
    expect((await mentionsOf("srch8")).filter((m) => m.startsWith(`${toBob.id}:`))).toEqual([`${toBob.id}:carol`]);
    expect((await call(owner.token, "DELETE", `/v1/chat/srch8/${g}/messages/${toBob.id}`)).status).toBe(200);
    await until(async () => expect((await mentionsOf("srch8")).filter((m) => m.startsWith(`${toBob.id}:`))).toEqual([]));
  });

  it("re-indexes a room from before mentions, hot and archived, without charging again", async () => {
    const { owner, bob } = await workspace("srch9");
    const g = "channels/general";
    await post(owner.token, "srch9", g, { message: "old fig for @bob", attachments: [{ name: "fig.png", url: "https://cdn.example.com/fig.png", size: 10 }] });
    await post(owner.token, "srch9", g, { message: "another old fig for @bob" });
    await until(async () => expect(texts(await search(bob.token, "srch9", "fig"))).toHaveLength(2));
    // Both go to the archive; then a newer, hot one.
    const topic = E.TOPIC.get(E.TOPIC.idFromName("@srch9/c_general")) as unknown as Topic;
    const later = Math.floor(Date.now() / 1000) + 400 * 86400;
    await topic.chatHousekeepingAt(later);
    await post(owner.token, "srch9", g, { message: "new fig for @bob" });
    await until(async () => expect(texts(await search(bob.token, "srch9", "fig"))).toHaveLength(3));
    // A deleted archived message stays out of the index.
    const gone = await post(owner.token, "srch9", g, { message: "doomed fig for @bob" });
    await until(async () => expect(texts(await search(bob.token, "srch9", "fig"))).toHaveLength(4));
    expect((await call(owner.token, "DELETE", `/v1/chat/srch9/${g}/messages/${gone.id}`)).status).toBe(200);
    await until(async () => expect(texts(await search(bob.token, "srch9", "fig"))).toHaveLength(3));

    // Make it look like version 1: the index has no mentions or kinds, and the room says so.
    await runInDurableObject(E.SEARCH.get(E.SEARCH.idFromName("srch9")), async (_o, state) => {
      state.storage.sql.exec("DELETE FROM doc_mentions");
      state.storage.sql.exec("UPDATE docs SET flags = flags & 7");
    });
    await runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName("@srch9/c_general")), async (_o, state) => {
      state.storage.sql.exec("DELETE FROM kv WHERE k = 'search_index_version'");
      state.storage.sql.exec("INSERT INTO kv (k, v) VALUES ('search_backfilled', 'true') ON CONFLICT(k) DO UPDATE SET v = excluded.v");
    });
    expect(texts(await search(bob.token, "srch9", "mentions:me"))).toEqual([]);
    expect(texts(await search(bob.token, "srch9", "has:image"))).toEqual([]);

    // The alarm brings it up to date: hot and archived messages, no charge for messages the index had.
    await topic.chatHousekeepingAt(later); // archive rent for this time is already paid
    const b0 = await balance(owner.token);
    await topic.chatHousekeepingAt(later);
    await topic.chatHousekeepingAt(later);
    expect(texts(await search(bob.token, "srch9", "mentions:me")).sort()).toEqual(["another old fig for @bob", "new fig for @bob", "old fig for @bob fig.png"].sort());
    expect(texts(await search(bob.token, "srch9", "has:image"))).toEqual(["old fig for @bob fig.png"]);
    const query = actionPriceMicros(P, "chat_search_query", tierFor(P, 0));
    expect(b0 - (await balance(owner.token))).toBe(2 * query);
    expect(await runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName("@srch9/c_general")), async (_o, state) =>
      state.storage.sql.exec<{ k: string; v: string }>("SELECT k, v FROM kv WHERE k LIKE 'search_%' ORDER BY k").toArray())).toEqual([{ k: "search_index_version", v: "3" }]);
    expect((await mentionsOf("srch9")).some((m) => m.startsWith(`${gone.id}:`))).toBe(false);
  });

  it("counts only ids new to the index as added; re-puts touch only what's there", async () => {
    type Index = { index(owner: string, ops: unknown[]): Promise<{ ok: boolean; value: unknown }>; query(p: unknown): { results: { id: string }[] } };
    const id = ulid(), ghost = ulid();
    const doc = (i: string, text: string, mentions: string[]) => ({ id: i, room: "c_general", kind: "post", author: null, time: 1, text, flags: 0, mentions });
    const out = await runInDurableObject(E.SEARCH.get(E.SEARCH.idFromName("srch10")), async (o, state) => {
      const s = o as unknown as Index;
      const rows = () => state.storage.sql.exec<{ handle: string }>("SELECT handle FROM doc_mentions ORDER BY handle").toArray().map((r) => r.handle);
      const a = await s.index("acct", [{ op: "put", doc: doc(id, "a date palm", ["ana"]) }]);
      const b = await s.index("acct", [{ op: "put", doc: doc(id, "a coconut palm", ["bo", "cy"]) }]);
      const m1 = rows();
      const c = await s.index("acct", [{ op: "reput", doc: doc(id, "a coconut palm", ["Dee"]) }, { op: "reput", doc: doc(ghost, "ghost palm", ["ana"]) }]);
      const m2 = rows();
      const found = s.query({ rooms: ["c_general"], query: { ...parseSearchQuery("palm"), mentions: [] }, sort: "recent", limit: 10 }).results.map((r) => r.id);
      const d = await s.index("acct", [{ op: "del", id }]);
      return { a: a.value, b: b.value, c: c.value, d: d.value, m1, m2, m3: rows(), found };
    });
    expect(out).toEqual({
      a: { put: 1, added: 1, deleted: 0 }, b: { put: 1, added: 0, deleted: 0 }, c: { put: 1, added: 0, deleted: 0 }, d: { put: 0, added: 0, deleted: 1 },
      m1: ["bo", "cy"], m2: ["dee"], m3: [], found: [id],
    });
  });
});

describe("search across workspaces", () => {
  const all = (token: string, q: string, extra = "") => call(token, "GET", `/v1/chat/search?q=${encodeURIComponent(q)}${extra}`);
  const P = prices as unknown as PriceTable;
  const QUERY_PRICE = actionPriceMicros(P, "chat_search_query", tierFor(P, 0));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function owned(ws: string) {
    const owner = await bootstrap(ws, 5);
    expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    return owner;
  }
  async function join(ws: string, ownerToken: string, who: { token: string }, handle: string) {
    const inv = await call(ownerToken, "POST", `/v1/chat/${ws}/invites`, { max_uses: 1 });
    const r = await call(who.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle });
    expect(r.status, r.text).toBe(201);
  }
  /** Every page of a search, following cursors. */
  async function pages(token: string, q: string, extra = "") {
    const out: Json[] = [];
    let cursor: string | undefined;
    let n = 0;
    do {
      const r = await all(token, q, `${extra}${cursor ? `&cursor=${cursor}` : ""}`);
      expect(r.status, r.text).toBe(200);
      out.push(r.body);
      cursor = r.body.cursor;
      expect(r.body.has_more).toBe(!!cursor);
    } while (cursor && ++n < 20);
    return out;
  }

  it("merges every workspace the member is in, newest first, page by page", async () => {
    const a = await owned("xs1a"), b = await owned("xs1b"), c = await owned("xs1c");
    const bob = await bootstrap("xs1-bob", 5);
    for (const [ws, o] of [["xs1a", a], ["xs1b", b], ["xs1c", c]] as const) await join(ws, o.token, bob, "bob");
    const posted: string[] = [];
    for (let i = 0; i < 6; i++) {
      const ws = i % 2 ? "xs1b" : "xs1a";
      await post(bob.token, ws, "channels/general", { message: `otter number ${i}` });
      posted.push(`${ws} otter number ${i}`);
      await sleep(5);
    }
    // In #secret of @xs1c, which Bob isn't in.
    expect((await call(c.token, "POST", "/v1/chat/xs1c/channels", { name: "secret", private: true })).status).toBe(201);
    await post(c.token, "xs1c", "channels/secret", { message: "otter in secret" });
    // Ciphertext in an encrypted room of @xs1a, whose text would match if it were indexed.
    expect((await call(a.token, "POST", "/v1/chat/xs1a/channels", { name: "vault", encrypted: true })).status).toBe(201);
    expect((await call(a.token, "POST", "/v1/chat/xs1a/channels/vault/members", { members: ["bob"] })).status).toBeLessThan(300);
    const sealed = { id: ulid(), time: Math.floor(Date.now() / 1000), topic: "@xs1a/c_vault", message: "otter", enc: { alg: "xchacha20poly1305", kid: "k1", nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, chat: { v: 1, kind: "post" } };
    const enc = await call(a.token, "POST", "/v1/chat/xs1a/channels/vault/messages", { envelope: sealed });
    expect(enc.status, enc.text).toBe(200);
    await until(async () => expect((await all(c.token, "otter")).body.results).toHaveLength(1));
    await until(async () => expect((await all(bob.token, "otter")).body.results).toHaveLength(6));
    expect(texts(await all(a.token, "otter in:@xs1a"))).toHaveLength(3);

    const ps = await pages(bob.token, "otter", "&limit=2");
    expect(ps).toHaveLength(3);
    const seen = ps.flatMap((x) => (x.results as Json[]).map((r) => `${r.workspace} ${r.snippet}`));
    expect(seen).toEqual([...posted].reverse());
    for (const x of ps) expect(x).toMatchObject({ searched: ["xs1a", "xs1b", "xs1c"], skipped: [], sort: "recent", query: "otter" });
    const first = ps[0]!.results[0] as Json;
    expect(first).toMatchObject({ workspace: "xs1b", channel: "general", from: { handle: "bob" } });
    expect(first.permalink).toBe(`${E.BASE_URL}/chat/@xs1b/general/${first.id}`);

    // By relevance: every match once, across pages.
    const rel = await pages(bob.token, "otter", "&limit=4&sort=relevant");
    expect(rel.flatMap((x) => (x.results as Json[]).map((r) => r.id)).length).toBe(6);
    expect(new Set(rel.flatMap((x) => (x.results as Json[]).map((r) => r.id))).size).toBe(6);
    expect(rel[0]!.sort).toBe("relevant");

    // Narrowing to workspaces.
    expect(texts(await all(bob.token, "otter in:@xs1a"))).toEqual(["otter number 4", "otter number 2", "otter number 0"]);
    expect((await all(bob.token, "otter in:@xs1a")).body.searched).toEqual(["xs1a"]);
    expect(texts(await all(bob.token, "otter in:@xs1b/#general"))).toHaveLength(3);
    expect(texts(await all(bob.token, "otter in:#general"))).toHaveLength(6);
    expect(texts(await all(bob.token, "otter from:@bob is:channel"))).toHaveLength(6);
    // Names that match nothing anywhere, or a workspace Bob isn't in, are 400s; a channel that only some have narrows.
    expect((await all(bob.token, "otter in:@nowhere")).body.message).toContain("in:@nowhere isn't a workspace you're in");
    expect((await all(bob.token, "otter from:@nobody")).body.message).toContain("from:@nobody names nothing in any workspace you're in");
    expect((await all(bob.token, "otter in:#nochannel")).status).toBe(400);
    expect((await call(a.token, "POST", "/v1/chat/xs1a/channels", { name: "only-a" })).status).toBe(201);
    expect(texts(await all(bob.token, "otter in:#only-a"))).toEqual([]);
    // A cursor is tied to its query and order.
    const cur = (await all(bob.token, "otter", "&limit=2")).body.cursor as string;
    expect((await all(bob.token, "badger", `&limit=2&cursor=${cur}`)).body.message).toContain("cursor isn't from this search");
    expect((await all(bob.token, "otter", `&limit=2&sort=relevant&cursor=${cur}`)).status).toBe(400);
    expect((await all(bob.token, "otter", "&cursor=garbage")).status).toBe(400);
    expect((await all(bob.token, "   ")).body).toMatchObject({ results: [], searched: [], skipped: [] });

    // chat_search without a workspace searches them all.
    const rpc = await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(bob.token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_search", arguments: { query: "otter", limit: 3 } } }) });
    const out = ((await rpc.json()) as { result: Json }).result;
    expect(out.isError).toBeFalsy();
    expect((out.structuredContent.results as Json[]).map((r) => `${r.workspace} ${r.snippet}`)).toEqual([...posted].reverse().slice(0, 3));
  });

  it("skips workspaces it can't search, charges only those it asks, and rechecks access each page", async () => {
    const ws = ["xs2d", "xs2e", "xs2f", "xs2g"] as const;
    const owners: Record<string, { token: string; account_id: string }> = {};
    const bob = await bootstrap("xs2-bob", 5);
    for (const w of ws) { owners[w] = await owned(w); await join(w, owners[w]!.token, bob, "bob"); }
    await post(bob.token, "xs2d", "channels/general", { message: "heron in d" });
    await post(bob.token, "xs2e", "channels/general", { message: "heron in e" });
    await post(bob.token, "xs2f", "channels/general", { message: "heron one in f" });
    await sleep(5);
    await post(bob.token, "xs2f", "channels/general", { message: "heron two in f" });
    await sleep(5);
    await post(bob.token, "xs2g", "channels/general", { message: "heron in g" });
    await until(async () => expect((await all(bob.token, "heron")).body.results).toHaveLength(5));
    // @xs2d turns search off; @xs2e's index rent goes unpaid.
    expect((await call(owners.xs2d!.token, "PUT", "/v1/chat/xs2d/policy", { mechanisms: { search: "deny" } })).status).toBe(200);
    await runInDurableObject(E.SEARCH.get(E.SEARCH.idFromName("xs2e")), async (_o, state) => {
      state.storage.sql.exec("INSERT INTO kv (k, v) VALUES ('unpaid', 'true') ON CONFLICT(k) DO UPDATE SET v = excluded.v");
    });

    const bal = (w: string) => balance(owners[w]!.token);
    const before = { d: await bal("xs2d"), e: await bal("xs2e"), f: await bal("xs2f"), g: await bal("xs2g") };
    const p1 = await all(bob.token, "heron", "&limit=1");
    expect(p1.status, p1.text).toBe(200);
    expect(texts(p1)).toEqual(["heron in g"]);
    expect(p1.body).toMatchObject({ searched: ["xs2f", "xs2g"], skipped: [{ workspace: "xs2d", reason: "search_off" }, { workspace: "xs2e", reason: "insufficient_balance" }], has_more: true });
    // Only the workspaces it searched paid.
    expect(before.d - (await bal("xs2d"))).toBe(0);
    expect(before.e - (await bal("xs2e"))).toBe(0);
    expect(before.f - (await bal("xs2f"))).toBe(QUERY_PRICE);
    expect(before.g - (await bal("xs2g"))).toBe(QUERY_PRICE);
    // @xs2g is finished: the next page doesn't ask it, or charge its owner.
    const [f1, g1] = [await bal("xs2f"), await bal("xs2g")];
    const p2 = await all(bob.token, "heron", `&limit=1&cursor=${p1.body.cursor}`);
    expect(texts(p2)).toEqual(["heron two in f"]);
    expect(p2.body.skipped).toEqual(p1.body.skipped);
    expect(f1 - (await bal("xs2f"))).toBe(QUERY_PRICE);
    expect(g1 - (await bal("xs2g"))).toBe(0);
    const p3 = await all(bob.token, "heron", `&limit=1&cursor=${p2.body.cursor}`);
    expect(texts(p3)).toEqual(["heron one in f"]);
    // The last page can still say more (it can't tell f is finished until it asks).
    if (p3.body.cursor) expect((await all(bob.token, "heron", `&limit=1&cursor=${p3.body.cursor}`)).body.results).toEqual([]);

    // Removed from @xs2f between pages: the next page leaves it out.
    const q1 = await all(bob.token, "heron", "&limit=1");
    expect((await call(owners.xs2f!.token, "DELETE", "/v1/chat/xs2f/members/bob")).status).toBe(200);
    const q2 = await all(bob.token, "heron", `&limit=1&cursor=${q1.body.cursor}`);
    expect(q2.status, q2.text).toBe(200);
    expect(q2.body.results).toEqual([]);
    expect(q2.body.searched).toEqual(["xs2g"]);

    // A token searches only the workspaces its scopes cover, and doesn't name the others.
    const tok = await call(bob.token, "POST", "/v1/tokens", { scopes: ["subscribe:@xs2g/*"] });
    expect(tok.status, tok.text).toBe(201);
    const t = await all(tok.body.token, "heron");
    expect(t.status, t.text).toBe(200);
    expect(t.body).toMatchObject({ searched: ["xs2g"], skipped: [] });
    expect(texts(t)).toEqual(["heron in g"]);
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

  it("restores a workspace NDJSON export into a new workspace with channels, threads, attribution, and search", async () => {
    const { owner, bob } = await workspace("exp2");
    const root = await post(bob.token, "exp2", "channels/general", { message: "launch checklist" });
    await post(owner.token, "exp2", "channels/general", { message: "step one done", thread: root.id });
    expect((await call(owner.token, "POST", "/v1/chat/exp2/channels", { name: "ops" })).status).toBe(201);
    await post(owner.token, "exp2", "channels/ops", { message: "alerts configured" });
    const dm = (await call(owner.token, "POST", "/v1/chat/exp2/dms", { members: ["bob"] })).body;
    await post(owner.token, "exp2", `dms/${dm.id}`, { message: "private dm" });

    // Export the whole source workspace as NDJSON.
    const exported = await SELF.fetch(`${BASE}/v1/chat/exp2/export`, { headers: auth(owner.token) });
    expect(exported.status).toBe(200);
    const ndjson = new TextDecoder().decode(await exported.arrayBuffer());

    // Create a fresh target workspace (only has #general initially).
    const destOwner = await bootstrap("exp2dest", 10);
    expect((await call(destOwner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = await call(destOwner.token, "POST", "/v1/chat/exp2dest/invites", { max_uses: 2 });
    const regularMember = await bootstrap("exp2dest-m", 2);
    expect((await call(regularMember.token, "POST", "/v1/chat/exp2dest/join", { code: inv.body.code, handle: "member" })).status).toBe(201);

    // Non-admins cannot restore an export.
    const denied = await SELF.fetch(`${BASE}/v1/chat/exp2dest/import`, {
      method: "POST",
      headers: auth(regularMember.token, { "content-type": "application/x-ndjson" }),
      body: ndjson,
    });
    expect(denied.status).toBe(403);

    // Dry run reports channels and counts without mutating the workspace.
    const dry = await SELF.fetch(`${BASE}/v1/chat/exp2dest/import?dry_run=1`, {
      method: "POST",
      headers: auth(destOwner.token, { "content-type": "application/x-ndjson" }),
      body: ndjson,
    });
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({
      workspace: "exp2dest",
      dry_run: true,
      created_channels: ["ops"],
      imported: 3,
      threads_restored: 1,
      skipped: { dms: 1 },
    });
    expect(((await call(destOwner.token, "GET", "/v1/chat/exp2dest/channels")).body.channels as Json[]).map((c) => c.name)).toEqual(["general"]);

    // Actual restore creates #ops, restores posts & threads, preserves attribution, and skips DMs.
    const restored = await SELF.fetch(`${BASE}/v1/chat/exp2dest/import`, {
      method: "POST",
      headers: auth(destOwner.token, { "content-type": "application/x-ndjson" }),
      body: ndjson,
    });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({
      workspace: "exp2dest",
      dry_run: false,
      created_channels: ["ops"],
      imported: 3,
      threads_restored: 1,
      skipped: { dms: 1 },
    });

    const gen = ((await call(destOwner.token, "GET", "/v1/chat/exp2dest/channels/general/messages")).body.messages as Json[]).filter((m) => m.kind !== "system");
    expect(gen).toHaveLength(1);
    expect(gen[0]!.message).toContain("Imported from @bob");
    expect(gen[0]!.message).toContain("launch checklist");
    expect(gen[0]!.reply_count).toBe(1);
    const threadReplies = (await call(destOwner.token, "GET", `/v1/chat/exp2dest/channels/general/messages?thread=${gen[0]!.id}`)).body.messages as Json[];
    expect(threadReplies.some((m) => m.kind === "reply" && String(m.message).includes("step one done"))).toBe(true);

    const opsMsgs = ((await call(destOwner.token, "GET", "/v1/chat/exp2dest/channels/ops/messages")).body.messages as Json[]).filter((m) => m.kind !== "system");
    expect(opsMsgs).toHaveLength(1);
    expect(opsMsgs[0]!.message).toContain("alerts configured");

    // Restored messages are immediately indexed and searchable in the new workspace.
    const found = await call(destOwner.token, "GET", "/v1/chat/exp2dest/search?q=checklist");
    expect(found.status).toBe(200);
    expect(found.body.results).toEqual([expect.objectContaining({ channel: "general" })]);
  });
});
