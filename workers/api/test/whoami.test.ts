// GET /v1/whoami: the account's handle, what the asking credential may do and when it expires, and
// nothing else about the account, for tokens of any scope and for
// devicebasedauth.org devices holding any subetha action (static web apps name their topics with it).
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { auth, balance, BASE, bootstrap, clerkJwt } from "./helpers.ts";

const E = env as unknown as { DB: D1Database; CACHE: KVNamespace };
const PRICE = actionPriceMicros(prices as unknown as PriceTable, "api_request", "standard");
const FRAME = "https://devicebasedauth.org";

describe("GET /v1/whoami", () => {
  it("returns the handle and its own scopes and expiry to a token of any scope, metered as one api_request", async () => {
    const a = await bootstrap("whoamitok", 1);
    const t = (await (await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ scopes: ["subscribe:@whoamitok/pages_*"] }) })).json()) as { token: string };
    const before = await balance(a.token);
    const r = await SELF.fetch(`${BASE}/v1/whoami`, { headers: auth(t.token) });
    expect(r.status).toBe(200);
    expect(await r.json()).toStrictEqual({ handle: "whoamitok", credential: { kind: "token", scopes: ["subscribe:@whoamitok/pages_*"], expires_at: null } });
    expect(r.headers.get("x-cost-micros")).toBe(String(PRICE));
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(before - (await balance(a.token))).toBe(PRICE);
  });

  it("answers a DBA device with a namespace grant from the frame's origin, cross-origin", async () => {
    const a = await bootstrap("whoamidba", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:subscribe"], resources: ["@me/pages_*"] }] });
    const pre = await SELF.fetch(`${BASE}/v1/whoami`, { method: "OPTIONS", headers: { origin: FRAME, "access-control-request-method": "GET", "access-control-request-headers": "authorization, dpop" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toContain("authorization");
    const r = await dbaFetch(device, "/v1/whoami", { headers: { origin: FRAME } });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe(FRAME);
    expect(r.headers.get("access-control-expose-headers")).toContain("x-cost-micros");
    const body = await r.json();
    expect(body).toStrictEqual({ handle: "whoamidba", credential: { kind: "dba", scopes: ["subetha:subscribe"], expires_at: expect.any(Number) } });
  });

  it("refuses a DBA credential that holds no subetha action, and anonymous callers", async () => {
    const a = await bootstrap("whoamisess", 1);
    const dbaAccount = await linkDba(a.account_id);
    const session = await dbaDevice(dbaAccount, { grants: [{ actions: ["subetha:session"] }] });
    expect((await dbaFetch(session, "/v1/whoami")).status).toBe(403);
    const other = await dbaDevice(dbaAccount, { grants: [{ actions: ["cronly:read"] }] });
    expect((await dbaFetch(other, "/v1/whoami")).status).toBe(403);
    for (const actions of [["subetha:publish"], ["subetha:notify"]]) {
      const d = await dbaDevice(dbaAccount, { grants: [{ actions, resources: ["@whoamisess/door"] }] });
      expect((await dbaFetch(d, "/v1/whoami")).status, actions.join()).toBe(200);
    }
    expect((await SELF.fetch(`${BASE}/v1/whoami`)).status).toBe(401);
  });

  it("returns a null handle while the account has none", async () => {
    const a = await bootstrap("whoaminull", 1);
    await E.DB.prepare("UPDATE accounts SET handle = NULL WHERE id = ?").bind(a.account_id).run();
    await E.CACHE.delete(`acct:${a.account_id}`);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish"], resources: ["@me/pages_*"] }] });
    const r = await dbaFetch(device, "/v1/whoami");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ handle: null });
  });

  it("is refused when the balance can't cover it", async () => {
    const a = await bootstrap("whoamibroke", 0);
    const r = await SELF.fetch(`${BASE}/v1/whoami`, { headers: auth(a.token) });
    expect(r.status).toBe(402);
    expect(await r.text()).not.toContain("whoamibroke");
  });

  it("says when the credential that asks stops working, so an unattended publisher can warn first", async () => {
    const a = await bootstrap("whoamiexp", 1);
    const soon = Date.now() + 7200_000;
    const t = (await (await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ name: "other", scopes: ["publish:@me/ops"], expires_in_s: 7200 }) })).json()) as { token: string };
    const own = async (r: Response) => ((await r.json()) as { credential: { kind: string; scopes?: string[]; expires_at?: number | null } }).credential;
    const token = await own(await SELF.fetch(`${BASE}/v1/whoami`, { headers: auth(t.token) }));
    expect(token).toMatchObject({ kind: "token", scopes: ["publish:@whoamiexp/ops"] });
    expect(Math.abs(token.expires_at! - soon)).toBeLessThan(5000);

    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish", "subetha:tokens:write"], resources: ["@me/ops"] }], lifetimeS: 600 });
    const dba = await own(await dbaFetch(device, "/v1/whoami"));
    expect(dba.scopes).toEqual(["subetha:publish", "subetha:tokens:write"]);
    expect(Math.abs(dba.expires_at! - Date.now() - 600_000)).toBeLessThan(5000);

    // A person's session is renewed by the sign-in provider, so the relay doesn't claim an expiry.
    await E.DB.prepare("UPDATE accounts SET clerk_id = 'user_whoamiexp' WHERE id = ?").bind(a.account_id).run();
    expect(await own(await SELF.fetch(`${BASE}/v1/whoami`, { headers: auth(await clerkJwt("user_whoamiexp")) }))).toEqual({ kind: "session" });
  });
});
