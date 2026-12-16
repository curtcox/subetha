// Weekly rent reserved in advance (device-based-auth B11 J5; PRINCIPLES.md §4.1.3): each period's
// worst-case rent is held up front so no unreserved arrears accrue, then settled at period end for
// the exact days each device existed (releasing any unused hold back to available).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { deviceKeyFromSeed } from "@subetha/sdk/protocol";
import { meterRent } from "../src/cron.ts";
import { accountStub } from "../src/durable/account.ts";
import { enrollDevice } from "./dba.ts";
import { balance, bootstrap } from "./helpers.ts";
import type { Env } from "../src/types.ts";

const DAY = 86_400_000;
const E = { ...(env as unknown as Env), RENT_PERIOD_DAYS: "7", RENT_MIN_BILL_MICROS: "0" } as Env;
const PRICES = prices as unknown as PriceTable;
const devRent = (days: number) => Math.ceil(rentNanos(PRICES, "device_day", days, "standard") / 1000);

describe("weekly rent reserved in advance (B11 J5, PRINCIPLES §4.1.3)", () => {
  it("reserves each period in advance, settles exact days at period end, and releases unused holds", async () => {
    const a = await bootstrap("weekly", 1);
    expect((await enrollDevice(a.account_id, await deviceKeyFromSeed(new Uint8Array(32).fill(41)))).status).toBe(201);
    const late = await deviceKeyFromSeed(new Uint8Array(32).fill(42));
    expect((await enrollDevice(a.account_id, late)).status).toBe(201);
    const t0 = Date.now();
    // Test credentials last an hour; these approvals outlive the simulated weeks.
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 60 * DAY, a.account_id).run();
    // The second device appears five days into the period.
    await E.DB.prepare("UPDATE devices SET created_at = ? WHERE id = ?").bind(t0 + 5 * DAY, late.deviceId).run();
    const acct = accountStub(E, a.account_id);
    const before = await balance(a.token);

    const hold = devRent(7);
    const twoHold = 2 * hold;
    const settled = devRent(7) + devRent(1);
    // Day 0: reserves 7 days per device up front.
    await meterRent(E, t0);
    expect(await acct.balance()).toEqual({ available: before - twoHold, reserved: twoHold });
    // Days 1..5: holds already cover the period — idempotent, no extra holds or charges.
    for (let d = 1; d < 6; d++) await meterRent(E, t0 + d * DAY);
    expect(await acct.balance()).toEqual({ available: before - twoHold, reserved: twoHold });

    // Day 6 (7 days since "yesterday"): settles exact days (7 + 1),
    // releases unused hold from late device, and opens next week's hold.
    await meterRent(E, t0 + 6 * DAY);
    expect(await acct.balance()).toEqual({ available: before - settled - twoHold, reserved: twoHold });
    // Idempotent on the same day and day 7.
    await meterRent(E, t0 + 6 * DAY);
    await meterRent(E, t0 + 7 * DAY);
    expect(await acct.balance()).toEqual({ available: before - settled - twoHold, reserved: twoHold });
    const row = await E.DB.prepare("SELECT rent_billed_through FROM devices WHERE account_id = ? LIMIT 1").bind(a.account_id).first<{ rent_billed_through: number }>();
    expect(row?.rent_billed_through).toBe(t0 + 6 * DAY);

    // Expiring both devices releases the unused next-period hold back to available.
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 7 * DAY, a.account_id).run();
    await meterRent(E, t0 + 8 * DAY);
    expect(await acct.balance()).toEqual({ available: before - settled, reserved: 0 });
  });

  it("freezes an unfunded account immediately when it cannot reserve the period in advance", async () => {
    const b = await bootstrap("weeklybroke", 0);
    expect((await enrollDevice(b.account_id, await deviceKeyFromSeed(new Uint8Array(32).fill(43)))).status).toBe(201);
    const t0 = Date.now();
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 60 * DAY, b.account_id).run();
    const frozen = async () => (await E.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(b.account_id).first<{ frozen_since: number | null }>())?.frozen_since ?? null;
    // Fails on day 0 rather than letting unreserved arrears accrue for a week.
    await meterRent(E, t0);
    expect(await frozen()).toBe(t0);
  });
});
