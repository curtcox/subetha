// Signing in to an app through the console (app-sessions.ts): the one-time code, what the session may do,
// and what ends it.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Base64url } from "../src/dba-online.ts";
import { sweepDeviceEndpoints } from "../src/notify.ts";
import { dbaDevice, dbaFetch, linkDba, sendDbaEvent, signIn } from "./dba.ts";
import { addSignin, auth, BASE, bootstrap, call, clerkJwt, postClerkHook, publish } from "./helpers.ts";
import { chatIt } from "./with-chat.ts";

const E = env as unknown as { DB: D1Database };
afterEach(() => vi.unstubAllGlobals());

const VERIFIER = "v".repeat(43);
const challenge = () => sha256Base64url(VERIFIER);
const appId = async () => (await call(null, "GET", "/v1/config")).body.apps[0].id as string;
const codeFor = async (token: string, more: Record<string, unknown> = {}) => call(token, "POST", "/v1/app-sessions/code", { app: await appId(), challenge: await challenge(), ...more });
const exchange = (code: unknown, verifier: unknown = VERIFIER) => call(null, "POST", "/v1/app-sessions", { code, verifier });
/** Signs in to the app with a console credential. */
async function session(token: string): Promise<{ token: string; id: string; expires_at: number; scopes: string[] }> {
  const c = await codeFor(token);
  expect(c.status, c.text).toBe(200);
  const s = await exchange(c.body.code);
  expect(s.status, s.text).toBe(201);
  return s.body as never;
}
const works = async (token: string) => (await call(token, "GET", "/v1/app-sessions")).status === 200;
const consoleSignIn = async (dba: string, sid?: string) => ((await (await signIn(dba, sid ? { sid } : {})).json()) as { token: string }).token;
const consoleWorks = async (token: string) => (await call(token, "GET", "/v1/account")).status === 200;
const signOut = (token: string) => call(token, "POST", "/v1/dba/signin/end");
const scoped = async (token: string, scopes: string[], more: Record<string, unknown> = {}) => (await call(token, "POST", "/v1/tokens", { scopes, ...more })).body.token as string;

let n = 0;
const pushAddress = () => JSON.stringify({ endpoint: `https://push.example.net/app/${++n}`, keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" } });

describe("the one-time code", () => {
  it("goes to the app's configured address, and becomes a session listed with the app's name", async () => {
    const a = await bootstrap("appcode");
    const [app] = (await call(null, "GET", "/v1/config")).body.apps;
    const c = await codeFor(a.token);
    expect(c.body).toMatchObject({ url: app.url });
    expect(new URL(app.url).origin).toBe(new URL((env as unknown as { BASE_URL: string }).BASE_URL).origin);
    expect(c.headers.get("cache-control")).toBe("no-store");
    // Only the code's hash is kept.
    expect((await E.DB.prepare("SELECT code_hash FROM app_session_codes WHERE token_id = ?").bind(c.body.session).first<{ code_hash: string }>())!.code_hash).not.toBe(c.body.code);
    const s = await exchange(c.body.code);
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ id: c.body.session, app: app.id, account: { id: a.account_id, handle: "appcode", former_handle: null, other_handles: [] } });
    expect(s.body.expires_at).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(s.body.expires_at).toBeLessThanOrEqual(Date.now() + 30 * 86_400_000);
    const seen = await call(s.body.token, "GET", "/v1/app-sessions");
    expect(seen.body).toMatchObject({ id: s.body.id, account: { id: a.account_id } });
    expect(seen.body.token).toBeUndefined();
    const listed = (await call(a.token, "GET", "/v1/tokens")).body.tokens.find((t: { id: string }) => t.id === s.body.id);
    expect(listed).toMatchObject({ app: app.id, scopes: s.body.scopes });
    expect(listed.name.startsWith(app.name)).toBe(true);
  });

  it("works once, for a minute, and only with the app's verifier", async () => {
    const a = await bootstrap("apponce");
    const { code } = (await codeFor(a.token)).body;
    expect((await Promise.all([exchange(code), exchange(code), exchange(code)])).map((r) => r.status).sort()).toEqual([201, 400, 400]);
    const late = (await codeFor(a.token)).body;
    await E.DB.prepare("UPDATE app_session_codes SET expires_at = ? WHERE token_id = ?").bind(Date.now() - 1, late.session).run();
    expect((await exchange(late.code)).status).toBe(400);
    const stolen = (await codeFor(a.token)).body.code;
    expect((await exchange(stolen, "w".repeat(43))).status).toBe(400);
    expect((await exchange(stolen)).status).toBe(400); // the wrong guess used it up
    for (const bad of ["made-up", undefined, 7]) expect((await exchange(bad)).status).toBe(400);
  });

  it("is only for the person at the console, and for an app in the configuration", async () => {
    const a = await bootstrap("appwho");
    expect((await codeFor(a.token, { app: "elsewhere" })).status).toBe(400);
    expect((await codeFor(a.token, { app: "https://evil.example" })).status).toBe(400);
    expect((await codeFor(a.token, { challenge: VERIFIER.slice(1) })).status).toBe(400);
    expect((await call(null, "POST", "/v1/app-sessions/code", {})).status).toBe(401);
    expect((await codeFor((await session(a.token)).token)).status).toBe(403);
    expect((await codeFor(await scoped(a.token, ["topics", "publish", "subscribe"]))).status).toBe(403);
    const device = await dbaDevice(await linkDba(a.account_id));
    expect((await dbaFetch(device, "/v1/app-sessions/code", { method: "POST", body: "{}" })).status).toBe(403);
    await addSignin(a.account_id, "user_appwho");
    expect((await codeFor(await clerkJwt("user_appwho", { typ: "at+jwt" }))).status).toBeGreaterThanOrEqual(400);
    expect((await codeFor(await clerkJwt("user_appwho"))).status).toBe(401); // names no session, so nothing could end it
    await addSignin(a.account_id, "org_appwho");
    expect((await codeFor(await clerkJwt("user_appwho", { claims: { sid: "sess_org", org_id: "org_appwho", org_role: "org:admin" } }))).status).toBe(403);
    expect((await call(a.token, "POST", "/v1/app-sessions/code", {}, { "signature-agent": '"https://chatgpt.com"' })).status).toBe(403);
    expect((await call(a.token, "GET", "/v1/app-sessions")).status).toBe(403);
  });

  it("has no more power or life than the token it came from", async () => {
    const a = await bootstrap("appbounds");
    const soon = Date.now() + 3_600_000;
    const s = await session(await scoped(a.token, ["admin"], { daily_cap_usd: 1, total_cap_usd: 2, expires_in_s: 3600, deny_transports: ["sms"] }));
    expect(Math.abs(s.expires_at - soon)).toBeLessThan(60_000);
    const row = (await call(a.token, "GET", "/v1/tokens")).body.tokens.find((t: { id: string }) => t.id === s.id);
    expect(row).toMatchObject({ daily_cap_micros: 1_000_000, total_cap_micros: 2_000_000, deny_transports: ["sms"] });
  });
});

describe("what the session may do", () => {
  it("messages", async () => {
    const a = await bootstrap("appmsg", 1);
    const s = await session(a.token);
    expect((await publish("@appmsg/ops", "hi", auth(s.token))).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/@appmsg/ops/json?poll=1&since=all`, { headers: auth(s.token) })).status).toBe(200);
  });

  const ADMIN: [string, string, unknown?][] = [
    ["GET", "/v1/account"], ["PATCH", "/v1/account", { paused: true }], ["PUT", "/v1/account/handles/appadminx"], ["GET", "/v1/account/moves"],
    ["POST", "/v1/account/moves", {}], ["POST", "/v1/account/confirm", {}], ["POST", "/v1/account/release-money"],
    ["GET", "/v1/balance"], ["GET", "/v1/ledger"], ["GET", "/v1/usage"], ["GET", "/v1/audit"], ["GET", "/v1/export"], ["GET", "/v1/payments"], ["POST", "/v1/billing/checkout", { amount_usd: 5 }],
    ["GET", "/v1/tokens"], ["POST", "/v1/tokens", { scopes: ["publish"] }], ["POST", "/v1/tokens", { scopes: ["admin"] }], ["DELETE", "/v1/tokens/aaaaaaaaaaaaaaaa"],
    ["GET", "/v1/devices"], ["PATCH", "/v1/devices/dev_x", { name: "x" }], ["DELETE", "/v1/devices/dev_x"], ["POST", "/v1/app-sessions/code", {}],
    ["GET", "/v1/clerk/link"], ["POST", "/v1/clerk/link", {}], ["DELETE", "/v1/clerk/link/user_x"],
    ["GET", "/v1/dba/link"], ["POST", "/v1/dba/link/start", {}], ["POST", "/v1/dba/link/finish", {}], ["DELETE", "/v1/dba/link"],
    ["PUT", "/v1/keys", { keys: [] }], ["GET", "/v1/ingest-sources"], ["POST", "/v1/ingest-sources", {}], ["GET", "/v1/push/credentials"], ["POST", "/v1/push/credentials", {}],
    ["PUT", "/v1/transforms", {}], ["GET", "/v1/voice/credentials"], ["POST", "/v1/voice/credentials", {}], ["POST", "/v1/voice/sessions", {}],
    ["GET", "/v1/slack/teams"], ["GET", "/v1/slack/bindings"], ["POST", "/v1/slack/bindings", {}], ["POST", "/v1/names/appadminx/buy", {}], ["PATCH", "/v1/names/appadminx", {}],
    ["PUT", "/v1/topics/appadmin-global", { policy: {} }],
    ["POST", "/v1/endpoints", { kind: "email", address: "a@example.com" }], ["POST", "/v1/endpoints", { kind: "webhook", address: "https://example.com/x" }],
    ["PATCH", "/v1/endpoints/ep_x", { name: "x" }], ["POST", "/v1/endpoints/ep_x/verify", { code: "1" }], ["POST", "/v1/endpoints/ep_x/test", {}], ["POST", "/v1/endpoints/as-me", {}], ["POST", "/v1/endpoints/app", {}], ["PATCH", "/v1/subscriptions/sub_x", {}],
  ];
  it("but nothing else of the account: each of these is refused", async () => {
    const a = await bootstrap("appadmin", 20);
    const s = await session(a.token), allowed: string[] = [];
    for (const [method, path, body] of ADMIN) {
      const r = await call(s.token, method, path, body);
      if (r.status !== 403) allowed.push(`${method} ${path}: ${r.status} ${r.text.slice(0, 120)}`);
    }
    expect(allowed).toEqual([]);
  });
});

describe("the notify scope", () => {
  const setup = async (handle: string, scopes: string[]) => {
    const a = await bootstrap(handle, 1);
    for (const t of ["ops", "private"]) expect((await call(a.token, "PUT", `/v1/topics/@${handle}/${t}`, { policy: {} })).status).toBe(201);
    return { a, token: await scoped(a.token, scopes) };
  };

  it("lists every endpoint with its address masked, and subscriptions on its own topics only", async () => {
    const { a, token } = await setup("ntsee", ["subscribe", "notify:@ntsee/ops"]);
    const ep = (await call(a.token, "POST", "/v1/endpoints", { kind: "webhook", address: "https://example.com/a-long-path/with-a-secret/in-it-12345", topics: ["@ntsee/ops", "@ntsee/private"] })).body;
    const seen = (await call(token, "GET", "/v1/endpoints")).body.endpoints;
    expect(seen).toMatchObject([{ id: ep.id, kind: "webhook" }]);
    expect(JSON.stringify(seen)).not.toContain("12345");
    expect((await call(token, "GET", "/v1/subscriptions")).body.subscriptions.map((x: { topic: string }) => x.topic)).toEqual(["@ntsee/ops"]);
    // It may route its own topic there, and stop, but not touch another.
    const subs = (await call(a.token, "GET", "/v1/subscriptions")).body.subscriptions as { id: string; topic: string }[];
    const idOf = (topic: string) => subs.find((x) => x.topic === topic)!.id;
    expect((await call(token, "DELETE", `/v1/subscriptions/${idOf("@ntsee/private")}`)).status).toBe(403);
    expect((await call(token, "DELETE", `/v1/subscriptions/${idOf("@ntsee/ops")}`)).status).toBe(200);
    expect((await call(token, "POST", "/v1/subscriptions", { topic: "@ntsee/private", endpoint_id: ep.id })).status).toBe(403);
    const made = await call(token, "POST", "/v1/subscriptions", { topic: "@ntsee/ops", endpoint_id: ep.id, after_s: 60, min_priority: 4 });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ after_s: 60, min_priority: 4 });
    expect((await call(token, "DELETE", `/v1/endpoints/${ep.id}`)).status).toBe(403);
  });

  it("needs the subscribe scope for a topic too, and another account's topic stays refused", async () => {
    const { a, token } = await setup("ntsub", ["notify"]);
    const b = await bootstrap("ntother", 1);
    expect((await call(b.token, "PUT", "/v1/topics/@ntother/ops", { policy: {} })).status).toBe(201);
    const ep = (await call(a.token, "POST", "/v1/endpoints", { kind: "webhook", address: "https://example.com/x" })).body;
    expect((await call(token, "POST", "/v1/subscriptions", { topic: "@ntsub/ops", endpoint_id: ep.id })).status).toBe(403);
    const both = await scoped(a.token, ["notify", "subscribe"]);
    expect((await call(both, "POST", "/v1/subscriptions", { topic: "@ntsub/ops", endpoint_id: ep.id })).status).toBe(201);
    expect((await call(both, "POST", "/v1/subscriptions", { topic: "@ntother/ops", endpoint_id: ep.id })).status).toBe(403);
  });

  it("makes Web Push endpoints only, which are the token's and go with it", async () => {
    const { a, token } = await setup("ntpush", ["subscribe", "notify:@ntpush/ops"]);
    const address = pushAddress(), id = token.split("_")[1]!;
    expect((await call(token, "POST", "/v1/endpoints", { kind: "webpush", address, topics: ["@ntpush/private"] })).status).toBe(403);
    const ep = await call(token, "POST", "/v1/endpoints", { kind: "webpush", address, topics: ["@ntpush/ops"] });
    expect(ep.status).toBe(201);
    expect(ep.body).toMatchObject({ owner_device: `token:${id}`, verified: true, address: "(browser)" });
    const again = await call(token, "POST", "/v1/endpoints", { kind: "webpush", address });
    expect([again.status, again.body.id]).toEqual([200, ep.body.id]);
    for (let i = 0; i < 4; i++) expect((await call(token, "POST", "/v1/endpoints", { kind: "webpush", address: pushAddress() })).status).toBe(201);
    expect((await call(token, "POST", "/v1/endpoints", { kind: "webpush", address: pushAddress() })).status).toBe(409);
    expect((await call(token, "DELETE", `/v1/endpoints/${again.body.id}`)).status).toBe(200);
    const left = async () => ((await call(a.token, "GET", "/v1/endpoints")).body.endpoints as unknown[]).length;
    expect(await left()).toBe(4);
    // Another token doesn't own them.
    const other = await scoped(a.token, ["subscribe", "notify"]);
    const one = (await call(other, "GET", "/v1/endpoints")).body.endpoints[0].id;
    expect((await call(other, "DELETE", `/v1/endpoints/${one}`)).status).toBe(403);
    expect((await call(a.token, "DELETE", `/v1/tokens/${id}`)).status).toBe(200);
    expect(await left()).toBe(0);
  });

  it("shares the account's own endpoint for a browser, and loses one the account adds itself", async () => {
    const { a, token } = await setup("ntshare", ["subscribe", "notify"]);
    const mine = pushAddress(), theirs = pushAddress();
    const own = (await call(a.token, "POST", "/v1/endpoints", { kind: "webpush", address: mine })).body;
    expect((await call(token, "POST", "/v1/endpoints", { kind: "webpush", address: mine })).body.id).toBe(own.id);
    expect((await call(token, "DELETE", `/v1/endpoints/${own.id}`)).status).toBe(403);
    const made = (await call(token, "POST", "/v1/endpoints", { kind: "webpush", address: theirs })).body;
    expect((await call(a.token, "POST", "/v1/endpoints", { kind: "webpush", address: theirs })).body.id).toBe(made.id);
    expect((await call(token, "DELETE", `/v1/endpoints/${made.id}`)).status).toBe(403);
    await call(a.token, "DELETE", `/v1/tokens/${token.split("_")[1]}`);
    expect((await call(a.token, "GET", "/v1/endpoints")).body.endpoints).toHaveLength(2);
  });

  it("drops a token's endpoints once it has expired", async () => {
    const { a, token } = await setup("ntexpire", ["subscribe", "notify"]);
    expect((await call(token, "POST", "/v1/endpoints", { kind: "webpush", address: pushAddress() })).status).toBe(201);
    await sweepDeviceEndpoints(env as never);
    expect((await call(a.token, "GET", "/v1/endpoints")).body.endpoints).toHaveLength(1);
    await E.DB.prepare("UPDATE tokens SET expires_at = 1 WHERE id = ?").bind(token.split("_")[1]).run();
    await sweepDeviceEndpoints(env as never);
    expect((await call(a.token, "GET", "/v1/endpoints")).body.endpoints).toHaveLength(0);
  });

  chatIt("lets a chat session route its member's own inbox, in anybody's workspace, and no one else's", async () => {
    const alice = await bootstrap("ntalice", 5), bob = await bootstrap("ntbob", 5);
    expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const { code } = (await call(alice.token, "POST", "/v1/chat/ntalice/invites", {})).body;
    expect((await call(bob.token, "POST", "/v1/chat/ntalice/join", { code, handle: "bobby" })).status).toBe(201);
    const s = await session(bob.token);
    // The relay makes the inbox when a member first looks at their unread rooms, or is notified.
    for (const t of [alice.token, s.token]) expect((await call(t, "GET", "/v1/chat/ntalice/me/unreads")).status).toBe(200);
    const route = (topic: string) => call(s.token, "POST", "/v1/endpoints", { kind: "webpush", address: pushAddress(), topics: [topic] });
    expect((await route("@ntalice/m-bobby_inbox")).status).toBe(201);
    expect((await route("@ntalice/m-ntalice_inbox")).status).toBe(403);
    expect((await route("@ntalice/c_general")).status).toBe(403);
    expect((await call(bob.token, "PUT", "/v1/topics/@ntbob/diary", { policy: {} })).status).toBe(201);
    expect((await route("@ntbob/diary")).status).toBe(403);
    // Credit in an invite is money, so it stays with the console.
    expect((await call(s.token, "POST", "/v1/chat/ntalice/invites", { max_uses: 1, credit_usd: 1 })).status).toBe(403);
    expect((await call(s.token, "POST", "/v1/chat/ntalice/invites", { max_uses: 1 })).status).toBe(201);
  });
});

describe("ending it", () => {
  it("signing out of the app ends the console session it came from, and the reverse", async () => {
    const a = await bootstrap("append");
    await linkDba(a.account_id, "acct_append");
    const first = await consoleSignIn("acct_append"), other = await consoleSignIn("acct_append");
    const s = await session(first), kept = await session(other);
    expect((await signOut(s.token)).body).toEqual({ ended: true });
    expect([await works(s.token), await consoleWorks(first)]).toEqual([false, false]);
    expect([await works(kept.token), await consoleWorks(other)]).toEqual([true, true]); // another browser's
    expect((await signOut(other)).body).toEqual({ ended: true });
    expect([await works(kept.token), await consoleWorks(other)]).toEqual([false, false]);
  });

  it("leaves a pasted API token alone, but ends with it", async () => {
    const a = await bootstrap("apppasted");
    const pasted = await scoped(a.token, ["admin"]);
    const s = await session(pasted);
    expect((await signOut(pasted)).body).toEqual({ ended: false });
    expect(await works(s.token)).toBe(true);
    expect((await signOut(s.token)).body).toEqual({ ended: true });
    expect([await works(s.token), await consoleWorks(pasted)]).toEqual([false, true]);
    const second = await session(pasted), unused = (await codeFor(pasted)).body.code;
    await call(a.token, "DELETE", `/v1/tokens/${pasted.split("_")[1]}`);
    expect(await works(second.token)).toBe(false);
    expect((await exchange(unused)).status).toBe(400);
  });

  it("ends with the browser session of a Google or GitHub sign-in, however that ends", async () => {
    const a = await bootstrap("appclerk");
    await addSignin(a.account_id, "user_appclerk");
    const jwt = (sid: string) => clerkJwt("user_appclerk", { claims: { sid } });
    const [one, two, three] = [await session(await jwt("sess_one")), await session(await jwt("sess_two")), await session(await jwt("sess_three"))];
    expect((await signOut(await jwt("sess_one"))).body).toEqual({ ended: true });
    expect([await works(one.token), await works(two.token)]).toEqual([false, true]);
    expect((await postClerkHook({ type: "session.revoked", data: { id: "sess_two", user_id: "user_appclerk" } }, { id: "msg_appclerk_two" })).status).toBe(200);
    expect([await works(two.token), await works(three.token)]).toEqual([false, true]);
    expect((await call(a.token, "DELETE", "/v1/clerk/link/user_appclerk")).status).toBe(200);
    expect(await works(three.token)).toBe(false);
  });

  it("ends when devicebasedauth.org revokes the device or the account unlinks it", async () => {
    const a = await bootstrap("appdba");
    await linkDba(a.account_id, "acct_appdba");
    const phone = await session(await consoleSignIn("acct_appdba", "sid_appdba_phone")), laptop = await session(await consoleSignIn("acct_appdba", "sid_appdba_laptop"));
    expect((await sendDbaEvent("sessions.revoked", { sessions: [{ sid: "sid_appdba_phone", sub: "acct_appdba", revoked_at: 1 }] })).status).toBe(204);
    expect([await works(phone.token), await works(laptop.token)]).toEqual([false, true]);
    expect((await call(a.token, "DELETE", "/v1/dba/link")).status).toBe(200);
    expect(await works(laptop.token)).toBe(false);
  });
});
