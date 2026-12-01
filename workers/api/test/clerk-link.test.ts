import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { auth, BASE, bootstrap, clerkJwt } from "./helpers.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import type { Env } from "../src/types.ts";

const E = env as unknown as Env;
const link = (token: string, clerkToken: string) => SELF.fetch(`${BASE}/v1/clerk/link`, {
  method: "POST", headers: auth(token), body: JSON.stringify({ clerk_session_token: clerkToken }),
});

describe("linking Clerk to an existing account", () => {
  it("keeps the existing account and balance and allows both identities", async () => {
    const a = await bootstrap("dual-signin", 5);
    await linkDba(a.account_id, "acct_dual");
    const jwt = await clerkJwt("user_dual");
    expect((await SELF.fetch(`${BASE}/v1/account`, { headers: auth(jwt) })).status).toBe(404);
    expect((await link(a.token, jwt)).status).toBe(200);
    expect((await link(a.token, jwt)).status).toBe(200);
    for (const token of [a.token, jwt]) {
      const r = await SELF.fetch(`${BASE}/v1/account`, { headers: auth(token) });
      expect(await r.json()).toMatchObject({ id: a.account_id, handle: a.handle, balance_usd_micros: 5_000_000 });
      const status = await SELF.fetch(`${BASE}/v1/clerk/link`, { headers: auth(token) });
      expect(await status.json()).toEqual({ linked: true, clerk_id: "user_dual" });
    }
    expect(await E.DB.prepare("SELECT account_id FROM dba_links WHERE dba_account = 'acct_dual'").first()).toEqual({ account_id: a.account_id });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE account_id = ? AND action = 'clerk.link'").bind(a.account_id).first<{ n: number }>())?.n).toBe(1);
  });

  it("requires admin access and a verified personal session, never OAuth", async () => {
    const a = await bootstrap("link-proof");
    const jwt = await clerkJwt("user_linkproof");
    expect((await link("invalid", jwt)).status).toBe(401);
    expect((await link(a.token, "eyJ.invalid.jwt")).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { exp: 1 }))).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { typ: "at+jwt" }))).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { claims: { client_id: "client_1" } }))).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { claims: { org_id: "org_1", org_role: "org:admin" } }))).status).toBe(403);
    const scoped = await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ scopes: ["publish"] }) });
    expect((await link(((await scoped.json()) as { token: string }).token, jwt)).status).toBe(403);
    const device = await dbaDevice(await linkDba(a.account_id));
    expect((await dbaFetch(device, "/v1/clerk/link", { method: "POST", body: JSON.stringify({ clerk_session_token: jwt }) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/clerk/link`, { method: "POST", headers: auth(a.token, { "signature-agent": '"https://chatgpt.com"' }), body: "{}" })).status).toBe(403);
  });

  it("does not replace a login or merge two existing accounts", async () => {
    const a = await bootstrap("link-first");
    const b = await bootstrap("link-second");
    const jwt = await clerkJwt("user_already_linked");
    expect((await link(a.token, jwt)).status).toBe(200);
    expect((await link(b.token, jwt)).status).toBe(409);
    expect((await link(a.token, await clerkJwt("user_other"))).status).toBe(409);
    expect(await E.DB.prepare("SELECT clerk_id FROM accounts WHERE id = ?").bind(b.account_id).first()).toEqual({ clerk_id: null });
  });

  it("only one concurrent account can claim a Clerk identity", async () => {
    const a = await bootstrap("link-race-a");
    const b = await bootstrap("link-race-b");
    const jwt = await clerkJwt("user_link_race");
    const results = await Promise.all([link(a.token, jwt), link(b.token, jwt)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});
