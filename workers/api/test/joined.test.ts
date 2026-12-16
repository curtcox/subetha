import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { bootstrap, BASE } from "./helpers.ts";
import { deviceKeyFromSeed } from "@subetha/sdk/protocol";
import { enrollmentProof, SubEtha } from "@subetha/sdk";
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
  it("shares one monthly budget between direct DBA and attached-key reads", async () => {
    const a = await bootstrap("joined-shared"); const acct = await linkDba(a.account_id);
    const budget = (["account_summary", "api_request"] as const).reduce((n, sku) => n + actionPriceMicros(prices as unknown as PriceTable, sku, "standard"), 0);
    const device = await dbaDevice(acct, { grants: [{ actions: ["subetha:publish", "subetha:subscribe", "subetha:account:read"], limits: { spend_usd_per_month: budget / 1e6 } }] });
    const key = await deviceKeyFromSeed(new Uint8Array(32).fill(120));
    const attach = () => dbaFetch(device, "/v1/devices/dba", { method: "POST", body: JSON.stringify(enrollment) });
    const enrollment = await enrollmentProof(key);
    expect((await attach()).status).toBe(201);
    const client = new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, deviceKey: key, signRequests: true });
    // A migrated attachment stays blocked until the approving credential is presented again.
    await e.DB.prepare("UPDATE devices SET dba_expires_at = NULL WHERE id = ?").bind(key.deviceId).run();
    await expect(client.request("GET", "/v1/keys")).rejects.toMatchObject({ code: "unauthorized" });
    expect((await attach()).status).toBe(201);
    expect((await dbaFetch(device, "/v1/dba/summary")).status).toBe(200);
    await expect(client.request("GET", "/v1/keys")).resolves.toEqual({ keys: [] });
    const denied = await dbaFetch(device, "/v1/dba/summary");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "spend_cap_exceeded" });
    await expect(client.request("GET", "/v1/keys")).rejects.toMatchObject({ code: "spend_cap_exceeded" });
    const reader = await dbaDevice(acct, { service: true, grants: [{ actions: ["subetha:account:read"] }] });
    const usage = await dbaFetch(reader, `/v1/dba/summary?credentials=${device.credentialId},crd_unused`);
    expect(usage.status).toBe(200);
    expect(await usage.json()).toMatchObject({ credential_spend_version: 1, spent_month_by_credential: { [device.credentialId]: budget, crd_unused: 0 } });
    expect((await dbaFetch(reader, "/v1/dba/summary?credentials=bad")).status).toBe(400);
  });
  it("carries monthly spend limits into the atomic ledger and refuses zero-budget publishing", async () => {
    expect(monthlySpendMicros([{ actions: ["subetha:publish"], limits: { spend_usd_per_month: 0.01 } }, { actions: ["hashbin:content:write"], limits: { spend_usd_per_month: 0 } }])).toBe(10000);
    const a = await bootstrap("joined-capped"); const acct = await linkDba(a.account_id);
    const device = await dbaDevice(acct, { grants: [{ actions: ["subetha:publish"], limits: { spend_usd_per_month: 0 } }] });
    const refused = await dbaFetch(device, "/@joined-capped/topic", { method: "POST", body: "denied" });
    expect(refused.status).toBe(403); expect(await refused.json()).toMatchObject({ error: "spend_cap_exceeded" });
    const broad = await dbaDevice(acct, { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], limits: { spend_usd_per_month: 0 } }] });
    const key = await deviceKeyFromSeed(new Uint8Array(32).fill(119));
    const attach = await dbaFetch(broad, "/v1/devices/dba", { method: "POST", body: JSON.stringify(await enrollmentProof(key)) });
    expect(attach.status).toBe(201);
    const client = new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, deviceKey: key, signRequests: true });
    await expect(client.publish("@joined-capped/attached", "denied")).rejects.toMatchObject({ code: "spend_cap_exceeded" });
    await e.DB.prepare("UPDATE devices SET dba_expires_at = NULL WHERE id = ?").bind(key.deviceId).run();
    await expect(client.publish("@joined-capped/legacy", "denied")).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("site-event publish tokens (DBA B11 J7)", () => {
  const events = (acct: string, topic = "@me/events", limits?: Record<string, number>) =>
    dbaDevice(acct, { service: "events", grants: [{ actions: ["subetha:publish"], resources: [topic], ...(limits ? { limits } : {}) }] });

  it("publish to their one topic with no device row, list entry or rent", async () => {
    const a = await bootstrap("evtpub", 1); const acct = await linkDba(a.account_id);
    const before = await e.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
    const token = await events(acct);
    const sent = await dbaFetch(token, "/@evtpub/events", { method: "POST", body: "eyJ0eXAiOiJzaXRlLWV2ZW50K2p3dCJ9.e30.sig" });
    expect(sent.status, await sent.clone().text()).toBe(200);
    const after = await e.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(a.account_id).first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    expect((await dbaFetch(token, "/@evtpub/other", { method: "POST", body: "x" })).status).toBe(403);
    expect((await dbaFetch(token, "/@evtpub/events/json?poll=1")).status).toBe(403);
    expect((await dbaFetch(token, "/v1/dba/summary")).status).toBe(403);
    await token.revoke();
    expect((await dbaFetch(token, "/@evtpub/events", { method: "POST", body: "x" })).status).toBe(401);
  });

  it("refuse widened grants and stay within the consent's monthly budget", async () => {
    const a = await bootstrap("evtcap", 1); const acct = await linkDba(a.account_id);
    for (const grants of [[{ actions: ["subetha:publish"], resources: ["@me/*"] }], [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@me/events"] }],
      [{ actions: ["subetha:publish"], resources: ["@me/events"] }, { actions: ["subetha:publish"], resources: ["@me/more"] }], [{ actions: ["subetha:publish"] }]]) {
      const wide = await dbaDevice(acct, { service: "events", grants });
      const r = await dbaFetch(wide, "/@evtcap/events", { method: "POST", body: "x" });
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ code: "event_token_scope" });
    }
    const capped = await events(acct, "@me/events", { spend_usd_per_month: 0.000001 });
    const first = await dbaFetch(capped, "/@evtcap/events", { method: "POST", body: "x" });
    expect([402, 403]).toContain(first.status);
    expect(await first.json()).toMatchObject({ error: "spend_cap_exceeded" });
  });

  it("are advertised in discovery so DBA may issue event consent", async () => {
    const site = (await (await SELF.fetch(`${BASE}/.well-known/dba-site.json`)).json()) as { service_tokens: string[]; credential_spend_covers_recurring?: boolean };
    expect(site.credential_spend_covers_recurring).toBe(true);
    expect(site.service_tokens).toEqual(["joined-view", "events", "link-check"]);
  });
});
