// Google Pub/Sub push into an ingest source (ingest-google.ts; device-based-auth B16 GO4 §8.3):
// Google's OIDC token for the source's service account, audience the source URL.
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetGoogleKeys, GOOGLE_JWKS_URL } from "../src/ingest-google.ts";

const b64u = (bytes: Uint8Array | string) => btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function signJwt(header: Record<string, unknown>, payload: Record<string, unknown>, key: CryptoKey) {
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  return `${input}.${b64u(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input))))}`;
}
import { auth, BASE, bootstrap, publish } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => { vi.unstubAllGlobals(); forgetGoogleKeys(); });
const SA = "pusher@my-project.iam.gserviceaccount.com";

async function googleKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const kid = "k1";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === GOOGLE_JWKS_URL) return Response.json({ keys: [{ kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", use: "sig", kid }] });
    return realFetch(input, init);
  });
  const now = Math.floor(Date.now() / 1000);
  return (claims: Record<string, unknown>) => signJwt({ alg: "RS256", kid, typ: "JWT" }, { iss: "https://accounts.google.com", email: SA, email_verified: true, iat: now, exp: now + 3600, ...claims }, pair.privateKey);
}

const push = (url: string, token: string | null, body: unknown) =>
  SELF.fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

async function recent(token: string, topic: string) {
  const r = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) });
  return (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { title?: string; message?: string; tags?: string[] });
}

describe("google ingest", () => {
  it("verifies the push token and republishes a thin event once, without the data", async () => {
    const sign = await googleKeys();
    const a = await bootstrap("ingestg", 1);
    await publish("@ingestg/gcs", "init", auth(a.token));
    const missing = await SELF.fetch(`${BASE}/v1/ingest-sources`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ provider: "google", topic: "@ingestg/gcs" }) });
    expect(missing.status).toBe(400);
    const r = await SELF.fetch(`${BASE}/v1/ingest-sources`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ provider: "google", topic: "@ingestg/gcs", secret: SA }) });
    expect(r.status).toBe(201);
    const src = (await r.json()) as { id: string; url: string };
    expect(src.url).toMatch(new RegExp(`/v1/ingest/google/${src.id}$`));
    const at = `${BASE}/v1/ingest/google/${src.id}`;

    const body = { message: { messageId: "123456", publishTime: "2026-12-14T00:00:00Z", data: btoa(JSON.stringify({ secret: "do-not-copy" })), attributes: { eventType: "OBJECT_FINALIZE", bucketId: "b1", objectId: "a/b.txt", "bad key!": "x" } }, subscription: "projects/p/subscriptions/s" };
    const good = await sign({ aud: src.url });
    expect((await push(at, good, body)).status).toBe(202);
    expect((await push(at, good, body)).status).toBeLessThan(300);
    const events = (await recent(a.token, "@ingestg/gcs")).filter((m) => m.tags?.includes("ingest"));
    expect(events).toHaveLength(1);
    expect(events[0]!.title).toBe("google.OBJECT_FINALIZE");
    const thin = JSON.parse(events[0]!.message!) as Record<string, string>;
    expect(thin).toMatchObject({ provider: "google", message_id: "123456", subscription: "projects/p/subscriptions/s", attr_bucketId: "b1", attr_objectId: "a/b.txt" });
    expect(events[0]!.message).not.toContain("do-not-copy");
    expect(events[0]!.message).not.toContain("bad key");
  });

  it("refuses another audience, another service account, an unverified email, no token, and a non-push body", async () => {
    const sign = await googleKeys();
    const a = await bootstrap("ingestgno", 1);
    await publish("@ingestgno/x", "init", auth(a.token));
    const src = (await (await SELF.fetch(`${BASE}/v1/ingest-sources`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ provider: "google", topic: "@ingestgno/x", secret: SA }) })).json()) as { id: string; url: string };
    const at = `${BASE}/v1/ingest/google/${src.id}`;
    const body = { message: { messageId: "1" } };
    expect((await push(at, await sign({ aud: "https://elsewhere.example" }), body)).status).toBe(401);
    expect((await push(at, await sign({ aud: src.url, email: "other@p.iam.gserviceaccount.com" }), body)).status).toBe(401);
    expect((await push(at, await sign({ aud: src.url, email_verified: false }), body)).status).toBe(401);
    expect((await push(at, await sign({ aud: src.url, iss: "https://evil.example" }), body)).status).toBe(401);
    expect((await push(at, null, body)).status).toBe(401);
    expect((await push(at, await sign({ aud: src.url }), { hello: 1 })).status).toBe(400);
    expect((await push(`${BASE}/v1/ingest/google/ing_nope`, await sign({ aud: src.url.replace(src.id, "ing_nope") }), body)).status).toBe(401);
  });
});
