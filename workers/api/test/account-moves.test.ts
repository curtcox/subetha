// Moving topics between two accounts of one person (ACCOUNT_MOVE_PLAN.md): what goes along, who
// pays, who can still use them, and what an interrupted move leaves behind.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { settleMoves } from "../src/account-moves.ts";
import { accountStub } from "../src/durable/account.ts";
import { topicStub, type TopicDO } from "../src/durable/topic.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, linkDba, serveIdToken, serveOidc } from "./dba.ts";
import { addSignin, auth, balance, BASE, bootstrap, clerkJwt, publish } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
type Account = Awaited<ReturnType<typeof bootstrap>>;

async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json", ...headers }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}

/** An account with a Google sign-in, so its owner can confirm it is them. */
async function person(handle: string, usd = 1): Promise<Account> {
  const a = await bootstrap(handle, usd);
  await addSignin(a.account_id, `user_${handle}`);
  return a;
}
const confirm = async (a: Account, purpose: string, fva: unknown = [1, -1]) =>
  call(a.token, "POST", "/v1/account/confirm", { purpose, clerk_session_token: await clerkJwt(`user_${a.handle}`, { claims: { fva } }) });

const dryRun = (from: Account, to: string, more: Json = {}) => call(from.token, "POST", "/v1/account/moves?dry_run=1", { to, topics: "all", ...more });
async function offer(from: Account, to: Account, more: Json = {}): Promise<Json> {
  const plan = (await dryRun(from, `@${to.handle}`, more)).body;
  const { confirmation } = (await confirm(from, plan.plan_hash)).body;
  const r = await call(from.token, "POST", "/v1/account/moves", { to: `@${to.handle}`, topics: "all", ...more, plan_hash: plan.plan_hash, confirmation });
  expect(r.status, r.text).toBe(201);
  return { ...r.body, plan_hash: plan.plan_hash };
}
async function accept(to: Account, move: Json) {
  const { confirmation } = (await confirm(to, move.plan_hash)).body;
  return call(to.token, "POST", `/v1/account/moves/${move.id}/accept`, { plan_hash: move.plan_hash, confirmation });
}
async function moveAll(from: Account, to: Account, more: Json = {}) {
  const move = await offer(from, to, more), r = await accept(to, move);
  expect(r.status, r.text).toBe(200);
  expect(r.body.state).toBe("done");
  return r.body;
}
const poll = async (token: string, topic: string) => {
  const r = await call(token, "GET", `/${topic}/json?poll=1&since=all`);
  return { status: r.status, messages: r.text.trim().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as Json).message) };
};
const create = (a: Account, topic: string, policy: Json = {}) => call(a.token, "PUT", `/v1/topics/${topic}`, { policy });
const owner = async (topic: string) => (await topicStub(E, topic).getMeta())?.owner;
const row = <T>(sql: string, ...args: unknown[]) => E.DB.prepare(sql).bind(...args).first<T>();
async function endpoint(a: Account, kind: string, address: string, config: Json = {}, extra: { verified?: boolean; device?: string } = {}): Promise<string> {
  const id = `ep_${crypto.randomUUID()}`;
  await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at, owner_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, a.account_id, kind, address, JSON.stringify(config), extra.verified === false ? null : 1, Date.now(), extra.device ?? null).run();
  return id;
}
async function subscribe(a: Account, topic: string, endpointId: string): Promise<string> {
  const r = await call(a.token, "POST", "/v1/subscriptions", { topic, endpoint_id: endpointId });
  expect(r.status, r.text).toBe(201);
  return r.body.id;
}

describe("moving topics", () => {
  it("keeps the name, the messages and the settings, and changes only the owner", async () => {
    const a = await person("mv-a"), b = await person("mv-b");
    await create(a, "@mv-a/door", { retention_s: 7200 });
    await publish("@mv-a/door", "ding", auth(a.token));
    const done = await moveAll(a, b);
    expect(done).toMatchObject({ topic_count: 1, topics_left: 0, direction: "in", from: { handle: "mv-a" }, to: { handle: "mv-b" } });

    expect(await owner("@mv-a/door")).toBe(b.account_id);
    expect((await call(b.token, "GET", "/v1/topics")).body.topics).toMatchObject([{ name: "@mv-a/door", policy: { retention_s: 7200 } }]);
    expect((await call(a.token, "GET", "/v1/topics")).body.topics).toEqual([]);
    expect(await poll(b.token, "@mv-a/door")).toEqual({ status: 200, messages: ["ding"] });
    // The new owner can change it; the old one can't, and can't take the name back.
    expect((await create(b, "@mv-a/door", { retention_s: 3600 })).status).toBe(200);
    expect((await create(a, "@mv-a/door")).status).toBe(403);
    // Both accounts' logs name the other.
    const log = async (t: string) => (await call(t, "GET", "/v1/audit")).body.entries.map((e: Json) => e.action);
    expect(await log(a.token)).toContain("account.moved_out");
    expect(await log(b.token)).toContain("account.moved_in");
    expect((await call(a.token, "GET", "/v1/account/moves")).body.moves).toMatchObject([{ state: "done", direction: "out" }]);
  });

  it("lets the old account's devices go on, unless that is turned off", async () => {
    const a = await person("mv-keep"), b = await person("mv-keep2");
    await create(a, "@mv-keep/x"); await create(a, "@mv-keep/y");
    await moveAll(a, b, { topics: ["@mv-keep/x"] });
    await moveAll(a, b, { topics: ["@mv-keep/y"], keep_access: false });
    expect((await publish("@mv-keep/x", "still", auth(a.token))).status).toBe(200);
    expect(await poll(a.token, "@mv-keep/x")).toEqual({ status: 200, messages: ["still"] });
    expect((await publish("@mv-keep/y", "no", auth(a.token))).status).toBe(403);
    expect((await poll(a.token, "@mv-keep/y")).status).toBe(403);
    expect((await publish("@mv-keep/y", "yes", auth(b.token))).status).toBe(200);
  });

  it("closes the old account's streams only when it loses access", async () => {
    const a = await person("mv-ws"), b = await person("mv-ws2");
    const open = async (topic: string) => {
      const r = await SELF.fetch(`${BASE}/${topic}/ws`, { headers: auth(a.token, { upgrade: "websocket" }) });
      const got: string[] = [], state = { closed: 0 };
      r.webSocket!.accept();
      r.webSocket!.addEventListener("message", (e) => { const m = JSON.parse(e.data as string) as Json; if (m.event === "message") got.push(m.message); });
      r.webSocket!.addEventListener("close", (e) => { state.closed = e.code; });
      return { got, state };
    };
    await create(a, "@mv-ws/x"); await create(a, "@mv-ws/y");
    const x = await open("@mv-ws/x"), y = await open("@mv-ws/y");
    await moveAll(a, b, { topics: ["@mv-ws/x"] });
    await moveAll(a, b, { topics: ["@mv-ws/y"], keep_access: false });
    await publish("@mv-ws/x", "after", auth(b.token));
    await expect.poll(() => [x.got, x.state.closed, y.state.closed]).toEqual([["after"], 0, 4403]);
  });

  it("bills each publish to one owner, and gives the old one its reserved credit back", async () => {
    const a = await person("mv-pay", 1), b = await person("mv-pay2", 1);
    for (let i = 0; i < 8; i++) await publish("@mv-pay/x", `m${i}`, auth(a.token)); // enough in a row to open a lease
    const topic = E.TOPIC.get(E.TOPIC.idFromName("@mv-pay/x"));
    const leases = () => runInDurableObject(topic, (o) => (o as unknown as TopicDO).leases.length);
    expect(await leases()).toBeGreaterThan(0);
    const publishing = Promise.all(Array.from({ length: 12 }, (_, i) => publish("@mv-pay/x", `during${i}`, auth(a.token)).then((r) => r.status)));
    await moveAll(a, b);
    expect(new Set(await publishing)).toEqual(new Set([200]));
    expect((await poll(b.token, "@mv-pay/x")).messages).toHaveLength(20);

    const held = async (x: Account) => (await accountStub(E, x.account_id).balance()).reserved;
    await topicStub(E, "@mv-pay/x").flushLeases();
    expect([await held(a), await held(b)]).toEqual([0, 0]);
    // What the owner pays for the topic now comes from the new account only.
    const before = await balance(a.token);
    await publish("@mv-pay/x", "mine", auth(b.token));
    await topicStub(E, "@mv-pay/x").flushLeases();
    expect(await balance(a.token)).toBe(before);
  });

  it("charges the new account what the dry run said", async () => {
    const a = await person("mv-cost"), b = await person("mv-cost2");
    await create(a, "@mv-cost/x");
    const move = await offer(a, b);
    const { price_usd_micros: price } = (await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body;
    expect(price).toBeGreaterThan(0);
    const before = await balance(b.token);
    await accept(b, move);
    expect(before - (await balance(b.token))).toBe(price);
  });

  it("moves global names, with or without a topic, and takes them off sale", async () => {
    const a = await person("mv-name", 200), b = await person("mv-name2");
    expect((await call(a.token, "POST", "/v1/names/mv-porch/buy", { max_price_usd_micros: 2e12 })).status).toBe(201);
    await moveAll(a, b, { topics: ["mv-porch"] });
    expect((await call(b.token, "GET", "/v1/names/mv-porch")).body).toMatchObject({ yours: true, ask_usd_micros: null });
    expect((await publish("mv-porch", "hi", auth(b.token))).status).toBe(200);
  });
});

describe("what is attached to a topic", () => {
  it("moves an endpoint no other topic needs, copies one that is shared, and uses the one you have", async () => {
    const a = await person("mv-ep"), b = await person("mv-ep2");
    for (const t of ["one", "two", "stays"]) await create(a, `@mv-ep/${t}`);
    const alone = await endpoint(a, "email", "alone@example.com"), shared = await endpoint(a, "webhook", "https://hooks.example.com/shared", { secret: "s" }), both = await endpoint(a, "email", "both@example.com");
    const mine = await endpoint(b, "email", "both@example.com");
    const subs = [await subscribe(a, "@mv-ep/one", alone), await subscribe(a, "@mv-ep/two", alone), await subscribe(a, "@mv-ep/one", shared), await subscribe(a, "@mv-ep/stays", shared), await subscribe(a, "@mv-ep/one", both)];
    const topics = ["@mv-ep/one", "@mv-ep/two"];
    const move = await offer(a, b, { topics });
    const seen = (await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body;
    expect(seen.notes).toEqual([expect.stringContaining("you already have email")]);
    expect(seen.changes.map((c: Json) => c.result).sort()).toEqual(["copied", "moves", "moves", "moves"]);
    await accept(b, move);

    const at = async (sub: string) => (await row<{ id: string; account_id: string; config: string }>("SELECT e.id, e.account_id, e.config FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE s.id = ?", sub))!;
    expect((await Promise.all(subs.slice(0, 2).map(at))).map((e) => [e.id, e.account_id])).toEqual([[alone, b.account_id], [alone, b.account_id]]);
    const copy = await at(subs[2]!);
    expect(copy).toMatchObject({ account_id: b.account_id, config: '{"secret":"s"}' });
    expect(copy.id).not.toBe(shared);
    expect(await at(subs[3]!)).toMatchObject({ id: shared, account_id: a.account_id });
    expect((await at(subs[4]!)).id).toBe(mine);
    // The relay delivers for the new owner, to the same places.
    const plan = await call(b.token, "POST", "/@mv-ep/one?dry_run=1", "hi");
    expect(plan.body.plan.map((d: Json) => d.transport).sort()).toEqual(["email", "email", "webhook"]);
  });

  it("pauses what can't go along, and it can't be turned back on from the old account", async () => {
    const a = await person("mv-stop"), b = await person("mv-stop2");
    for (const t of ["x", "stays", "dead"]) await create(a, `@mv-stop/${t}`);
    await create(a, "@mv-stop/x", { dead_letter: "@mv-stop/dead" });
    const into = await endpoint(a, "topic", "@mv-stop/x"), out = await endpoint(a, "topic", "@mv-stop/stays"), browser = await endpoint(a, "webhook", "https://hooks.example.com/device", {}, { device: "dba:dev_1" }), slack = await endpoint(a, "slack", "C0000001", { team_id: "T1" });
    const fwd = await subscribe(a, "@mv-stop/stays", into);
    const subs = [await subscribe(a, "@mv-stop/x", out), await subscribe(a, "@mv-stop/x", browser), await subscribe(a, "@mv-stop/x", slack)];
    const plan = (await dryRun(a, "@mv-stop2", { topics: ["@mv-stop/x"] })).body;
    expect(plan.changes.map((c: Json) => [c.kind, c.result]).sort()).toEqual([["dead_letter", "stops"], ["endpoint", "stops"], ["endpoint", "stops"], ["endpoint", "stops"], ["forward", "stops"]]);
    await moveAll(a, b, { topics: ["@mv-stop/x"] });
    for (const id of [fwd, ...subs]) expect(await row("SELECT paused FROM subscriptions WHERE id = ?", id)).toEqual({ paused: 1 });
    expect((await call(a.token, "PATCH", `/v1/subscriptions/${subs[0]}`, { paused: false })).status).toBe(403);
    expect((await call(a.token, "POST", "/@mv-stop/stays?dry_run=1", "hi")).body.plan).toEqual([]);
  });

  it("keeps a forward between two topics that both move", async () => {
    const a = await person("mv-fwd"), b = await person("mv-fwd2");
    await create(a, "@mv-fwd/a"); await create(a, "@mv-fwd/b");
    await subscribe(a, "@mv-fwd/a", await endpoint(a, "topic", "@mv-fwd/b"));
    await moveAll(a, b);
    expect((await call(b.token, "POST", "/@mv-fwd/a?dry_run=1", "hi")).body.forwards).toMatchObject([{ topic: "@mv-fwd/b" }]);
  });

  it("moves webhook sources, attachments and wrapped keys, and turns transforms off", async () => {
    const a = await person("mv-rows"), b = await person("mv-rows2");
    await create(a, "@mv-rows/x");
    const now = Date.now();
    await E.DB.batch([
      E.DB.prepare("INSERT INTO ingest_sources (id, account_id, provider, topic, name, secrets, created_at) VALUES ('src_mv', ?, 'github', '@mv-rows/x', 'repo', '[]', ?)").bind(a.account_id, now),
      E.DB.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES ('file_mv', '@mv-rows/x', ?, 'a', 'b', 1, 'm', ?, ?)").bind(a.account_id, now, now),
      E.DB.prepare("INSERT INTO topic_keys (topic, kid, device_id, account_id, wrapped, created_at) VALUES ('@mv-rows/x', 'k', 'd', ?, '{}', ?)").bind(a.account_id, now),
      E.DB.prepare("INSERT INTO topic_transforms (topic, account_id, dba_account, state, config, jkt, sealed, created_at, updated_at) VALUES ('@mv-rows/x', ?, 'acct_dba', 'active', '{}', 'j', 's', ?, ?)").bind(a.account_id, now, now),
    ]);
    await topicStub(E, "@mv-rows/x").setTransform({ kind: "summarize", provider: "anthropic", model: "m" });
    await moveAll(a, b);
    for (const [sql, of] of [["SELECT account_id AS o FROM ingest_sources WHERE id = ?", "src_mv"], ["SELECT owner_account_id AS o FROM files WHERE id = ?", "file_mv"], ["SELECT account_id AS o FROM topic_keys WHERE topic = ?", "@mv-rows/x"]] as const) {
      expect(await row(sql, of)).toEqual({ o: b.account_id });
    }
    expect(await row("SELECT account_id, state, dba_account FROM topic_transforms WHERE topic = '@mv-rows/x'")).toEqual({ account_id: b.account_id, state: "revoked", dba_account: "" });
    expect(await runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName("@mv-rows/x")), (o) => (o as unknown as TopicDO).transform)).toBeNull();
  });
});

describe("who can move topics", () => {
  it("needs a fresh sign-in on each account, once each, for that move", async () => {
    const a = await person("mv-who"), b = await person("mv-who2");
    await create(a, "@mv-who/x");
    const plan = (await dryRun(a, "@mv-who2")).body;
    const send = (confirmation?: string) => call(a.token, "POST", "/v1/account/moves", { to: "@mv-who2", topics: "all", plan_hash: plan.plan_hash, confirmation });
    // A token alone, a sign-in from an hour ago, one that doesn't say when, another account's.
    expect((await send()).body.code).toBe("confirmation_required");
    for (const fva of [[60, -1], [-1, -1], null]) expect((await confirm(a, plan.plan_hash, fva)).body.code).toBe("confirmation_required");
    const other = await clerkJwt("user_mv-who2", { claims: { fva: [0, -1] } });
    expect((await call(a.token, "POST", "/v1/account/confirm", { purpose: plan.plan_hash, clerk_session_token: other })).status).toBe(403);
    // A confirmation for something else, or for the other account.
    expect((await send((await confirm(a, "something else")).body.confirmation)).status).toBe(403);
    expect((await send((await confirm(b, plan.plan_hash)).body.confirmation)).status).toBe(403);
    const good = (await confirm(a, plan.plan_hash)).body.confirmation;
    const made = await send(good);
    expect(made.status).toBe(201);
    expect((await send(good)).body.code).toBe("confirmation_required");

    const path = `/v1/account/moves/${made.body.id}`;
    expect((await call(b.token, "POST", `${path}/accept`, { plan_hash: plan.plan_hash })).body.code).toBe("confirmation_required");
    // The account that offers can't accept, and a third account can't see it.
    expect((await call(a.token, "POST", `${path}/accept`, { plan_hash: plan.plan_hash })).status).toBe(403);
    const c = await person("mv-who3");
    expect((await call(c.token, "GET", path)).status).toBe(404);
    expect(await owner("@mv-who/x")).toBe(a.account_id);
  });

  it("takes a devicebasedauth.org sign-in the person confirmed there, by the linked account", async () => {
    const a = await person("mv-dba"), b = await person("mv-dba2");
    await create(a, "@mv-dba/x");
    await E.DB.prepare("DELETE FROM dba_links WHERE account_id = ?").bind(a.account_id).run();
    const dba = await linkDba(a.account_id);
    await serveOidc();
    const plan = (await dryRun(a, "@mv-dba2")).body;
    const begin = async () => {
      const r = await call(a.token, "POST", "/v1/account/confirm", { purpose: plan.plan_hash });
      const url = new URL(r.body.url);
      expect([url.origin, url.searchParams.get("prompt")]).toEqual([DBA_ISSUER, "login"]);
      return { state: url.searchParams.get("state")!, nonce: url.searchParams.get("nonce")! };
    };
    const finish = (state: string) => call(a.token, "POST", "/v1/account/confirm/finish", { state, code: "c0de" });
    const now = Math.floor(Date.now() / 1000);
    for (const [who, claims] of [[dba, {}], [dba, { dba_confirmed_at: now - 3600 }], ["acct_someoneelse", { dba_confirmed_at: now }]] as const) {
      const s = await begin();
      await serveIdToken(s.nonce, who, "subetha.us", claims);
      expect((await finish(s.state)).status).toBe(401);
    }
    const s = await begin();
    await serveIdToken(s.nonce, dba, "subetha.us", { dba_confirmed_at: now });
    const back = await SELF.fetch(`${BASE}/auth/dba/callback?state=${s.state}&code=c0de`, { redirect: "manual" });
    expect(back.headers.get("location")).toContain("/console/#dba-confirm=1&");
    expect((await call(b.token, "POST", "/v1/account/confirm/finish", { state: s.state, code: "c0de" })).status).toBe(400);
    const done = await finish(s.state);
    expect(done.body).toMatchObject({ purpose: plan.plan_hash, confirmation: expect.any(String) });
    expect((await call(a.token, "POST", "/v1/account/moves", { to: "@mv-dba2", topics: "all", plan_hash: plan.plan_hash, confirmation: done.body.confirmation })).status).toBe(201);
  });

  it("refuses agent browsers and tokens without admin", async () => {
    const a = await person("mv-agent");
    const agent = { "signature-agent": '"https://chatgpt.com"' };
    for (const path of ["/v1/account/moves?dry_run=1", "/v1/account/moves", "/v1/account/moves/mov_1/accept", "/v1/account/confirm"]) expect((await call(a.token, "POST", path, {}, agent)).body.code, path).toBe("agent_not_allowed");
    const limited = (await call(a.token, "POST", "/v1/tokens", { name: "t", scopes: ["publish:@mv-agent/x"] })).body;
    expect((await call(limited.token, "POST", "/v1/account/moves?dry_run=1", { to: "@x", topics: "all" })).status).toBe(403);
  });
});

describe("offers", () => {
  it("shows only what the caller owns, and says why something can't move", async () => {
    const a = await person("mv-see"), b = await person("mv-see2");
    await create(a, "@mv-see/x"); await create(b, "@mv-see2/secret");
    const plan = await dryRun(a, "@mv-see2");
    expect(plan.body).toMatchObject({ dry_run: true, topics: ["@mv-see/x"], keep_access: true, blocked: [] });
    expect(plan.text).not.toContain("secret");
    expect((await dryRun(a, "@nobody-here")).status).toBe(404);
    expect((await dryRun(a, "@mv-see")).status).toBe(400);
    expect((await dryRun(a, "@mv-see2", { topics: ["@mv-see2/secret"] })).status).toBe(404);
    await call(b.token, "PATCH", "/v1/account", { paused: true });
    expect((await dryRun(a, "@mv-see2")).body.blocked).toEqual(["the account that gets them is paused"]);
  });

  it("is void when what would change has changed, and can be cancelled by either side", async () => {
    const a = await person("mv-old"), b = await person("mv-old2");
    await create(a, "@mv-old/x");
    const move = await offer(a, b);
    await subscribe(a, "@mv-old/x", await endpoint(a, "email", "new@example.com"));
    expect((await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body.changed).toBe(true);
    expect((await accept(b, move)).status).toBe(409);
    expect((await call(b.token, "DELETE", `/v1/account/moves/${move.id}`)).status).toBe(200);
    expect((await accept(b, move)).status).toBe(409);
    expect((await call(a.token, "GET", "/v1/account/moves")).body.moves).toEqual([]);
    expect(await owner("@mv-old/x")).toBe(a.account_id);
  });

  it("changes nothing when the new account can't pay", async () => {
    const a = await person("mv-broke"), b = await person("mv-broke2", 0);
    await create(a, "@mv-broke/x");
    const move = await offer(a, b), r = await accept(b, move);
    expect(r.status).toBe(402);
    expect(await owner("@mv-broke/x")).toBe(a.account_id);
    expect((await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body.state).toBe("offered");
    // The locks are gone too.
    expect((await create(a, "@mv-broke/x", { retention_s: 60 })).status).toBe(200);
  });
});

describe("a move that is interrupted", () => {
  /** An accepted, paid move of which nothing has happened yet. */
  async function stuck(a: Account, b: Account, state: "paying" | "running", paid = true): Promise<string> {
    const move = await offer(a, b), at = Date.now() - 600_000;
    const topics = (await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body.topics as string[];
    if (paid) await accountStub(E, b.account_id).charge(5, `move:${move.id}:${at}`, null, { tokenDaily: null, tokenTotal: null }, true);
    await E.DB.batch([
      E.DB.prepare("UPDATE account_moves SET state = ?, accepted_at = ?, price_micros = 5 WHERE id = ?").bind(state, at, move.id),
      ...topics.map((t) => E.DB.prepare("INSERT INTO account_move_items (topic, move_id) VALUES (?, ?)").bind(t, move.id)),
    ]);
    return move.id;
  }

  it("goes on where it stopped, when either account looks at it", async () => {
    const a = await person("mv-half"), b = await person("mv-half2");
    for (const t of ["a", "b", "c"]) await create(a, `@mv-half/${t}`);
    const hook = await endpoint(a, "email", "half@example.com");
    for (const t of ["a", "b"]) await subscribe(a, `@mv-half/${t}`, hook);
    const id = await stuck(a, b, "running");
    // Topic a changed hands in its Durable Object, but none of its rows did.
    const settings = { from: a.account_id, to: b.account_id, keepAccess: true, tier: "standard", transports: { allow: null, deny: null }, paused: false };
    await topicStub(E, "@mv-half/a").changeOwner(settings);
    // Meanwhile neither account can change or delete the topics.
    for (const t of ["a", "b"]) expect((await create(a, `@mv-half/${t}`)).status).toBeGreaterThanOrEqual(403);
    expect((await call(a.token, "DELETE", "/v1/topics/@mv-half/b")).status).toBe(409);

    expect((await call(a.token, "GET", `/v1/account/moves/${id}`)).body).toMatchObject({ state: "done", topics_left: 0 });
    for (const t of ["a", "b", "c"]) expect([await owner(`@mv-half/${t}`), await row("SELECT owner_account_id AS o FROM topics WHERE name = ?", `@mv-half/${t}`)]).toEqual([b.account_id, { o: b.account_id }]);
    expect(await row("SELECT account_id FROM endpoints WHERE id = ?", hook)).toEqual({ account_id: b.account_id });
  });

  it("is finished by the nightly job when it was paid, and undone when it wasn't", async () => {
    const a = await person("mv-night"), b = await person("mv-night2"), c = await person("mv-night3");
    await create(a, "@mv-night/x"); await create(c, "@mv-night3/x");
    const paid = await stuck(a, b, "paying"), unpaid = await stuck(c, b, "paying", false);
    await settleMoves(E);
    expect([await owner("@mv-night/x"), await owner("@mv-night3/x")]).toEqual([b.account_id, c.account_id]);
    const state = async (id: string) => (await call(b.token, "GET", `/v1/account/moves/${id}`)).body.state;
    expect([await state(paid), await state(unpaid)]).toEqual(["done", "offered"]);
  });

  it("doesn't change the owner while the old one's credit can't be returned", async () => {
    const a = await person("mv-lease"), b = await person("mv-lease2");
    for (let i = 0; i < 8; i++) await publish("@mv-lease/x", `m${i}`, auth(a.token));
    const topic = E.TOPIC.get(E.TOPIC.idFromName("@mv-lease/x"));
    const change = { from: a.account_id, to: b.account_id, keepAccess: true, tier: "standard", transports: { allow: null, deny: null }, paused: false };
    const r = await runInDurableObject(topic, async (o) => {
      const t = o as unknown as TopicDO, real = t.env;
      t.env = { ...real, ACCOUNT: { idFromName: () => ({}), get: () => { throw new Error("unreachable"); } } } as unknown as Env;
      try { return await t.changeOwner(change); } finally { t.env = real; }
    });
    expect(r.ok).toBe(false);
    expect(await owner("@mv-lease/x")).toBe(a.account_id);
    expect((await topicStub(E, "@mv-lease/x").changeOwner(change)).ok).toBe(true);
    expect((await accountStub(E, a.account_id).balance()).reserved).toBe(0);
  });
});
