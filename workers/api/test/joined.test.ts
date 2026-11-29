import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { bootstrap } from "./helpers.ts";
import { monthlySpendMicros } from "../src/dba.ts";
const e = env as unknown as { DB: D1Database; CACHE: KVNamespace };

describe("joined read-only summaries (DBA B11 J1)", () => {
  it("reads with an account-only device and refuses account administration and publishing", async () => {
    const a = await bootstrap("joined-device"); const acct = await linkDba(a.account_id);
    const device = await dbaDevice(acct, { grants: [{ actions: ["subetha:account:read"] }] });
    const result = await dbaFetch(device, "/v1/dba/summary");
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ site: "subetha.us", account: a.account_id, status: "active", refundable: false });
    expect((await dbaFetch(device, "/v1/account")).status).toBe(403);
    expect((await dbaFetch(device, "/@joined-device/no", { method: "POST", body: "no" })).status).toBe(403);
  });
  it("service reads create no device/rent/list row; revocation and unlinked accounts deny", async () => {
    const a = await bootstrap("joined-service"); const acct = await linkDba(a.account_id);
    const before = await e.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
    const device = await dbaDevice(acct, { service: true, grants: [{ actions: ["subetha:account:read"] }] });
    expect((await dbaFetch(device, "/v1/dba/summary")).status).toBe(200);
    expect((await dbaFetch(device, "/v1/keys")).status).toBe(403);
    const after = await e.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    const audit = await e.DB.prepare("SELECT actor FROM audit_log WHERE account_id = ? AND action = 'account.read' ORDER BY id DESC LIMIT 1").bind(a.account_id).first<{ actor: string }>();
    expect(audit!.actor).toBe("devicebasedauth.org joined view");
    await device.revoke(); expect((await dbaFetch(device, "/v1/dba/summary")).status).toBe(401);
    const unlinked = await dbaDevice("acct_unlinked", { service: true, grants: [{ actions: ["subetha:account:read"] }] });
    const refused = await dbaFetch(unlinked, "/v1/dba/summary"); expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "account_not_linked" });
  });
  it("carries monthly spend limits into the atomic ledger and refuses zero-budget publishing", async () => {
    expect(monthlySpendMicros([{ actions: ["subetha:publish"], limits: { spend_usd_per_month: 0.01 } }, { actions: ["hashbin:content:write"], limits: { spend_usd_per_month: 0 } }])).toBe(10000);
    const a = await bootstrap("joined-capped"); const acct = await linkDba(a.account_id);
    const device = await dbaDevice(acct, { grants: [{ actions: ["subetha:publish"], limits: { spend_usd_per_month: 0 } }] });
    const refused = await dbaFetch(device, "/@joined-capped/topic", { method: "POST", body: "denied" });
    expect(refused.status).toBe(403); expect(await refused.json()).toMatchObject({ error: "spend_cap_exceeded" });
    const broad = await dbaDevice(acct, { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], limits: { spend_usd_per_month: 0 } }] });
    const attach = await dbaFetch(broad, "/v1/devices/dba", { method: "POST", body: "{}" });
    expect(attach.status).toBe(403); expect(await attach.json()).toMatchObject({ error: "forbidden" });
  });
});
