// Global topic names (NAMES_PLAN.md): buying from subetha.us, resale between accounts, and purchases
// interrupted half way.
import { env, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import prices from "@subetha/pricing/prices.json";
import type { Env } from "../src/types.ts";
import { settleNames } from "../src/names.ts";
import { accountStub } from "../src/durable/account.ts";
import { testTally } from "./fake-tally.ts";
import { auth, balance, BASE, bootstrap, price } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const FIRST = prices.skus.topic_name.price_nanos.standard / 1000;
async function call(token: string | null, method: string, path: string, body?: unknown) {
  const r = await SELF.fetch(`${BASE}${path}`, { method, redirect: "manual", headers: token ? auth(token, { "content-type": "application/json" }) : {}, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text, headers: r.headers };
}
const buy = (token: string, name: string, max = 2e12) => call(token, "POST", `/v1/names/${name}/buy`, { max_price_usd_micros: max });

describe("buying a name from subetha.us", () => {
  it("costs far more than it costs to keep, more for shorter names", () => {
    const p = (sku: keyof typeof prices.skus) => prices.skus[sku].price_nanos.volume;
    expect(p("topic_name")).toBeGreaterThan(40 * prices.skus.topic_name.cost_nanos);
    expect([p("topic_name"), p("topic_name_5"), p("topic_name_4"), p("topic_name_3")]).toEqual([p("topic_name"), p("topic_name_5"), p("topic_name_4"), p("topic_name_3")].sort((a, b) => a - b));
  });

  it("gives the buyer a private topic, charged once", async () => {
    const a = await bootstrap("nm-a", 200), b = await bootstrap("nm-b", 200);
    expect((await call(a.token, "GET", "/v1/names/nm-porch")).body).toEqual({ name: "nm-porch", status: "available", price_usd_micros: FIRST, yours: false });
    // Nobody can use a name nobody bought.
    expect((await call(a.token, "POST", "/nm-porch", "hi")).status).toBeGreaterThanOrEqual(400);
    expect((await call(a.token, "PUT", "/v1/topics/nm-porch", {})).status).toBe(403);

    // The most you'll pay is required, and is a limit.
    expect((await call(a.token, "POST", "/v1/names/nm-porch/buy", {})).status).toBe(400);
    const low = await buy(a.token, "nm-porch", FIRST - 1);
    expect([low.status, low.body.price_usd_micros ?? low.body.details?.price_usd_micros]).toEqual([409, FIRST]);

    const before = await balance(a.token);
    const got = await buy(a.token, "nm-porch");
    expect(got.status).toBe(201);
    expect(got.body).toMatchObject({ name: "nm-porch", status: "taken", yours: true, paid_usd_micros: FIRST });
    const spent = before - (await balance(a.token));
    expect(spent).toBeGreaterThanOrEqual(FIRST);
    expect(spent).toBeLessThan(FIRST + 1000);
    expect((await buy(a.token, "nm-porch")).status).toBe(409);
    expect((await buy(b.token, "nm-porch")).status).toBe(409);
    expect((await call(b.token, "GET", "/v1/names/nm-porch")).body).toEqual({ name: "nm-porch", status: "taken", yours: false });

    // ntfy-style use: publish and poll at /name; private like any other topic.
    expect((await call(a.token, "POST", "/nm-porch", "ding")).status).toBe(200);
    const read = await call(a.token, "GET", "/nm-porch/json?poll=1");
    expect(JSON.parse(read.text.trim())).toMatchObject({ topic: "nm-porch", message: "ding" });
    expect((await call(b.token, "POST", "/nm-porch", "mine?")).status).toBe(403);
    expect((await call(b.token, "GET", "/nm-porch/json?poll=1")).status).toBe(403);
    expect((await call(null, "GET", "/nm-porch")).headers.get("location")).toBe("/console/#topic=nm-porch");
    // Deleting the topic keeps the name: the next publish makes the topic again, for the owner only.
    expect((await call(a.token, "DELETE", "/v1/topics/nm-porch")).status).toBe(200);
    expect((await call(b.token, "POST", "/nm-porch", "now?")).status).toBeGreaterThanOrEqual(400);
    expect((await call(a.token, "POST", "/nm-porch", "back")).status).toBe(200);
    expect((await call(a.token, "GET", "/v1/export")).body.topic_names).toMatchObject([{ name: "nm-porch", paid_micros: FIRST }]);
  });

  it("refuses reserved names, other people's handles, bad names and people who can't pay", async () => {
    const a = await bootstrap("nm-poor", 1), b = await bootstrap("nm-rich", 200);
    for (const n of ["status", "support", "postmaster", "json", "pricing"]) expect((await call(a.token, "GET", `/v1/names/${n}`)).body.status, n).toBe("reserved");
    expect((await buy(b.token, "support")).status).toBe(403);
    expect((await buy(b.token, "nm-poor")).status).toBe(403); // someone's @handle
    for (const n of ["ab", "Porch", "t_porch", "a.b.c"]) expect((await call(a.token, "GET", `/v1/names/${n}`)).status, n).toBe(400);
    const broke = await buy(a.token, "nm-broke");
    expect([broke.status, broke.body.error]).toEqual([402, "insufficient_balance"]);
    // The failed purchase left nothing behind.
    expect((await buy(b.token, "nm-broke")).status).toBe(201);
    const narrow = await call(b.token, "POST", "/v1/tokens", { name: "n", scopes: ["publish:*", "topics"] });
    expect((await buy(narrow.body.token, "nm-narrow")).status).toBe(403);
    // Your own handle is yours to buy.
    expect((await buy(b.token, "nm-rich")).status).toBe(201);
  });

  it("sells a name to only one of several buyers at once", async () => {
    const all = await Promise.all([1, 2, 3].map((i) => bootstrap(`nm-race${i}`, 200)));
    const before = await Promise.all(all.map((x) => balance(x.token)));
    const r = await Promise.all(all.map((x) => buy(x.token, "nm-contested")));
    expect(r.map((x) => x.status).sort()).toEqual([201, 409, 409]);
    const after = await Promise.all(all.map((x) => balance(x.token)));
    expect(after.filter((x, i) => before[i]! - x >= FIRST)).toHaveLength(1);
  });

  it("leaves the site's pages and unknown paths alone", async () => {
    expect((await call(null, "GET", "/nm-no-such-page")).status).toBe(404);
    expect((await call(null, "GET", "/status")).headers.get("location") ?? "").not.toContain("#topic=");
  });
});

describe("reselling a name", () => {
  it("pays the seller less the fee, and gives the buyer an empty topic", async () => {
    const s = await bootstrap("nm-seller", 200), b = await bootstrap("nm-buyer", 400);
    await buy(s.token, "nm-flip-me");
    await call(s.token, "POST", "/nm-flip-me", "the seller's secret");
    expect((await call(b.token, "PATCH", "/v1/names/nm-flip-me", { ask_usd_micros: 5_000_000 })).status).toBe(404);
    expect((await call(s.token, "PATCH", "/v1/names/nm-flip-me", { ask_usd_micros: 5 })).status).toBe(400);
    const beforeAsk = await balance(s.token);
    expect((await call(s.token, "PATCH", "/v1/names/nm-flip-me", { ask_usd_micros: 100_000_000 })).body).toMatchObject({ status: "for_sale", ask_usd_micros: 100_000_000 });
    expect(beforeAsk - (await balance(s.token))).toBe(price("record_change"));
    expect((await call(b.token, "GET", "/v1/names?for_sale=1")).body.names).toContainEqual({ name: "nm-flip-me", status: "for_sale", price_usd_micros: 100_000_000 });

    const [s0, b0] = [await balance(s.token), await balance(b.token)];
    const got = await buy(b.token, "nm-flip-me", 100_000_000);
    expect(got.body).toMatchObject({ yours: true, status: "taken", paid_usd_micros: 100_000_000, ask_usd_micros: null });
    expect((await balance(s.token)) - s0).toBe(75_000_000);
    expect(b0 - (await balance(b.token))).toBeGreaterThanOrEqual(100_000_000);

    const read = await call(b.token, "GET", "/nm-flip-me/json?poll=1");
    expect(read.status).toBe(200);
    expect(read.text).not.toContain("secret");
    expect((await call(s.token, "POST", "/nm-flip-me", "still mine?")).status).toBe(403);
    expect((await call(s.token, "GET", "/v1/names")).body.names).toEqual([]);
    expect(await E.DB.prepare("SELECT name, seller, buyer, price_micros, fee_micros FROM topic_name_sales WHERE name = 'nm-flip-me' AND seller IS NOT NULL").first())
      .toEqual({ name: "nm-flip-me", seller: s.account_id, buyer: b.account_id, price_micros: 100_000_000, fee_micros: 25_000_000 });
  });

  it("pays the seller credit that tally never lets out, once per sale", async () => {
    const s = await bootstrap("nm-spend-only", 5);
    const seller = accountStub(E, s.account_id), payer = `local_${s.account_id}`;
    const sent = () => testTally.credits.filter((c) => c.account === payer);
    testTally.revenue += 1_000_000;
    const held = testTally.hold(payer);
    await seller.creditSale(750_000, "name-sale:once", "sold the topic name x");
    await seller.creditSale(750_000, "name-sale:once", "sold the topic name x");
    expect(sent()).toEqual([{ account: payer, amount_microdollars: 750_000, reason: "sold the topic name x", into: "allowance", spend_only: true }]);
    expect(testTally.hold(payer) - held).toBe(750_000);
  });

  it("keeps the sale's credit spend-only while tally can't post it yet", async () => {
    const s = await bootstrap("nm-sale-wait", 5);
    const seller = accountStub(E, s.account_id), payer = `local_${s.account_id}`;
    const revenue = testTally.revenue, before = await balance(s.token);
    testTally.revenue = 0; // The buyer's charge hasn't settled in tally.
    try {
      await seller.creditSale(750_000, "name-sale:wait", "sold the topic name y");
      expect(await balance(s.token)).toBe(before); // Not in the pool, which would return it as ordinary credit.
      expect(testTally.credits.filter((c) => c.account === payer)).toEqual([]);
    } finally { testTally.revenue = revenue + 750_000; }
    await runDurableObjectAlarm(E.ACCOUNT.get(E.ACCOUNT.idFromName(s.account_id)));
    expect(testTally.credits.filter((c) => c.account === payer)).toMatchObject([{ amount_microdollars: 750_000, spend_only: true }]);
    expect((await balance(s.token)) - before).toBe(750_000);
  });

  it("is off where the relay hasn't turned it on", async () => {
    const s = await bootstrap("nm-off", 200);
    await buy(s.token, "nm-not-for-sale");
    const was = E.NAME_RESALE;
    try {
      E.NAME_RESALE = undefined;
      expect((await call(s.token, "PATCH", "/v1/names/nm-not-for-sale", { ask_usd_micros: 5_000_000 })).status).toBe(403);
    } finally { E.NAME_RESALE = was; }
  });
});

describe("a purchase interrupted half way", () => {
  const start = (name: string, buyer: string, ref: string, age: number) => E.DB.prepare("INSERT INTO topic_names (name, buyer, purchase_ref, purchase_micros, purchase_at) VALUES (?, ?, ?, ?, ?)").bind(name, buyer, ref, 1_000_000, Date.now() - age).run();

  it("is finished if the buyer had paid, and undone if not", async () => {
    const a = await bootstrap("nm-crash", 200);
    await start("nm-paid", a.account_id, "ref-paid", 600_000);
    await accountStub(E, a.account_id).charge(1_000_000, "ref-paid", null, { tokenDaily: null, tokenTotal: null }, true);
    await start("nm-unpaid", a.account_id, "ref-unpaid", 600_000);
    await settleNames(E);
    expect((await call(a.token, "GET", "/v1/names")).body.names.map((n: Json) => n.name)).toEqual(["nm-paid"]);
    expect((await call(a.token, "GET", "/v1/names/nm-unpaid")).body.status).toBe("available");
    // Settling again changes nothing.
    await settleNames(E);
    expect((await call(a.token, "GET", "/v1/names/nm-paid")).body).toMatchObject({ yours: true, paid_usd_micros: 1_000_000 });
  });

  it("goes on without a second charge when the buyer tries again, and blocks others meanwhile", async () => {
    const a = await bootstrap("nm-again", 200), b = await bootstrap("nm-other", 200);
    await start("nm-resume", a.account_id, "ref-resume", 1000);
    await accountStub(E, a.account_id).charge(1_000_000, "ref-resume", null, { tokenDaily: null, tokenTotal: null }, true);
    expect((await buy(b.token, "nm-resume")).status).toBe(409);
    const before = await balance(a.token);
    expect((await buy(a.token, "nm-resume")).status).toBe(201);
    expect(before - (await balance(a.token))).toBeLessThan(1_000_000);
  });
});
