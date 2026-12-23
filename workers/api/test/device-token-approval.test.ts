// Device-created API tokens with per-request DBA gate approval and JWE secret sealing
// (^device-token-approval):
// - subetha:tokens:write requires an online DBA decision (catalog gates: require + fail_open: false)
//   with scopes, caps, expiry, and seal_to bound via request.body_sha256
// - never admin / * / topics, always daily_cap_usd and expires_in_s, never wider than the grant
// - secret is sealed to the caller's P-256 public key (compact JWE ECDH-ES/A256GCM), never plaintext
// - listing and revoking run offline within the grant (no gate approval needed)
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import { generateSealingKey, openSealed } from "@subetha/sdk/protocol";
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
    request?: { method?: string; url?: string; body_sha256?: string };
  };
}

function stubDbaAuthorize(handler: (call: AuthorizeCall) => Response | Promise<Response>) {
  const calls: AuthorizeCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${DBA_ISSUER}/api/v1/authorize`) {
      const headers = new Headers(init.headers);
      const call: AuthorizeCall = {
        auth: headers.get("authorization"),
        body: JSON.parse(String(init.body ?? "{}")) as AuthorizeCall["body"],
      };
      calls.push(call);
      return await handler(call);
    }
    return realFetch(input, init);
  });
  return calls;
}

describe("DBA device token approval (^device-token-approval)", () => {
  it("creates a sealed token after DBA gate approval, works when unsealed, and revokes offline", async () => {
    const a = await bootstrap("tokapp", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@tokapp/ops";
    expect((await req(`/v1/topics/${encodeURIComponent(ops)}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);

    const device = await dbaDevice(dbaAccount, {
      grants: [
        { actions: ["subetha:publish", "subetha:subscribe"], resources: ["@me/ops*"], limits: { spend_usd_per_month: 2 } },
        { actions: ["subetha:tokens:write"], resources: ["@me/ops*"], limits: { spend_usd_per_month: 2 }, require: { step_up: true } },
      ],
    });
    const seal = await generateSealingKey();
    const body = JSON.stringify({
      name: "CI alerts",
      scopes: [`publish:${ops}`, `subscribe:${ops}`],
      daily_cap_usd: 0.5,
      total_cap_usd: 1.5,
      expires_in_s: 1800,
      seal_to: seal.publicJwk,
    });

    // Gate pending on first try -> 403 gate_pending; retry after approval -> 201 with sealed_token (never plaintext).
    let attempt = 0;
    const calls = stubDbaAuthorize(() => {
      attempt++;
      if (attempt === 1) return Response.json({ allow: false, code: "gate_pending", gate_request: { id: "gr_tok_1", status: "pending" } });
      return Response.json({ allow: true, code: "ok" });
    });

    const pending = await deviceReq(device, "/v1/tokens", { method: "POST", body }, { DBA_API_KEY: "dba_k_tok" });
    expect(pending.status).toBe(403);
    expect(await pending.json()).toMatchObject({ code: "gate_pending", gate_request: { id: "gr_tok_1" } });

    const created = await deviceReq(device, "/v1/tokens", { method: "POST", body }, { DBA_API_KEY: "dba_k_tok" });
    expect(created.status).toBe(201);
    expect(created.headers.get("x-cost-micros")).toBe(String(DBA_DECISION_MICROS));
    const json = (await created.json()) as { id: string; token?: string; sealed_token?: string; scopes: string[] };
    expect(json.token).toBeUndefined();
    expect(typeof json.sealed_token).toBe("string");
    expect(json.sealed_token!.split(".")).toHaveLength(5);
    expect(json.scopes).toEqual([`publish:${ops}`, `subscribe:${ops}`]);

    // Verify DBA online request bound action, @me/ resource, and exact body_sha256.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({
      audience: "subetha.us",
      action: "subetha:tokens:write",
      resource: "@me/ops",
      request: { method: "POST", url: `${BASE}/v1/tokens`, body_sha256: await sha256Base64url(body) },
    });

    // Unsealing with the wrong key fails; unsealing with the matching private key recovers the working se_ token.
    const wrongKey = await generateSealingKey();
    await expect(openSealed(wrongKey.privateJwk, json.sealed_token!)).rejects.toThrow();
    const secret = await openSealed(seal.privateJwk, json.sealed_token!);
    expect(secret).toMatch(/^se_[a-z2-7]{16}_[a-z2-7]{32}$/);

    // The unsealed token actually publishes to ops and is refused on other topics.
    const pub = await req(`/${ops}`, { method: "POST", headers: auth(secret), body: "hello from sealed token" });
    expect(pub.status).toBe(200);
    const otherPub = await req("/@tokapp/other", { method: "POST", headers: auth(secret), body: "nope" });
    expect(otherPub.status).toBe(403);

    // Listing tokens offline shows the ops token and hides admin and out-of-grant tokens.
    const outTok = (await (await req("/v1/tokens", {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ name: "Billing", scopes: ["publish:@tokapp/billing"] }),
    })).json()) as { id: string };
    const listed = (await (await deviceReq(device, "/v1/tokens")).json()) as { tokens: { id: string; token?: string }[] };
    expect(listed.tokens.map((t) => t.id)).toEqual([json.id]);
    expect(listed.tokens[0]!.token).toBeUndefined();

    // Revoking needs NO DBA online call (still only 2 calls total) and immediately stops the token.
    const revoked = await deviceReq(device, `/v1/tokens/${json.id}`, { method: "DELETE" });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ revoked: true });
    expect(calls).toHaveLength(2);
    expect((await req(`/${ops}`, { method: "POST", headers: auth(secret), body: "after revoke" })).status).toBe(401);

    // Cannot revoke an out-of-grant token or an admin token.
    expect((await deviceReq(device, `/v1/tokens/${outTok.id}`, { method: "DELETE" })).status).toBe(403);
    const adminTokens = (await (await req("/v1/tokens", { headers: auth(a.token) })).json()) as { tokens: { id: string; scopes: string[] }[] };
    const adminTok = adminTokens.tokens.find((t) => t.scopes.includes("admin") || t.scopes.includes("*"))!;
    expect((await deviceReq(device, `/v1/tokens/${adminTok.id}`, { method: "DELETE" })).status).toBe(403);
  });

  it("enforces never admin, mandatory daily cap and expiry, grant narrowing, and valid seal_to before calling DBA", async () => {
    const a = await bootstrap("toknarrow", 5);
    const dbaAccount = await linkDba(a.account_id);
    const seal = await generateSealingKey();
    const device = await dbaDevice(dbaAccount, {
      grants: [
        { actions: ["subetha:publish"], resources: ["@me/ops_*"], limits: { spend_usd_per_month: 1 } },
        { actions: ["subetha:tokens:write"], resources: ["@me/ops_*"], limits: { spend_usd_per_month: 1 }, require: { step_up: true } },
      ],
    });
    const calls = stubDbaAuthorize(() => Response.json({ allow: true }));
    const post = (body: Record<string, unknown>) =>
      deviceReq(device, "/v1/tokens", { method: "POST", body: JSON.stringify(body) }, { DBA_API_KEY: "dba_k_tok" });

    // Missing or private seal_to rejected (400).
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, expires_in_s: 600 })).status).toBe(400);
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, expires_in_s: 600, seal_to: seal.privateJwk })).status).toBe(400);

    // Missing daily_cap_usd or expires_in_s rejected (400).
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], expires_in_s: 600, seal_to: seal.publicJwk })).status).toBe(400);
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, seal_to: seal.publicJwk })).status).toBe(400);

    // Admin, *, and topics scopes always refused (403).
    for (const bad of ["admin", "*", "topics"]) {
      expect((await post({ scopes: [bad], daily_cap_usd: 0.2, expires_in_s: 600, seal_to: seal.publicJwk })).status, bad).toBe(403);
    }

    // Action not held by device (subscribe) refused (403).
    expect((await post({ scopes: ["subscribe:@toknarrow/ops_a"], daily_cap_usd: 0.2, expires_in_s: 600, seal_to: seal.publicJwk })).status).toBe(403);

    // Wider resource patterns refused (403).
    for (const wide of ["publish", "publish:@toknarrow/*", "publish:@toknarrow/other"]) {
      expect((await post({ scopes: [wide], daily_cap_usd: 0.2, expires_in_s: 600, seal_to: seal.publicJwk })).status, wide).toBe(403);
    }

    // Multiple distinct resources in one token creation rejected (400).
    expect((await post({ scopes: ["publish:@toknarrow/ops_a", "publish:@toknarrow/ops_b"], daily_cap_usd: 0.2, expires_in_s: 600, seal_to: seal.publicJwk })).status).toBe(400);

    // Cap above credential's monthly budget or expiry past credential's exp refused (403).
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 2, expires_in_s: 600, seal_to: seal.publicJwk })).status).toBe(403);
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, total_cap_usd: 2, expires_in_s: 600, seal_to: seal.publicJwk })).status).toBe(403);
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, expires_in_s: 999_999, seal_to: seal.publicJwk })).status).toBe(403);

    // Device transport restrictions are inherited.
    // First make one request so the device row exists, then restrict transports via admin PATCH.
    expect((await deviceReq(device, "/v1/whoami")).status).toBe(200);
    expect((await req(`/v1/devices/dba:${device.deviceId}`, {
      method: "PATCH", headers: auth(a.token), body: JSON.stringify({ allow_transports: ["webhook"], deny_transports: ["sms"] }),
    })).status).toBe(200);
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, expires_in_s: 600, seal_to: seal.publicJwk })).status).toBe(403);
    expect((await post({ scopes: ["publish:@toknarrow/ops_a"], daily_cap_usd: 0.2, expires_in_s: 600, transports: ["webhook"], seal_to: seal.publicJwk })).status).toBe(403);

    // None of the rejected requests ever called DBA online.
    expect(calls).toHaveLength(0);

    // Matching pattern + inherited transports succeeds!
    const ok = await post({
      scopes: ["publish:@toknarrow/ops_*"],
      daily_cap_usd: 0.2,
      expires_in_s: 600,
      transports: ["webhook"],
      deny_transports: ["sms"],
      seal_to: seal.publicJwk,
    });
    expect(ok.status).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.resource).toBe("@me/ops_*");
  });

  it("publishes subetha:tokens:write with gates required in /.well-known/dba-audience.json", async () => {
    const r = await app.request("https://subetha.us/.well-known/dba-audience.json", {}, { ...E, ENVIRONMENT: "production", BASE_URL: "https://subetha.us" } as Env);
    expect(r.status).toBe(200);
    const data = (await r.json()) as { audience: { catalog: { action: string; gates?: { require: boolean; fail_open: boolean } }[] } };
    const entry = data.audience.catalog.find((c) => c.action === "subetha:tokens:write");
    expect(entry).toMatchObject({ action: "subetha:tokens:write", gates: { require: true, fail_open: false } });
  });

  it("says when devicebasedauth.org refuses the relay's own key, and charges nothing", async () => {
    const a = await bootstrap("relaykey", 5);
    const device = await dbaDevice(await linkDba(a.account_id), {
      grants: [{ actions: ["subetha:publish"], resources: ["@me/ops"] }, { actions: ["subetha:tokens:write"], resources: ["@me/ops"], require: { gates: [{ any: ["owner"] }] } }],
    });
    const seal = await generateSealingKey();
    const body = JSON.stringify({ scopes: ["publish:@relaykey/ops"], daily_cap_usd: 0.5, expires_in_s: 1800, seal_to: seal.publicJwk });
    const create = () => deviceReq(device, "/v1/tokens", { method: "POST", body }, { DBA_API_KEY: "dba_k_other" });

    stubDbaAuthorize(() => Response.json({ error: "You can only ask for decisions for audiences you own", code: "forbidden" }, { status: 403 }));
    const refused = await create();
    expect(await refused.json()).toMatchObject({ error: "provider_unavailable", code: "dba_key_refused", dba_code: "forbidden", message: expect.stringContaining("audiences you own"), cost_microdollars: 0 });

    // A decision about the device says what it cost, and stays a refusal of the device.
    stubDbaAuthorize(() => Response.json({ allow: false, code: "replayed_proof", message: "used", reasons: [], cost_microdollars: 18 }));
    const denied = await create();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "dba_denied", dba_code: "replayed_proof", cost_microdollars: DBA_DECISION_MICROS });
  });
});
