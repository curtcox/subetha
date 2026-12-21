// Terminal and DBA device-credential account linking (^dba-link-terminal):
// - Flow 1: POST /v1/dba/link/start { mode: "terminal" } -> /auth/dba/callback (standalone HTML,
//   no console) -> polling POST /v1/dba/link/finish { state } (202 pending -> 200 linked)
// - Flow 2a: POST /v1/dba/link with DBA device holding subetha:account:link (gated online) creates
//   and links a new SubEtha account without opening the console
// - Flow 2b: POST /v1/dba/link/start { mode: "device" } mints a one-time link_code redeemed by a
//   DBA device at POST /v1/dba/link { link_code } with online gate approval
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import { devFund, payerOf } from "../src/tally.ts";
import type { Env } from "../src/types.ts";
import { signJws } from "../src/vendor/devicebasedauth/jose.js";
import { DBA_ISSUER, dbaDevice, dbaSigner, linkDba, type DbaDevice } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
const discovery = {
  issuer: DBA_ISSUER,
  authorization_endpoint: `${DBA_ISSUER}/oauth/authorize`,
  token_endpoint: `${DBA_ISSUER}/oauth/token`,
  jwks_uri: `${DBA_ISSUER}/.well-known/jwks.json`,
};

afterEach(() => vi.unstubAllGlobals());

async function req(path: string, init: RequestInit = {}, extraEnv: Partial<Env> = {}): Promise<Response> {
  return app.request(`${BASE}${path}`, init, { ...E, ...extraEnv } as Env);
}

async function deviceReq(device: DbaDevice, path: string, init: RequestInit = {}, extraEnv: Partial<Env> = {}): Promise<Response> {
  const url = `${BASE}${path}`;
  const headers = { ...(init.headers as Record<string, string> | undefined), ...(await device.headers(init.method ?? "GET", url)) };
  return app.request(url, { ...init, headers }, { ...E, ...extraEnv } as Env);
}

async function idToken(nonce: string, acct: string) {
  const now = Math.floor(Date.now() / 1000);
  return signJws({ typ: "JWT", kid: "dba-test" }, { iss: DBA_ISSUER, sub: acct, acct, aud: "subetha.us", nonce, iat: now, exp: now + 300 }, (await dbaSigner()).key);
}

interface AuthorizeCall {
  body: { audience: string; action: string; resource?: string; request?: { method?: string; url?: string; body_sha256?: string } };
}

function stubDbaAuthorize(handler: (call: AuthorizeCall) => Response | Promise<Response>) {
  const calls: AuthorizeCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${DBA_ISSUER}/api/v1/authorize`) {
      const call: AuthorizeCall = { body: JSON.parse(String(init.body ?? "{}")) as AuthorizeCall["body"] };
      calls.push(call);
      return await handler(call);
    }
    return realFetch(input, init);
  });
  return calls;
}

describe("terminal and device DBA account linking (^dba-link-terminal)", () => {
  it("Flow 1: links an existing account via terminal OIDC polling without opening the console", async () => {
    const a = await bootstrap("termlink1", 1);
    const other = await bootstrap("termlink2", 1);
    await E.CACHE.put(`dba-fixture:${DBA_ISSUER}/.well-known/openid-configuration`, JSON.stringify(discovery));

    const startRes = await req("/v1/dba/link/start", {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ mode: "terminal" }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { url: string; state: string; mode: string; expires_in: number };
    expect(started.mode).toBe("terminal");
    expect(started.state).toBeTruthy();
    expect(new URL(started.url).searchParams.get("state")).toBe(started.state);

    // Before the owner approves at DBA, polling returns 202 pending.
    const pendingRes = await req("/v1/dba/link/finish", {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ state: started.state }),
    });
    expect(pendingRes.status).toBe(202);
    expect(await pendingRes.json()).toMatchObject({ linked: false, pending: true, retry_after: 2 });

    // Another account cannot poll or hijack this state.
    const hijack = await req("/v1/dba/link/finish", {
      method: "POST",
      headers: auth(other.token, { "content-type": "application/json" }),
      body: JSON.stringify({ state: started.state }),
    });
    expect(hijack.status).toBe(400);

    // DBA redirects back to /auth/dba/callback: terminal mode returns standalone HTML (not a console redirect).
    const cb = await req(`/auth/dba/callback?code=term_code_1&state=${encodeURIComponent(started.state)}`, { redirect: "manual" });
    expect(cb.status).toBe(200);
    expect(cb.headers.get("content-type")).toContain("text/html");
    expect(await cb.text()).toContain("Return to your terminal");

    // Seed the OIDC token response matching the stored nonce, then poll again to finish.
    const saved = await E.DB.prepare("SELECT nonce FROM dba_link_states WHERE state = ?").bind(started.state).first<{ nonce: string }>();
    await E.CACHE.put(`dba-fixture:${DBA_ISSUER}/oauth/token`, JSON.stringify({ id_token: await idToken(saved!.nonce, "acct_term_oidc_1") }));

    const finished = await req("/v1/dba/link/finish", {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ state: started.state }),
    });
    expect(finished.status).toBe(200);
    expect(await finished.json()).toEqual({ linked: true, dba_account: "acct_term_oidc_1" });

    // State is single-use: another poll is rejected.
    const replay = await req("/v1/dba/link/finish", {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ state: started.state }),
    });
    expect(replay.status).toBe(400);

    // Cancelled callback returns cancellation HTML and causes poll to fail with 401.
    const s2 = (await (await req("/v1/dba/link/start", {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ mode: "terminal" }),
    })).json()) as { state: string };
    const cancelCb = await req(`/auth/dba/callback?error=access_denied&state=${encodeURIComponent(s2.state)}`);
    expect(cancelCb.status).toBe(200);
    expect(await cancelCb.text()).toContain("cancelled");
    const cancelFinish = await req("/v1/dba/link/finish", {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ state: s2.state }),
    });
    expect(cancelFinish.status).toBe(401);
  });

  it("Flow 2a: creates and links a new account from a DBA device with online gate approval", async () => {
    const dev = await dbaDevice("acct_devnew_1", {
      grants: [
        { actions: ["subetha:account:link"], require: { step_up: true } },
        { actions: ["subetha:subscribe"], resources: ["@me/*"] },
      ],
    });
    const noLinkDev = await dbaDevice("acct_devnew_2", { grants: [{ actions: ["subetha:subscribe"] }] });
    const body = JSON.stringify({ handle: "devnew1" });

    // Refuses missing grant, agent browsers, dry-run, and missing DBA_API_KEY.
    expect((await deviceReq(noLinkDev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" })).status).toBe(403);
    expect((await deviceReq(dev, "/v1/dba/link", { method: "POST", body, headers: { "signature-agent": '"https://chatgpt.com"' } }, { DBA_API_KEY: "dba_k" })).status).toBe(403);
    expect((await deviceReq(dev, "/v1/dba/link?dry_run=1", { method: "POST", body }, { DBA_API_KEY: "dba_k" })).status).toBe(403);
    expect((await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: undefined })).status).toBe(403);

    // Gate pending on first try -> 403 gate_pending; retry after approval -> 201 created & linked.
    let attempt = 0;
    const calls = stubDbaAuthorize(() => {
      attempt++;
      if (attempt === 1) return Response.json({ allow: false, code: "gate_pending", gate_request: { id: "gr_link_1" } });
      return Response.json({ allow: true, code: "ok" });
    });

    const p1 = await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(p1.status).toBe(403);
    expect(await p1.json()).toMatchObject({ code: "gate_pending", gate_request: { id: "gr_link_1" } });

    const created = await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(created.status).toBe(201);
    const json = (await created.json()) as { linked: boolean; created: boolean; account_id: string; handle: string; dba_account: string };
    expect(json).toMatchObject({ linked: true, created: true, handle: "devnew1", dba_account: "acct_devnew_1" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({
      audience: "subetha.us",
      action: "subetha:account:link",
      resource: "@devnew1",
      request: { method: "POST", url: `${BASE}/v1/dba/link`, body_sha256: await sha256Base64url(body) },
    });

    // Newly linked device is past account_not_linked (402 on $0 balance), and once funded gets 200.
    expect((await deviceReq(dev, "/v1/whoami")).status).toBe(402);
    const payer = await payerOf(E, json.account_id);
    expect(payer).toBeTruthy();
    await devFund(E, payer!, 100_000, `fund-${json.account_id}`);
    const who = await deviceReq(dev, "/v1/whoami");
    expect(who.status).toBe(200);
    expect(await who.json()).toMatchObject({ handle: "devnew1" });

    // Idempotent retry returns 200 created: false without another online call; different handle gets 409.
    const retry = await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ linked: true, created: false, account_id: json.account_id, handle: "devnew1" });
    expect(calls).toHaveLength(2);

    const diffHandle = await deviceReq(dev, "/v1/dba/link", { method: "POST", body: JSON.stringify({ handle: "othername" }) }, { DBA_API_KEY: "dba_k" });
    expect(diffHandle.status).toBe(409);

    // Another DBA account trying to claim the taken handle fails 409 BEFORE calling DBA online.
    const otherDev = await dbaDevice("acct_devnew_3", { grants: [{ actions: ["subetha:account:link"], require: { step_up: true } }] });
    const taken = await deviceReq(otherDev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(taken.status).toBe(409);
    expect(calls).toHaveLength(2);
  });

  it("Flow 2b: links an existing account via one-time link_code and DBA device gate approval", async () => {
    const existing = await bootstrap("devlinkexist", 1);
    const otherAcct = await bootstrap("devlinkother", 1);
    await linkDba(otherAcct.account_id, "acct_already_linked");

    // Admin mints a single-use device link code.
    const startRes = await req("/v1/dba/link/start", {
      method: "POST",
      headers: auth(existing.token, { "content-type": "application/json" }),
      body: JSON.stringify({ mode: "device" }),
    });
    expect(startRes.status).toBe(200);
    const { link_code, mode } = (await startRes.json()) as { link_code: string; mode: string };
    expect(mode).toBe("device");
    expect(link_code).toMatch(/^lnk_/);

    // Cannot combine link_code and handle.
    const dev = await dbaDevice("acct_devlink_1", { grants: [{ actions: ["subetha:account:link"], require: { step_up: true } }] });
    expect((await deviceReq(dev, "/v1/dba/link", { method: "POST", body: JSON.stringify({ link_code, handle: "nope" }) }, { DBA_API_KEY: "dba_k" })).status).toBe(400);

    // A DBA account already linked to a different SubEtha account is refused 409 before online call.
    let attempt = 0;
    const calls = stubDbaAuthorize(() => {
      attempt++;
      if (attempt === 1) return Response.json({ allow: false, code: "gate_pending", gate_request: { id: "gr_code_1" } });
      return Response.json({ allow: true, code: "ok" });
    });
    const takenDev = await dbaDevice("acct_already_linked", { grants: [{ actions: ["subetha:account:link"], require: { step_up: true } }] });
    const body = JSON.stringify({ link_code });
    expect((await deviceReq(takenDev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" })).status).toBe(409);
    expect(calls).toHaveLength(0);

    // Gate pending keeps link_code intact; retry after approval consumes it and links the existing account.
    const p1 = await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(p1.status).toBe(403);
    expect(await p1.json()).toMatchObject({ code: "gate_pending", gate_request: { id: "gr_code_1" } });

    const done = await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ linked: true, created: false, account_id: existing.account_id, handle: "devlinkexist", dba_account: "acct_devlink_1" });
    expect(calls[0]!.body).toMatchObject({
      audience: "subetha.us",
      action: "subetha:account:link",
      resource: "@devlinkexist",
      request: { method: "POST", url: `${BASE}/v1/dba/link`, body_sha256: await sha256Base64url(body) },
    });

    // Consumed link_code cannot be reused.
    const reuse = await deviceReq(dev, "/v1/dba/link", { method: "POST", body }, { DBA_API_KEY: "dba_k" });
    expect(reuse.status).toBe(400);
  });
});
