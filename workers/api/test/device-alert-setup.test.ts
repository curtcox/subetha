// Topic-scoped alert setup for devicebasedauth.org devices (^device-alert-setup):
// - subetha:topics:setup sets alert-routing policy fields (min_priority, dead_letter, dead_letter_on, quiet_hours)
// - subetha:routing:read lists only endpoints and subscriptions bound to granted topics
// - subetha:routing:write manages endpoints and subscriptions for granted topics, gating new
//   destinations behind an online DBA decision (POST /api/v1/authorize with request.body_sha256)
//   billed as dba_decision.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, dbaDevice, linkDba, type DbaDevice } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const PRICES = prices as unknown as PriceTable;
const DBA_DECISION_MICROS = actionPriceMicros(PRICES, "dba_decision", "standard");
const realFetch = globalThis.fetch;

afterEach(() => vi.unstubAllGlobals());

async function req(path: string, init: RequestInit = {}, extraEnv: Partial<Env> = {}): Promise<Response> {
  return app.request(`${BASE}${path}`, init, { ...E, ...extraEnv } as Env);
}

async function deviceReq(device: DbaDevice, path: string, init: RequestInit = {}, extraEnv: Partial<Env> = {}): Promise<Response> {
  const url = `${BASE}${path}`;
  const headers = { ...(init.headers as Record<string, string> | undefined), ...(await device.headers(init.method ?? "GET", url)) };
  return app.request(url, { ...init, headers }, { ...E, ...extraEnv } as Env);
}

interface AuthorizeCall {
  auth: string | null;
  body: {
    audience: string;
    action: string;
    resource?: string;
    credential: string;
    proof?: string;
    request?: { method?: string; url?: string; body_sha256?: string };
  };
}

function stubDbaAuthorize(handler: (call: AuthorizeCall) => Response | Promise<Response>) {
  const calls: AuthorizeCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${DBA_ISSUER}/api/v1/authorize`) {
      const headers = new Headers(init.headers);
      const body = JSON.parse(String(init.body ?? "{}")) as AuthorizeCall["body"];
      const call: AuthorizeCall = { auth: headers.get("authorization"), body };
      calls.push(call);
      return await handler(call);
    }
    return realFetch(input, init);
  });
  return calls;
}

async function balanceOf(token: string): Promise<number> {
  const r = await req("/v1/account", { headers: auth(token) });
  return ((await r.json()) as { balance_usd_micros: number }).balance_usd_micros;
}

describe("DBA device alert setup (^device-alert-setup)", () => {
  it("lets subetha:topics:setup set alert policy fields while keeping dead_letter and admin fields scoped", async () => {
    const a = await bootstrap("alertpol", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@alertpol/ops", dlq = "@alertpol/ops_dlq", billing = "@alertpol/billing";
    // Admin creates billing and ops with an admin-only field so we verify preservation.
    expect((await req(`/v1/topics/${encodeURIComponent(billing)}`, { method: "PUT", headers: auth(a.token), body: JSON.stringify({ policy: {} }) })).status).toBe(201);
    expect((await req(`/v1/topics/${encodeURIComponent(ops)}`, {
      method: "PUT", headers: auth(a.token), body: JSON.stringify({ policy: { deny_transports: ["voice"] } }),
    })).status).toBe(201);

    const device = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:topics:setup"], resources: ["@me/ops*"] }],
    });
    // Create the dead-letter topic inside the grant first.
    expect((await deviceReq(device, `/v1/topics/${encodeURIComponent(dlq)}`, { method: "PUT", body: JSON.stringify({ policy: { retention_s: 3600 } }) })).status).toBe(201);

    // Update ops with alert-routing policy fields; admin's deny_transports stays intact.
    const up = await deviceReq(device, `/v1/topics/${encodeURIComponent(ops)}`, {
      method: "PUT",
      body: JSON.stringify({
        policy: {
          min_priority: { sms: 4, voice: 5 },
          dead_letter: dlq,
          dead_letter_on: ["failed", "unacknowledged"],
          quiet_hours: { start: "22:00", end: "07:00", tz: "America/Chicago" },
        },
      }),
    });
    expect(up.status).toBe(200);
    const meta = (await up.json()) as { policy: Record<string, unknown> };
    expect(meta.policy).toMatchObject({
      deny_transports: ["voice"],
      min_priority: { sms: 4, voice: 5 },
      dead_letter: dlq,
      dead_letter_on: ["failed", "unacknowledged"],
      quiet_hours: { start: "22:00", end: "07:00", tz: "America/Chicago" },
    });

    // Dead-letter pointing outside the device's grant is refused.
    const badDlq = await deviceReq(device, `/v1/topics/${encodeURIComponent(ops)}`, {
      method: "PUT", body: JSON.stringify({ policy: { dead_letter: billing } }),
    });
    expect(badDlq.status).toBe(403);
    expect(await badDlq.json()).toMatchObject({ required_scope: "subetha:topics:setup" });

    // Admin-only policy fields remain refused.
    const badAdmin = await deviceReq(device, `/v1/topics/${encodeURIComponent(ops)}`, {
      method: "PUT", body: JSON.stringify({ policy: { public_publish: true } }),
    });
    expect(badAdmin.status).toBe(403);
  });

  it("gates endpoint and subscription creation behind online DBA decisions with body_sha256 and dba_decision billing", async () => {
    const a = await bootstrap("alertonl", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@alertonl/ops", other = "@alertonl/other";
    for (const t of [ops, other]) {
      expect((await req(`/v1/topics/${encodeURIComponent(t)}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);
    }
    const device = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:routing:read", "subetha:routing:write"], resources: ["@me/ops"] }],
    });
    const payload = JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/ops", name: "Ops hook", topics: [ops] });

    // Fails closed without DBA_API_KEY (0 µ$ charged).
    const startBal = await balanceOf(a.token);
    const noKey = await deviceReq(device, "/v1/endpoints", { method: "POST", body: payload });
    expect(noKey.status).toBe(403);
    expect(await noKey.json()).toMatchObject({ code: "online_required" });
    expect(await balanceOf(a.token)).toBe(startBal);

    // Fails closed on dry_run (0 µ$ charged).
    const dry = await deviceReq(device, "/v1/endpoints", { method: "POST", headers: { "x-dry-run": "1" }, body: payload }, { DBA_API_KEY: "dba_k_test" });
    expect(dry.status).toBe(403);
    expect(await dry.json()).toMatchObject({ code: "online_decision_required" });
    expect(await balanceOf(a.token)).toBe(startBal);

    // Refuses topic outside grant before calling DBA (0 µ$ charged).
    const callsOutside = stubDbaAuthorize(() => Response.json({ allow: true }));
    const outRes = await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/x", topics: [other] }),
    }, { DBA_API_KEY: "dba_k_test" });
    expect(outRes.status).toBe(403);
    expect(callsOutside).toHaveLength(0);

    // Refuses missing or >1 topics before calling DBA.
    expect((await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/x" }),
    }, { DBA_API_KEY: "dba_k_test" })).status).toBe(400);
    expect((await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/x", topics: [ops, other] }),
    }, { DBA_API_KEY: "dba_k_test" })).status).toBe(400);

    // DBA 503 releases the reservation (0 µ$ charged).
    stubDbaAuthorize(() => Response.json({ error: "busy", code: "unavailable" }, { status: 503 }));
    const down = await deviceReq(device, "/v1/endpoints", { method: "POST", body: payload }, { DBA_API_KEY: "dba_k_test" });
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ code: "dba_unavailable" });
    expect(await balanceOf(a.token)).toBe(startBal);

    // Gate pending returns 403 gate_pending + gate_request and charges dba_decision; retry succeeds.
    let step = 0;
    const calls = stubDbaAuthorize(() => {
      step++;
      if (step === 1) return Response.json({ allow: false, code: "gate_pending", gate_request: { id: "gr_123", status: "pending" } });
      return Response.json({ allow: true, code: "ok" });
    });
    const pending = await deviceReq(device, "/v1/endpoints", { method: "POST", body: payload }, { DBA_API_KEY: "dba_k_test" });
    expect(pending.status).toBe(403);
    expect(await pending.json()).toMatchObject({ code: "gate_pending", gate_request: { id: "gr_123", status: "pending" }, cost_microdollars: DBA_DECISION_MICROS });
    expect(await balanceOf(a.token)).toBe(startBal - DBA_DECISION_MICROS);

    const created = await deviceReq(device, "/v1/endpoints", { method: "POST", body: payload }, { DBA_API_KEY: "dba_k_test" });
    expect(created.status).toBe(201);
    expect(created.headers.get("x-cost-micros")).toBe(String(DBA_DECISION_MICROS));
    expect(await balanceOf(a.token)).toBe(startBal - 2 * DBA_DECISION_MICROS);

    // Verify exact DBA authorize request shape: ApiKey, @me/ resource preservation, body_sha256.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.auth).toBe("ApiKey dba_k_test");
    expect(calls[0]!.body).toMatchObject({
      audience: "subetha.us",
      action: "subetha:routing:write",
      resource: "@me/ops",
      request: { method: "POST", url: `${BASE}/v1/endpoints`, body_sha256: await sha256Base64url(payload) },
    });
    const ep = (await created.json()) as { id: string; secret: string; subscriptions: { id: string; topic: string }[] };
    expect(ep.secret).toMatch(/^whsec_/);
    expect(ep.subscriptions).toEqual([expect.objectContaining({ topic: ops })]);

    // GET /v1/whoami works for a routing-only device.
    const who = await deviceReq(device, "/v1/whoami");
    expect(who.status).toBe(200);
    expect(await who.json()).toEqual({ handle: "alertonl", credential: { kind: "dba", scopes: ["subetha:routing:read", "subetha:routing:write"], expires_at: expect.any(Number) } });
  });

  it("isolates routing:read, endpoint mutations, verify, and subscriptions to the grant's topics", async () => {
    const a = await bootstrap("alertiso", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@alertiso/ops", billing = "@alertiso/billing";
    for (const t of [ops, billing]) {
      expect((await req(`/v1/topics/${encodeURIComponent(t)}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);
    }

    // Admin creates 3 endpoints: one on ops, one shared (ops + billing), one on billing only, and one unbound.
    const epOps = (await (await req("/v1/endpoints", { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/1", topics: [ops] }) })).json()) as { id: string; subscriptions: { id: string }[] };
    const epShared = (await (await req("/v1/endpoints", { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/2", topics: [ops, billing] }) })).json()) as { id: string; subscriptions: { id: string; topic: string }[] };
    const epBilling = (await (await req("/v1/endpoints", { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/3", topics: [billing] }) })).json()) as { id: string; subscriptions: { id: string }[] };
    const epUnbound = (await (await req("/v1/endpoints", { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/4" }) })).json()) as { id: string };

    const device = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:routing:read", "subetha:routing:write"], resources: [ops] }],
    });

    // routing:read shows epOps and epShared (with ONLY the ops subscription), never epBilling or epUnbound.
    const listedEps = (await (await deviceReq(device, "/v1/endpoints")).json()) as { endpoints: { id: string; subscriptions: { topic: string }[] }[] };
    expect(listedEps.endpoints.map((e) => e.id).sort()).toEqual([epOps.id, epShared.id].sort());
    expect(listedEps.endpoints.find((e) => e.id === epShared.id)!.subscriptions.map((s) => s.topic)).toEqual([ops]);

    const listedSubs = (await (await deviceReq(device, "/v1/subscriptions")).json()) as { subscriptions: { topic: string }[] };
    expect(listedSubs.subscriptions.every((s) => s.topic === ops)).toBe(true);
    expect(listedSubs.subscriptions).toHaveLength(2);

    // Offline PATCH on epOps succeeds (0 µ$); PATCH/DELETE on epShared, epBilling, epUnbound are refused.
    const rename = await deviceReq(device, `/v1/endpoints/${epOps.id}`, { method: "PATCH", body: JSON.stringify({ name: "Renamed" }) });
    expect(rename.status).toBe(200);
    expect(rename.headers.get("x-cost-micros")).toBeNull();
    expect(await rename.json()).toMatchObject({ id: epOps.id, name: "Renamed" });
    expect((await deviceReq(device, `/v1/endpoints/${epShared.id}`, { method: "PATCH", body: JSON.stringify({ name: "Nope" }) })).status).toBe(403);
    expect((await deviceReq(device, `/v1/endpoints/${epShared.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await deviceReq(device, `/v1/endpoints/${epBilling.id}`, { method: "DELETE" })).status).toBe(403);
    expect((await deviceReq(device, `/v1/endpoints/${epUnbound.id}`, { method: "DELETE" })).status).toBe(403);

    // Subscribing an invisible endpoint (epBilling or epUnbound) returns 404 without calling DBA.
    const calls = stubDbaAuthorize(() => Response.json({ allow: true }));
    expect((await deviceReq(device, "/v1/subscriptions", { method: "POST", body: JSON.stringify({ topic: ops, endpoint_id: epBilling.id }) }, { DBA_API_KEY: "dba_k_test" })).status).toBe(404);
    expect((await deviceReq(device, "/v1/subscriptions", { method: "POST", body: JSON.stringify({ topic: ops, endpoint_id: epUnbound.id }) }, { DBA_API_KEY: "dba_k_test" })).status).toBe(404);
    expect(calls).toHaveLength(0);

    // Creating a second subscription on epOps (with escalation/filter) triggers online DBA decision.
    const subBody = JSON.stringify({ topic: ops, endpoint_id: epOps.id, after_s: 300, min_priority: 4, filter: { tags: ["pager"] } });
    const createdSub = await deviceReq(device, "/v1/subscriptions", { method: "POST", body: subBody }, { DBA_API_KEY: "dba_k_test" });
    expect(createdSub.status).toBe(201);
    expect(createdSub.headers.get("x-cost-micros")).toBe(String(DBA_DECISION_MICROS));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.request?.body_sha256).toBe(await sha256Base64url(subBody));
    const subId = ((await createdSub.json()) as { id: string }).id;

    // Editing and deleting the ops subscription runs offline (0 µ$).
    const patchedSub = await deviceReq(device, `/v1/subscriptions/${subId}`, { method: "PATCH", body: JSON.stringify({ paused: true, after_s: 600 }) });
    expect(patchedSub.status).toBe(200);
    expect(patchedSub.headers.get("x-cost-micros")).toBeNull();
    expect(await patchedSub.json()).toMatchObject({ id: subId, paused: true, after_s: 600 });
    expect((await deviceReq(device, `/v1/subscriptions/${subId}`, { method: "DELETE" })).status).toBe(200);

    // Editing/deleting a billing subscription is refused.
    const billingSubId = epBilling.subscriptions[0]!.id;
    expect((await deviceReq(device, `/v1/subscriptions/${billingSubId}`, { method: "PATCH", body: JSON.stringify({ paused: true }) })).status).toBe(403);
    expect((await deviceReq(device, `/v1/subscriptions/${billingSubId}`, { method: "DELETE" })).status).toBe(403);

    // Deleting epOps (used only by ops) succeeds offline.
    expect((await deviceReq(device, `/v1/endpoints/${epOps.id}`, { method: "DELETE" })).status).toBe(200);

    // Admin-only routes remain refused.
    expect((await deviceReq(device, "/v1/account")).status).toBe(403);
    expect((await deviceReq(device, "/v1/tokens")).status).toBe(403);
    expect((await deviceReq(device, "/v1/audit")).status).toBe(403);
    expect((await deviceReq(device, `/v1/topics/${encodeURIComponent(ops)}`, { method: "DELETE" })).status).toBe(403);
  });

  it("verifies an email endpoint created by a device and gates inbound_topic and gated grants online", async () => {
    const a = await bootstrap("alertver", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@alertver/ops";
    expect((await req(`/v1/topics/${encodeURIComponent(ops)}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);

    // Capture outgoing verification code via SES fetch stub alongside DBA authorize.
    let sentCode = "";
    const calls: AuthorizeCall[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${DBA_ISSUER}/api/v1/authorize`) {
        const headers = new Headers(init.headers);
        calls.push({ auth: headers.get("authorization"), body: JSON.parse(String(init.body ?? "{}")) as AuthorizeCall["body"] });
        return Response.json({ allow: true });
      }
      if (url.includes(".amazonaws.com/v2/email/outbound-emails")) {
        const m = /\b(\d{6})\b/.exec(String(init.body ?? ""));
        if (m) sentCode = m[1]!;
        return Response.json({ MessageId: "ses_1" });
      }
      return realFetch(input, init);
    });

    const device = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:routing:write"], resources: [ops] }],
    });
    const emailRes = await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "email", address: "ops@example.com", topics: [ops] }),
    }, { DBA_API_KEY: "dba_k_test", EMAIL: undefined, SES_ACCESS_KEY_ID: "ak", SES_SECRET_ACCESS_KEY: "sk", EMAIL_FROM: "SubEtha <notify@subetha.us>" });
    expect(emailRes.status).toBe(201);
    expect(sentCode).toMatch(/^\d{6}$/);
    const emailEp = (await emailRes.json()) as { id: string; verified: boolean };
    expect(emailEp.verified).toBe(false);

    // Device verifies the endpoint with the 6-digit code (offline for ungated grant).
    const ver = await deviceReq(device, `/v1/endpoints/${emailEp.id}/verify`, { method: "POST", body: JSON.stringify({ code: sentCode }) });
    expect(ver.status).toBe(200);
    expect(await ver.json()).toMatchObject({ id: emailEp.id, verified: true });
    expect(calls).toHaveLength(1);

    // Telegram endpoint: setting inbound_topic triggers an online DBA decision.
    const tgRes = await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "telegram", address: "123456789", topics: [ops] }),
    }, { DBA_API_KEY: "dba_k_test" });
    expect(tgRes.status).toBe(201);
    const tgEp = (await tgRes.json()) as { id: string };
    const inboundBody = JSON.stringify({ inbound_topic: ops });
    const patched = await deviceReq(device, `/v1/endpoints/${tgEp.id}`, { method: "PATCH", body: inboundBody }, { DBA_API_KEY: "dba_k_test" });
    expect(patched.status).toBe(200);
    expect(patched.headers.get("x-cost-micros")).toBe(String(DBA_DECISION_MICROS));
    expect(calls.at(-1)!.body.request?.body_sha256).toBe(await sha256Base64url(inboundBody));

    // A device whose routing:write grant requires online approval (step_up) still works for PATCH/DELETE via online decision.
    const gated = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:routing:write"], resources: [ops], require: { step_up: true } }],
    });
    const gatedPatch = await deviceReq(gated, `/v1/endpoints/${tgEp.id}`, { method: "PATCH", body: JSON.stringify({ name: "Gated rename" }) }, { DBA_API_KEY: "dba_k_test" });
    expect(gatedPatch.status).toBe(200);
    expect(gatedPatch.headers.get("x-cost-micros")).toBe(String(DBA_DECISION_MICROS));
  });

  it("enforces routing:write on both source and target for topic-forwarding endpoints", async () => {
    const a = await bootstrap("alertfwd", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@alertfwd/ops", escal = "@alertfwd/escal", secret = "@alertfwd/secret";
    for (const t of [ops, escal, secret]) {
      expect((await req(`/v1/topics/${encodeURIComponent(t)}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);
    }
    const device = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:routing:write"], resources: [ops, escal] }],
    });
    const calls = stubDbaAuthorize(() => Response.json({ allow: true }));
    // Target outside grant is refused before calling DBA.
    const bad = await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "topic", address: secret, topics: [ops] }),
    }, { DBA_API_KEY: "dba_k_test" });
    expect(bad.status).toBe(403);
    expect(calls).toHaveLength(0);

    // Target inside grant succeeds.
    const ok = await deviceReq(device, "/v1/endpoints", {
      method: "POST", body: JSON.stringify({ kind: "topic", address: escal, topics: [ops] }),
    }, { DBA_API_KEY: "dba_k_test" });
    expect(ok.status).toBe(201);
    expect(calls).toHaveLength(1);
  });
});
