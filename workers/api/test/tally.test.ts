// Money lives in tally (src/tally.ts): who pays, failing closed, settling and giving money back.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { accountStub, type AccountDO } from "../src/durable/account.ts";
import { moveToTally } from "../src/durable/account/tally.ts";
import { payerOf, setTallyTransportForTests, tallyFetch, tallyMeter, topupUrl } from "../src/tally.ts";
import { memoryStorage } from "../src/vendor/tally/index.js";
import type { Env } from "../src/types.ts";
import { testTally } from "./fake-tally.ts";
import { balance, bootstrap } from "./helpers.ts";
import wranglerConfig from "../wrangler.jsonc?raw";

const E = env as unknown as Env;

afterEach(() => { setTallyTransportForTests((request) => testTally.fetch(request)); testTally.down = false; });

describe("who pays", () => {
  it("is the linked devicebasedauth.org account outside local mode, and nobody without one", async () => {
    const a = await bootstrap("payer-dba", 0);
    const prod = { ...E, ENVIRONMENT: "production" } as Env;
    expect(await payerOf(prod, a.account_id)).toBeNull();
    await E.DB.prepare("INSERT INTO dba_links (dba_account, account_id, linked_at) VALUES (?, ?, ?)").bind("acct_dba_payer", a.account_id, Date.now()).run();
    expect(await payerOf(prod, a.account_id)).toBe("acct_dba_payer");
    // Local mode pays from the local tally's play account, linked or not.
    expect(await payerOf(E, a.account_id)).toBe(`local_${a.account_id}`);
  });
});

describe("each deployment's tally", () => {
  it("is the real one in production only: staging spends the preview's test money", () => {
    const origins = [...wranglerConfig.matchAll(/^\s*"TALLY_ORIGIN": "([^"]+)"/gm)].map((m) => m[1]);
    expect(origins).toEqual(["http://localhost:8790", "https://tally-preview.devicebasedauth.org", "https://tally.devicebasedauth.org"]);
    expect(wranglerConfig.indexOf("tally-preview")).toBeGreaterThan(wranglerConfig.indexOf('"staging": {'));
    expect(wranglerConfig.indexOf("tally-preview")).toBeLessThan(wranglerConfig.indexOf('"production": {'));
  });
});

describe("without tally", () => {
  it("fails closed when there is no key or no safe way to reach tally", async () => {
    setTallyTransportForTests(null);
    expect(tallyFetch({ ...E, ENVIRONMENT: "production", TALLY_ORIGIN: "http://tally.example" } as Env)).toBeNull();
    expect(tallyFetch({ ...E, ENVIRONMENT: "production", TALLY_ORIGIN: undefined } as Env)).toBeNull();
    expect(tallyFetch({ ...E, ENVIRONMENT: "local", TALLY_ORIGIN: "http://localhost:8790" } as Env)).not.toBeNull();
    const meter = tallyMeter({ ...E, ENVIRONMENT: "production", TALLY_ORIGIN: "https://tally.example", TALLY_KEY: undefined } as Env, memoryStorage());
    expect(meter.configured).toBe(false);
    expect(await meter.authorize("acct_x", 1000)).toMatchObject({ ok: false, code: "ledger_unavailable" });
    expect(topupUrl({ ...E, TALLY_ORIGIN: undefined } as Env)).toBe("https://tally.devicebasedauth.org/?service=subetha");
  });

  it("refuses paid work when tally can't be reached and nothing is leased", async () => {
    const a = await bootstrap("tally-down", 0);
    testTally.fund(`local_${a.account_id}`, 1_000_000);
    testTally.down = true;
    const r = await accountStub(E, a.account_id).charge(1000, "test:down", null, {});
    expect(r).toMatchObject({ ok: false, code: "insufficient_balance" });
  });
});

describe("spending", () => {
  it("meters charges against the lease and settles them with tally from the alarm", async () => {
    const a = await bootstrap("settler", 3);
    const payer = `local_${a.account_id}`;
    const stub = accountStub(E, a.account_id);
    const revenue = testTally.revenue;
    for (let i = 0; i < 3; i++) expect((await stub.charge(500_000, `test:settle${i}`, null, {})).ok).toBe(true);
    expect(await balance(a.token)).toBe(1_500_000);
    // Past the $1 settle amount the account's alarm settles with tally (it may already have run).
    await runDurableObjectAlarm(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)));
    const settled = testTally.revenue - revenue;
    expect(settled).toBeGreaterThanOrEqual(1_000_000);
    expect(testTally.hold(payer)).toBe(3_000_000 - settled);
    expect(await balance(a.token)).toBe(1_500_000);
  });

  it("keeps funded credit until its reservation commits while another hold is released", async () => {
    const a = await bootstrap("fund-release-race", 1);
    const raw = E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id));
    await runInDurableObject(raw, async (object) => {
      const account = object as unknown as ReturnType<typeof accountStub> & { draw(n: number): Promise<unknown> };
      expect((await account.reserve(19, "test:old-hold", null, {})).ok).toBe(true);
      const draw = account.draw.bind(account);
      let funded!: () => void, resume!: () => void;
      const ready = new Promise<void>(resolve => { funded = resolve; });
      const gate = new Promise<void>(resolve => { resume = resolve; });
      account.draw = async n => { const ok = await draw(n); funded(); await gate; return ok; };
      try {
        const reservation = account.reserve(19, "test:new-hold", null, {});
        await ready;
        const released = account.release("test:old-hold");
        // Force an async overlap: the old hold's refund must not drain the new action's funding.
        await new Promise(resolve => setTimeout(resolve, 20));
        resume();
        expect((await reservation).ok).toBe(true);
        await released;
        expect(await account.balance()).toEqual({ available: 999_981, reserved: 19 });
        await account.settle("test:new-hold", 19);
        expect(await account.balance()).toEqual({ available: 999_981, reserved: 0 });
      } finally { resume(); account.draw = draw; }
    });
  });

  it("records a charge as one entry, with what it drew, and returns the draw when it can't be made", async () => {
    const a = await bootstrap("one-entry", 1);
    const stub = accountStub(E, a.account_id), payer = `local_${a.account_id}`;
    const start = (await stub.entries()).length;
    expect((await stub.charge(19, "inmail:1", null, {}, true, "sku=inbound_email")).ok).toBe(true);
    expect((await stub.charge(19, "inmail:1", null, {}, true, "sku=inbound_email"))).toMatchObject({ ok: true, duplicate: true });
    expect((await stub.entries()).slice(start)).toMatchObject([{ kind: "charge", amount: -19, ref: "inmail:1", available_after: 0, reserved_after: 0, meta: `sku=inbound_email tally=19 payer=${payer}` }]);
    const u = await stub.usage(1);
    expect(u.by_sku).toEqual([{ sku: "inbound_email", micros: 19 }]);
    expect(u.pending_micros).toBe(0);
    // Refused by a cap after the money was drawn: all of it goes back.
    expect(await stub.charge(19, "x:1", "tok_1", { tokenDaily: 5 })).toMatchObject({ ok: false, cap: "token_daily" });
    expect(await stub.balance()).toEqual({ available: 999_981, reserved: 0 });
    // So does money drawn for a reservation that throws.
    expect((await stub.reserve(10, "test:dup", null, {})).ok).toBe(true);
    await runInDurableObject(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)), async (o) => {
      await expect((o as unknown as ReturnType<typeof accountStub>).reserve(10, "test:dup", null, {})).rejects.toThrow(/duplicate/);
    });
    await stub.release("test:dup");
    expect(await stub.balance()).toEqual({ available: 999_981, reserved: 0 });
  });

  it("preserves prepaid limits and recovers its queue after a failed operation", async () => {
    const a = await bootstrap("queued-prepaid", 0);
    const payer = `local_${a.account_id}`;
    testTally.fund(payer, 100);
    const revenue = testTally.revenue;
    const stub = accountStub(E, a.account_id);
    await runInDurableObject(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)), async object => {
      const account = object as unknown as ReturnType<typeof accountStub>;
      await expect(account.reserve(-1, "test:invalid", null, {})).rejects.toThrow();
    });
    const charges = await Promise.all(Array.from({ length: 20 }, (_, i) => stub.charge(19, `test:limited:${i}`, null, {})));
    expect(charges.filter(r => r.ok)).toHaveLength(5);
    expect(charges.filter(r => !r.ok)).toHaveLength(15);
    expect(await stub.balance()).toEqual({ available: 5, reserved: 0 });
    await runDurableObjectAlarm(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)));
    // Revenue plus the remaining allowance accounts for every funded microdollar.
    expect(testTally.hold(payer)).toBe(5);
    expect(testTally.revenue - revenue).toBe(95);
  });

  it("charges a concurrent idempotent request once", async () => {
    const a = await bootstrap("queued-once", 1);
    const stub = accountStub(E, a.account_id);
    const charges = await Promise.all(Array.from({ length: 20 }, () => stub.charge(19, "test:once", null, {}, true)));
    expect(charges.every(r => r.ok)).toBe(true);
    expect(charges.filter(r => r.ok && r.duplicate)).toHaveLength(19);
    expect(await stub.balance()).toEqual({ available: 999_981, reserved: 0 });
  });

  it("gives back what a reservation didn't use, unsettled or settled", async () => {
    const a = await bootstrap("returner", 2);
    const payer = `local_${a.account_id}`;
    const stub = accountStub(E, a.account_id);
    expect((await stub.reserve(800_000, "test:ret1", null, {})).ok).toBe(true);
    expect(await balance(a.token)).toBe(1_200_000);
    await stub.settle("test:ret1", 300_000);
    expect(await balance(a.token)).toBe(1_700_000);
    await stub.release("test:ret1");
    // Nothing is left in the account's own pool: the money is in tally.
    await runInDurableObject(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)), async (o) => {
      expect((await (o as unknown as { summary(): Promise<{ available: number }> }).summary()).available).toBe(1_700_000);
    });
    expect(testTally.hold(payer)).toBe(2_000_000);
  });
});

describe("moving onto tally", () => {
  it("sets an old balance aside for an opening entry and never credits it to tally", async () => {
    const a = await bootstrap("premove", 1);
    const stub = E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id));
    // As if the account held $7 here, $2 of it reserved, when this version first ran.
    await runInDurableObject(stub, async (o, state) => {
      const old = o as unknown as { ledger: { topup(n: number, ref: string): unknown; reserve(n: number, ref: string): unknown } };
      await state.storage.delete("tally_moved");
      old.ledger.topup(7_000_000, "stripe:cs_old");
      old.ledger.reserve(2_000_000, "test:old");
      await moveToTally(o as unknown as AccountDO);
    });
    const acct = accountStub(E, a.account_id);
    expect(await acct.preTally()).toBe(7_000_000);
    expect(await balance(a.token)).toBe(1_000_000);
    const credits = testTally.credits.length;
    await acct.release("test:old");
    expect(testTally.credits.length).toBe(credits);
    expect(await balance(a.token)).toBe(1_000_000);
    expect(testTally.hold(`local_${a.account_id}`)).toBe(1_000_000);
  });
});

describe("credits given back", () => {
  it("are retried with the same key when tally's answer is lost, so they land once", async () => {
    const a = await bootstrap("lostcredit", 1);
    const payer = `local_${a.account_id}`;
    testTally.revenue += 5_000_000; // subetha has revenue to give back from
    let lose = true;
    setTallyTransportForTests(async (request) => {
      const r = await testTally.fetch(request);
      if (lose && new URL(request.url).pathname === "/v1/service/credits") { lose = false; throw new Error("connection reset"); }
      return r;
    });
    // A funded invite's credit for this account: it goes to the subetha allowance in tally.
    await accountStub(E, a.account_id).adjust(2_000_000, "invgift:test:lost", "invite credit");
    expect(testTally.hold(payer)).toBe(3_000_000); // tally posted it; subetha never heard
    await runDurableObjectAlarm(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)));
    expect(testTally.hold(payer)).toBe(3_000_000);
    expect(await balance(a.token)).toBe(3_000_000);
    await runInDurableObject(E.ACCOUNT.get(E.ACCOUNT.idFromName(a.account_id)), async (_o, state) => {
      expect((await state.storage.list({ prefix: "credit_pending:" })).size).toBe(0);
    });
  });
});
