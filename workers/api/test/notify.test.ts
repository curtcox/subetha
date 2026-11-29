// subetha:notify (notify.ts): a devicebasedauth.org device registers its own Web Push endpoint and
// subscribes it to topics within its subetha:subscribe grants; the endpoint goes with the device.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionPriceMicros, rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { processJob } from "../src/delivery/consumer.ts";
import { generateVapidKeys } from "../src/delivery/webpush.ts";
import { sweepDeviceEndpoints } from "../src/notify.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { dbaDevice, dbaFetch, linkDba, type DbaDevice } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;
const PRICES = prices as unknown as PriceTable;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

const NOTIFY = (resources = ["@me/pages_*"]) => [{ actions: ["subetha:publish", "subetha:subscribe", "subetha:notify"], resources }];
let n = 0;
const pushAddress = () => JSON.stringify({ endpoint: `https://push.example.net/wp/${++n}`, keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" } });

const register = (d: DbaDevice, body: unknown, headers: Record<string, string> = {}) => dbaFetch(d, "/v1/endpoints", { method: "POST", body: JSON.stringify(body), headers });
type Created = { id: string; kind: string; owner_device: string; verified: boolean; subscriptions: { id: string; topic: string }[]; delivery_usd_micros_per_message: number; endpoint_rent_usd_micros_per_day: number };

async function setup(handle: string, grants = NOTIFY()) {
  const a = await bootstrap(handle, 1);
  const dbaAccount = await linkDba(a.account_id);
  const device = await dbaDevice(dbaAccount, { grants });
  return { a, dbaAccount, device };
}

const adminEndpoints = async (token: string) => ((await (await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(token) })).json()) as { endpoints: { id: string; owner_device?: string }[] }).endpoints;

function stubPush(status: number) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(BASE)) return realFetch(input, init);
    calls.push(url);
    return new Response(null, { status });
  });
  return calls;
}

async function job(accountId: string, topic: string, endpoint: string): Promise<DeliveryJob> {
  return {
    topic, owner: accountId, message: { topic, id: "01JD00000000000000000000AC", message: "hello" },
    sub: { id: "s", transport: "webpush", endpoint }, reservation: { ref: await reserve(E, accountId, 1000), micros: 1000 }, attempt: 0,
  };
}

describe("subetha:notify endpoints", () => {
  it("register a device-owned webpush endpoint for topics within the grants, creating the account's topics", async () => {
    const { a, device } = await setup("ntfyreg");
    const address = pushAddress();
    const r = await register(device, { kind: "webpush", address, topics: ["@ntfyreg/pages_notes", "@ntfyreg/pages_todo"] });
    expect(r.status).toBe(201);
    const ep = (await r.json()) as Created;
    expect(ep).toMatchObject({ kind: "webpush", verified: true, owner_device: `dba:${device.deviceId}` });
    expect(ep.subscriptions.map((s) => s.topic)).toEqual(["@ntfyreg/pages_notes", "@ntfyreg/pages_todo"]);

    // The same push subscription again reuses the endpoint and adds topics.
    const again = await register(device, { kind: "webpush", address, topics: ["@ntfyreg/pages_more"] });
    expect(again.status).toBe(200);
    expect(((await again.json()) as Created).id).toBe(ep.id);

    // The device lists only its own endpoints; the admin sees it with its owner.
    const mine = (await (await dbaFetch(device, "/v1/endpoints")).json()) as { endpoints: { id: string; subscriptions: { topic: string }[] }[] };
    expect(mine.endpoints).toHaveLength(1);
    expect(mine.endpoints[0]!.subscriptions).toHaveLength(3);
    expect(await adminEndpoints(a.token)).toContainEqual(expect.objectContaining({ id: ep.id, owner_device: `dba:${device.deviceId}` }));
    const topic = await SELF.fetch(`${BASE}/v1/topics/@ntfyreg/pages_notes`, { headers: auth(a.token) });
    expect(topic.status).toBe(200);
  });

  it("quote the delivery price and endpoint rent on a dry run, and change nothing", async () => {
    const { a, device } = await setup("ntfydry");
    const r = await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfydry/pages_x"] }, { "x-dry-run": "1" });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-cost-micros")).toBe("0");
    const q = (await r.json()) as Created & { dry_run: boolean };
    expect(q.dry_run).toBe(true);
    expect(q.delivery_usd_micros_per_message).toBe(actionPriceMicros(PRICES, "deliver_push", "standard"));
    expect(q.endpoint_rent_usd_micros_per_day).toBe(rentNanos(PRICES, "endpoint_day", 1, "standard") / 1000);
    expect(await adminEndpoints(a.token)).toHaveLength(0);
    expect((await SELF.fetch(`${BASE}/v1/topics/@ntfydry/pages_x`, { headers: auth(a.token) })).status).toBe(404);
  });

  it("reach no other endpoint kind, topic, endpoint or admin route", async () => {
    const { a, dbaAccount, device } = await setup("ntfyrefuse");
    expect((await register(device, { kind: "sms", address: "+15005550006", topics: ["@ntfyrefuse/pages_x"] })).status).toBe(403);
    expect((await register(device, { kind: "webhook", address: "https://example.com/h", topics: ["@ntfyrefuse/pages_x"] })).status).toBe(403);
    expect((await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfyrefuse/pages-pro_x"] })).status).toBe(403);
    expect((await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfyrefuse/other"] })).status).toBe(403);
    expect((await register(device, { kind: "webpush", address: pushAddress(), topics: [] })).status).toBe(400);
    // Another account's topic, even with a grant that covers it.
    const stranger = await bootstrap("ntfystranger", 1);
    expect((await SELF.fetch(`${BASE}/@ntfystranger/pages_x`, { method: "POST", body: "x", headers: auth(stranger.token) })).status).toBe(200);
    const wide = await dbaDevice(dbaAccount, { grants: NOTIFY(["*"]) });
    expect((await register(wide, { kind: "webpush", address: pushAddress(), topics: ["@ntfystranger/never_x"] })).status).toBe(403);
    expect((await register(wide, { kind: "webpush", address: pushAddress(), topics: ["@ntfystranger/pages_x"] })).status).toBe(403);
    // subscribe without notify, or notify without subscribe.
    for (const actions of [["subetha:subscribe"], ["subetha:notify"]]) {
      const d = await dbaDevice(dbaAccount, { grants: [{ actions, resources: ["@me/pages_*"] }] });
      expect((await register(d, { kind: "webpush", address: pushAddress(), topics: ["@ntfyrefuse/pages_x"] })).status, actions.join()).toBe(403);
    }

    const ep = (await (await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfyrefuse/pages_x"] })).json()) as Created;
    expect((await dbaFetch(device, `/v1/endpoints/${ep.id}`, { method: "PATCH", body: JSON.stringify({ name: "x" }) })).status).toBe(403);
    expect((await dbaFetch(device, `/v1/endpoints/${ep.id}/verify`, { method: "POST", body: JSON.stringify({ code: "1" }) })).status).toBe(403);
    expect((await dbaFetch(device, "/v1/subscriptions")).status).toBe(403);
    expect((await dbaFetch(device, `/v1/subscriptions/${ep.subscriptions[0]!.id}`, { method: "PATCH", body: JSON.stringify({ paused: true }) })).status).toBe(403);
    expect((await dbaFetch(device, "/v1/tokens")).status).toBe(403);
    // An admin's endpoint is out of reach.
    const adminEp = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webpush", address: pushAddress() }) })).json()) as { id: string };
    expect((await dbaFetch(device, `/v1/endpoints/${adminEp.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await dbaFetch(device, "/v1/subscriptions", { method: "POST", body: JSON.stringify({ topic: "@ntfyrefuse/pages_x", endpoint_id: adminEp.id }) })).status).toBe(404);
    // Another device's endpoint too.
    const other = await dbaDevice(dbaAccount, { grants: NOTIFY() });
    expect((await dbaFetch(other, `/v1/endpoints/${ep.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await dbaFetch(other, `/v1/subscriptions/${ep.subscriptions[0]!.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("keep admin for every other principal", async () => {
    const a = await bootstrap("ntfyadmin", 1);
    const t = (await (await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ scopes: ["subscribe:@ntfyadmin/*", "publish:@ntfyadmin/*"] }) })).json()) as { token: string };
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(t.token), body: JSON.stringify({ kind: "webpush", address: pushAddress(), topics: ["@ntfyadmin/x"] }) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(t.token), body: JSON.stringify({ topic: "@ntfyadmin/x", endpoint_id: "ep_x" }) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(t.token) })).status).toBe(403);
  });

  it("(admin) delete an endpoint that still has subscriptions", async () => {
    const a = await bootstrap("ntfyadmindel", 1);
    await SELF.fetch(`${BASE}/@ntfyadmindel/x`, { method: "POST", body: "init", headers: auth(a.token) });
    const ep = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webpush", address: pushAddress() }) })).json()) as { id: string };
    expect((await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@ntfyadmindel/x", endpoint_id: ep.id }) })).status).toBe(201);
    expect((await SELF.fetch(`${BASE}/v1/endpoints/${ep.id}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect(await adminEndpoints(a.token)).toHaveLength(0);
  });

  it("let the device add and remove subscriptions and delete its endpoint", async () => {
    const { a, device } = await setup("ntfyown");
    const ep = (await (await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfyown/pages_a"] })).json()) as Created;
    const dry = await dbaFetch(device, "/v1/subscriptions", { method: "POST", body: JSON.stringify({ topic: "@ntfyown/pages_b", endpoint_id: ep.id }), headers: { "x-dry-run": "1" } });
    expect(((await dry.json()) as { dry_run: boolean }).dry_run).toBe(true);
    const sub = await dbaFetch(device, "/v1/subscriptions", { method: "POST", body: JSON.stringify({ topic: "@ntfyown/pages_b", endpoint_id: ep.id }) });
    expect(sub.status).toBe(201);
    expect((await dbaFetch(device, "/v1/subscriptions", { method: "POST", body: JSON.stringify({ topic: "@ntfyown/nope", endpoint_id: ep.id }) })).status).toBe(403);
    const { id } = (await sub.json()) as { id: string };
    expect((await dbaFetch(device, `/v1/subscriptions/${id}`, { method: "DELETE" })).status).toBe(200);
    expect((await dbaFetch(device, `/v1/endpoints/${ep.id}`, { method: "DELETE" })).status).toBe(200);
    expect(await adminEndpoints(a.token)).toHaveLength(0);
    const subs = await E.DB.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE endpoint_id = ?").bind(ep.id).first<{ n: number }>();
    expect(subs?.n).toBe(0);
  });

  it("limit how many endpoints one device owns", async () => {
    const { device } = await setup("ntfymany");
    for (let i = 0; i < 5; i++) expect((await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfymany/pages_x"] })).status).toBe(201);
    expect((await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfymany/pages_x"] })).status).toBe(409);
  });
});

describe("subetha:notify endpoints are deleted", () => {
  const vapid = generateVapidKeys();
  const pushEnv = async () => ({ ...E, VAPID_PUBLIC_KEY: (await vapid).publicKey, VAPID_PRIVATE_KEY: (await vapid).privateKey, VAPID_SUBJECT: "mailto:ops@example.com" }) as Env;

  it("when the push service answers 410 (not just unverified)", async () => {
    const { a, device } = await setup("ntfygone");
    const ep = (await (await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfygone/pages_x"] })).json()) as Created;
    stubPush(201);
    expect(await processJob(await job(a.account_id, "@ntfygone/pages_x", ep.id), await pushEnv())).toBe("delivered");
    stubPush(410);
    expect(await processJob(await job(a.account_id, "@ntfygone/pages_x", ep.id), await pushEnv())).toBe("failed");
    expect(await adminEndpoints(a.token)).toHaveLength(0);
  });

  it("when the DBA credential is revoked, at the next delivery, without pushing", async () => {
    const { a, device } = await setup("ntfyrevoke");
    const ep = (await (await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfyrevoke/pages_x"] })).json()) as Created;
    await device.revoke();
    const calls = stubPush(201);
    expect(await processJob(await job(a.account_id, "@ntfyrevoke/pages_x", ep.id), await pushEnv())).toBe("failed");
    expect(calls).toHaveLength(0);
    expect(await adminEndpoints(a.token)).toHaveLength(0);
    const row = await E.DB.prepare("SELECT revoked_at FROM devices WHERE id = ?").bind(`dba:${device.deviceId}`).first<{ revoked_at: number | null }>();
    expect(row?.revoked_at).not.toBeNull();
  });

  it("when the DBA credential is revoked, by the daily sweep", async () => {
    const { a, device, dbaAccount } = await setup("ntfysweep");
    const keep = await dbaDevice(dbaAccount, { grants: NOTIFY() });
    await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfysweep/pages_x"] });
    const kept = (await (await register(keep, { kind: "webpush", address: pushAddress(), topics: ["@ntfysweep/pages_x"] })).json()) as Created;
    await device.revoke();
    expect(await sweepDeviceEndpoints(E)).toBeGreaterThanOrEqual(1);
    expect((await adminEndpoints(a.token)).map((e) => e.id)).toEqual([kept.id]);
  });

  it("when the device is revoked here, and when the account unlinks devicebasedauth.org", async () => {
    const { a, device, dbaAccount } = await setup("ntfyunlink");
    const other = await dbaDevice(dbaAccount, { grants: NOTIFY() });
    await register(device, { kind: "webpush", address: pushAddress(), topics: ["@ntfyunlink/pages_x"] });
    await register(other, { kind: "webpush", address: pushAddress(), topics: ["@ntfyunlink/pages_x"] });
    const adminEp = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webpush", address: pushAddress() }) })).json()) as { id: string };
    expect((await SELF.fetch(`${BASE}/v1/devices/dba:${device.deviceId}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect(await adminEndpoints(a.token)).toHaveLength(2);
    expect((await SELF.fetch(`${BASE}/v1/dba/link`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect((await adminEndpoints(a.token)).map((e) => e.id)).toEqual([adminEp.id]);
  });
});
