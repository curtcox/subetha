// One account on every kind of device (^md-add-devices), and losing one of them (^md-lost-device).
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SubEtha } from "@subetha/sdk";
import { generateDeviceKey } from "@subetha/sdk/protocol";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { meterRent } from "../src/cron.ts";
import type { Env } from "../src/types.ts";
import { signLeakedKeys } from "../src/vendor/devicebasedauth/leaked-keys.js";
import { DBA_ISSUER, dbaConnector, dbaDevice, dbaFetch, dbaSigner, linkDba, sendDbaEvent, signIn, type DbaDevice } from "./dba.ts";
import { addSignin, auth, balance, BASE, bootstrap, publish } from "./helpers.ts";

const E = env as unknown as Env;
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

type Row = { id: string; name: string; revoked_at: number | null };
const get = async <T>(token: string, path: string) => (await (await SELF.fetch(`${BASE}${path}`, { headers: auth(token) })).json()) as T;
const devices = async (token: string) => (await get<{ devices: Row[] }>(token, "/v1/devices")).devices;
const tokens = async (token: string) => (await get<{ tokens: Row[] }>(token, "/v1/tokens")).tokens;
const active = (rows: Row[]) => rows.filter((r) => !r.revoked_at).map((r) => r.name);
const remove = (token: string, path: string) => SELF.fetch(`${BASE}${path}`, { method: "DELETE", headers: auth(token) });
const works = async (r: Response | Promise<Response>) => (await r).status;
const post = (device: DbaDevice, topic: string, body = "hi") => dbaFetch(device, `/${topic}`, { method: "POST", body });

/** A console sign-in; the account must be linked to `acct`. */
async function session(acct: string, userAgent: string, sid?: string): Promise<{ id: string; token: string }> {
  const { token } = (await (await signIn(acct, { userAgent, sid })).json()) as { token: string };
  return { id: token.split("_")[1]!, token };
}
/** A signing key that `device` attaches, as `subetha login` and the console's Enroll do. */
async function signingKey(device: DbaDevice, name: string) {
  const { enrollmentProof } = await import("@subetha/sdk");
  const key = await generateDeviceKey();
  expect((await dbaFetch(device, "/v1/devices/dba", { method: "POST", body: JSON.stringify({ ...(await enrollmentProof(key)), name }) })).status).toBe(201);
  const client = new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, deviceKey: key, signRequests: true });
  return { key, client };
}
const mcp = (token: string, name: string, args: Record<string, unknown>) => SELF.fetch(`${BASE}/mcp`, {
  method: "POST", headers: auth(token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
});
/** An open stream on a topic: what it closed with, or null while it is open. */
async function stream(topic: string, request: (path: string, init: RequestInit) => Promise<Response>) {
  const r = await request(`/${topic}/ws`, { headers: { upgrade: "websocket" } });
  expect(r.status).toBe(101);
  let closed: { code: number; reason: string } | null = null;
  r.webSocket!.addEventListener("close", (ev) => { closed = { code: ev.code, reason: ev.reason }; });
  r.webSocket!.accept();
  return { closed: () => closed, end: () => r.webSocket!.close() };
}
const withToken = (token: string) => (path: string, init: RequestInit) => SELF.fetch(`${BASE}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), ...auth(token) } });
const withDevice = (device: DbaDevice) => (path: string, init: RequestInit) => dbaFetch(device, path, init);
/** What devicebasedauth.org tells the relay when a device's credential is revoked there. */
async function revokedAtDba(device: DbaDevice) {
  await device.revoke();
  const row = await E.DB.prepare("SELECT dba_status_uri AS uri FROM devices WHERE id = ?").bind(`dba:${device.deviceId}`).first<{ uri: string }>();
  const credentials = [{ cid: device.credentialId, status: { uri: row!.uri, idx: 0 }, exp: Math.floor(Date.now() / 1000) + 3600 }];
  expect((await sendDbaEvent("credentials.revoked", { credentials })).status).toBe(204);
}

/** An account with topics, linked to a DBA account, with a phone and a laptop signed in and a command line. */
async function household(handle: string) {
  const a = await bootstrap(handle, 5), acct = await linkDba(a.account_id);
  const door = `@${handle}/door`;
  expect(await works(publish(door, "before", auth(a.token)))).toBe(200);
  const phone = await session(acct, IPHONE, `sid_${handle}_phone`), laptop = await session(acct, WINDOWS, `sid_${handle}_laptop`);
  const cli = await dbaDevice(acct, { name: "Work laptop" });
  expect(await works(post(cli, door))).toBe(200);
  return { a, acct, door, phone, laptop, cli };
}

describe("adding every kind of device to one account", () => {
  it("gives each its own name, grants and spending, and the same @me/", async () => {
    const { a, acct, door, phone, laptop, cli } = await household("everydev");
    const { client: key } = await signingKey(cli, "Work laptop key");
    const sensor = await dbaDevice(acct, { name: "Garage sensor", grants: [{ actions: ["subetha:publish"], resources: [door], limits: { spend_usd_per_month: 0 } }] });
    const claude = await dbaConnector(acct, { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@everydev/*"] }] });

    // "@me" is the same handle whoever asks.
    for (const token of [phone.token, laptop.token]) expect(await (await publish("@me/door", "hi", auth(token))).json()).toMatchObject({ topic: door });
    expect(await (await post(cli, "@me/door")).json()).toMatchObject({ topic: door });
    expect(await key.publish("@me/door", "hi", { sign: false })).toMatchObject({ topic: door }); // a signed message names it in full
    expect(await (await mcp(claude.token, "publish", { topic: "@me/door", message: "hi" })).text()).toContain(door);

    // Each keeps its own grants: a device can't manage the account, and the sensor has one topic and no budget.
    expect(await works(dbaFetch(cli, "/v1/devices"))).toBe(403);
    expect(await works(post(sensor, "@everydev/other"))).toBe(403);
    expect(await (await post(sensor, door)).json()).toMatchObject({ error: "spend_cap_exceeded", cap: "token_total" });
    expect(await works(post(cli, door))).toBe(200);

    // Each can be told apart. A connected MCP client is listed at devicebasedauth.org, not here.
    expect(active(await devices(a.token)).sort()).toEqual(["Garage sensor", "Work laptop", "Work laptop key"]);
    expect(active(await tokens(a.token))).toEqual(expect.arrayContaining(["Console sign-in: Safari on iPhone", "Console sign-in: Chrome on Windows"]));
  });

  it("changes nothing for the devices that are there", async () => {
    const { a, acct, door, phone, laptop, cli } = await household("adddev");
    const open = [await stream(door, withToken(phone.token)), await stream(door, withDevice(cli))];
    const listed = async () => ({ devices: (await devices(a.token)).map(({ id, name, revoked_at }) => ({ id, name, revoked_at })), tokens: await tokens(a.token) });
    const before = await listed();

    await session(acct, WINDOWS);
    await signingKey(await dbaDevice(acct, { name: "New phone" }), "New phone key");
    await dbaConnector(acct);

    const after = await listed();
    expect(after.devices).toEqual(expect.arrayContaining(before.devices));
    expect(after.tokens).toEqual(expect.arrayContaining(before.tokens));
    for (const s of [phone, laptop]) expect(await works(publish(door, "still here", auth(s.token)))).toBe(200);
    expect(await works(post(cli, door))).toBe(200);
    for (const s of open) { expect(s.closed()).toBeNull(); s.end(); }
  });

  it("rents each device once, however it signs, and no sign-in", async () => {
    const { a, cli } = await household("rentdev");
    await signingKey(cli, "Work laptop key");
    const before = await balance(a.token);
    await meterRent(E, Date.now());
    expect(before - (await balance(a.token))).toBe(Math.ceil(rentNanos(prices as unknown as PriceTable, "device_day", 1, "standard") / 1000));
  });
});

describe("losing a device", () => {
  it("revoked here: it, its signing key, its streams and its push stop, and the rest carry on", async () => {
    const { a, acct, door, phone, cli } = await household("lostdev");
    const { client: key, key: { deviceId } } = await signingKey(cli, "Work laptop key");
    await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, created_at, verified_at, owner_device) VALUES ('ep_lost', ?, 'webpush', '{}', ?, ?, ?)")
      .bind(a.account_id, Date.now(), Date.now(), `dba:${cli.deviceId}`).run();
    const lost = await stream(door, withDevice(cli)), kept = await stream(door, withToken(phone.token));

    expect(await works(remove(phone.token, `/v1/devices/${encodeURIComponent(`dba:${cli.deviceId}`)}`))).toBe(200);
    await expect.poll(lost.closed).toEqual({ code: 4403, reason: "device revoked" });
    expect(await works(post(cli, door))).toBe(401);
    await expect(key.publish(door, "stolen")).rejects.toMatchObject({ code: "unauthorized" });
    expect((await devices(a.token)).find((d) => d.id === deviceId)!.revoked_at).not.toBeNull();
    expect(await E.DB.prepare("SELECT 1 FROM endpoints WHERE id = 'ep_lost'").first()).toBeNull();

    // Nothing changed for the phone, and a new laptop takes the old one's place.
    expect(kept.closed()).toBeNull();
    kept.end();
    expect(await works(publish(door, "still here", auth(phone.token)))).toBe(200);
    const replacement = await dbaDevice(acct, { name: "New laptop" });
    expect(await works(post(replacement, door))).toBe(200);
    expect(active(await devices(a.token))).toEqual(["New laptop"]);
  });

  it("paused here: its signing key pauses with it, and both come back", async () => {
    const { a, door, cli } = await household("pausedev");
    const { client: key } = await signingKey(cli, "Work laptop key");
    const pause = (paused: boolean) => works(SELF.fetch(`${BASE}/v1/devices/${encodeURIComponent(`dba:${cli.deviceId}`)}`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ paused }) }));
    expect(await pause(true)).toBe(200);
    expect(await works(post(cli, door))).toBe(403);
    await expect(key.publish(door, "paused")).rejects.toMatchObject({ code: "topic_paused" });
    expect(await pause(false)).toBe(200);
    expect(await works(post(cli, door))).toBe(200);
    expect(await key.publish(door, "back")).toMatchObject({ message: "back" });
  });

  it("revoked at devicebasedauth.org: the same, as soon as it says so", async () => {
    const { a, door, phone, cli } = await household("lostdba");
    const { client: key } = await signingKey(cli, "Work laptop key");
    const lost = await stream(door, withDevice(cli)), kept = await stream(door, withToken(phone.token));
    await revokedAtDba(cli);
    await expect.poll(lost.closed).toEqual({ code: 4403, reason: "device revoked" });
    expect(await works(post(cli, door))).toBe(401);
    await expect(key.publish(door, "stolen")).rejects.toMatchObject({ code: "unauthorized" });
    expect(active(await devices(a.token))).toEqual([]);
    expect(kept.closed()).toBeNull();
    kept.end();
  });
});

/** The phone's session has ended; the laptop's and the account's own token still publish. */
async function onlyThePhoneIsOut({ a, door, phone, laptop }: Awaited<ReturnType<typeof household>>) {
  expect(await works(publish(door, "gone", auth(phone.token)))).toBe(401);
  for (const token of [laptop.token, a.token]) expect(await works(publish(door, "still here", auth(token)))).toBe(200);
}

describe("a console session ends", () => {
  it("when it signs out, and no other credential does", async () => {
    const { a, door, phone, laptop, cli } = await household("signoutdev");
    const signOut = async (token: string) => (await SELF.fetch(`${BASE}/v1/dba/signin/end`, { method: "POST", headers: auth(token) })).json();
    const open = await stream(door, withToken(phone.token));
    expect(await signOut(phone.token)).toEqual({ ended: true });
    await expect.poll(open.closed).toEqual({ code: 4403, reason: "signed out" });
    expect(await works(publish(door, "gone", auth(phone.token)))).toBe(401);
    expect(await works(publish(door, "still here", auth(laptop.token)))).toBe(200);
    // An API token pasted into the console is still wanted where it came from.
    expect(await signOut(a.token)).toEqual({ ended: false });
    expect(await works(publish(door, "still here", auth(a.token)))).toBe(200);
    expect(await (await dbaFetch(cli, "/v1/dba/signin/end", { method: "POST" })).json()).toEqual({ ended: false });
    expect(await works(SELF.fetch(`${BASE}/v1/dba/signin/end`, { method: "POST" }))).toBe(401);
  });

  it("when it is revoked by its name from another device", async () => {
    const home = await household("pickdev"), { phone, laptop } = home;
    const lost = (await tokens(laptop.token)).find((t) => t.name === "Console sign-in: Safari on iPhone")!;
    expect(lost.id).toBe(phone.id);
    expect(await works(remove(laptop.token, `/v1/tokens/${lost.id}`))).toBe(200);
    await onlyThePhoneIsOut(home);
  });

  it("when the device it signed in with is revoked at devicebasedauth.org", async () => {
    const h = await household("sidrevoked");
    const again = await session(h.acct, IPHONE, "sid_sidrevoked_phone"), noDevice = await session(h.acct, WINDOWS);
    const lost = await stream(h.door, withToken(h.phone.token)), kept = await stream(h.door, withToken(h.laptop.token));
    const event = () => sendDbaEvent("sessions.revoked", { sessions: [{ sid: "sid_sidrevoked_phone", sub: h.acct, revoked_at: 1 }, { sid: "sid_never_here", sub: h.acct, revoked_at: 1 }] });
    expect((await event()).status).toBe(204);
    await expect.poll(lost.closed).toEqual({ code: 4403, reason: "device revoked at devicebasedauth.org" });
    await onlyThePhoneIsOut(h);
    expect(await works(publish(h.door, "gone", auth(again.token)))).toBe(401);
    expect(await works(publish(h.door, "no sid", auth(noDevice.token)))).toBe(200);
    expect(kept.closed()).toBeNull();
    kept.end();
    // Told again, it ends nothing more.
    expect((await event()).status).toBe(204);
    const log = await E.DB.prepare("SELECT detail FROM audit_log WHERE account_id = ? AND action = 'account.signout'").bind(h.a.account_id).all<{ detail: string }>();
    expect(log.results.map((r) => JSON.parse(r.detail).token).sort()).toEqual([h.phone.id, again.id].sort());
  });

  it("before it begins, when the device is revoked while the person is choosing an account", async () => {
    const { ticket } = (await (await signIn("acct_sidchoice", { sid: "sid_choosing" })).json()) as { ticket: string };
    expect((await sendDbaEvent("sessions.revoked", { sessions: [{ sid: "sid_choosing", sub: "acct_sidchoice", revoked_at: 1 }] })).status).toBe(204);
    expect((await SELF.fetch(`${BASE}/v1/dba/signin/create`, { method: "POST", body: JSON.stringify({ ticket }) })).status).toBe(400);
  });

  it("when the account unlinks the devicebasedauth.org account that opened it, but for the one that asks", async () => {
    const home = await household("unlinkdev"), { a, door, phone, laptop } = home;
    await addSignin(a.account_id, "user_unlinkdev"); // the last way in can't be unlinked
    const open = await stream(door, withToken(phone.token));
    expect(await works(remove(laptop.token, "/v1/dba/link"))).toBe(200);
    await expect.poll(open.closed).toEqual({ code: 4403, reason: "devicebasedauth.org account unlinked" });
    await onlyThePhoneIsOut(home);
  });
});

it("a token found leaked on GitHub has its open streams closed", async () => {
  const { a, door } = await household("leakstream");
  const open = await stream(door, withToken(a.token));
  const body = await signLeakedKeys({ iss: DBA_ISSUER, aud: "subetha.us", jti: "leak_stream", iat: Math.floor(Date.now() / 1000), keys: [{ token: a.token, type: "subetha_token", url: "https://github.com/o/r/blob/main/.env", source: "content" }] }, await dbaSigner());
  expect(await works(SELF.fetch(`${BASE}/v1/dba/leaked-keys`, { method: "POST", body }))).toBe(200);
  await expect.poll(open.closed).toEqual({ code: 4403, reason: "token revoked" });
});
