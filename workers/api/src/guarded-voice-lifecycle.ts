// Guarded-voice session lifecycle: cost-hold settlement, finalization, limits, connect, hold and screening.
import { transformQueries } from "./transform-queries.ts";
import { ulid } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { dbaIssuer } from "./dba.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import { emitMetric } from "./telemetry.ts";
import { signedFetch, unseal } from "./transform-keys.ts";
import { MODERATION, type TransformRow } from "./transforms.ts";
import type { Env } from "./types.ts";
import {
  checkVoiceCredActive, getVoiceCred, guardedWebhookToken, hangupLegBestEffort, sealedForVoiceCred,
  setCredDropHook, twilioVoiceCall, updateLegTwiml,
} from "./guarded-voice-creds.ts";
import { announcementTwiml, holdTwiml } from "./guarded-voice-twiml.ts";
import {
  CATEGORY_RE, WEBHOOK_REPLAY_TTL_MS, type EndReason, type Leg, type GuardedVoiceSessionRow,
  getSession, recordEvent, publishSessionAlert, requireOwnedSession,
} from "./guarded-voice-sessions.ts";

/** Settle (or release if 0 minutes) the session's prepaid cost hold, idempotently. */
async function settleSessionHold(env: Env, session: GuardedVoiceSessionRow, billedMinutes: number): Promise<number> {
  if (session.settled_micros !== null) return session.settled_micros;
  const clampedMinutes = Math.max(0, billedMinutes);
  const actual = Math.min(session.reserved_micros, clampedMinutes * session.per_minute_micros);
  if (actual === 0) {
    await accountStub(env, session.account_id).release(session.reservation_ref);
  } else {
    await accountStub(env, session.account_id).settle(session.reservation_ref, actual);
  }
  emitMetric(env, {
    accountId: session.account_id,
    event: "guarded_voice",
    transport: "voice",
    sku: session.sku,
    revenueMicros: actual,
    units: clampedMinutes,
    outcome: session.end_reason ?? "ended",
  });
  return actual;
}

/**
 * Transitions a session to terminal `ended` idempotently:
 * - Hangs up both Twilio legs (best effort, never throws)
 * - Settles or releases the prepaid reservation (capped at reserved_micros)
 * - Records event & publishes a thin alert to the session's topic
 */
export async function finalizeSession(
  env: Env,
  session: GuardedVoiceSessionRow,
  reason: EndReason,
  actor: string,
  opts: { callDurationS?: number; detail?: Record<string, unknown>; skipHangup?: boolean } = {},
): Promise<GuardedVoiceSessionRow> {
  const fresh = (await getSession(env, session.id)) ?? session;
  if (fresh.state === "ended") return fresh;

  const now = Date.now();
  const cred = fresh.credential_id ? await getVoiceCred(env, fresh.credential_id) : null;
  if (!opts.skipHangup) {
    await Promise.all([
      hangupLegBestEffort(env, cred, fresh.caller_call_sid),
      hangupLegBestEffort(env, cred, fresh.protected_call_sid),
    ]);
  }

  // Compute billed minutes: 0 if the call never connected or failed before answering; otherwise ceil(elapsed / 60).
  const neverAnswered =
    !fresh.connected_at ||
    reason === "provider_outage" ||
    (reason === "announcement_failed" && (opts.callDurationS ?? 0) === 0 && !fresh.announcement_caller_done && !fresh.announcement_protected_done) ||
    (reason === "cancelled" && fresh.state === "created");
  let billedMinutes = 0;
  if (!neverAnswered) {
    const elapsedS = Math.max(0, Math.ceil((now - fresh.connected_at!) / 1000), opts.callDurationS ?? 0);
    billedMinutes = Math.max(1, Math.ceil(Math.min(elapsedS, fresh.max_duration_s) / 60));
  }

  // Atomically mark ended (WHERE state != 'ended') so concurrent webhooks/ends settle once.
  const upd = await env.DB.prepare(
    `UPDATE guarded_voice_sessions
        SET state = 'ended', end_reason = ?, hold_expires_at = NULL, ended_at = ?, updated_at = ?
      WHERE id = ? AND state != 'ended'`,
  ).bind(reason, now, now, fresh.id).run();
  if (!upd.meta.changes) {
    return (await getSession(env, fresh.id)) ?? fresh;
  }

  const settled = await settleSessionHold(env, { ...fresh, end_reason: reason }, billedMinutes);
  await env.DB.prepare("UPDATE guarded_voice_sessions SET settled_micros = ?, billed_minutes = ?, updated_at = ? WHERE id = ?")
    .bind(settled, billedMinutes, now, fresh.id).run();

  const updated = (await getSession(env, fresh.id))!;
  await recordEvent(env, fresh.id, "session.ended", actor, {
    reason,
    billed_minutes: billedMinutes,
    settled_micros: settled,
    ...(opts.detail ?? {}),
  });
  await audit(env, fresh.account_id, actor, "voice.session.end", { id: fresh.id, reason, settled_micros: settled });
  await publishSessionAlert(env, updated, `ended.${reason}`, reason === "completed" ? 3 : 4, {
    billed_minutes: billedMinutes,
    settled_micros: settled,
  });
  return updated;
}

/** Terminate every active session using a revoked or deleted credential. */
async function terminateSessionsForCredential(env: Env, credId: string, reason: "credential_revoked" | "cancelled"): Promise<number> {
  const { results } = await env.DB.prepare("SELECT * FROM guarded_voice_sessions WHERE credential_id = ? AND state != 'ended'")
    .bind(credId).all<GuardedVoiceSessionRow>();
  for (const s of results) await finalizeSession(env, s, reason, "system", { detail: { credential_id: credId } });
  return results.length;
}

setCredDropHook(terminateSessionsForCredential);

/**
 * Enforces runtime limits on an active session before any read or transition:
 * - Hold timeout (`hold_expires_at` elapsed while `holding`) → `hold_timeout`
 * - Max duration / prepaid budget cap (`max_ends_at` elapsed) → `budget_exhausted`
 * - DBA credential revoked or expired → `credential_revoked`
 */
export async function enforceSessionLimits(env: Env, session: GuardedVoiceSessionRow, now = Date.now()): Promise<GuardedVoiceSessionRow> {
  if (session.state === "ended") return session;
  if (session.state === "holding" && session.hold_expires_at !== null && now >= session.hold_expires_at) {
    return finalizeSession(env, session, "hold_timeout", "system");
  }
  if (session.max_ends_at !== null && now >= session.max_ends_at) {
    return finalizeSession(env, session, "budget_exhausted", "system", { callDurationS: session.max_duration_s });
  }
  if (session.credential_id) {
    const cred = await getVoiceCred(env, session.credential_id);
    if (!cred) return finalizeSession(env, session, "credential_revoked", "system");
    const status = await checkVoiceCredActive(env, cred);
    if (!status.ok) return finalizeSession(env, session, "credential_revoked", "system", { detail: { credential_state: status.reason } });
  }
  return session;
}

export async function requireActiveOwnedSession(env: Env, id: string, accountId: string): Promise<GuardedVoiceSessionRow> {
  const session = await enforceSessionLimits(env, await requireOwnedSession(env, id, accountId));
  if (session.state === "ended") throw new ApiError("conflict", `session already ended (${session.end_reason ?? "ended"})`);
  return session;
}

/** Daily cron helper: sweep overdue guarded-voice sessions and old webhook replay keys. */
export async function sweepExpiredVoiceSessions(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare("SELECT * FROM guarded_voice_sessions WHERE state != 'ended'").all<GuardedVoiceSessionRow>();
  let ended = 0;
  for (const s of results) {
    const after = await enforceSessionLimits(env, s, now);
    if (after.state === "ended") { ended++; continue; }
    // Orphaned `created` sessions never connected within 15 minutes are cancelled and refunded.
    if (after.state === "created" && now - after.created_at > 15 * 60_000) {
      await finalizeSession(env, after, "cancelled", "system", { detail: { reason: "unconnected_timeout" } });
      ended++;
    }
  }
  await env.DB.prepare("DELETE FROM guarded_voice_webhooks WHERE received_at < ?").bind(now - WEBHOOK_REPLAY_TTL_MS).run();
  return ended;
}

/** Transition `created` -> `announcing` by dialing both legs with mandatory consent disclosure TwiML. */
export async function connectSession(env: Env, session: GuardedVoiceSessionRow, actor: string): Promise<{ session: GuardedVoiceSessionRow; duplicate: boolean }> {
  const current = await enforceSessionLimits(env, session);
  if (current.state === "ended") throw new ApiError("conflict", `session already ended (${current.end_reason ?? "ended"})`);
  if (current.state !== "created") return { session: current, duplicate: true };

  const cred = current.credential_id ? await getVoiceCred(env, current.credential_id) : null;
  if (current.credential_id && !cred) {
    await finalizeSession(env, current, "credential_revoked", actor);
    throw new ApiError("forbidden", "guarded-voice credential was removed");
  }

  const base = env.BASE_URL.replace(/\/+$/, "");
  const hookUrl = async (event: string, leg: Leg) => {
    const t = await guardedWebhookToken(env, current.id, `${event}:${leg}`);
    return `${base}/v1/hooks/twilio/guarded/${current.id}/${event}?leg=${leg}&t=${encodeURIComponent(t)}`;
  };

  let callerSid: string | null = null;
  let protectedSid: string | null = null;
  try {
    const [cConsent, cFail, cStatus, pConsent, pFail, pStatus] = await Promise.all([
      hookUrl("consent", "caller"),
      hookUrl("announcement-failed", "caller"),
      hookUrl("status", "caller"),
      hookUrl("consent", "protected"),
      hookUrl("announcement-failed", "protected"),
      hookUrl("status", "protected"),
    ]);
    const cCall = await twilioVoiceCall(env, cred, "Calls.json", {
      To: current.caller_number,
      From: current.from_number,
      Twiml: announcementTwiml(current.announcement_text, cConsent, cFail),
      TimeLimit: String(current.max_duration_s),
      StatusCallback: cStatus,
      StatusCallbackEvent: "initiated ringing answered completed",
    });
    callerSid = cCall.sid || `CA_${ulid()}`;
    const pCall = await twilioVoiceCall(env, cred, "Calls.json", {
      To: current.protected_number,
      From: current.from_number,
      Twiml: announcementTwiml(current.announcement_text, pConsent, pFail),
      TimeLimit: String(current.max_duration_s),
      StatusCallback: pStatus,
      StatusCallbackEvent: "initiated ringing answered completed",
    });
    protectedSid = pCall.sid || `CA_${ulid()}`;
  } catch (e) {
    // Provider outage on either leg: hang up any created leg, fail cleanly, and release full hold.
    await Promise.all([hangupLegBestEffort(env, cred, callerSid), hangupLegBestEffort(env, cred, protectedSid)]);
    await finalizeSession(env, current, "provider_outage", actor, {
      detail: { error: String((e as Error).message ?? e).slice(0, 200) },
      skipHangup: true,
    });
    throw new ApiError("provider_unavailable", "voice provider could not establish the guarded-line legs; reservation released");
  }

  const now = Date.now();
  const maxEndsAt = now + current.max_duration_s * 1000;
  await env.DB.prepare(
    `UPDATE guarded_voice_sessions
        SET state = 'announcing', caller_call_sid = ?, protected_call_sid = ?,
            caller_leg_status = 'initiated', protected_leg_status = 'initiated',
            connected_at = ?, max_ends_at = ?, updated_at = ?
      WHERE id = ? AND state = 'created'`,
  ).bind(callerSid, protectedSid, now, maxEndsAt, now, current.id).run();

  const updated = (await getSession(env, current.id))!;
  await recordEvent(env, current.id, "session.connected", actor, {
    caller_call_sid: callerSid,
    protected_call_sid: protectedSid,
    max_ends_at: maxEndsAt,
  });
  await publishSessionAlert(env, updated, "announcing", 3);
  return { session: updated, duplicate: false };
}

/** Transition active session to `holding` idempotently. */
export async function holdSession(
  env: Env,
  session: GuardedVoiceSessionRow,
  actor: string,
  opts: { reason?: string; holdTimeoutS?: number; eventName?: string; categories?: string[]; runbookId?: string } = {},
): Promise<{ session: GuardedVoiceSessionRow; duplicate: boolean }> {
  const current = await enforceSessionLimits(env, session);
  if (current.state === "ended") throw new ApiError("conflict", `session already ended (${current.end_reason ?? "ended"})`);
  if (current.state === "holding" && !opts.eventName) return { session: current, duplicate: true };

  const timeoutS = opts.holdTimeoutS ?? current.hold_timeout_s;
  const now = Date.now();
  const holdExpiresAt = now + timeoutS * 1000;
  const cred = current.credential_id ? await getVoiceCred(env, current.credential_id) : null;
  const twiml = holdTwiml(opts.reason);

  // Move active legs onto neutral hold TwiML (best effort per connected leg; provider error fails closed).
  try {
    const updates: Promise<void>[] = [];
    if (current.caller_call_sid) updates.push(updateLegTwiml(env, cred, current.caller_call_sid, twiml));
    if (current.protected_call_sid) updates.push(updateLegTwiml(env, cred, current.protected_call_sid, twiml));
    await Promise.all(updates);
  } catch (e) {
    await finalizeSession(env, current, "provider_outage", actor, { detail: { phase: "hold", error: String((e as Error).message ?? e).slice(0, 200) } });
    throw new ApiError("provider_unavailable", "voice provider failed while placing call on hold; session terminated");
  }

  await env.DB.prepare("UPDATE guarded_voice_sessions SET state = 'holding', hold_expires_at = ?, updated_at = ? WHERE id = ? AND state != 'ended'")
    .bind(holdExpiresAt, now, current.id).run();
  const updated = (await getSession(env, current.id))!;
  await recordEvent(env, current.id, opts.eventName ?? "session.held", actor, {
    hold_expires_at: holdExpiresAt,
    ...(opts.categories?.length ? { categories: opts.categories } : {}),
    ...(opts.runbookId ? { runbook_id: opts.runbookId } : {}),
  });
  await publishSessionAlert(env, updated, opts.eventName ?? "holding", opts.categories?.length ? 5 : 4, {
    hold_expires_at: holdExpiresAt,
    ...(opts.categories?.length ? { categories: opts.categories } : {}),
    ...(opts.runbookId ? { runbook_id: opts.runbookId } : {}),
  });
  return { session: updated, duplicate: false };
}

/**
 * Run a fail-closed screening check via devicebasedauth.org's moderation broker.
 * Never persists `textSnippet`. Any error, timeout, missing credential, or malformed response
 * returns `{ verdict: "error", categories: ["screening_unavailable"] }` (strictly fail-closed).
 */
export async function runDbaScreeningSnippet(env: Env, session: GuardedVoiceSessionRow, textSnippet: string): Promise<{ verdict: "pass" | "flag" | "error"; categories: string[] }> {
  // Prefer the topic's active moderation transform credential if configured; otherwise fall back to the session's DBA credential.
  let secret: { private_jwk: JsonWebKey; credential?: string } | null = null;
  if (session.topic) {
    const xf = await transformQueries.activeByTopic(env.DB).bind(session.topic).first<TransformRow>();
    if (xf) {
      try { secret = await unseal(env, session.topic, xf.sealed); } catch { secret = null; }
    }
  }
  if (!secret && session.credential_id) {
    const cred = await getVoiceCred(env, session.credential_id);
    if (cred && cred.state === "active") {
      try { secret = await unseal(env, sealedForVoiceCred(cred.id), cred.sealed); } catch { secret = null; }
    }
  }
  if (!secret?.credential) return { verdict: "error", categories: ["screening_credential_unavailable"] };

  try {
    const { response } = await signedFetch(
      env,
      secret,
      "POST",
      `${dbaIssuer(env)}${MODERATION.path}`,
      JSON.stringify({ model: MODERATION.model, input: textSnippet.slice(0, 4000) }),
      10_000,
    );
    if (!response.ok) return { verdict: "error", categories: [`screening_http_${response.status}`] };
    const data = (await response.json().catch(() => null)) as { results?: Array<{ flagged?: boolean; categories?: Record<string, boolean>; category_scores?: Record<string, number> }> } | null;
    const first = data?.results?.[0];
    if (!first || typeof first.flagged !== "boolean") return { verdict: "error", categories: ["screening_invalid_response"] };
    const flaggedCats = Object.entries(first.categories ?? {}).filter(([, v]) => v === true).map(([k]) => k).filter((k) => CATEGORY_RE.test(k));
    const highScores = Object.entries(first.category_scores ?? {}).filter(([, s]) => typeof s === "number" && s >= 0.8).map(([k]) => k).filter((k) => CATEGORY_RE.test(k));
    const categories = [...new Set([...flaggedCats, ...highScores])];
    if (first.flagged || categories.length > 0) {
      return { verdict: "flag", categories: categories.length ? categories : ["flagged"] };
    }
    return { verdict: "pass", categories: [] };
  } catch {
    return { verdict: "error", categories: ["screening_timeout_or_error"] };
  }
}
