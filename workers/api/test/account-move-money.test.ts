// Moving money between two accounts (ACCOUNT_MOVE_PLAN.md §5): it stays in tally, so the linked
// devicebasedauth.org account moves, or the person transfers it there once SubEtha has let go of it.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { signRequest } from "@subetha/sdk";
import { generateDeviceKey, type DeviceKey } from "@subetha/sdk/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { accountStub, type AccountDO } from "../src/durable/account.ts";
import { setTallyTransportForTests } from "../src/tally.ts";
import type { Env } from "../src/types.ts";
import { accept, call, dryRun, moveAll, offer, person, type Account, type Json } from "./account-move-helpers.ts";
import { dbaDevice, dbaFetch, enrollDevice, linkDba } from "./dba.ts";
import { testTally } from "./fake-tally.ts";
import { auth, BASE, publish } from "./helpers.ts";

const E = env as unknown as Env;
const account = async (a: Account) => (await call(a.token, "GET", "/v1/account")).body;
const post = async (token: string, topic: string) => (await publish(topic, "hi", auth(token))).status;
const inside = (a: Account, fn: (ado: AccountDO) => unknown) => runInDurableObject(accountStub(E, a.account_id) as unknown as DurableObjectStub<AccountDO>, async (o) => { await fn(o); });
/** Outside local mode the linked devicebasedauth.org account pays, which is what moves here. */
const live = (a: Account) => inside(a, (o) => { Object.assign(o, { env: { ...E, ENVIRONMENT: "production" }, meterCache: null, payerCache: null }); });
const charge = (a: Account, micros: number, ref: string) => accountStub(E, a.account_id).charge(micros, ref, null, {});
const money = { topics: [], money: true };

/** One account with a linked devicebasedauth.org account that has money, and one with neither. */
async function pair(name: string, micros = 1_000_000) {
  const a = await person(`${name}-a`, 0), b = await person(`${name}-b`, 0);
  await E.DB.prepare("DELETE FROM dba_links WHERE account_id IN (?, ?)").bind(a.account_id, b.account_id).run();
  const dba = await linkDba(a.account_id);
  testTally.fund(dba, micros);
  await live(a); await live(b);
  return { a, b, dba };
}

afterEach(() => { testTally.down = false; setTallyTransportForTests((request) => testTally.fetch(request)); });

describe("moving the devicebasedauth.org account that pays", () => {
  it("hands over the money, its devices and what @me/ means, and transfers nothing", async () => {
    const { a, b, dba } = await pair("mm1");
    const device = await dbaDevice(dba);
    expect((await dbaFetch(device, "/@me/x", { method: "POST", body: "hi" })).status).toBe(200);
    const plan = (await dryRun(a, "@mm1-b", money)).body;
    expect(plan).toMatchObject({ money: true, paid_by: a.account_id, blocked: [], topics: [], changes: [{ kind: "link", result: "moves", why: expect.stringContaining("@me/ means @mm1-b/") }] });
    expect(plan.notes).toEqual([expect.stringContaining("nothing pays")]);
    await moveAll(a, b, money);

    expect([(await account(a)).dba_account, (await account(b)).dba_account]).toEqual([null, dba]);
    expect(testTally.credits.filter((c) => c.into !== "allowance")).toEqual([]);
    // The new account spends it; the old one has nothing.
    expect(await charge(b, 1000, "test:mm1")).toMatchObject({ ok: true });
    expect(await charge(a, 1000, "test:mm1")).toMatchObject({ ok: false, code: "insufficient_balance" });
    expect((await dbaFetch(device, "/@me/y", { method: "POST", body: "hi" })).status).toBe(200);
    expect((await call(b.token, "GET", "/v1/topics")).body.topics.map((t: Json) => t.name)).toContain("@mm1-b/y");
  });

  it("settles what the old account used first, so the new one can't spend it again", async () => {
    const { a, b, dba } = await pair("mm2");
    expect(await charge(a, 600_000, "test:used")).toMatchObject({ ok: true });
    expect(testTally.hold(dba)).toBe(1_000_000); // not settled yet
    await moveAll(a, b, money);
    expect(testTally.hold(dba)).toBeLessThanOrEqual(400_000);
    expect(await charge(b, 500_000, "test:again")).toMatchObject({ ok: false });
    expect(await charge(b, 300_000, "test:rest")).toMatchObject({ ok: true });
  });

  it("gives back to it what a message in flight had reserved, whenever that ends", async () => {
    const { a, b, dba } = await pair("mm3");
    const stub = accountStub(E, a.account_id);
    expect(await stub.reserve(200_000, "msg:slow", null, {})).toMatchObject({ ok: true });
    const before = (await account(a)).reserved_usd_micros;
    await moveAll(a, b, money);
    const held = testTally.hold(dba);
    expect((await account(a)).reserved_usd_micros).toBe(before);
    await stub.release("msg:slow");
    expect(testTally.hold(dba)).toBe(held + before);
    expect((await account(a)).balance_usd_micros).toBe(0);
  });

  it("waits while tally doesn't settle, then finishes", async () => {
    const { a, b, dba } = await pair("mm4");
    const move = await offer(a, b, money);
    setTallyTransportForTests(async (request) => { if (request.url.endsWith("/settlements")) throw new Error("tally unreachable"); return testTally.fetch(request); });
    const r = await accept(b, move);
    expect(r.body, r.text).toMatchObject({ state: "running", topics_left: 1 });
    expect((await account(a)).dba_account).toBe(dba);
    // Neither account can change its link meanwhile.
    expect((await call(a.token, "DELETE", "/v1/dba/link")).status).toBe(409);
    setTallyTransportForTests((request) => testTally.fetch(request));
    await live(a); // its meter keeps the way to tally it was made with
    await inside(a, async (o) => { for (const [k, p] of await o.ctx.storage.list<Json>({ prefix: "" })) if (p && typeof p === "object" && "next_at" in p) await o.ctx.storage.put(k, { ...p, next_at: 0 }); });
    expect((await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body.state).toBe("done");
    expect((await account(b)).dba_account).toBe(dba);
  });

  it("comes after the topics, whose old owner still pays what they owe", async () => {
    const { a, b, dba } = await pair("mm5");
    expect(await post(a.token, "@mm5-a/t")).toBe(200);
    const plan = (await dryRun(a, "@mm5-b", { topics: "all", handle: "mm5-a", money: true })).body;
    expect(plan.changes.map((c: Json) => c.kind)).toEqual(["handle", "link"]);
    await moveAll(a, b, { topics: "all", handle: "mm5-a", money: true });
    expect(await account(b)).toMatchObject({ dba_account: dba, other_handles: ["mm5-a"] });
    expect(await post(b.token, "@mm5-a/t")).toBe(200);
  });

  it("is refused when it is the only way in, when both have one, and when there is none", async () => {
    const { a, b } = await pair("mm6");
    await E.DB.prepare("DELETE FROM account_signins WHERE account_id = ?").bind(a.account_id).run();
    expect((await dryRun(a, "@mm6-b", money)).body.blocked).toEqual([expect.stringContaining("only way to sign in")]);
    expect((await dryRun(b, "@mm6-a", money)).body.error).toBe("conflict");
    await linkDba(b.account_id);
    expect((await dryRun(a, "@mm6-b", money)).body.blocked).toEqual([expect.stringContaining("transferred in tally"), expect.stringContaining("only way to sign in")]);
    expect((await dryRun(a, "@mm6-b", { money: "yes" })).status).toBe(400);
  });
});

describe("a signing key that a devicebasedauth.org device attached", () => {
  const signed = async (key: DeviceKey, topic: string) => (await SELF.fetch(`${BASE}/${topic}/json?poll=1`, { headers: await signRequest(key, "GET", `${BASE}/${topic}/json?poll=1`, new Uint8Array()) })).status;

  it("goes with that device to the account its link moves to", async () => {
    const { a, b } = await pair("mk1");
    const key = await generateDeviceKey();
    expect((await enrollDevice(a.account_id, key, { name: "laptop" })).status).toBeLessThan(300);
    await post(a.token, "@mk1-a/t");
    expect(await signed(key, "@mk1-a/t")).toBe(200);
    await moveAll(a, b, money);
    expect(await post(b.token, "@mk1-b/t")).toBe(200);
    expect([await signed(key, "@mk1-b/t"), await signed(key, "@mk1-a/t")]).toEqual([200, 403]);
  });

  it("ends when its link is removed", async () => {
    const { a } = await pair("mk2");
    const key = await generateDeviceKey();
    expect((await enrollDevice(a.account_id, key)).status).toBeLessThan(300);
    await post(a.token, "@mk2-a/t");
    expect(await signed(key, "@mk2-a/t")).toBe(200);
    expect((await call(a.token, "DELETE", "/v1/dba/link")).status).toBe(200);
    expect(await signed(key, "@mk2-a/t")).toBe(401);
  });
});

describe("getting money ready to transfer in tally", () => {
  it("settles what was used, gives back the rest and says what is still held", async () => {
    const { a, dba } = await pair("mr1");
    await charge(a, 100_000, "test:mr1");
    await accountStub(E, a.account_id).reserve(30_000, "msg:mr1", null, {});
    const r = await call(a.token, "POST", "/v1/account/release-money");
    expect(r.body, r.text).toEqual({ settled: true, reserved_usd_micros: expect.any(Number), dba_account: dba, topup_url: expect.stringContaining("service=subetha") });
    expect(r.body.reserved_usd_micros).toBeGreaterThan(0);
    expect(testTally.hold(dba)).toBeLessThanOrEqual(900_000);
    // Only an admin of the account, and only when it has one.
    const scoped = (await call(a.token, "POST", "/v1/tokens", { name: "x", scopes: ["publish:@me/x"] })).body.token as string;
    expect((await call(scoped, "POST", "/v1/account/release-money")).status).toBe(403);
    expect((await call((await pair("mr2")).b.token, "POST", "/v1/account/release-money")).status).toBe(409);
  });

  it("says so when tally can't settle now", async () => {
    const { a } = await pair("mr3");
    await charge(a, 100_000, "test:mr3");
    testTally.down = true;
    expect((await call(a.token, "POST", "/v1/account/release-money")).body.settled).toBe(false);
    testTally.down = false;
    await runDurableObjectAlarm(accountStub(E, a.account_id) as never);
  });

  it("never turns spend-only credit into money that could be transferred", async () => {
    const { a, b, dba } = await pair("mr4");
    testTally.revenue = 0; // the buyer's charge hasn't settled: tally refuses the credit for now
    await accountStub(E, a.account_id).creditSale(70_000, "sale:mr4", "sold a name");
    await call(a.token, "POST", "/v1/account/release-money");
    await moveAll(a, b, money);
    testTally.revenue = 1_000_000;
    await runDurableObjectAlarm(accountStub(E, a.account_id) as never);
    expect(testTally.credits.filter((c) => c.amount_microdollars === 70_000)).toEqual([expect.objectContaining({ account: dba, into: "allowance", spend_only: true })]);
  });
});
