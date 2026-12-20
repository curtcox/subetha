// Device messages that authorize their own publish (spec §8.3, device-message.ts).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { credentialDeviceKeyId } from "../src/vendor/devicebasedauth/device-key.js";
import { createMessage } from "../src/vendor/devicebasedauth/message.js";
import { decodeJws } from "../src/vendor/devicebasedauth/jose.js";
import { dbaDevice, dbaFetch, linkDba, type DbaDevice } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const PUBLISH = [{ actions: ["subetha:publish", "portal:login:request"] }];
const post = (topic: string, body: string, headers: Record<string, string> = {}, query = "") => SELF.fetch(`${BASE}/${topic}${query}`, { method: "POST", body, headers });
const refusal = async (r: Response) => { const b = (await r.json()) as Record<string, unknown>; return [r.status, b.dba_code ?? b.code ?? b.error]; };
/** What `dba message sign --via` prints. */
async function pair(device: DbaDevice, via?: string, options: { now?: number; signer?: DbaDevice } = {}) {
  const keys = (options.signer ?? device).keys;
  const message = await createMessage({ privateKey: keys.privateKey, publicJwk: keys.publicJwk, credential: device.credential, act: "portal:login:request", to: "portal.example", ...(via ? { via } : {}), body: { browser: "Firefox" }, ...(options.now ? { now: options.now } : {}) });
  return JSON.stringify({ message, credential: device.credential });
}
const balance = async (token: string) => ((await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(token) })).json()) as { balance_usd_micros: number }).balance_usd_micros;

describe("a device message that names its topic", () => {
  it("publishes itself once, unchanged, and says which device sent it", async () => {
    const a = await bootstrap("msgalice", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: PUBLISH });
    const body = await pair(device, "subetha.us/@msgalice/portal");
    // A dry run quotes it and leaves its one use.
    expect((await (await post("@msgalice/portal", body, {}, "?dry_run=1")).json())).toMatchObject({ dry_run: true });
    const sent = await post("@msgalice/portal", body);
    expect(sent.status).toBe(200);
    const from = { account: a.account_id, kind: "bot", device: credentialDeviceKeyId(decodeJws(device.credential).payload as never) };
    expect(await sent.json()).toMatchObject({ message: body, from });
    const polled = JSON.parse((await (await SELF.fetch(`${BASE}/@msgalice/portal/json?poll=1`, { headers: auth(a.token) })).text()).trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(polled).toMatchObject({ message: body, from });
    const before = await balance(a.token);
    expect(await refusal(await post("@msgalice/portal", body))).toEqual([409, "replayed_message"]);
    expect(await refusal(await post("@msgalice/portal", body, { "idempotency-key": "again" }))).toEqual([409, "replayed_message"]);
    expect(await balance(a.token)).toBe(before);
  });

  it("goes nowhere else, and takes nothing from its carrier", async () => {
    const a = await bootstrap("msgbound", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: PUBLISH });
    const body = await pair(device, "subetha.us/@msgbound/portal");
    expect(await refusal(await post("@msgbound/other", body))).toEqual([403, "wrong_via"]);
    const extras: Record<string, string>[] = [{ "x-priority": "5" }, { "x-title": "Pay me" }, { "x-route-mode": "all" }, { "x-filename": "a.txt", "x-message": body }];
    for (const headers of extras) expect((await post("@msgbound/portal", body, headers)).status).toBe(400);
    // None of those used it up.
    expect((await post("@msgbound/portal", body)).status).toBe(200);
  });

  it("authorizes nothing without via, or with one for another carrier", async () => {
    const a = await bootstrap("msgplain", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: PUBLISH });
    for (const via of [undefined, "relay.example/@msgplain/portal"]) expect((await post("@msgplain/portal", await pair(device, via))).status).toBeGreaterThanOrEqual(400);
    // Anyone may still carry it on their own account; `from` then claims nothing.
    const carried = await post("@msgplain/portal", await pair(device), auth(a.token));
    expect(carried.status).toBe(200);
    expect(await carried.json()).not.toHaveProperty("from");
    // A carrier's own credential pays, even for a message that could pay its own way.
    const both = await pair(device, "subetha.us/@msgplain/portal");
    expect(await (await post("@msgplain/portal", both, auth(a.token))).json()).not.toHaveProperty("from");
    expect((await post("@msgplain/portal", both)).status).toBe(200);
  });

  it("is refused when forged, expired, revoked, unlinked, not granted or for another site", async () => {
    const a = await bootstrap("msgbad", 1);
    const dba = await linkDba(a.account_id); const via = "subetha.us/@msgbad/portal"; const topic = "@msgbad/portal";
    const device = await dbaDevice(dba, { grants: PUBLISH }); const stranger = await dbaDevice(dba, { grants: PUBLISH });
    expect(await refusal(await post(topic, await pair(device, via, { signer: stranger })))).toEqual([401, "key_mismatch"]);
    expect(await refusal(await post(topic, await pair(device, via, { now: Math.floor(Date.now() / 1000) - 3600 })))).toEqual([401, "stale_message"]);
    const swapped = JSON.parse(await pair(device, via)) as { message: string }; swapped.message = `${swapped.message.slice(0, -8)}AAAAAAAA`;
    expect(await refusal(await post(topic, JSON.stringify({ ...swapped, credential: device.credential })))).toEqual([401, "invalid_signature"]);
    expect((await post(topic, await pair(await dbaDevice(dba, { grants: [{ actions: ["portal:login:request"] }] }), via))).status).toBe(403);
    expect((await post(topic, await pair(await dbaDevice(dba, { grants: [{ actions: ["subetha:publish"], resources: ["@msgbad/door"] }] }), via))).status).toBe(403);
    expect(await refusal(await post(topic, await pair(await dbaDevice(dba, { grants: PUBLISH, aud: ["portal.example"] }), via)))).toEqual([401, "wrong_audience"]);
    expect((await post(topic, await pair(await dbaDevice("acct_nobodymsg", { grants: PUBLISH }), via))).status).toBe(403);
    expect((await post(topic, await pair(await dbaDevice(dba, { grants: PUBLISH, service: true }), via))).status).toBe(401);
    await device.revoke();
    expect(await refusal(await post(topic, await pair(device, via)))).toEqual([401, "revoked"]);
  });

  it("is refused while its device is paused here", async () => {
    const a = await bootstrap("msgpause", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: PUBLISH });
    expect((await dbaFetch(device, "/@msgpause/portal", { method: "POST", body: "hi" })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/v1/devices/dba:${device.deviceId}`, { method: "PATCH", headers: { ...auth(a.token), "content-type": "application/json" }, body: JSON.stringify({ paused: true }) })).ok).toBe(true);
    expect((await post("@msgpause/portal", await pair(device, "subetha.us/@msgpause/portal"))).status).toBeGreaterThanOrEqual(400);
  });
});
