// User-owned provider credentials and provider proxy for the P2PMFA guarded-line two-way voice
// bridge (docs/guarded-voice.md, docs/p2pmfa-dependencies.md).
//
// User-owned Twilio credentials live ONLY in devicebasedauth.org's link system. SubEtha holds an
// AES-GCM sealed P-256 DBA credential scoped to `twilio:voice:bridge` on `api.twilio.com` for one
// `lnk_…` provider link with a monthly spend limit, and never stores raw user Twilio secrets.
// Local/operator Twilio credentials (`TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN`) remain usable for
// local mock-Twilio tests and development when `credential_id` is omitted.
import type { Hono } from "hono";
import { base64urlEncode, ulid, utf8 } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { timingSafeEqual } from "./crypto.ts";
import { dbaLinkQueries } from "./dba-links.ts";
import { dbaIssuer } from "./dba.ts";
import { phoneCountry } from "./delivery/destinations.ts";
import { verifyTwilioSignature } from "./delivery/twilio.ts";
import { ApiError } from "./errors.ts";
import {
  credentialRevoked, enrollmentRequest, newIdentity, pollEnrollment, renewCredential,
  requireTransformKeys, revokeCredential, seal, signedFetch, startEnrollment, unseal,
  verifyCredential, type Access, type CredentialPayload,
} from "./transform-keys.ts";
import { chargeSetup } from "./transforms.ts";
import type { Env } from "./types.ts";

const TWILIO_AUDIENCE = "api.twilio.com";
const TWILIO_BRIDGE_ACTION = "twilio:voice:bridge";
const RENEW_WITHIN_S = 7 * 86400;
const LINK_RE = /^lnk_[0-9A-Z]{16}$/;
const E164_RE = /^\+[1-9]\d{7,14}$/;

export interface VoiceCredRow {
  id: string;
  account_id: string;
  dba_account: string;
  provider: string;
  link_id: string;
  from_number: string;
  name: string;
  state: string;
  access: string;
  jkt: string;
  sealed: string;
  enrollment_id: string | null;
  approval_url: string | null;
  enrollment_expires: number | null;
  cid: string | null;
  exp: number | null;
  status_uri: string | null;
  status_idx: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

/** True only when the guarded-line voice bridge is explicitly enabled on this deployment. */
export function isGuardedVoiceEnabled(env: Env): boolean {
  return env.GUARDED_VOICE_ENABLED === "true" || env.GUARDED_VOICE_ENABLED === "1";
}

/** Fail closed with 403 until legal review completes and the deployment opts in. */
export function requireGuardedVoiceEnabled(env: Env): void {
  if (!isGuardedVoiceEnabled(env)) {
    throw new ApiError("forbidden", "guarded-line voice bridge is disabled on this deployment pending legal/consent review", { code: "guarded_voice_disabled" });
  }
}

export const sealedForVoiceCred = (id: string) => `voice-cred:${id}`;
export const getVoiceCred = (env: Env, id: string) =>
  env.DB.prepare("SELECT * FROM guarded_voice_credentials WHERE id = ?").bind(id).first<VoiceCredRow>();

function voiceCredView(row: VoiceCredRow) {
  return {
    id: row.id,
    provider: row.provider,
    link: row.link_id,
    from_number: row.from_number,
    ...(row.name ? { name: row.name } : {}),
    state: row.state,
    ...(row.state === "pending" ? { approval_url: row.approval_url, approval_expires_at: row.enrollment_expires } : {}),
    ...(row.cid ? { credential: { id: row.cid, expires_at: row.exp ? row.exp * 1000 : null } } : {}),
    ...(row.last_error ? { last_error: row.last_error } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
import { ledgerRef } from "./ledger-refs.ts";
import type { PrincipalFn, Vars } from "./http.ts";

const bad = (message: string) => new ApiError("bad_request", message);

function validateVoiceCredSetup(value: unknown): {
  provider: "twilio";
  link: string;
  from_number: string;
  name: string;
  budget_usd_per_month: number;
  lifetime_days: number;
} {
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("expected an object");
  const allowed = ["provider", "link", "from_number", "name", "budget_usd_per_month", "lifetime_days"];
  const unknown = Object.keys(v).filter((k) => !allowed.includes(k));
  if (unknown.length) throw bad(`unknown fields: ${unknown.join(", ")} (raw provider secrets are never accepted; store them as a devicebasedauth.org link)`);
  const provider = (v.provider ?? "twilio") as string;
  if (provider !== "twilio") throw bad("provider must be twilio");
  if (typeof v.link !== "string" || !LINK_RE.test(v.link)) throw bad("link must be a devicebasedauth.org provider link id (lnk_…)");
  if (typeof v.from_number !== "string" || !E164_RE.test(v.from_number) || !phoneCountry(v.from_number)) {
    throw bad("from_number must be a supported E.164 phone number");
  }
  if (v.name !== undefined && (typeof v.name !== "string" || v.name.length > 100)) throw bad("name must be up to 100 characters");
  const budget = v.budget_usd_per_month ?? 10;
  if (typeof budget !== "number" || !(budget > 0) || budget > 1000 || Number(budget.toFixed(6)) !== budget) {
    throw bad("budget_usd_per_month must be > 0 and ≤ 1000");
  }
  const days = v.lifetime_days ?? 30;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 30) throw bad("lifetime_days must be 1–30");
  return { provider: "twilio", link: v.link, from_number: v.from_number, name: (v.name as string | undefined) ?? "", budget_usd_per_month: budget, lifetime_days: days as number };
}

async function activateVoiceCred(env: Env, row: VoiceCredRow, credential: string, payload: CredentialPayload) {
  const secret = await unseal(env, sealedForVoiceCred(row.id), row.sealed);
  const sealed = await seal(env, sealedForVoiceCred(row.id), { private_jwk: secret.private_jwk, credential });
  const sl = payload.status?.status_list;
  await env.DB.prepare(
    `UPDATE guarded_voice_credentials
        SET state = 'active', sealed = ?, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL,
            cid = ?, exp = ?, status_uri = ?, status_idx = ?, last_error = NULL, updated_at = ?
      WHERE id = ?`,
  ).bind(sealed, payload.cid, payload.exp, sl?.uri ?? null, sl?.idx ?? null, Date.now(), row.id).run();
}

/**
 * Verifies a DBA voice credential is active, unexpired, and not revoked at devicebasedauth.org.
 * Returns `{ ok: true }` or `{ ok: false, reason }` (and updates D1 state if expired/revoked).
 */
export async function checkVoiceCredActive(env: Env, row: VoiceCredRow): Promise<{ ok: true } | { ok: false; reason: "revoked" | "expired" | "inactive" }> {
  if (row.state !== "active") return { ok: false, reason: row.state === "revoked" ? "revoked" : row.state === "expired" ? "expired" : "inactive" };
  if (row.exp && row.exp <= Math.floor(Date.now() / 1000)) {
    await env.DB.prepare("UPDATE guarded_voice_credentials SET state = 'expired', updated_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
    return { ok: false, reason: "expired" };
  }
  if (row.status_uri && row.status_idx !== null) {
    let revoked = false;
    try {
      revoked = await credentialRevoked(env, row.status_uri, row.status_idx);
    } catch {
      // Fail closed if revocation status cannot be verified.
      throw new ApiError("provider_unavailable", "could not verify credential status at devicebasedauth.org");
    }
    if (revoked) {
      await env.DB.prepare("UPDATE guarded_voice_credentials SET state = 'revoked', updated_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
      return { ok: false, reason: "revoked" };
    }
  }
  return { ok: true };
}

/** HMAC token embedded in guarded-voice webhook URLs to bind callback path + session + leg + event. */
export async function guardedWebhookToken(env: Env, sessionId: string, scope: string): Promise<string> {
  const secret = env.TRANSFORM_KEYS_SECRET || env.TWILIO_AUTH_TOKEN || (env.ENVIRONMENT === "local" ? "subetha-local-only-transform-keys" : "");
  if (!secret) throw new ApiError("provider_unavailable", "guarded-voice webhook signing secret is not configured");
  const key = await crypto.subtle.importKey("raw", utf8.encode(secret) as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(`gv-hook:${sessionId}:${scope}`) as BufferSource));
  return base64urlEncode(mac.slice(0, 16));
}

export async function verifyGuardedWebhookToken(env: Env, sessionId: string, scope: string, token: string): Promise<boolean> {
  if (!token) return false;
  return timingSafeEqual(token, await guardedWebhookToken(env, sessionId, scope));
}

/**
 * Verifies the provider's `X-Twilio-Signature` header on an inbound webhook.
 * - For user-owned DBA credentials: delegates signature check to devicebasedauth.org's Twilio
 *   webhook verifier so SubEtha never holds the user's Twilio Auth Token.
 * - For local/operator Twilio: verifies HMAC-SHA1 directly with `TWILIO_AUTH_TOKEN`.
 */
export async function verifyProviderWebhookSignature(
  env: Env,
  cred: VoiceCredRow | null,
  url: string,
  params: Record<string, string>,
  signature: string | null,
): Promise<boolean> {
  if (!signature) return false;
  if (cred) {
    try {
      const secret = await unseal(env, sealedForVoiceCred(cred.id), cred.sealed);
      const { response } = await signedFetch(
        env,
        secret,
        "POST",
        `${dbaIssuer(env)}/api/v1/twilio/verify-webhook`,
        JSON.stringify({ link: cred.link_id, url, params, signature }),
        5000,
      );
      if (!response.ok) return false;
      const body = (await response.json().catch(() => null)) as { valid?: boolean } | null;
      return body?.valid === true;
    } catch {
      return false;
    }
  }
  if (!env.TWILIO_AUTH_TOKEN) return false;
  return verifyTwilioSignature(env.TWILIO_AUTH_TOKEN, url, params, signature);
}

/**
 * Calls Twilio's Calls API either through devicebasedauth.org's grant-enforcing Twilio proxy
 * (when a user-owned DBA credential is bound) or directly against `TWILIO_API_BASE` (local/mock).
 */
export async function twilioVoiceCall(
  env: Env,
  cred: VoiceCredRow | null,
  path: string,
  formParams: Record<string, string>,
): Promise<{ sid: string; status?: string }> {
  if (cred) {
    const status = await checkVoiceCredActive(env, cred);
    if (!status.ok) throw new ApiError("forbidden", `guarded-voice credential is ${status.reason}`);
    const secret = await unseal(env, sealedForVoiceCred(cred.id), cred.sealed);
    const { response } = await signedFetch(
      env,
      secret,
      "POST",
      `${dbaIssuer(env)}/api/v1/twilio/proxy/${path}`,
      JSON.stringify({ link: cred.link_id, params: formParams }),
      10_000,
    );
    const text = await response.text();
    if (!response.ok) {
      throw new ApiError("provider_unavailable", `Twilio proxy error (${response.status}): ${text.slice(0, 200)}`);
    }
    const parsed = JSON.parse(text) as { sid?: string; status?: string };
    return { sid: String(parsed.sid ?? ""), ...(parsed.status ? { status: parsed.status } : {}) };
  }
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    throw new ApiError("provider_unavailable", "Twilio is not configured");
  }
  const base = (env.TWILIO_API_BASE || "https://api.twilio.com").replace(/\/+$/, "");
  const auth = `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`;
  let r: Response;
  try {
    r = await fetch(`${base}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/${path}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(formParams).toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ApiError("provider_unavailable", "Twilio could not be reached");
  }
  const text = await r.text();
  if (!r.ok) throw new ApiError("provider_unavailable", `Twilio error (${r.status}): ${text.slice(0, 200)}`);
  const parsed = JSON.parse(text) as { sid?: string; status?: string };
  return { sid: String(parsed.sid ?? ""), ...(parsed.status ? { status: parsed.status } : {}) };
}

/** Best-effort hangup of an active Twilio call leg; never throws so cleanup always finishes. */
export async function hangupLegBestEffort(env: Env, cred: VoiceCredRow | null, callSid: string | null): Promise<void> {
  if (!callSid) return;
  await twilioVoiceCall(env, cred, `Calls/${encodeURIComponent(callSid)}.json`, { Status: "completed" }).catch(() => {});
}

/** Update an active Twilio call leg with new TwiML (e.g. hold or conference join). */
export async function updateLegTwiml(env: Env, cred: VoiceCredRow | null, callSid: string, twiml: string): Promise<void> {
  await twilioVoiceCall(env, cred, `Calls/${encodeURIComponent(callSid)}.json`, { Twiml: twiml });
}

/**
 * Callback injected from `guarded-voice.ts` so credential deletion / DBA unlink immediately
 * terminates and settles active sessions using that credential without a circular import.
 */
export type TerminateForCredFn = (env: Env, credId: string, reason: "credential_revoked" | "cancelled") => Promise<number>;
let onCredDropped: TerminateForCredFn | null = null;
export function setCredDropHook(fn: TerminateForCredFn) { onCredDropped = fn; }

/** Terminate active sessions, delete one voice credential, and best-effort revoke it at DBA. */
async function dropVoiceCredential(env: Env, credId: string, reason: "credential_revoked" | "cancelled" = "credential_revoked"): Promise<boolean> {
  const row = await getVoiceCred(env, credId);
  if (!row) return false;
  if (onCredDropped) await onCredDropped(env, credId, reason).catch(() => {});
  await env.DB.prepare("DELETE FROM guarded_voice_credentials WHERE id = ?").bind(credId).run();
  if (row.cid) await unseal(env, sealedForVoiceCred(credId), row.sealed).then((s) => revokeCredential(env, s)).catch(() => false);
  return true;
}

/** Drop every guarded-voice credential for an account (on DBA unlink or account cleanup). */
export async function dropAccountVoiceCredentials(env: Env, accountId: string, reason: "credential_revoked" | "cancelled" = "credential_revoked"): Promise<number> {
  const { results } = await env.DB.prepare("SELECT id FROM guarded_voice_credentials WHERE account_id = ?").bind(accountId).all<{ id: string }>();
  for (const r of results) await dropVoiceCredential(env, r.id, reason);
  return results.length;
}

/** Daily cron: renew active DBA voice credentials expiring within 7 days and expire elapsed ones. */
export async function renewVoiceCredentials(env: Env, now = Date.now()): Promise<{ renewed: number; stopped: number }> {
  let renewed = 0, stopped = 0;
  const nowSec = Math.floor(now / 1000);
  const { results } = await env.DB.prepare("SELECT * FROM guarded_voice_credentials WHERE state = 'active' AND exp IS NOT NULL").all<VoiceCredRow>();
  for (const row of results) {
    if (row.exp! <= nowSec) {
      await env.DB.prepare("UPDATE guarded_voice_credentials SET state = 'expired', updated_at = ? WHERE id = ?").bind(now, row.id).run();
      if (onCredDropped) await onCredDropped(env, row.id, "credential_revoked").catch(() => {});
      stopped++;
      continue;
    }
    if (row.exp! - nowSec > RENEW_WITHIN_S || !row.cid) continue;
    try {
      const secret = await unseal(env, sealedForVoiceCred(row.id), row.sealed);
      const res = await renewCredential(env, secret, row.cid);
      if (res.status === "renewed") {
        const payload = await verifyCredential(env, res.credential, { jkt: row.jkt, dbaAccount: row.dba_account, access: JSON.parse(row.access) as Access }, { cid: row.cid, exp: row.exp! });
        await activateVoiceCred(env, row, res.credential, payload);
        renewed++;
      } else if (res.status === "refused") {
        await env.DB.prepare("UPDATE guarded_voice_credentials SET state = 'needs_approval', last_error = 'renewal refused by devicebasedauth.org', updated_at = ? WHERE id = ?").bind(now, row.id).run();
        if (onCredDropped) await onCredDropped(env, row.id, "credential_revoked").catch(() => {});
        stopped++;
      }
    } catch (e) {
      await env.DB.prepare("UPDATE guarded_voice_credentials SET last_error = ?, updated_at = ? WHERE id = ?").bind(String((e as Error).message ?? e).slice(0, 200), now, row.id).run();
    }
  }
  return { renewed, stopped };
}

export function registerVoiceCredRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.post("/v1/voice/credentials", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    requireTransformKeys(c.env);
    const v = validateVoiceCredSetup(await c.req.json().catch(() => null));
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string }>();
    if (!link) throw new ApiError("forbidden", "link this account to devicebasedauth.org first (POST /v1/dba/link): guarded-voice credentials use your own DBA provider link");
    const now = Date.now();
    const id = `gvc_${ulid()}`;
    const cost = await chargeSetup(c.env, p, accountId, ledgerRef("gvcs", id));
    const access: Access = {
      audience: TWILIO_AUDIENCE,
      action: TWILIO_BRIDGE_ACTION,
      resource: `twilio/link:${v.link}`,
      budget_usd_per_month: v.budget_usd_per_month,
      lifetime_seconds: v.lifetime_days * 86400,
    };
    const { jkt, secret } = await newIdentity();
    const enrollment = await startEnrollment(c.env, await enrollmentRequest(secret, access, link.dba_account, id, `subetha.us guarded-voice ${v.name || id}`));
    await c.env.DB.prepare(
      `INSERT INTO guarded_voice_credentials
        (id, account_id, dba_account, provider, link_id, from_number, name, state, access, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, accountId, link.dba_account, v.provider, v.link, v.from_number, v.name, JSON.stringify(access), jkt,
      await seal(c.env, sealedForVoiceCred(id), { ...secret, poll_url: enrollment.poll_url }),
      enrollment.id, enrollment.approval_url, enrollment.expires_at, now, now,
    ).run();
    await audit(c.env, accountId, actorOf(p), "voice.credential.create", { id, provider: v.provider, link: v.link });
    return c.json({
      ...voiceCredView((await getVoiceCred(c.env, id))!),
      cost_microdollars: cost,
      next: `Approve on devicebasedauth.org (approval_url), then POST /v1/voice/credentials/${id}/finish`,
    }, 202);
  });

  app.post("/v1/voice/credentials/:id/finish", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getVoiceCred(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice credential");
    if (row.state !== "pending") return c.json({ ...voiceCredView(row), cost_microdollars: 0 });
    const cost = await chargeSetup(c.env, p, accountId, ledgerRef("gvcf", row.id, Date.now()));
    const secret = await unseal(c.env, sealedForVoiceCred(row.id), row.sealed);
    const polled = await pollEnrollment(c.env, secret.poll_url!);
    if (polled.status === "pending") return c.json({ ...voiceCredView(row), cost_microdollars: cost });
    if (polled.status !== "approved") {
      await c.env.DB.prepare("UPDATE guarded_voice_credentials SET state = ?, updated_at = ? WHERE id = ?").bind(polled.status, Date.now(), row.id).run();
      return c.json({ ...voiceCredView((await getVoiceCred(c.env, row.id))!), cost_microdollars: cost });
    }
    const payload = await verifyCredential(c.env, polled.credential!, { jkt: row.jkt, dbaAccount: row.dba_account, access: JSON.parse(row.access) as Access });
    await activateVoiceCred(c.env, row, polled.credential!, payload);
    await audit(c.env, accountId, actorOf(p), "voice.credential.activate", { id: row.id, credential: payload.cid });
    return c.json({ ...voiceCredView((await getVoiceCred(c.env, row.id))!), cost_microdollars: cost });
  });

  app.get("/v1/voice/credentials", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const accountId = requireAdmin(await principal(c));
    const { results } = await c.env.DB.prepare("SELECT * FROM guarded_voice_credentials WHERE account_id = ? ORDER BY created_at DESC").bind(accountId).all<VoiceCredRow>();
    return c.json({ credentials: results.map(voiceCredView) });
  });

  app.get("/v1/voice/credentials/:id", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const accountId = requireAdmin(await principal(c));
    const row = await getVoiceCred(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice credential");
    return c.json(voiceCredView(row));
  });

  app.delete("/v1/voice/credentials/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getVoiceCred(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice credential");
    await dropVoiceCredential(c.env, row.id, "credential_revoked");
    await audit(c.env, accountId, actorOf(p), "voice.credential.delete", { id: row.id });
    return c.json({ deleted: true });
  });
}
