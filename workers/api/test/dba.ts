// Stands in for devicebasedauth.org in tests: its issuer key (vitest.config.ts), credentials,
// revocation status lists (served from CACHE "dba-fixture:<uri>", see dba.ts dbaFetch), DPoP
// proofs, and the OpenID Connect documents for account linking.
import { env, SELF } from "cloudflare:test";
import { vi } from "vitest";
import { enrollmentProof, type DeviceKey } from "@subetha/sdk";
import { issuerSigner, signConnectorToken, signCredential, signStatusList, type IssuerSigner } from "../src/vendor/devicebasedauth/issuer.js";
import { exportPublicJwk, generateKeyPair, jwkThumbprint, signJws } from "../src/vendor/devicebasedauth/jose.js";
import { createProof } from "../src/vendor/devicebasedauth/credential.js";
import { app } from "../src/app.ts";
import type { Env } from "../src/types.ts";
import { BASE } from "./helpers.ts";

const e = env as unknown as { DB: D1Database; CACHE: KVNamespace; TEST_DBA_PRIVATE_JWK: string; DBA_JWKS: string };
export const DBA_ISSUER = "https://dba.test";
export const ALL_TOPICS = [{ actions: ["subetha:publish", "subetha:subscribe"] }];

let signer: IssuerSigner | null = null;
export async function dbaSigner(): Promise<IssuerSigner> {
  return (signer ??= await issuerSigner({ kid: "dba-test", jwk: JSON.parse(e.TEST_DBA_PRIVATE_JWK) }));
}

const rand = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");

/** Records that a DBA account is linked to a subetha account (what /v1/dba/link/finish does). */
export async function linkDba(accountId: string, dbaAccount = `acct_${rand()}`): Promise<string> {
  await e.DB.prepare("INSERT OR REPLACE INTO dba_links (dba_account, account_id, linked_at) VALUES (?, ?, ?)").bind(dbaAccount, accountId, Date.now()).run();
  await e.CACHE.delete(`dba-link:${dbaAccount}`);
  return dbaAccount;
}

export async function publishStatus(uri: string, revoked: boolean) {
  const bytes = new Uint8Array(16);
  if (revoked) bytes[0] = 0x01; // index 0 (least significant bit first, like the issuer's setBit)
  await e.CACHE.put(`dba-fixture:${uri}`, await signStatusList({ uri, bytes, issuer: DBA_ISSUER }, await dbaSigner()));
}

export interface DbaDevice {
  deviceId: string;
  credentialId: string;
  credential: string;
  /** Its key pair, for signing device messages. */
  keys: { privateKey: CryptoKey; publicJwk: JsonWebKey };
  /** Authorization and DPoP headers for one request. */
  headers(method: string, url: string): Promise<Record<string, string>>;
  revoke(): Promise<void>;
}

/** A device enrolled at "devicebasedauth.org" with a credential for subetha.us. */
export async function dbaDevice(dbaAccount: string, opts: { grants?: unknown[]; aud?: string[]; iat?: number; name?: string; deviceId?: string; service?: boolean | "events"; lifetimeS?: number } = {}): Promise<DbaDevice> {
  const keys = await generateKeyPair();
  const publicJwk = await exportPublicJwk(keys.publicKey);
  const now = Math.floor(Date.now() / 1000);
  const iat = opts.iat ?? now;
  const deviceId = opts.deviceId ?? `dev_${rand()}`;
  const credentialId = `crd_${rand()}`;
  const uri = `https://status.dba.test/${rand()}`;
  await publishStatus(uri, false);
  const credential = await signCredential({
    iss: DBA_ISSUER, sub: deviceId, acct: dbaAccount, aud: opts.aud ?? ["subetha.us"], cid: credentialId, jti: `${credentialId}.1`,
    iat, nbf: iat, exp: now + (opts.lifetimeS ?? (opts.service ? 300 : 3600)), ...(opts.service ? { svc: opts.service === "events" ? "events" : "joined-view" } : {}), cnf: { jkt: await jwkThumbprint(publicJwk) }, device: { name: opts.name ?? "test device" },
    grants: opts.grants ?? ALL_TOPICS, status: { status_list: { idx: 0, uri } }, ver: 1,
  }, await dbaSigner(), opts.service ? "dba-access+jwt" : "dba-device+jwt");
  return {
    deviceId, credentialId, credential, keys: { privateKey: keys.privateKey, publicJwk },
    headers: async (method, url): Promise<Record<string, string>> => opts.service ? { authorization: `Bearer ${credential}` } : ({ authorization: `DBA ${credential}`, dpop: await createProof({ privateKey: keys.privateKey, publicJwk, method, url, credential }) }),
    revoke: () => publishStatus(uri, true),
  };
}

/**
 * A connector token (DBA spec/credential.md §6d): what devicebasedauth.org gives an MCP client the
 * owner connected to subetha.us/mcp. Bearer, no device key, one audience, an hour.
 */
export async function dbaConnector(dbaAccount: string, opts: { grants?: unknown[]; aud?: string[]; clientId?: string; name?: string; unpaid?: boolean; refresh?: { credentialId: string; statusUri: string } } = {}): Promise<{ token: string; credentialId: string; statusUri: string; revoke(): Promise<void> }> {
  const now = Math.floor(Date.now() / 1000);
  // `refresh`: what a refresh token gets back, a new token for the same connector record.
  const credentialId = opts.refresh?.credentialId ?? `crd_${rand()}`;
  const uri = opts.refresh?.statusUri ?? `https://status.dba.test/${rand()}`;
  if (!opts.refresh) await publishStatus(uri, false);
  const token = await signConnectorToken({
    iss: DBA_ISSUER, sub: `dev_${rand()}`, acct: dbaAccount, aud: opts.aud ?? ["subetha.us"], cid: credentialId, jti: `ctk_${rand()}`,
    iat: now, nbf: now, exp: now + 3600, ver: 1, svc: "connector", client_id: opts.clientId ?? "https://claude.ai/oauth/mcp-oauth-client-metadata",
    device: { name: `${opts.name ?? "Claude"} (connector)`, kind: "connector" }, grants: opts.grants ?? ALL_TOPICS, status: { status_list: { idx: 0, uri } }, ...(opts.unpaid ? { unpaid: true } : {}),
  }, await dbaSigner());
  return { token, credentialId, statusUri: uri, revoke: () => publishStatus(uri, true) };
}

/** A request from a DBA device. */
export async function dbaFetch(device: DbaDevice, path: string, init: RequestInit = {}): Promise<Response> {
  const url = `${BASE}${path}`;
  const headers = { ...(init.headers as Record<string, string> | undefined), ...(await device.headers(init.method ?? "GET", url)) };
  return SELF.fetch(url, { ...init, headers });
}

/**
 * Enrolls an Ed25519 signing key in an account the way devices now do: a DBA device of the
 * account's linked DBA account attaches it (POST /v1/devices/dba).
 */
export async function enrollDevice(accountId: string, key: DeviceKey, extra: { name?: string; capabilities?: string[] } = {}): Promise<Response> {
  const row = await e.DB.prepare("SELECT dba_account FROM dba_links WHERE account_id = ?").bind(accountId).first<{ dba_account: string }>();
  const dbaAccount = row?.dba_account ?? (await linkDba(accountId));
  const device = await dbaDevice(dbaAccount);
  return dbaFetch(device, "/v1/devices/dba", { method: "POST", body: JSON.stringify({ ...(await enrollmentProof(key)), ...extra }) });
}

/** Posts one event signed by DBA to this relay's webhook, as devicebasedauth.org does. */
export async function sendDbaEvent(type: string, body: Record<string, unknown>, aud = "subetha.us"): Promise<Response> {
  const signer = await dbaSigner();
  const jws = await signJws({ typ: "dba-event+jwt", kid: signer.kid }, { iss: DBA_ISSUER, aud, iat: Math.floor(Date.now() / 1000), jti: `evt_${rand()}`, type, ...body }, signer.key);
  return SELF.fetch(`${BASE}/v1/dba/events`, { method: "POST", body: jws });
}

/** Serves DBA's OpenID Connect discovery document; call before starting a sign-in or link. */
export const serveOidc = () => e.CACHE.put(`dba-fixture:${DBA_ISSUER}/.well-known/openid-configuration`, JSON.stringify({
  issuer: DBA_ISSUER, authorization_endpoint: `${DBA_ISSUER}/oauth/authorize`, token_endpoint: `${DBA_ISSUER}/oauth/token`, jwks_uri: `${DBA_ISSUER}/.well-known/jwks.json`,
}));

/** Serves the ID token DBA gives for the code of that attempt. */
export async function serveIdToken(nonce: string, acct: string, aud = "subetha.us", claims: Record<string, unknown> = {}): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const id_token = await signJws({ typ: "JWT", kid: "dba-test" }, { iss: DBA_ISSUER, sub: acct, acct, aud, nonce, iat: now, exp: now + 300, ...claims }, (await dbaSigner()).key);
  await e.CACHE.put(`dba-fixture:${DBA_ISSUER}/oauth/token`, JSON.stringify({ id_token }));
}

export async function startSignin(): Promise<{ url: URL; state: string; nonce: string }> {
  await serveOidc();
  const r = await SELF.fetch(`${BASE}/v1/dba/signin/start`, { method: "POST" });
  if (r.status !== 200) throw new Error(`sign-in did not start: ${r.status}`);
  const url = new URL(((await r.json()) as { url: string }).url), state = url.searchParams.get("state")!;
  const saved = await e.DB.prepare("SELECT nonce FROM dba_signin_states WHERE state = ?").bind(state).first<{ nonce: string }>();
  return { url, state, nonce: saved!.nonce };
}

/** Signs in to the console with DBA, from a browser with that User-Agent. */
export async function signIn(acct: string, opts: { aud?: string; userAgent?: string; sid?: string } = {}): Promise<Response> {
  const s = await startSignin();
  await serveIdToken(s.nonce, acct, opts.aud, opts.sid ? { sid: opts.sid } : {});
  return SELF.fetch(`${BASE}/v1/dba/signin/finish`, { method: "POST", headers: opts.userAgent ? { "user-agent": opts.userAgent } : {}, body: JSON.stringify({ code: "c0de", state: s.state }) });
}

/** Calls the app in this isolate, with parts of its environment changed. */
export const appRequest = async (path: string, init: RequestInit = {}, extraEnv: Partial<Env> = {}): Promise<Response> =>
  app.request(`${BASE}${path}`, init, { ...(env as unknown as Env), ...extraEnv } as Env);

/** `appRequest`, signed by a device's credential. */
export async function deviceRequest(device: DbaDevice, path: string, init: RequestInit = {}, extraEnv: Partial<Env> = {}): Promise<Response> {
  const headers = { ...(init.headers as Record<string, string> | undefined), ...(await device.headers(init.method ?? "GET", `${BASE}${path}`)) };
  return appRequest(path, { ...init, headers }, extraEnv);
}

export interface AuthorizeCall {
  auth: string | null;
  body: { audience: string; action: string; resource?: string; credential: string; proof?: string; request?: { method?: string; url?: string; body_sha256?: string } };
}
/** Stands in for devicebasedauth.org's online decision (undo with vi.unstubAllGlobals), and records what it was asked. */
export function stubDbaAuthorize(decide: (call: AuthorizeCall) => Response | Promise<Response> = () => Response.json({ allow: true })): AuthorizeCall[] {
  const calls: AuthorizeCall[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if ((input instanceof Request ? input.url : String(input)) !== `${DBA_ISSUER}/api/v1/authorize`) return realFetch(input, init);
    const call: AuthorizeCall = { auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body ?? "{}")) as AuthorizeCall["body"] };
    calls.push(call);
    return decide(call);
  });
  return calls;
}
