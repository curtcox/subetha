// devicebasedauth.org credentials for topic transforms (devicebasedauth.org B17 VX10; cronly's
// per-job credentials, its B11 J6, made per topic). Each transform has its own P-256 key, made here
// and sealed in D1. The owner approves it on devicebasedauth.org for exactly one model with a
// monthly spend limit that DBA enforces on its broker. The private key is opened only here, to sign
// one request at a time; it is never returned, logged or sent anywhere.
import { createProof } from "./vendor/devicebasedauth/credential.js";
import { b64u, decodeJws, exportPublicJwk, generateKeyPair, importJwk, jwkThumbprint, publicJwk, signJws, unb64u } from "./vendor/devicebasedauth/jose.js";
import { createVerifier, type CredentialVerifier, type VerifiedCredential } from "./vendor/devicebasedauth/verifier.js";
import { dbaFetch, dbaIssuer } from "./dba.ts";
import { ApiError } from "./errors.ts";
import type { Env } from "./types.ts";

export const BROKER_AUDIENCE = "devicebasedauth.org";
const MODELS_ACTION = "dba:models:invoke";
const JSON_LIMIT = 32 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * What a credential may do: one resource, a monthly limit, a lifetime. Transforms use the default
 * audience and action (DBA's broker, dba:models:invoke); `as_me` endpoints (as-me.ts) name a vendor
 * audience and one vendor action, used through DBA's grant-enforcing proxy.
 */
export interface Access { resource: string; budget_usd_per_month: number; lifetime_seconds: number; audience?: string; action?: string; /** Who may pay (DBA limits.payers); moderation pays from the balance. */ payers?: string[] }
/** The sealed half of a transform: its private key, the enrollment poll URL, the credential. */
export interface TransformSecret { private_jwk: JsonWebKey; poll_url?: string; credential?: string }
export type CredentialPayload = VerifiedCredential["payload"];

function sealingSecret(env: Env): string {
  const secret = env.TRANSFORM_KEYS_SECRET || (env.ENVIRONMENT === "local" ? "subetha-local-only-transform-keys" : "");
  if (!secret) throw new ApiError("provider_unavailable", "topic transforms are not configured on this deployment");
  return secret;
}

/** Refuse before any charge or issuer call when this deployment cannot seal transform keys. */
export function requireTransformKeys(env: Env): void { sealingSecret(env); }

async function sealingKey(env: Env, topic: string): Promise<CryptoKey> {
  const secret = sealingSecret(env);
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("subetha topic transform v1"), info: enc.encode(topic) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Encrypt a transform's secret half for one topic (the topic is bound into the key). */
export async function seal(env: Env, topic: string, value: TransformSecret): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealingKey(env, topic), enc.encode(JSON.stringify(value)));
  return JSON.stringify({ v: 1, iv: b64u(iv), ct: b64u(new Uint8Array(ct)) });
}

export async function unseal(env: Env, topic: string, sealed: string): Promise<TransformSecret> {
  const { v, iv, ct } = JSON.parse(sealed) as { v: number; iv: string; ct: string };
  if (v !== 1) throw new ApiError("internal", "unknown sealed transform format");
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv) as BufferSource }, await sealingKey(env, topic), unb64u(ct) as BufferSource);
  return JSON.parse(dec.decode(clear)) as TransformSecret;
}

/** A fresh key for a transform: its thumbprint (public) and the secret half to seal. */
export async function newIdentity(): Promise<{ jkt: string; secret: TransformSecret }> {
  const pair = await generateKeyPair(true);
  const jkt = await jwkThumbprint(await exportPublicJwk(pair.publicKey));
  return { jkt, secret: { private_jwk: await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey } };
}

async function keys(secret: TransformSecret) {
  return { privateKey: await importJwk(secret.private_jwk, "sign"), publicJwk: publicJwk(secret.private_jwk) };
}

export function accessGrants(access: Access) {
  return [{ actions: [access.action ?? MODELS_ACTION], resources: [access.resource], limits: { spend_usd_per_month: access.budget_usd_per_month, ...(access.payers ? { payers: access.payers } : {}) } }];
}

/**
 * The enrollment request (DBA spec: typ dba-enroll+jwt): only the owner's linked DBA account can
 * approve it, and subetha.us is told of revocation without gaining any authority from it.
 */
export async function enrollmentRequest(secret: TransformSecret, access: Access, dbaAccount: string, topic: string, deviceName = `subetha.us topic ${topic} transform`): Promise<string> {
  const { privateKey, publicJwk: jwk } = await keys(secret);
  return signJws({ typ: "dba-enroll+jwt", jwk }, {
    iat: Math.floor(Date.now() / 1000), aud: [access.audience ?? BROKER_AUDIENCE], grants: accessGrants(access), lifetime_seconds: access.lifetime_seconds,
    requested_by: "https://subetha.us", requested_account: dbaAccount, revocation_observers: ["subetha.us"],
    device: { name: deviceName, kind: "server", key_protection: "software" },
  }, privateKey);
}

async function bounded(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > JSON_LIMIT) throw new ApiError("provider_unavailable", "devicebasedauth.org returned an oversized answer");
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const all = new Uint8Array(size); let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return dec.decode(all);
}

/** One issuer call: on the configured issuer only, no redirects, bounded time and size. */
async function issuerCall(env: Env, url: string, init: RequestInit = {}, timeoutMs = 5000): Promise<{ response: Response; data: Record<string, unknown> }> {
  const target = new URL(url);
  if (target.origin !== new URL(dbaIssuer(env)).origin || target.username || target.password || target.hash) throw new ApiError("provider_unavailable", "credential requests must stay on devicebasedauth.org");
  let response: Response;
  try {
    response = await fetch(target.href, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ApiError("provider_unavailable", "devicebasedauth.org could not be reached; try again shortly");
  }
  let data: Record<string, unknown> = {};
  try { const parsed = JSON.parse(await bounded(response)) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>; } catch (e) { if (e instanceof ApiError) throw e; }
  return { response, data };
}

/** Start the enrollment; only the public signed request leaves subetha. */
export async function startEnrollment(env: Env, request: string): Promise<{ id: string; approval_url: string; poll_url: string; expires_at: number }> {
  const issuer = dbaIssuer(env);
  const { response, data } = await issuerCall(env, `${issuer}/api/v1/enrollments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request }) });
  if (!response.ok) throw new ApiError("provider_unavailable", `devicebasedauth.org refused the enrollment (${String(data.code ?? response.status)})`, { dba_code: data.code ?? null });
  let approval: URL | null = null; let poll: URL | null = null;
  try { approval = new URL(String(data.approval_url)); poll = new URL(String(data.poll_url)); } catch { /* refused below */ }
  const id = String(data.enrollment_id ?? "");
  const origin = new URL(issuer).origin;
  if (!/^enr_[A-Za-z0-9_-]{8,100}$/.test(id) || approval?.origin !== origin || approval.pathname !== "/approve.html" || !approval.hash.startsWith("#enr_") || approval.href.length > 16384
    || poll?.origin !== origin || poll.pathname !== `/api/v1/enrollments/${id}` || !poll.searchParams.get("poll_token") || poll.href.length > 4096
    || !Number.isInteger(data.expires_in) || (data.expires_in as number) <= 0 || (data.expires_in as number) > 3600) {
    throw new ApiError("provider_unavailable", "devicebasedauth.org returned an invalid enrollment");
  }
  return { id, approval_url: approval.href, poll_url: poll.href, expires_at: Date.now() + (data.expires_in as number) * 1000 };
}

/** Poll the enrollment once (on an explicit finish; never a background loop). */
export async function pollEnrollment(env: Env, pollUrl: string): Promise<{ status: "pending" | "denied" | "expired" | "approved"; credential?: string }> {
  const { response, data } = await issuerCall(env, pollUrl);
  const status = data.status;
  if (!response.ok || !["pending", "denied", "expired", "approved"].includes(status as string)) throw new ApiError("provider_unavailable", "devicebasedauth.org returned an invalid enrollment status");
  if (status === "approved" && (typeof data.credential !== "string" || data.credential.length > 16384)) throw new ApiError("provider_unavailable", "devicebasedauth.org returned an invalid credential");
  return { status: status as "approved", ...(status === "approved" ? { credential: data.credential as string } : {}) };
}

const verifiers = new Map<string, CredentialVerifier>();
// Revocations pushed via POST /v1/dba/events (PRINCIPLES.md §10.2): checked before cached status lists
// so broker/as_me/voice/command credentials stop immediately when DBA pushes a revocation webhook.
const pushedRevocations = new Map<string, number>();

/** Records credential revocations from a verified DBA webhook for immediate local enforcement. */
export function recordPushedRevocations(credentials: ReadonlyArray<{ status?: { uri?: string; idx?: number }; exp?: number }>): void {
  const now = Math.floor(Date.now() / 1000);
  for (const [k, exp] of pushedRevocations) if (exp + 60 < now) pushedRevocations.delete(k);
  for (const c of credentials) {
    if (typeof c.status?.uri === "string" && Number.isInteger(c.status.idx) && typeof c.exp === "number") {
      pushedRevocations.set(`${c.status.uri}#${c.status.idx}`, c.exp);
    }
  }
}

function verifier(env: Env, audience = BROKER_AUDIENCE): CredentialVerifier {
  const ttl = env.DBA_STATUS_TTL !== undefined ? Number(env.DBA_STATUS_TTL) : undefined;
  const key = `${dbaIssuer(env)}|${ttl ?? ""}|${env.ENVIRONMENT}|${audience}`;
  let v = verifiers.get(key);
  if (!v) verifiers.set(key, v = createVerifier({ issuer: dbaIssuer(env), audience, fetch: dbaFetch(env), ...(ttl !== undefined && Number.isFinite(ttl) ? { statusTtl: ttl } : {}) }));
  return v;
}

/**
 * Verify an issued (or renewed) credential: the issuer's signature and status, then that it is
 * this transform's key, the owner's account, and no more than what was asked: only model calls,
 * only the one model, within the monthly limit and lifetime.
 */
export async function verifyCredential(env: Env, credential: string, expected: { jkt: string; dbaAccount: string; access: Access }, previous?: { cid: string; exp: number }): Promise<CredentialPayload> {
  let payload: CredentialPayload;
  try {
    decodeJws(credential, 16384);
    payload = (await verifier(env, expected.access.audience ?? BROKER_AUDIENCE).verify(credential)).payload;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "jwks_unavailable" || code === "status_unavailable") throw new ApiError("provider_unavailable", "the credential could not be checked; try again shortly");
    throw new ApiError("forbidden", `devicebasedauth.org returned a credential subetha cannot use (${code ?? "invalid"})`);
  }
  const narrow = (g: Record<string, unknown>) => {
    const actions = g.actions as unknown[]; const resources = g.resources as unknown[] | undefined;
    const limits = g.limits as { spend_usd_per_month?: unknown; payers?: unknown } | undefined;
    const limit = limits?.spend_usd_per_month;
    // A grant may pay only as asked: no payers when none were asked (links), exactly those otherwise.
    if (JSON.stringify(limits?.payers ?? null) !== JSON.stringify(expected.access.payers ?? null)) return false;
    return Array.isArray(actions) && actions.length > 0 && actions.every((a) => a === (expected.access.action ?? MODELS_ACTION)) && Array.isArray(resources) && resources.length > 0
      && resources.every((r) => r === expected.access.resource) && typeof limit === "number" && limit >= 0 && limit <= expected.access.budget_usd_per_month;
  };
  const ok = payload.acct === expected.dbaAccount && payload.cnf?.jkt === expected.jkt && payload.svc === undefined
    && Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === (expected.access.audience ?? BROKER_AUDIENCE)
    && Array.isArray(payload.grants) && payload.grants.length > 0 && payload.grants.every(narrow)
    && payload.exp > Date.now() / 1000 && payload.exp - payload.iat <= expected.access.lifetime_seconds + 60
    && (!previous || (payload.cid === previous.cid && payload.exp >= previous.exp));
  if (!ok) throw new ApiError("forbidden", "the approved credential does not match what was asked; set it up again");
  return payload;
}

/** True when devicebasedauth.org lists the credential as revoked (pushed webhooks checked first, then status lists). */
export async function credentialRevoked(env: Env, uri: string, idx: number): Promise<boolean> {
  const exp = pushedRevocations.get(`${uri}#${idx}`);
  if (exp !== undefined) {
    if (exp + 60 >= Math.floor(Date.now() / 1000)) return true;
    pushedRevocations.delete(`${uri}#${idx}`);
  }
  return verifier(env).isRevoked({ status: { status_list: { uri, idx } } });
}

/**
 * One request to devicebasedauth.org signed with the transform's credential and a DPoP proof; a
 * DPoP nonce challenge is answered once. Returns the response and how many proofs were signed.
 */
export async function signedFetch(env: Env, secret: TransformSecret, method: string, url: string, body?: string, timeoutMs = 25000): Promise<{ response: Response; proofs: number }> {
  if (!secret.credential) throw new ApiError("forbidden", "this transform has no approved credential");
  if (new URL(url).origin !== new URL(dbaIssuer(env)).origin) throw new ApiError("internal", "signed requests go only to devicebasedauth.org");
  const { privateKey, publicJwk: jwk } = await keys(secret);
  const signal = AbortSignal.timeout(timeoutMs);
  let nonce: string | undefined;
  for (let proofs = 1; ; proofs++) {
    const proof = await createProof({ privateKey, publicJwk: jwk, method, url, credential: secret.credential, ...(nonce ? { nonce } : {}) });
    const headers: Record<string, string> = { authorization: `DBA ${secret.credential}`, dpop: proof, ...(body !== undefined ? { "content-type": "application/json" } : {}) };
    let response: Response;
    try {
      response = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}), redirect: "manual", signal });
    } catch {
      throw new ApiError("provider_unavailable", "devicebasedauth.org could not be reached or did not answer in time");
    }
    const challenge = response.headers.get("dpop-nonce");
    if (response.status === 401 && challenge && challenge.length <= 2048 && proofs === 1) { await response.body?.cancel(); nonce = challenge; continue; }
    return { response, proofs };
  }
}

/**
 * One request to an approved DBA-accepting audience (e.g. an MCP command handler) signed with the
 * command's DBA credential and a DPoP proof. Refuses to sign for any host other than `expectedAudience`.
 */
export async function signedAudienceFetch(
  secret: TransformSecret,
  expectedAudience: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!secret.credential) throw new ApiError("forbidden", "no approved DBA credential");
  if (new URL(url).host !== expectedAudience) throw new ApiError("forbidden", "credential audience does not match target host");
  const method = (init.method ?? "GET").toUpperCase();
  const { privateKey, publicJwk: jwk } = await keys(secret);
  let nonce: string | undefined;
  for (let attempt = 1; ; attempt++) {
    const proof = await createProof({ privateKey, publicJwk: jwk, method, url, credential: secret.credential, ...(nonce ? { nonce } : {}) });
    const headers = new Headers(init.headers);
    headers.set("authorization", `DBA ${secret.credential}`);
    headers.set("dpop", proof);
    const response = await fetch(url, { ...init, method, headers });
    const challenge = response.headers.get("dpop-nonce");
    if (response.status === 401 && challenge && challenge.length <= 2048 && attempt === 1) {
      await response.body?.cancel();
      nonce = challenge;
      continue;
    }
    return response;
  }
}

/** Renew the credential once (cron); a refusal means the owner must approve it again. */
export async function renewCredential(env: Env, secret: TransformSecret, cid: string): Promise<{ status: "renewed"; credential: string } | { status: "refused" | "failed" }> {
  try {
    const { response } = await signedFetch(env, secret, "POST", `${dbaIssuer(env)}/api/v1/credentials/${encodeURIComponent(cid)}/renew`, "{}", 5000);
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(await bounded(response)) as Record<string, unknown>; } catch { /* below */ }
    if (response.status >= 400 && response.status < 500) return { status: "refused" };
    if (!response.ok || typeof data.credential !== "string" || data.credential.length > 16384) return { status: "failed" };
    return { status: "renewed", credential: data.credential };
  } catch {
    return { status: "failed" };
  }
}

/** Revoke only this credential at devicebasedauth.org; best effort (removal never waits on it). */
export async function revokeCredential(env: Env, secret: TransformSecret): Promise<boolean> {
  try {
    const { response } = await signedFetch(env, secret, "POST", `${dbaIssuer(env)}/api/v1/self/revoke`, undefined, 5000);
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
