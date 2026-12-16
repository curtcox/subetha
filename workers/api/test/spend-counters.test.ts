// A charge counts the account's and the token's spend in one row each (TASKS.md ^price-rows-keys-names),
// with the same caps as when every day, month and total had its own row.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { bootstrap } from "./helpers.ts";

const e = env as unknown as Env;
const objectOf = (id: string) => e.ACCOUNT.get(e.ACCOUNT.idFromName(id)) as unknown as DurableObjectStub;
const refusal = (r: unknown) => ({ cap: (r as { cap?: string }).cap, remaining: (r as { remaining?: number }).remaining });

afterEach(() => { vi.useRealTimers(); });

describe("spend counters", () => {
  it("keeps what was spent before the counters were merged", async () => {
    const a = await bootstrap("spendold", 1), acct = accountStub(e, a.account_id);
    const iso = new Date().toISOString();
    await runInDurableObject(objectOf(a.account_id), (_o, s) => {
      const sql = s.storage.sql;
      sql.exec("DELETE FROM spend_now");
      for (const [k, p, n] of [["a", iso.slice(0, 10), 100], ["a", iso.slice(0, 7), 700], ["t:tok", iso.slice(0, 10), 40], ["t:tok", "total", 900]] as const) sql.exec("INSERT INTO spend (key, period, amount) VALUES (?, ?, ?)", k, p, n);
    });
    expect(await acct.summary()).toMatchObject({ spentToday: 100, spentMonth: 700 });
    expect(refusal(await acct.charge(10, "x:1", "tok", { tokenTotal: 905 }))).toEqual({ cap: "token_total", remaining: 5 });
    expect((await acct.charge(10, "x:2", "tok", { tokenDaily: 50, tokenTotal: 910 })).ok).toBe(true);
    expect(await acct.summary()).toMatchObject({ spentToday: 110, spentMonth: 710 });
    expect(refusal(await acct.charge(1, "x:3", "tok", { tokenDaily: 50 }))).toEqual({ cap: "token_daily", remaining: 0 });
    expect(refusal(await acct.charge(1, "x:4", "tok", { tokenTotal: 910 }))).toEqual({ cap: "token_total", remaining: 0 });
  });

  it("starts each day and month at nothing, and keeps a token's total", async () => {
    // Before the account's object exists: its ledger keeps the clock it starts with.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-30T12:00:00Z") });
    const a = await bootstrap("spendday", 1), acct = accountStub(e, a.account_id);
    const before = await acct.summary();
    expect((await acct.charge(10, "d:1", "tok", {})).ok).toBe(true);
    expect(await acct.summary()).toMatchObject({ spentToday: before.spentToday + 10, spentMonth: before.spentMonth + 10 });
    vi.setSystemTime(new Date("2027-03-31T12:00:00Z"));
    expect((await acct.summary()).spentToday).toBe(0);
    expect((await acct.charge(7, "d:2", "tok", { tokenDaily: 7 })).ok).toBe(true);
    expect(await acct.summary()).toMatchObject({ spentToday: 7, spentMonth: before.spentMonth + 17 });
    vi.setSystemTime(new Date("2027-04-01T12:00:00Z"));
    expect(await acct.summary()).toMatchObject({ spentToday: 0, spentMonth: 0 });
    expect(refusal(await acct.charge(5, "d:3", "tok", { tokenTotal: 20 }))).toEqual({ cap: "token_total", remaining: 3 });
  });

  it("writes one row for the account and one for the token", async () => {
    const a = await bootstrap("spendrows", 1), acct = accountStub(e, a.account_id);
    await acct.charge(10, "r:1", "tok", {});
    const rows = await runInDurableObject(objectOf(a.account_id), async (o, s) => {
      const proto = Object.getPrototypeOf(s.storage.sql) as { exec: (...x: unknown[]) => { rowsWritten: number } };
      const real = proto.exec, cursors: { rowsWritten: number }[] = [];
      proto.exec = function (...x) { const c = real.apply(this, x); cursors.push(c); return c; };
      try { await (o as unknown as { charge: (...x: unknown[]) => Promise<unknown> }).charge(10, "r:2", "tok", {}); } finally { proto.exec = real; }
      return cursors.reduce((n, c) => n + c.rowsWritten, 0);
    });
    // The ledger entry is 2, then the two counters. (The meter's own state is one more, in KV.)
    expect(rows).toBe(4);
  });
});
