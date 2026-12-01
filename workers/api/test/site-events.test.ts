// Shared site events (device-based-auth spec/site-events.md, DBA B11 J7): subetha's own keyring.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import vectors from "./site-event-vectors.json";
import { siteEventJwks, siteEventJwksResponse, siteEventSigningReady, signSubethaEvent } from "../src/site-events.ts";
import { verifySiteEvent } from "../src/vendor/devicebasedauth/site-events.js";
import { BASE } from "./helpers.ts";

type Case = { name: string; event: string; options?: Record<string, unknown>; expected: { valid: boolean; code?: string } };
async function key(kid = "event-1") {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { kid, jwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey } as { kid: string; jwk: JsonWebKey; retired?: boolean; withdrawn?: boolean };
}
const env = (keys: unknown[]) => ({ SITE_EVENT_KEYS: JSON.stringify(keys), BASE_URL: "https://subetha.us" });
const ISS = "https://subetha.us";

describe("shared site event vectors", () => {
  for (const item of vectors.cases as Case[]) it(item.name, async () => {
    let actual: { valid: boolean; code?: string };
    try { await verifySiteEvent(item.event, { jwks: vectors.jwks as { keys: JsonWebKey[] }, issuer: vectors.issuer, account: vectors.account, now: vectors.now, ...item.options }); actual = { valid: true }; }
    catch (error) { actual = { valid: false, code: (error as { code: string }).code }; }
    expect(actual).toEqual(item.expected);
  });
});

describe("subetha site event identity", () => {
  it("publishes no keys when unconfigured and advertises the JWKS in discovery", async () => {
    expect(siteEventSigningReady({})).toBe(false);
    expect(siteEventJwks({})).toEqual({ keys: [] });
    const r = await SELF.fetch(`${BASE}/.well-known/jwks.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("public, max-age=60");
    expect(await r.json()).toEqual({ keys: [] });
    const site = (await (await SELF.fetch(`${BASE}/.well-known/dba-site.json`)).json()) as { events_jwks_url: string };
    expect(site.events_jwks_url).toBe("https://subetha.us/.well-known/jwks.json");
    await expect(signSubethaEvent({}, { acct: "a", jti: "b", type: "balance.low", data: {} })).rejects.toThrow("not configured");
  });

  it("publishes only trusted public halves and signs fixed issuer/account claims with a fresh time", async () => {
    const current = await key();
    const retired = { ...(await key("old")), retired: true }; delete retired.jwk.d;
    const withdrawn = { ...(await key("compromised")), withdrawn: true }; delete withdrawn.jwk.d;
    const settings = env([retired, withdrawn, current]);
    const jwks = siteEventJwks(settings);
    expect(jwks.keys.map((k) => (k as unknown as { kid: string }).kid)).toEqual(["old", "event-1"]);
    for (const k of jwks.keys) expect(Object.keys(k).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
    const event = await signSubethaEvent(settings, { iss: "https://evil.test", acct: "acct_alice", jti: "evt_1", iat: 1, type: "endpoint.failed", data: { endpoint: "ep_1" }, credential: "x" } as never);
    const verified = await verifySiteEvent(event, { jwks, issuer: ISS, account: "acct_alice" });
    expect(verified.header.kid).toBe("event-1");
    expect(verified.payload.iss).toBe(ISS);
    expect(verified.payload.iat).toBeGreaterThan(1);
    expect(verified.payload).not.toHaveProperty("credential");
    for (const type of ["transfer.completed", "run.failed", "content.published"]) await expect(signSubethaEvent(settings, { acct: "acct_alice", jti: "evt_2", type, data: {} })).rejects.toThrow("Unsupported");
    await expect(signSubethaEvent(settings, { acct: "acct_alice", jti: "evt_2", type: "balance.low", data: { text: "x".repeat(4096) } })).rejects.toMatchObject({ code: "invalid_claims" });
  });

  it("switches signer when the active key rotates", async () => {
    const one = await key("one"); const two = await key("two");
    const body = { acct: "acct_alice", jti: "evt_same", type: "balance.deposited", data: { amount_microdollars: 5_000_000 } };
    await signSubethaEvent(env([one]), body);
    const next = env([{ ...one, retired: true }, two]);
    const event = await signSubethaEvent(next, body);
    expect((await verifySiteEvent(event, { jwks: siteEventJwks(next), issuer: ISS, account: body.acct })).header.kid).toBe("two");
  });

  it("fails closed without reflecting secret material", async () => {
    const valid = await key();
    for (const settings of [{ SITE_EVENT_KEYS: "private-invalid-json" }, env([valid, valid]), env(Array.from({ length: 5 }, (_, i) => ({ ...valid, kid: `key-${i}` }))), env([{ ...valid, kid: "bad\n" }]), env([{ ...valid, jwk: { ...valid.jwk, d: `${valid.jwk.d}\n` } }])]) {
      const r = siteEventJwksResponse(settings);
      expect(r.status).toBe(503);
      expect(await r.text()).not.toContain(valid.jwk.d);
    }
    const retired = env([{ ...valid, retired: true }]);
    expect(siteEventSigningReady(retired)).toBe(false);
    await expect(signSubethaEvent(retired, { acct: "a", jti: "b", type: "balance.low", data: {} })).rejects.toThrow("not configured");
  });
});
