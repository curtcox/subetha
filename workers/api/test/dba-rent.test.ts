import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { meterRent } from "../src/cron.ts";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const PRICES = prices as unknown as PriceTable;
const DEV_DAY = Math.ceil(rentNanos(PRICES, "device_day", 1, "standard") / 1000);
const DEV_AND_EP_DAY = Math.ceil((rentNanos(PRICES, "device_day", 1, "standard") + rentNanos(PRICES, "endpoint_day", 1, "standard")) / 1000);
async function setup(handle: string, cap: number | null = null) {
  const a = await bootstrap(handle, 1);
  const linked = await linkDba(a.account_id);
  const d = await dbaDevice(linked, { grants: [{ actions: ["subetha:account:read"], ...(cap === null ? {} : { limits: { spend_usd_per_month: cap / 1000000 } }) }] });
  // Even a refused zero-cap read authenticates the device. Its ongoing storage must obey
  // the same approval rather than silently falling back to the owner's account authority.
  await dbaFetch(d, "/v1/dba/summary");
  return { a, d, account: accountStub(E, a.account_id) };
}
const row = (id: string) => E.DB.prepare("SELECT revoked_at, dba_credential, dba_monthly_cap_micros, dba_expires_at FROM devices WHERE id = ?").bind(`dba:${id}`).first<{ revoked_at: number | null; dba_credential: string; dba_monthly_cap_micros: number | null; dba_expires_at: number }>();

describe("delegated recurring rent (DBA B11 J5)", () => {
  it("attributes rent to the same credential/month as direct requests, exactly once per day", async () => {
    const { a, d, account } = await setup("rentattr", 1000);
    const saved = await row(d.deviceId);
    expect(saved).toMatchObject({ dba_credential: d.credentialId, dba_monthly_cap_micros: 1000 });
    expect(saved!.dba_expires_at).toBeGreaterThan(Date.now());
    // A native key attached to this DBA device is the same billable physical device.
    await E.DB.prepare(`INSERT INTO devices (id, account_id, created_at, dba_device, dba_credential, dba_status_uri, dba_status_idx, dba_monthly_cap_micros, dba_expires_at)
      SELECT 'attached-rent', account_id, created_at, dba_device, dba_credential, dba_status_uri, dba_status_idx, dba_monthly_cap_micros, dba_expires_at FROM devices WHERE id = ?`).bind(`dba:${d.deviceId}`).run();
    const before = await account.summary([d.credentialId]);
    await meterRent(E, Date.now());
    const after = await account.summary([d.credentialId]);
    expect(after.credentials[d.credentialId]).toBe(before.credentials[d.credentialId]! + DEV_DAY);
    expect(after.available).toBe(before.available - DEV_DAY);
    await meterRent(E, Date.now());
    expect(await account.summary([d.credentialId])).toEqual(after);
    expect((await E.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(a.account_id).first<{ frozen_since: number | null }>())!.frozen_since).toBeNull();
  });
  it("stops a zero-cap device without charging or freezing its owner's other resources", async () => {
    const { a, d, account } = await setup("rentcap", 0);
    const before = await account.balance();
    await meterRent(E, Date.now());
    expect((await row(d.deviceId))!.revoked_at).not.toBeNull();
    expect(await account.balance()).toEqual(before);
    expect((await E.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(a.account_id).first<{ frozen_since: number | null }>())!.frozen_since).toBeNull();
    expect((await dbaFetch(d, "/v1/dba/summary")).status).toBe(401);
  });
  it("includes device-owned endpoint rent and removes only that app's resources on cap exhaustion", async () => {
    const { a, d, account } = await setup("rentendpoint", 1000);
    await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, created_at, verified_at, owner_device) VALUES ('rent-ep', ?, 'webpush', '{}', ?, ?, ?)").bind(a.account_id, Date.now(), Date.now(), `dba:${d.deviceId}`).run();
    const before = await account.summary([d.credentialId]);
    await meterRent(E, Date.now());
    const after = await account.summary([d.credentialId]);
    expect(after.credentials[d.credentialId]).toBe(before.credentials[d.credentialId]! + DEV_AND_EP_DAY);
    expect(after.available).toBe(before.available - DEV_AND_EP_DAY);
    // A subsequently exhausted approval never falls back to owner funds, even at month rollover.
    await E.DB.prepare("UPDATE devices SET dba_monthly_cap_micros = ? WHERE id = ?").bind(0, `dba:${d.deviceId}`).run();
    await meterRent(E, Date.now() + 86400000);
    expect((await account.balance()).available).toBe(after.available);
    expect(await E.DB.prepare("SELECT id FROM endpoints WHERE id = 'rent-ep'").first()).toBeNull();
    expect((await row(d.deviceId))!.revoked_at).not.toBeNull();
  });
  it.each(["expired", "missing approval", "revoked"])('stops %s approvals before charging', async reason => {
    const { d, account } = await setup(`rent${reason.replaceAll(" ", "")}`);
    if (reason === "revoked") await d.revoke();
    else await E.DB.prepare("UPDATE devices SET dba_expires_at = ? WHERE id = ?").bind(reason === "expired" ? Date.now() - 1 : null, `dba:${d.deviceId}`).run();
    const before = await account.balance();
    await meterRent(E, Date.now());
    expect(await account.balance()).toEqual(before);
    expect((await row(d.deviceId))!.revoked_at).not.toBeNull();
  });
});
