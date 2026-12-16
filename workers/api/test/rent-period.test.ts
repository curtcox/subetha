// Weekly rent reserved in advance (device-based-auth B11 J5; PRINCIPLES.md §4.1.3): each period's
// worst-case rent is held up front so no unreserved arrears accrue, then settled at period end for
// the exact days each device existed (releasing any unused hold back to available).
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceKeyFromSeed } from "@subetha/sdk/protocol";
import { meterRent } from "../src/cron.ts";
import { accountStub } from "../src/durable/account.ts";
import { enrollDevice } from "./dba.ts";
import { balance, bootstrap } from "./helpers.ts";
import type { Env } from "../src/types.ts";

const DAY = 86_400_000;
const E = { ...(env as unknown as Env), RENT_PERIOD_DAYS: "7", RENT_MIN_BILL_MICROS: "0" } as Env;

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

    // Day 0: reserves 7 days (14 µ$ each = 28 µ$) up front.
    await meterRent(E, t0);
    expect(await acct.balance()).toEqual({ available: before - 28, reserved: 28 });
    // Days 1..5: holds already cover the period — idempotent, no extra holds or charges.
    for (let d = 1; d < 6; d++) await meterRent(E, t0 + d * DAY);
    expect(await acct.balance()).toEqual({ available: before - 28, reserved: 28 });

    // Day 6 (7 days since "yesterday"): settles exact days (7 + 1 = 8 device-days = 16 µ$),
    // releases unused hold (12 µ$ back from late device), and opens next week's hold (28 µ$).
    await meterRent(E, t0 + 6 * DAY);
    expect(await acct.balance()).toEqual({ available: before - 16 - 28, reserved: 28 });
    // Idempotent on the same day and day 7.
    await meterRent(E, t0 + 6 * DAY);
    await meterRent(E, t0 + 7 * DAY);
    expect(await acct.balance()).toEqual({ available: before - 16 - 28, reserved: 28 });
    const row = await E.DB.prepare("SELECT rent_billed_through FROM devices WHERE account_id = ? LIMIT 1").bind(a.account_id).first<{ rent_billed_through: number }>();
    expect(row?.rent_billed_through).toBe(t0 + 6 * DAY);

    // Expiring both devices releases the unused next-period hold back to available.
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 7 * DAY, a.account_id).run();
    await meterRent(E, t0 + 8 * DAY);
    expect(await acct.balance()).toEqual({ available: before - 16, reserved: 0 });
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
