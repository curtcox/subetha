// Search by meaning (spec/chat.md §10.2.2, CHAT_PLAN.md V1–V11) with a stand-in model: opt-in by
// the owner, charged to them, and what must never reach the model.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actionPriceMicros, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { searchStub, type SearchDO } from "../src/durable/search.ts";
import { embed, quantize, similarity } from "../src/durable/search-semantic.ts";
import type { Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const T1 = tierFor(prices as unknown as PriceTable, 0);
const INDEX = actionPriceMicros(prices as unknown as PriceTable, "chat_semantic_index", T1);
const QUERY = actionPriceMicros(prices as unknown as PriceTable, "chat_semantic_query", T1);

/** "Meaning" here: how many words of each topic a text has. */
const TOPICS = [["server", "outage", "down", "site"], ["lunch", "pizza", "food", "menu"], ["holiday", "beach", "vacation"]];
let seen: string[] = [];
let broken = false;
const model = {
  run: async (_: string, input: { text: string[] }) => {
    if (broken) throw new Error("model down");
    seen.push(...input.text);
    return { data: input.text.map((t) => [...TOPICS.map((ws) => ws.filter((w) => t.toLowerCase().includes(w)).length), 0.1]) };
  },
};

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  const parsed: Json = text ? JSON.parse(text) : {};
  return { status: r.status, body: parsed, text };
}
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 3000, interval: 25 });
const find = (token: string, ws: string, q: string, extra = "") => call(token, "GET", `/v1/chat/${ws}/search?q=${encodeURIComponent(q)}&sort=semantic${extra}`);
const texts = (r: { body: Json }) => (r.body.results as Json[]).map((x) => x.snippet as string);
const stats = (ws: string) => searchStub(E, ws).semanticStats();
const post = async (token: string, ws: string, room: string, body: Json) => {
  const r = await call(token, "POST", `/v1/chat/${ws}/${room}/messages`, body);
  expect(r.status, r.text).toBe(200);
  return r.body;
};
/** Waits for `n` messages in the keyword index, then lets the embedding alarm run. */
async function indexed(ws: string, n: number) {
  await until(async () => expect((await searchStub(E, ws).stats()).docs).toBe(n));
  await runDurableObjectAlarm(searchStub(E, ws) as any);
}
/** runInDurableObject for any of the relay's objects (their RPC types are too deep for its generics). */
const poke = runInDurableObject as unknown as (stub: unknown, fn: (o: { env: Env }) => void) => Promise<void>;
/** Gives the workspace's objects the stand-in model. */
async function withModel(ws: string) {
  const give = (o: { env: Env }) => { o.env.AI = model; };
  await poke(searchStub(E, ws), give);
  await poke(E.WORKSPACE.get(E.WORKSPACE.idFromName(ws)), give);
}
async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5, role: "admin" });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  await withModel(ws);
  return { owner, bob };
}
const turn = (token: string, ws: string, on: unknown) => call(token, "PATCH", `/v1/chat/${ws}`, { semantic_search: on });

beforeEach(() => { seen = []; broken = false; });
afterEach(() => { delete (E as any).AI; });

describe("search by meaning", () => {
  it("is off until the owner turns it on, and nobody else can", async () => {
    const { owner, bob } = await workspace("sem1");
    await post(bob.token, "sem1", "channels/general", { message: "the site is down" });
    await indexed("sem1", 1);
    expect(seen).toEqual([]);
    const off = await find(bob.token, "sem1", "server outage");
    expect([off.status, off.body.error]).toEqual([403, "mechanism_off"]);
    expect((await turn(bob.token, "sem1", true)).status).toBe(403); // an admin
    expect((await turn(owner.token, "sem1", "yes")).status).toBe(400);
    expect((await turn(owner.token, "sem1", true)).body.semantic_search).toBe(true);
    expect((await call(bob.token, "GET", "/v1/chat/sem1")).body.semantic_search).toBe(true);
    // Renaming leaves it alone.
    expect((await call(bob.token, "PATCH", "/v1/chat/sem1", { name: "New" })).body).toMatchObject({ name: "New", semantic_search: true });
  });

  it("finds messages by meaning, applies filters, and charges the owner", async () => {
    const { owner, bob } = await workspace("sem2");
    const g = "channels/general";
    await post(bob.token, "sem2", g, { message: "the site is down" });
    await post(owner.token, "sem2", g, { message: "pizza for lunch" });
    const trip = await post(owner.token, "sem2", g, { message: "off to the beach" });
    await turn(owner.token, "sem2", true);
    let before = await balance(owner.token);
    await indexed("sem2", 3);
    expect(await stats("sem2")).toEqual({ on: true, embedded: 3, waiting: 0 });
    expect(before - (await balance(owner.token))).toBe(3 * INDEX);

    before = await balance(owner.token);
    const r = await find(bob.token, "sem2", "server outage", "&limit=1");
    expect(r.body).toMatchObject({ sort: "semantic", has_more: true });
    expect(r.body.cursor).toBeUndefined();
    expect(texts(r)).toEqual(["the site is down"]);
    expect(before - (await balance(owner.token))).toBe(QUERY);
    expect(texts(await find(bob.token, "sem2", "server outage from:@sem2"))).not.toContain("the site is down");
    expect(texts(await find(bob.token, "sem2", "server -pizza"))).toEqual(["the site is down", "off to the beach"]);
    expect((await find(bob.token, "sem2", "from:@bob")).status).toBe(400);
    expect((await find(bob.token, "sem2", "food", "&cursor=r1")).status).toBe(400);
    expect((await call(bob.token, "GET", "/v1/chat/search?q=food&sort=semantic")).status).toBe(400);

    // An edit embeds again; a delete forgets; turning it off forgets everything.
    before = await balance(owner.token);
    expect((await call(owner.token, "PATCH", `/v1/chat/sem2/${g}/messages/${trip.id}`, { message: "pizza menu, food" })).status).toBe(200);
    await until(async () => expect((await stats("sem2")).waiting).toBe(1));
    await runDurableObjectAlarm(searchStub(E, "sem2") as any);
    expect(await stats("sem2")).toEqual({ on: true, embedded: 3, waiting: 0 });
    expect(before - (await balance(owner.token))).toBeGreaterThanOrEqual(INDEX);
    expect(texts(await find(bob.token, "sem2", "food", "&limit=2"))).toContain("pizza menu, food");
    expect((await call(owner.token, "DELETE", `/v1/chat/sem2/${g}/messages/${trip.id}`)).status).toBe(200);
    await until(async () => expect((await stats("sem2")).embedded).toBe(2));
    await turn(owner.token, "sem2", false);
    expect(await stats("sem2")).toEqual({ on: false, embedded: 0, waiting: 0 });
    expect((await find(bob.token, "sem2", "food")).status).toBe(403);
  });

  it("never sends the model encrypted rooms, rooms that refuse, or messages that refuse", async () => {
    const { owner, bob } = await workspace("sem3");
    for (const name of ["quiet", "noai"]) expect((await call(owner.token, "POST", "/v1/chat/sem3/channels", { name })).status).toBe(201);
    const policy = (c: string, mechanisms: Json) => call(owner.token, "PUT", `/v1/chat/sem3/channels/${c}/policy`, { mechanisms });
    expect((await policy("noai", { ai_transforms: "forbid" })).status).toBe(200);
    await turn(owner.token, "sem3", true);
    await post(owner.token, "sem3", "channels/general", { message: "site down one" });
    await post(owner.token, "sem3", "channels/general", { message: "site down two", deny: ["ai_transforms"] });
    await post(owner.token, "sem3", "channels/noai", { message: "site down three" });
    await post(owner.token, "sem3", "channels/quiet", { message: "site down four" });
    await indexed("sem3", 5); // the fifth is the system message about the policy change
    expect(seen.filter((t) => t.startsWith("site down")).sort()).toEqual(["site down four", "site down one"]);
    // A room that stops qualifying is out of the next search, and its embeddings go.
    expect((await policy("quiet", { ai_transforms: "forbid" })).status).toBe(200);
    expect(texts(await find(bob.token, "sem3", "outage"))).toEqual(["site down one"]);
    await searchStub(E, "sem3").setSemantic(true, owner.account_id, "sem3");
    await runDurableObjectAlarm(searchStub(E, "sem3") as any);
    expect((await stats("sem3")).embedded).toBe(1);
    // The workspace's own record of an encrypted room decides, whatever the index holds.
    await runInDurableObject(E.WORKSPACE.get(E.WORKSPACE.idFromName("sem3")) as any, (_: unknown, s: DurableObjectState) => { s.storage.sql.exec("UPDATE rooms SET encrypted = 1 WHERE room = 'c_general'"); });
    expect(texts(await find(bob.token, "sem3", "outage"))).toEqual([]);
  });

  it("returns the money and waits when the model fails", async () => {
    const { owner, bob } = await workspace("sem4");
    await post(bob.token, "sem4", "channels/general", { message: "the site is down" });
    await turn(owner.token, "sem4", true);
    broken = true;
    const before = await balance(owner.token);
    await indexed("sem4", 1);
    expect(await stats("sem4")).toEqual({ on: true, embedded: 0, waiting: 1 });
    expect((await find(bob.token, "sem4", "outage")).status).toBe(503);
    expect(await balance(owner.token)).toBe(before);
    // Paused for about an hour, not retried at once.
    const at = await runInDurableObject(searchStub(E, "sem4") as any, (_: SearchDO, s: DurableObjectState) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeGreaterThan(3_000_000);
  });

  it("can't be turned on where there's no model, and refuses odd answers from one", async () => {
    const owner = await bootstrap("sem5", 5);
    await call(owner.token, "POST", "/v1/chat/workspaces", {});
    await poke(E.WORKSPACE.get(E.WORKSPACE.idFromName("sem5")), (o) => { delete o.env.AI; });
    const r = await turn(owner.token, "sem5", true);
    expect(r.status, r.text).toBe(400);
    for (const data of [undefined, [], [[1, 2], [3]], [[1, "x"], [1, 2]], [[1, NaN], [1, 2]]]) {
      await expect(embed({ AI: { run: async () => ({ data }) } } as unknown as Env, ["a", "b"])).rejects.toThrow();
    }
    expect(similarity(quantize([3, 4]), quantize([6, 8]))).toBeCloseTo(1, 1);
    expect(similarity(quantize([1, 0]), quantize([0, 1]))).toBe(0);
    expect(similarity(quantize([1]), quantize([0, 1]))).toBeNull();
  });
});
