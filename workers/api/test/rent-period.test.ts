// Weekly rent in arrears (device-based-auth B11 J5 pricing audit): one ledger charge per period
// for exactly the days each device existed, instead of a charge that cost more than it collected.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceKeyFromSeed } from "@subetha/sdk/protocol";
import { meterRent } from "../src/cron.ts";
import { enrollDevice } from "./dba.ts";
import { balance, bootstrap } from "./helpers.ts";
import type { Env } from "../src/types.ts";

const DAY = 86_400_000;
const E = { ...(env as unknown as Env), RENT_PERIOD_DAYS: "7" } as Env;

describe("weekly rent (B11 J5)", () => {
  it("bills once a week for each device's days, never twice and never early", async () => {
    const a = await bootstrap("weekly", 1);
    expect((await enrollDevice(a.account_id, await deviceKeyFromSeed(new Uint8Array(32).fill(41)))).status).toBe(201);
    const late = await deviceKeyFromSeed(new Uint8Array(32).fill(42));
    expect((await enrollDevice(a.account_id, late)).status).toBe(201);
    const t0 = Date.now();
    // Test credentials last an hour; these approvals outlive the simulated weeks.
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 60 * DAY, a.account_id).run();
    // The second device appears five days into the period.
    await E.DB.prepare("UPDATE devices SET created_at = ? WHERE id = ?").bind(t0 + 5 * DAY, late.deviceId).run();
    const before = await balance(a.token);
    await meterRent(E, t0); // first run after the change: treated as billed through yesterday
    for (let d = 1; d < 6; d++) await meterRent(E, t0 + d * DAY);
    expect(await balance(a.token)).toBe(before);
    await meterRent(E, t0 + 6 * DAY); // 7 days since "yesterday": the bill
    // Device one: 7 days; device two existed one day (day 5 to day 6).
    expect(await balance(a.token)).toBe(before - 2 * (7 + 1));
    await meterRent(E, t0 + 6 * DAY);
    await meterRent(E, t0 + 7 * DAY);
    expect(await balance(a.token)).toBe(before - 16);
    const row = await E.DB.prepare("SELECT rent_billed_through FROM devices WHERE account_id = ? LIMIT 1").bind(a.account_id).first<{ rent_billed_through: number }>();
    expect(row?.rent_billed_through).toBe(t0 + 6 * DAY);
  });

  it("freezes an account that cannot pay at its bill, not before", async () => {
    const b = await bootstrap("weeklybroke", 0);
    expect((await enrollDevice(b.account_id, await deviceKeyFromSeed(new Uint8Array(32).fill(43)))).status).toBe(201);
    const t0 = Date.now();
    await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE account_id = ?").bind(t0 + 60 * DAY, b.account_id).run();
    const frozen = async () => (await E.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(b.account_id).first<{ frozen_since: number | null }>())?.frozen_since ?? null;
    for (let d = 0; d < 6; d++) await meterRent(E, t0 + d * DAY);
    expect(await frozen()).toBeNull();
    await meterRent(E, t0 + 6 * DAY);
    expect(await frozen()).toBe(t0 + 6 * DAY);
  });
});
