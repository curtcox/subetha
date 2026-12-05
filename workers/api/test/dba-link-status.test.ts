// devicebasedauth.org asks whether a DBA account is linked here while its owner approves an AI
// client for subetha.us (dba.ts dbaLinkStatus), so it can offer to create or link an account first.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { generateKeyPair, signJws } from "../src/vendor/devicebasedauth/jose.js";
import { DBA_ISSUER, dbaConnector, dbaSigner, linkDba } from "./dba.ts";
import { BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;

async function linkCheck(acct: string, over: { header?: Json; payload?: Json; key?: CryptoKey } = {}): Promise<string> {
  const signer = await dbaSigner();
  const iat = Math.floor(Date.now() / 1000);
  return signJws({ alg: "ES256", typ: "dba-link-check+jwt", kid: signer.kid, ...over.header },
    { iss: DBA_ISSUER, aud: ["subetha.us"], acct, svc: "link-check", iat, exp: iat + 60, jti: `lc_${crypto.randomUUID()}`, ...over.payload }, over.key ?? signer.key);
}
async function ask(token?: string): Promise<{ status: number; body: Json; headers: Headers }> {
  const r = await SELF.fetch(`${BASE}/v1/dba/link-status`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: r.status, body: (await r.json()) as Json, headers: r.headers };
}

describe("GET /v1/dba/link-status", () => {
  it("tells devicebasedauth.org whether a DBA account is linked, and nothing more", async () => {
    const acct = `acct_lc${Date.now()}`;
    const before = await ask(await linkCheck(acct));
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ site: "subetha.us", linked: false });
    expect(before.headers.get("cache-control")).toBe("no-store");

    const alice = await bootstrap("lcheck", 1);
    await linkDba(alice.account_id, acct);
    expect((await ask(await linkCheck(acct))).body).toEqual({ site: "subetha.us", linked: true });
  });

  it("answers only the issuer's link checks", async () => {
    const acct = `acct_lc2${Date.now()}`;
    expect((await ask()).status).toBe(401);
    const refused = async (token: string, code?: string) => {
      const r = await ask(token);
      expect(r.status).toBe(401);
      if (code) expect(r.body.dba_code).toBe(code);
    };
    await refused(await linkCheck(acct, { key: (await generateKeyPair()).privateKey }), "bad_signature");
    await refused(await linkCheck(acct, { header: { typ: "at+jwt" } }), "bad_typ");
    await refused(await linkCheck(acct, { payload: { iss: "https://evil.test" } }), "wrong_issuer");
    await refused(await linkCheck(acct, { payload: { aud: ["other.example"] } }), "wrong_audience");
    await refused(await linkCheck(acct, { payload: { exp: Math.floor(Date.now() / 1000) - 600 } }), "expired");
    await refused(await linkCheck(acct, { payload: { exp: Math.floor(Date.now() / 1000) + 3600 } }), "too_long");
    await refused(await linkCheck(acct, { payload: { svc: "joined-view" } }));
    await refused(await linkCheck(acct, { payload: { acct: undefined } }));
    // A connector token (another of the issuer's JWTs) isn't a link check either.
    const alice = await bootstrap("lcheck2", 1);
    await refused((await dbaConnector(await linkDba(alice.account_id))).token, "bad_typ");
  });

  it("is advertised in discovery", async () => {
    const site = (await (await SELF.fetch(`${BASE}/.well-known/dba-site.json`)).json()) as Json;
    expect(site).toMatchObject({ link_status_url: "https://subetha.us/v1/dba/link-status", signin_url: "https://subetha.us/console/#signin=dba" });
    expect(site.service_tokens).toContain("link-check");
  });
});
