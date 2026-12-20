// Small rent charges batch up to a minimum threshold before writing ledger rows
// (TASKS.md ^rent-billing-ledger-writes): device/endpoint rent (100 µ$), search-index rent (50 µ$),
// and chat-archive rent (50 µ$).
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { deviceKeyFromSeed } from "@subetha/sdk/protocol";
import { meterRent } from "../src/cron.ts";
import { accountStub } from "../src/durable/account.ts";
import { SEARCH_RENT_BATCH_MICROS, searchStub } from "../src/durable/search.ts";
import { ARCHIVE_RENT_BATCH_NANOS } from "../src/durable/topic/model.ts";
import { DEFAULT_RENT_MIN_BILL_MICROS, effectiveRentPeriodDays } from "../src/rent-period.ts";
import type { Env } from "../src/types.ts";
import { enrollDevice } from "./dba.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const PRICES = prices as unknown as PriceTable;
const DAY = 86_400_000;

async function measureDoRows<T>(fn: () => Promise<T>): Promise<{ result: T; doRows: number }> {
  type Cursor = { rowsWritten: number };
  const cursors: [string, Cursor][] = [];
  const proto = await runInDurableObject(
    E.ACCOUNT.get(E.ACCOUNT.idFromName("probe-rent")) as unknown as DurableObjectStub,
    (_o, s) => Object.getPrototypeOf(s.storage.sql) as { exec: (...x: unknown[]) => Cursor },
  );
  const real = proto.exec;
  proto.exec = function (...x) {
    const c = real.apply(this, x);
    cursors.push([String(x[0]), c]);
    return c;
  };
  let result: T;
  try {
    result = await fn();
  } finally {
    proto.exec = real;
  }
  const doRows = cursors.reduce((n, [q, c]) => (/^\s*(CREATE|ALTER|DROP)/.test(q) ? n : n + c.rowsWritten), 0);
  return { result, doRows };
}

describe("batched rent billing (^rent-billing-ledger-writes)", () => {
  it("extends small device rent periods to at least 100 µ$, writes zero rows in between, and still freezes unfunded accounts on day 0", async () => {
    const prodEnv = { ...E, RENT_PERIOD_DAYS: "7", RENT_MIN_BILL_MICROS: String(DEFAULT_RENT_MIN_BILL_MICROS) } as Env;
    const a = await bootstrap("rentbatch1", 1);
    expect((await enrollDevice(a.account_id, await deviceKeyFromSeed(new Uint8Array(32).fill(71)))).status).toBe(201);
    const t0 = Date.now();
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 400 * DAY, a.account_id).run();
    const acct = accountStub(prodEnv, a.account_id);
    const before = await balance(a.token);

    const dailyNanos = rentNanos(PRICES, "device_day", 1, "standard");
    const period = effectiveRentPeriodDays(7, dailyNanos, DEFAULT_RENT_MIN_BILL_MICROS);
    expect(period).toBeGreaterThan(7);
    const expectedHold = Math.ceil(rentNanos(PRICES, "device_day", period, "standard") / 1000);
    expect(expectedHold).toBeGreaterThanOrEqual(DEFAULT_RENT_MIN_BILL_MICROS);

    // Day 0: holds the full extended period up front.
    await meterRent(prodEnv, t0);
    expect(await acct.balance()).toEqual({ available: before - expectedHold, reserved: expectedHold });

    // Intervening day: writes 0 DO rows on AccountDO.
    const mid = await measureDoRows(() => meterRent(prodEnv, t0 + 7 * DAY));
    expect(mid.doRows).toBe(0);
    expect(await acct.balance()).toEqual({ available: before - expectedHold, reserved: expectedHold });

    // Period end: settles exact days (>= 100 µ$) and opens next period's hold (19 DO rows measured).
    const settle = await measureDoRows(() => meterRent(prodEnv, t0 + (period - 1) * DAY));
    expect(settle.doRows).toBeLessThanOrEqual(20);
    expect(await acct.balance()).toEqual({ available: before - 2 * expectedHold, reserved: expectedHold });

    // Unfunded account still freezes on day 0.
    const b = await bootstrap("rentbatchbroke", 0);
    expect((await enrollDevice(b.account_id, await deviceKeyFromSeed(new Uint8Array(32).fill(72)))).status).toBe(201);
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 400 * DAY, b.account_id).run();
    await meterRent(prodEnv, t0);
    const row = await E.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(b.account_id).first<{ frozen_since: number | null }>();
    expect(row?.frozen_since).toBe(t0);
  });

  it("batches small chat search-index rent until it reaches 50 µ$", async () => {
    const owner = await bootstrap("srchrent1", 5);
    expect((await SELF.fetch(`${BASE}/v1/chat/workspaces`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: "{}" })).status).toBe(201);
    expect((await SELF.fetch(`${BASE}/v1/chat/srchrent1/channels/general/messages`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ message: "hello index rent" }) })).status).toBe(200);
    await vi.waitFor(async () => expect((await searchStub(E, "srchrent1").stats()).docs).toBe(1));

    const stub = searchStub(E, "srchrent1");
    const startBal = await balance(owner.token);
    const now = Date.now();
    // 1 day later on a tiny index: far below 50 µ$, so 0 charges and 0 DO writes.
    await runInDurableObject(stub as any, (_o, s) => {
      s.storage.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('rent_at', ?)", JSON.stringify(now - DAY));
    });
    const small = await measureDoRows(() => runDurableObjectAlarm(stub as any));
    expect(small.doRows).toBe(0);
    expect(await balance(owner.token)).toBe(startBal);

    // Once accrued rent crosses 50 µ$, it charges in one batch.
    await runInDurableObject(stub as any, (_o, s) => {
      s.storage.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('rent_nanos', ?)", JSON.stringify(SEARCH_RENT_BATCH_MICROS * 1000));
      s.storage.sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('rent_at', ?)", JSON.stringify(now - DAY));
    });
    const billed = await measureDoRows(() => runDurableObjectAlarm(stub as any));
    expect(startBal - (await balance(owner.token))).toBeGreaterThanOrEqual(SEARCH_RENT_BATCH_MICROS);
    expect(billed.doRows).toBeLessThanOrEqual(9);
  });

  it("skips archive_rent_at writes when idle and batches small chat-archive rent to 50 µ$", async () => {
    const owner = await bootstrap("archrent1", 5);
    expect((await SELF.fetch(`${BASE}/v1/chat/workspaces`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: "{}" })).status).toBe(201);
    expect((await SELF.fetch(`${BASE}/v1/chat/archrent1/channels/general/messages`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ message: "archive rent check" }) })).status).toBe(200);
    const topic = E.TOPIC.get(E.TOPIC.idFromName("@archrent1/c_general"));
    // A publish answers before it indexes the message and tells the workspace. measureDoRows counts
    // every object's writes, so let both finish first.
    await vi.waitFor(async () => {
      expect((await searchStub(E, "archrent1").stats()).docs).toBe(1);
      const told = await runInDurableObject(E.WORKSPACE.get(E.WORKSPACE.idFromName("archrent1")) as any, (_o, s) =>
        s.storage.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM room_log) * (SELECT COUNT(*) FROM read_cursors) * (SELECT COUNT(*) FROM thread_follows) AS n").one().n);
      expect(told).toBeGreaterThan(0);
    }, { timeout: 10_000 });
    // Flush pending search outbox first, then housekeeping with NO archive should write 0 rows.
    await runInDurableObject(topic as any, async (o) => {
      await (o as unknown as { chatHousekeepingAt(n: number): Promise<void> }).chatHousekeepingAt(Math.floor(Date.now() / 1000) + 10);
    });
    const noArch = await measureDoRows(() =>
      runInDurableObject(topic as any, async (o) => {
        await (o as unknown as { chatHousekeepingAt(n: number): Promise<void> }).chatHousekeepingAt(Math.floor(Date.now() / 1000) + 3700);
      }),
    );
    expect(noArch.doRows).toBe(0);

    // Archive the message (advance past retention), initialize archive_rent_at, then 1 day later
    // with a tiny archive (< 50 µ$) it writes 0 rows and charges 0.
    const farFuture = Math.floor(Date.now() / 1000) + 400 * 86400;
    await runInDurableObject(topic as any, async (o) => {
      await (o as unknown as { chatHousekeepingAt(n: number): Promise<void> }).chatHousekeepingAt(farFuture);
      await (o as unknown as { chatHousekeepingAt(n: number): Promise<void> }).chatHousekeepingAt(farFuture + 1);
    });
    const balBefore = await balance(owner.token);
    const tiny = await measureDoRows(() =>
      runInDurableObject(topic as any, async (o) => {
        await (o as unknown as { chatHousekeepingAt(n: number): Promise<void> }).chatHousekeepingAt(farFuture + 86400);
      }),
    );
    expect(tiny.doRows).toBe(0);
    expect(await balance(owner.token)).toBe(balBefore);

    // Make the archive segment report 100 MB so 1 day exceeds 50 µ$, and verify direct charge.
    const segCount = await runInDurableObject(topic as any, (_o, s) => {
      s.storage.sql.exec("UPDATE chat_archive_segments SET bytes = ?", 100 * 1_048_576);
      return s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_archive_segments").one().n;
    });
    expect(segCount).toBeGreaterThan(0);
    await (topic as unknown as { flushLeases(): Promise<void> }).flushLeases();
    const balBeforeBig = await balance(owner.token);
    const big = await measureDoRows(() =>
      (topic as unknown as { chatHousekeepingAt(n: number): Promise<void> }).chatHousekeepingAt(farFuture + 2 * 86400),
    );
    expect(balBeforeBig - (await balance(owner.token))).toBeGreaterThanOrEqual(ARCHIVE_RENT_BATCH_NANOS / 1000);
    expect(big.doRows).toBeLessThanOrEqual(10);
  });
});
