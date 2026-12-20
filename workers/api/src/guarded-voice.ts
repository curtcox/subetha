// P2PMFA guarded-line two-way voice bridge (docs/guarded-voice.md, docs/p2pmfa-dependencies.md).
//
// Core invariants:
// 1. Explicit call/session state machine:
//      created -> announcing -> consent_pending -> screening -> (holding <-> screening) -> joined -> ended
//    (`ended` is terminal; out-of-order or duplicate webhooks never regress state.)
// 2. Transport consent & jurisdiction disclosure: BOTH caller and protected person must hear the
//    announcement and explicitly consent (DTMF 1) BEFORE any screening, transcription, model
//    processing, or two-way conference join can occur.
// 3. No covert recording, no voiceprints, and no stored third-party audio or raw transcripts.
// 4. Fail-closed screening: any flag, error, timeout, or provider outage during screening moves
//    the call to `holding` (or `ended` if `fail_closed_action: "end"`) and never permits `join`.
// 5. Prepaid max-duration cost holds (`AccountDO.reserve`), settled to actual billed minutes on
//    completion/hangup/timeout/budget exhaustion/cancellation/revocation (never exceeding reserve).
// 6. Abuse limits: concurrent session cap, hourly session cap, max duration ceiling, circuit
//    breaker, country check, and agent-browser exclusion for sensitive actions.
import type { Context, Hono } from "hono";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { isTopic, ulid } from "@subetha/sdk/protocol";
import { accountTier, audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { checkTelephonyCircuit } from "./cron.ts";
import { dbaIssuer } from "./dba.ts";
import { parseCountries, phoneCountry } from "./delivery/destinations.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { idempotent } from "./idempotency.ts";
import { emitMetric } from "./telemetry.ts";
import { signedFetch, unseal } from "./transform-keys.ts";
import { MODERATION, type PrincipalFn, type TransformRow, type Vars } from "./transforms.ts";
import type { Env } from "./types.ts";
import {
  checkVoiceCredActive, getVoiceCred, guardedWebhookToken, hangupLegBestEffort,
  registerVoiceCredRoutes, requireGuardedVoiceEnabled, sealedForVoiceCred, setCredDropHook,
  twilioVoiceCall, updateLegTwiml, verifyGuardedWebhookToken, verifyProviderWebhookSignature,
  type VoiceCredRow,
} from "./guarded-voice-creds.ts";
import {
  announcementTwiml, hangupTwiml, holdTwiml, joinConferenceTwiml, validateAnnouncement,
  validateJurisdiction, waitingScreenTwiml,
} from "./guarded-voice-twiml.ts";
import { ledgerRef } from "./ledger-refs.ts";

const PRICES = prices as unknown as PriceTable;
const E164_RE = /^\+[1-9]\d{7,14}$/;
const CATEGORY_RE = /^[a-z0-9][a-z0-9_./-]{0,63}$/;

export const MAX_CONCURRENT_SESSIONS = 3;
export const MAX_SESSIONS_PER_HOUR = 20;
export const MIN_DURATION_S = 60;
export const MAX_DURATION_S = 900; // 15-minute ceiling for max-duration prepaid holds
export const DEFAULT_DURATION_S = 300;
export const MIN_HOLD_TIMEOUT_S = 10;
export const MAX_HOLD_TIMEOUT_S = 300;
export const DEFAULT_HOLD_TIMEOUT_S = 60;
export const WEBHOOK_REPLAY_TTL_MS = 24 * 3_600_000;

export type SessionState = "created" | "announcing" | "consent_pending" | "screening" | "holding" | "joined" | "ended";
export type EndReason =
  | "completed"
  | "caller_hangup"
  | "protected_hangup"
  | "consent_rejected"
  | "announcement_failed"
  | "screening_flagged"
  | "screening_failed"
  | "hold_timeout"
  | "budget_exhausted"
  | "provider_outage"
  | "cancelled"
  | "credential_revoked";
export type Leg = "caller" | "protected";

export interface GuardedVoiceSessionRow {
  id: string;
  account_id: string;
  credential_id: string | null;
  topic: string | null;
  state: SessionState;
  end_reason: EndReason | null;
  caller_number: string;
  protected_number: string;
  from_number: string;
  conference_name: string;
  caller_call_sid: string | null;
  protected_call_sid: string | null;
  caller_leg_status: string | null;
  protected_leg_status: string | null;
  caller_seq: number;
  protected_seq: number;
  jurisdiction: string;
  announcement_text: string;
  announcement_caller_done: number;
  announcement_protected_done: number;
  consent_caller: "pending" | "granted" | "rejected";
  consent_protected: "pending" | "granted" | "rejected";
  screening_mode: string;
  fail_closed_action: "hold" | "end";
  screening_status: "pending" | "passed" | "flagged" | "failed";
  screening_categories: string | null;
  recording_allowed: number;
  voiceprints_allowed: number;
  audio_storage_allowed: number;
  max_duration_s: number;
  hold_timeout_s: number;
  hold_expires_at: number | null;
  max_ends_at: number | null;
  reservation_ref: string;
  reserved_micros: number;
  settled_micros: number | null;
  sku: string;
  per_minute_micros: number;
  billed_minutes: number;
  connected_at: number | null;
  joined_at: number | null;
  ended_at: number | null;
  created_at: number;
  updated_at: number;
}

interface SessionEventRow {
  id: number;
  event: string;
  actor: string;
  detail: string | null;
  time: number;
}

const getSession = (env: Env, id: string) =>
  env.DB.prepare("SELECT * FROM guarded_voice_sessions WHERE id = ?").bind(id).first<GuardedVoiceSessionRow>();

const maskPhone = (n: string) => (n.length > 6 ? `${n.slice(0, 3)}…${n.slice(-4)}` : "…");

async function recordEvent(env: Env, sessionId: string, event: string, actor: string, detail?: Record<string, unknown>) {
  await env.DB.prepare("INSERT INTO guarded_voice_events (session_id, event, actor, detail, time) VALUES (?, ?, ?, ?, ?)")
    .bind(sessionId, event, actor, detail ? JSON.stringify(detail) : null, Date.now()).run();
}

async function listEvents(env: Env, sessionId: string): Promise<Array<{ event: string; actor: string; detail: Record<string, unknown> | null; time: number }>> {
  const { results } = await env.DB.prepare("SELECT id, event, actor, detail, time FROM guarded_voice_events WHERE session_id = ? ORDER BY id ASC LIMIT 200")
    .bind(sessionId).all<SessionEventRow>();
  return results.map((r) => ({ event: r.event, actor: r.actor, detail: r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) : null, time: r.time }));
}

function sessionView(row: GuardedVoiceSessionRow, events?: Array<{ event: string; actor: string; detail: Record<string, unknown> | null; time: number }>) {
  return {
    id: row.id,
    state: row.state,
    end_reason: row.end_reason,
    credential_id: row.credential_id,
    topic: row.topic,
    caller: {
      number: maskPhone(row.caller_number),
      call_sid: row.caller_call_sid,
      leg_status: row.caller_leg_status,
      announcement_done: !!row.announcement_caller_done,
      consent: row.consent_caller,
    },
    protected: {
      number: maskPhone(row.protected_number),
      call_sid: row.protected_call_sid,
      leg_status: row.protected_leg_status,
      announcement_done: !!row.announcement_protected_done,
      consent: row.consent_protected,
    },
    jurisdiction: row.jurisdiction,
    announcement_text: row.announcement_text,
    screening: {
      mode: row.screening_mode,
      fail_closed_action: row.fail_closed_action,
      status: row.screening_status,
      categories: row.screening_categories ? (JSON.parse(row.screening_categories) as string[]) : [],
    },
    privacy: {
      recording: false,
      voiceprints: false,
      stored_third_party_audio: false,
    },
    limits: {
      max_duration_s: row.max_duration_s,
      hold_timeout_s: row.hold_timeout_s,
      hold_expires_at: row.hold_expires_at,
      max_ends_at: row.max_ends_at,
    },
    billing: {
      sku: row.sku,
      reserved_micros: row.reserved_micros,
      settled_micros: row.settled_micros,
      per_minute_micros: row.per_minute_micros,
      billed_minutes: row.billed_minutes,
    },
    connected_at: row.connected_at,
    joined_at: row.joined_at,
    ended_at: row.ended_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(events ? { events } : {}),
  };
}

/** Publish a thin, metadata-only status/runbook alert to the session's SubEtha topic (never audio/transcripts). */
async function publishSessionAlert(
  env: Env,
  session: GuardedVoiceSessionRow,
  event: string,
  priority: number,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!session.topic) return;
  const payload = {
    session_id: session.id,
    event,
    state: session.state,
    ...(session.end_reason ? { end_reason: session.end_reason } : {}),
    screening_status: session.screening_status,
    recording: false,
    voiceprints: false,
    ...extra,
  };
  await topicStub(env, session.topic).publish({
    envelope: {
      topic: session.topic,
      title: `Guarded line: ${event}`,
      message: JSON.stringify(payload),
      priority,
      tags: ["guarded-voice", event.replace(/[^a-z0-9_-]/gi, "-").slice(0, 48)],
    } as never,
    caller: { accountId: session.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
    autoCreateOwner: null,
    idempotencyKey: `gv:${session.id}:${event}:${Date.now()}`,
    bodyHash: `${session.id}:${event}`,
    dryRun: false,
    // Never recursively dial voice/sms loops for internal session status unless subscribed explicitly to other transports
    route: { mode: "any", maxCost: null, deny: ["voice"], allow: null },
  }).catch(() => {});
}

const bad = (message: string) => new ApiError("bad_request", message);

function validateCreateSession(body: unknown) {
  const v = body as Record<string, unknown>;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("expected a JSON object");
  // Hard privacy & consent guardrails: reject any attempt to disable consent or enable covert recording.
  for (const forbidden of ["record", "recording", "voiceprints", "store_audio", "skip_announcement", "skip_consent"]) {
    if (v[forbidden]) {
      throw bad(`${forbidden} is not allowed: covert recording, voiceprints, stored third-party audio, and unannounced calls are prohibited`);
    }
  }
  const allowed = [
    "caller_number", "protected_number", "credential_id", "topic", "jurisdiction", "announcement",
    "max_duration_s", "hold_timeout_s", "fail_closed_action", "auto_connect",
    "record", "recording", "voiceprints", "store_audio", "skip_announcement", "skip_consent",
  ];
  const unknown = Object.keys(v).filter((k) => !allowed.includes(k));
  if (unknown.length) throw bad(`unknown fields: ${unknown.join(", ")}`);

  if (typeof v.caller_number !== "string" || !E164_RE.test(v.caller_number) || !phoneCountry(v.caller_number)) {
    throw bad("caller_number must be a supported E.164 phone number");
  }
  if (typeof v.protected_number !== "string" || !E164_RE.test(v.protected_number) || !phoneCountry(v.protected_number)) {
    throw bad("protected_number must be a supported E.164 phone number");
  }
  if (v.caller_number === v.protected_number) {
    throw bad("caller_number and protected_number must be distinct");
  }
  if (v.credential_id !== undefined && v.credential_id !== null && (typeof v.credential_id !== "string" || !/^gvc_[0-9A-Za-z_-]{10,64}$/.test(v.credential_id))) {
    throw bad("credential_id must be a guarded-voice credential id (gvc_…)");
  }
  if (v.topic !== undefined && v.topic !== null && (typeof v.topic !== "string" || !isTopic(v.topic))) {
    throw bad("topic must be a valid SubEtha topic");
  }
  const jurisdiction = validateJurisdiction(v.jurisdiction);
  const announcement = validateAnnouncement(v.announcement, jurisdiction);
  const maxDuration = v.max_duration_s === undefined ? DEFAULT_DURATION_S : v.max_duration_s;
  if (!Number.isInteger(maxDuration) || (maxDuration as number) < MIN_DURATION_S || (maxDuration as number) > MAX_DURATION_S) {
    throw bad(`max_duration_s must be an integer between ${MIN_DURATION_S} and ${MAX_DURATION_S}`);
  }
  const holdTimeout = v.hold_timeout_s === undefined ? DEFAULT_HOLD_TIMEOUT_S : v.hold_timeout_s;
  if (!Number.isInteger(holdTimeout) || (holdTimeout as number) < MIN_HOLD_TIMEOUT_S || (holdTimeout as number) > MAX_HOLD_TIMEOUT_S) {
    throw bad(`hold_timeout_s must be an integer between ${MIN_HOLD_TIMEOUT_S} and ${MAX_HOLD_TIMEOUT_S}`);
  }
  const failClosedAction = (v.fail_closed_action ?? "hold") as string;
  if (failClosedAction !== "hold" && failClosedAction !== "end") {
    throw bad("fail_closed_action must be hold or end");
  }
  return {
    caller_number: v.caller_number,
    protected_number: v.protected_number,
    credential_id: (v.credential_id as string | undefined) ?? null,
    topic: (v.topic as string | undefined) ?? null,
    jurisdiction,
    announcement,
    max_duration_s: maxDuration as number,
    hold_timeout_s: holdTimeout as number,
    fail_closed_action: failClosedAction as "hold" | "end",
    auto_connect: v.auto_connect === true,
  };
}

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
export async function terminateSessionsForCredential(env: Env, credId: string, reason: "credential_revoked" | "cancelled"): Promise<number> {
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
async function connectSession(env: Env, session: GuardedVoiceSessionRow, actor: string): Promise<{ session: GuardedVoiceSessionRow; duplicate: boolean }> {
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
async function holdSession(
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
async function runDbaScreeningSnippet(env: Env, session: GuardedVoiceSessionRow, textSnippet: string): Promise<{ verdict: "pass" | "flag" | "error"; categories: string[] }> {
  // Prefer the topic's active moderation transform credential if configured; otherwise fall back to the session's DBA credential.
  let secret: { private_jwk: JsonWebKey; credential?: string } | null = null;
  if (session.topic) {
    const xf = await env.DB.prepare("SELECT * FROM topic_transforms WHERE topic = ? AND state = 'active'").bind(session.topic).first<TransformRow>();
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

/** Replay-protection claim in D1 (`INSERT OR IGNORE`). Returns true if first sight, false if duplicate. */
async function claimWebhookKey(env: Env, sessionId: string, webhookKey: string, callSid: string | null, seqNum: number | null): Promise<boolean> {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO guarded_voice_webhooks (session_id, webhook_key, call_sid, seq_num, received_at) VALUES (?, ?, ?, ?, ?)")
    .bind(sessionId, webhookKey, callSid, seqNum, Date.now()).run();
  return (r.meta.changes ?? 0) > 0;
}

const LEG_ORDER: Record<string, number> = {
  queued: 1,
  initiated: 2,
  ringing: 3,
  "in-progress": 4,
  answered: 4,
  completed: 5,
  busy: 5,
  failed: 5,
  "no-answer": 5,
  canceled: 5,
};

function currentTwimlFor(session: GuardedVoiceSessionRow): string {
  if (session.state === "ended") return hangupTwiml("This guarded call has ended. Goodbye.");
  if (session.state === "holding") return holdTwiml();
  return waitingScreenTwiml();
}

export function registerGuardedVoiceRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  registerVoiceCredRoutes(app, principal);

  // ---------------- create session ----------------
  app.post("/v1/voice/sessions", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    return idempotent(c, accountId, async () => {
      const v = validateCreateSession(await c.req.json().catch(() => null));

      // Account state, country opt-in, circuit breaker, and abuse limits.
      const acct = await c.env.DB.prepare("SELECT paused, frozen_since, telephony_countries FROM accounts WHERE id = ?")
        .bind(accountId).first<{ paused: number; frozen_since: number | null; telephony_countries: string | null }>();
      if (!acct) throw new ApiError("not_found", "account not found");
      if (acct.paused) throw new ApiError("topic_paused", "account is paused");
      if (acct.frozen_since) throw new ApiError("insufficient_balance", "account is frozen; add funds first");
      const allowedCountries = parseCountries(JSON.parse(acct.telephony_countries ?? "[]")) ?? [];
      for (const num of [v.caller_number, v.protected_number]) {
        const country = phoneCountry(num);
        if (country && country !== "US" && !allowedCountries.includes(country)) {
          throw new ApiError("forbidden", `telephony destination country ${country} is not enabled on this account`);
        }
      }
      const circuit = await checkTelephonyCircuit(c.env, accountId);
      if (circuit) throw new ApiError("provider_unavailable", `telephony circuit breaker is active: ${circuit}`);

      const now = Date.now();
      const [activeCount, hourCount] = await Promise.all([
        c.env.DB.prepare("SELECT COUNT(*) AS n FROM guarded_voice_sessions WHERE account_id = ? AND state != 'ended'").bind(accountId).first<{ n: number }>(),
        c.env.DB.prepare("SELECT COUNT(*) AS n FROM guarded_voice_sessions WHERE account_id = ? AND created_at > ?").bind(accountId, now - 3_600_000).first<{ n: number }>(),
      ]);
      if ((activeCount?.n ?? 0) >= MAX_CONCURRENT_SESSIONS) {
        throw new ApiError("rate_limited", `at most ${MAX_CONCURRENT_SESSIONS} concurrent guarded-voice sessions are allowed per account`);
      }
      if ((hourCount?.n ?? 0) >= MAX_SESSIONS_PER_HOUR) {
        throw new ApiError("rate_limited", `at most ${MAX_SESSIONS_PER_HOUR} guarded-voice sessions per hour are allowed per account`);
      }

      // Topic ownership check (if thin runbook alerts are requested).
      if (v.topic) {
        const meta = await topicStub(c.env, v.topic).getMeta();
        if (!meta || meta.owner !== accountId) throw new ApiError("forbidden", "topic must belong to your account");
      }

      // Provider credential resolution: DBA-linked user credential or operator/local Twilio.
      let cred: VoiceCredRow | null = null;
      let fromNumber: string;
      let sku: "guarded_voice_bridge_minute" | "guarded_voice_hosted_minute";
      if (v.credential_id) {
        cred = await getVoiceCred(c.env, v.credential_id);
        if (!cred || cred.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice credential");
        const status = await checkVoiceCredActive(c.env, cred);
        if (!status.ok) throw new ApiError("forbidden", `guarded-voice credential is ${status.reason}; approve a new credential first`);
        fromNumber = cred.from_number;
        sku = "guarded_voice_bridge_minute";
      } else {
        if (!c.env.TWILIO_ACCOUNT_SID || !c.env.TWILIO_AUTH_TOKEN || !c.env.TWILIO_FROM) {
          throw new ApiError("bad_request", "credential_id (a devicebasedauth.org Twilio credential) is required");
        }
        fromNumber = c.env.TWILIO_FROM;
        sku = "guarded_voice_hosted_minute";
      }

      // Prepaid maximum-duration cost hold (PLAN §8 rule 3: reserve before acting).
      const tier = await accountTier(c.env, accountId);
      const perMinuteMicros = actionPriceMicros(PRICES, sku, tier);
      const maxMinutes = Math.ceil(v.max_duration_s / 60);
      const reserveMicros = perMinuteMicros * maxMinutes;
      const id = `gv_${ulid()}`;
      const reservationRef = ledgerRef("gv", id);
      const token = p.kind === "token" ? p : null;
      const res = await accountStub(c.env, accountId).reserve(
        reserveMicros,
        reservationRef,
        token?.tokenId ?? null,
        token ? { tokenDaily: token.caps.daily, tokenTotal: token.caps.total } : {},
        "telephony",
        `sku=${sku}`,
      );
      if (!res.ok) {
        if (res.code === "insufficient_balance") {
          throw new ApiError("insufficient_balance", "balance cannot cover the maximum-duration guarded-voice hold", { required_microdollars: reserveMicros });
        }
        throw new ApiError(res.cap === "account_paused" ? "topic_paused" : "spend_cap_exceeded", res.cap === "account_paused" ? "account is paused" : `spend cap reached: ${res.cap}`);
      }

      const conferenceName = `subetha-${id}`;
      await c.env.DB.prepare(
        `INSERT INTO guarded_voice_sessions
          (id, account_id, credential_id, topic, state, caller_number, protected_number, from_number, conference_name,
           jurisdiction, announcement_text, fail_closed_action, max_duration_s, hold_timeout_s,
           reservation_ref, reserved_micros, sku, per_minute_micros, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id, accountId, v.credential_id, v.topic, v.caller_number, v.protected_number, fromNumber, conferenceName,
        v.jurisdiction, v.announcement, v.fail_closed_action, v.max_duration_s, v.hold_timeout_s,
        reservationRef, reserveMicros, sku, perMinuteMicros, now, now,
      ).run();

      const actor = actorOf(p);
      await recordEvent(c.env, id, "session.created", actor, { jurisdiction: v.jurisdiction, max_duration_s: v.max_duration_s, reserved_micros: reserveMicros });
      await audit(c.env, accountId, actor, "voice.session.create", { id, jurisdiction: v.jurisdiction, reserved_micros: reserveMicros });

      let session = (await getSession(c.env, id))!;
      if (v.auto_connect) {
        session = (await connectSession(c.env, session, actor)).session;
      }
      return c.json(sessionView(session, await listEvents(c.env, id)), 201);
    });
  });

  // ---------------- list & get sessions ----------------
  app.get("/v1/voice/sessions", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const accountId = requireAdmin(await principal(c));
    const stateFilter = c.req.query("state");
    const sql = stateFilter === "active"
      ? "SELECT * FROM guarded_voice_sessions WHERE account_id = ? AND state != 'ended' ORDER BY created_at DESC LIMIT 50"
      : "SELECT * FROM guarded_voice_sessions WHERE account_id = ? ORDER BY created_at DESC LIMIT 50";
    const { results } = await c.env.DB.prepare(sql).bind(accountId).all<GuardedVoiceSessionRow>();
    const sessions = await Promise.all(results.map((r) => enforceSessionLimits(c.env, r)));
    return c.json({ sessions: sessions.map((s) => sessionView(s)) });
  });

  app.get("/v1/voice/sessions/:id", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const accountId = requireAdmin(await principal(c));
    const row = await getSession(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
    const fresh = await enforceSessionLimits(c.env, row);
    return c.json(sessionView(fresh, await listEvents(c.env, fresh.id)));
  });

  // ---------------- connect (idempotent) ----------------
  app.post("/v1/voice/sessions/:id/connect", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getSession(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
    const { session, duplicate } = await connectSession(c.env, row, actorOf(p));
    return c.json(sessionView(session, await listEvents(c.env, session.id)), 200, duplicate ? { "x-duplicate": "1" } : {});
  });

  // ---------------- fail-closed screening ----------------
  app.post("/v1/voice/sessions/:id/screen", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getSession(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
    const current = await enforceSessionLimits(c.env, row);
    if (current.state === "ended") throw new ApiError("conflict", `session already ended (${current.end_reason ?? "ended"})`);

    // HARD INVARIANT: both parties must hear the announcement AND grant consent BEFORE any
    // transcription, model processing, or screening can begin.
    if (
      !current.announcement_caller_done ||
      !current.announcement_protected_done ||
      current.consent_caller !== "granted" ||
      current.consent_protected !== "granted"
    ) {
      throw new ApiError(
        "conflict",
        "cannot start screening or model processing before both caller and protected person hear the announcement and consent",
        { code: "consent_required" },
      );
    }

    const body = (await c.req.json().catch(() => null)) as {
      verdict?: unknown;
      text_snippet?: unknown;
      categories?: unknown;
      runbook_id?: unknown;
    } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("expected a screening payload");
    const runbookId = typeof body.runbook_id === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(body.runbook_id) ? body.runbook_id : undefined;

    // Charge one fail-closed screening check (prepaid).
    const tier = await accountTier(c.env, accountId);
    const screenPrice = actionPriceMicros(PRICES, "guarded_voice_screen", tier);
    const token = p.kind === "token" ? p : null;
    const charge = await accountStub(c.env, accountId).charge(
      screenPrice,
      ledgerRef("gvscr", current.id, ulid()),
      token?.tokenId ?? null,
      token ? { tokenDaily: token.caps.daily, tokenTotal: token.caps.total } : {},
      false,
      "sku=guarded_voice_screen",
    );
    if (!charge.ok) {
      // Budget exhaustion during screening fails closed!
      await finalizeSession(c.env, current, "budget_exhausted", actorOf(p));
      throw new ApiError("insufficient_balance", "balance exhausted during screening; session terminated", { required_microdollars: screenPrice });
    }

    let verdict: "pass" | "flag" | "error";
    let categories: string[] = [];
    if (typeof body.text_snippet === "string" && body.text_snippet.trim()) {
      // Ephemeral check through DBA moderation broker — text_snippet is NEVER persisted or logged.
      const res = await runDbaScreeningSnippet(c.env, current, body.text_snippet);
      verdict = res.verdict;
      categories = res.categories;
    } else if (body.verdict === "pass" || body.verdict === "flag" || body.verdict === "error") {
      verdict = body.verdict;
      if (Array.isArray(body.categories)) {
        categories = body.categories.filter((x): x is string => typeof x === "string" && CATEGORY_RE.test(x)).slice(0, 16);
      }
    } else {
      throw bad("provide either verdict ('pass' | 'flag' | 'error') or text_snippet");
    }

    const now = Date.now();
    const actor = actorOf(p);
    if (verdict === "pass") {
      await envSetScreening(c.env, current.id, "passed", [], now);
      await recordEvent(c.env, current.id, "screening.passed", actor, { ...(runbookId ? { runbook_id: runbookId } : {}) });
      const updated = (await getSession(c.env, current.id))!;
      await publishSessionAlert(c.env, updated, "screening.passed", 3, runbookId ? { runbook_id: runbookId } : {});
      return c.json({ ...sessionView(updated, await listEvents(c.env, current.id)), cost_microdollars: screenPrice });
    }

    // Fail-closed: both "flag" and "error" block joining and move to holding (or ended).
    const status = verdict === "flag" ? "flagged" : "failed";
    const endReason: EndReason = verdict === "flag" ? "screening_flagged" : "screening_failed";
    await envSetScreening(c.env, current.id, status, categories, now);
    const refreshed = (await getSession(c.env, current.id))!;

    if (refreshed.fail_closed_action === "end") {
      const ended = await finalizeSession(c.env, refreshed, endReason, actor, {
        detail: { screening_status: status, categories, ...(runbookId ? { runbook_id: runbookId } : {}) },
      });
      return c.json({ ...sessionView(ended, await listEvents(c.env, current.id)), cost_microdollars: screenPrice });
    }

    const held = await holdSession(c.env, refreshed, actor, {
      reason: verdict === "flag"
        ? "Safety screening flagged this call. Please hold while the protected party reviews."
        : "Safety screening could not be completed. Please hold while the protected party reviews.",
      eventName: verdict === "flag" ? "screening.flagged" : "screening.failed_closed",
      categories,
      runbookId,
    });
    return c.json({ ...sessionView(held.session, await listEvents(c.env, current.id)), cost_microdollars: screenPrice });
  });

  // ---------------- hold (idempotent) ----------------
  app.post("/v1/voice/sessions/:id/hold", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getSession(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string; hold_timeout_s?: number };
    let holdTimeoutS: number | undefined;
    if (body.hold_timeout_s !== undefined) {
      if (!Number.isInteger(body.hold_timeout_s) || body.hold_timeout_s < MIN_HOLD_TIMEOUT_S || body.hold_timeout_s > MAX_HOLD_TIMEOUT_S) {
        throw bad(`hold_timeout_s must be ${MIN_HOLD_TIMEOUT_S}–${MAX_HOLD_TIMEOUT_S}`);
      }
      holdTimeoutS = body.hold_timeout_s;
    }
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 200) : undefined;
    const { session, duplicate } = await holdSession(c.env, row, actorOf(p), { reason, holdTimeoutS });
    return c.json(sessionView(session, await listEvents(c.env, session.id)), 200, duplicate ? { "x-duplicate": "1" } : {});
  });

  // ---------------- join (idempotent, fail-closed) ----------------
  app.post("/v1/voice/sessions/:id/join", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getSession(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
    const current = await enforceSessionLimits(c.env, row);
    if (current.state === "ended") throw new ApiError("conflict", `session already ended (${current.end_reason ?? "ended"})`);
    if (current.state === "joined") {
      return c.json(sessionView(current, await listEvents(c.env, current.id)), 200, { "x-duplicate": "1" });
    }
    if (!current.announcement_caller_done || !current.announcement_protected_done) {
      throw new ApiError("conflict", "both parties must finish hearing the disclosure announcement before joining", { code: "announcement_incomplete" });
    }
    if (current.consent_caller !== "granted" || current.consent_protected !== "granted") {
      throw new ApiError("conflict", "both caller and protected person must explicitly consent before joining", { code: "consent_required" });
    }
    if (current.screening_status !== "passed") {
      throw new ApiError("conflict", `fail-closed screening has not passed (current status: ${current.screening_status})`, { code: "screening_not_passed" });
    }
    if (!current.caller_call_sid || !current.protected_call_sid) {
      throw new ApiError("conflict", "both call legs must be connected before joining");
    }

    const cred = current.credential_id ? await getVoiceCred(c.env, current.credential_id) : null;
    const base = c.env.BASE_URL.replace(/\/+$/, "");
    const statusTok = await guardedWebhookToken(c.env, current.id, "status:conference");
    const statusUrl = `${base}/v1/hooks/twilio/guarded/${current.id}/status?leg=conference&t=${encodeURIComponent(statusTok)}`;
    const confTwiml = joinConferenceTwiml(current.conference_name, statusUrl);

    try {
      await Promise.all([
        updateLegTwiml(c.env, cred, current.caller_call_sid, confTwiml),
        updateLegTwiml(c.env, cred, current.protected_call_sid, confTwiml),
      ]);
    } catch (e) {
      await finalizeSession(c.env, current, "provider_outage", actorOf(p), { detail: { phase: "join", error: String((e as Error).message ?? e).slice(0, 200) } });
      throw new ApiError("provider_unavailable", "voice provider failed while joining conference; session terminated");
    }

    const now = Date.now();
    await c.env.DB.prepare("UPDATE guarded_voice_sessions SET state = 'joined', hold_expires_at = NULL, joined_at = ?, updated_at = ? WHERE id = ? AND state != 'ended'")
      .bind(now, now, current.id).run();
    const updated = (await getSession(c.env, current.id))!;
    await recordEvent(c.env, current.id, "session.joined", actorOf(p), { conference: current.conference_name, recording: false });
    await publishSessionAlert(c.env, updated, "joined", 3);
    return c.json(sessionView(updated, await listEvents(c.env, current.id)));
  });

  // ---------------- end (idempotent; always allowed even if feature flag is off) ----------------
  app.post("/v1/voice/sessions/:id/end", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getSession(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
    const alreadyEnded = row.state === "ended";
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const reason: EndReason = body.reason === "completed" ? "completed" : "cancelled";
    const ended = alreadyEnded ? row : await finalizeSession(c.env, row, reason, actorOf(p));
    return c.json(sessionView(ended, await listEvents(c.env, ended.id)), 200, alreadyEnded ? { "x-duplicate": "1" } : {});
  });

  // ---------------- Twilio webhooks (auth + replay + sequence protection) ----------------
  const twimlResp = (c: Context<Vars>, body = "<Response/>") => c.body(body, 200, { "content-type": "text/xml" });

  async function verifyGuardedTwilioHook(c: Context<Vars>, event: string): Promise<{ session: GuardedVoiceSessionRow; leg: string; params: Record<string, string>; replayKey: string }> {
    const sessionId = c.req.param("id") ?? "";
    const leg = c.req.query("leg") ?? "";
    const tok = c.req.query("t") ?? "";
    if (!["caller", "protected", "conference"].includes(leg)) throw new ApiError("forbidden", "invalid leg");
    if (!(await verifyGuardedWebhookToken(c.env, sessionId, `${event}:${leg}`, tok))) {
      throw new ApiError("forbidden", "invalid webhook token");
    }
    const session = await getSession(c.env, sessionId);
    if (!session) throw new ApiError("not_found", "no such guarded-voice session");

    const form = await c.req.formData();
    const params: Record<string, string> = {};
    form.forEach((v, k) => { params[k] = String(v); });
    const reqUrl = new URL(c.req.url);
    const url = `${c.env.BASE_URL.replace(/\/+$/, "")}${reqUrl.pathname}${reqUrl.search}`;
    const cred = session.credential_id ? await getVoiceCred(c.env, session.credential_id) : null;
    const valid = await verifyProviderWebhookSignature(c.env, cred, url, params, c.req.header("x-twilio-signature") ?? null);
    if (!valid) throw new ApiError("unauthorized", "bad Twilio signature");

    // Verify CallSid matches the expected session leg (when present) to block cross-session injection.
    if (leg === "caller" && session.caller_call_sid && params.CallSid && params.CallSid !== session.caller_call_sid) {
      throw new ApiError("forbidden", "CallSid does not match session caller leg");
    }
    if (leg === "protected" && session.protected_call_sid && params.CallSid && params.CallSid !== session.protected_call_sid) {
      throw new ApiError("forbidden", "CallSid does not match session protected leg");
    }

    const idemHeader = c.req.header("i-twilio-idempotency-token");
    const replayKey = idemHeader
      ? `hdr:${idemHeader.slice(0, 128)}`
      : `${event}:${leg}:${params.CallSid ?? ""}:${params.SequenceNumber ?? ""}:${params.CallStatus ?? ""}:${params.Digits ?? ""}:${params.StatusCallbackEvent ?? ""}`;
    return { session, leg, params, replayKey };
  }

  app.post("/v1/hooks/twilio/guarded/:id/consent", async (c) => {
    const { session, leg, params, replayKey } = await verifyGuardedTwilioHook(c, "consent");
    if (leg !== "caller" && leg !== "protected") throw new ApiError("forbidden");
    const seq = params.SequenceNumber !== undefined && /^\d+$/.test(params.SequenceNumber) ? Number(params.SequenceNumber) : null;
    const firstSight = await claimWebhookKey(c.env, session.id, replayKey, params.CallSid ?? null, seq);
    if (!firstSight) return twimlResp(c, currentTwimlFor(session));

    const current = await enforceSessionLimits(c.env, session);
    if (current.state === "ended") return twimlResp(c, hangupTwiml("This guarded call has ended. Goodbye."));

    const digits = (params.Digits ?? "").trim();
    const now = Date.now();
    if (digits !== "1") {
      const col = leg === "caller" ? "consent_caller" : "consent_protected";
      const annCol = leg === "caller" ? "announcement_caller_done" : "announcement_protected_done";
      await c.env.DB.prepare(`UPDATE guarded_voice_sessions SET ${annCol} = 1, ${col} = 'rejected', updated_at = ? WHERE id = ? AND state != 'ended'`)
        .bind(now, current.id).run();
      await finalizeSession(c.env, (await getSession(c.env, current.id))!, "consent_rejected", `webhook:${leg}`, { detail: { leg, digits: digits || "none" } });
      return twimlResp(c, hangupTwiml("Consent was not granted. Ending this call now. Goodbye."));
    }

    const annCol = leg === "caller" ? "announcement_caller_done" : "announcement_protected_done";
    const conCol = leg === "caller" ? "consent_caller" : "consent_protected";
    await c.env.DB.prepare(`UPDATE guarded_voice_sessions SET ${annCol} = 1, ${conCol} = 'granted', updated_at = ? WHERE id = ? AND state != 'ended'`)
      .bind(now, current.id).run();
    const after = (await getSession(c.env, current.id))!;
    const bothConsented =
      after.announcement_caller_done === 1 &&
      after.announcement_protected_done === 1 &&
      after.consent_caller === "granted" &&
      after.consent_protected === "granted";
    const nextState: SessionState = bothConsented ? "screening" : "consent_pending";
    if (after.state === "announcing" || after.state === "consent_pending") {
      await c.env.DB.prepare("UPDATE guarded_voice_sessions SET state = ?, updated_at = ? WHERE id = ? AND state IN ('announcing', 'consent_pending')")
        .bind(nextState, now, current.id).run();
    }
    const updated = (await getSession(c.env, current.id))!;
    await recordEvent(c.env, current.id, "consent.granted", `webhook:${leg}`, { leg, both_consented: bothConsented });
    if (bothConsented) await publishSessionAlert(c.env, updated, "consent.complete", 3);
    return twimlResp(c, waitingScreenTwiml());
  });

  app.post("/v1/hooks/twilio/guarded/:id/announcement-failed", async (c) => {
    const { session, leg, params, replayKey } = await verifyGuardedTwilioHook(c, "announcement-failed");
    if (leg !== "caller" && leg !== "protected") throw new ApiError("forbidden");
    const firstSight = await claimWebhookKey(c.env, session.id, replayKey, params.CallSid ?? null, null);
    if (!firstSight) return twimlResp(c, currentTwimlFor(session));

    const current = await enforceSessionLimits(c.env, session);
    if (current.state === "ended") return twimlResp(c, hangupTwiml("This guarded call has ended. Goodbye."));
    await finalizeSession(c.env, current, "announcement_failed", `webhook:${leg}`, { detail: { leg, reason: "gather_timeout_or_failed" } });
    return twimlResp(c, hangupTwiml("Consent disclosure could not be completed. Ending this call now. Goodbye."));
  });

  app.post("/v1/hooks/twilio/guarded/:id/status", async (c) => {
    const { session, leg, params, replayKey } = await verifyGuardedTwilioHook(c, "status");
    const seq = params.SequenceNumber !== undefined && /^\d+$/.test(params.SequenceNumber) ? Number(params.SequenceNumber) : null;
    const firstSight = await claimWebhookKey(c.env, session.id, replayKey, params.CallSid ?? null, seq);
    if (!firstSight) return twimlResp(c);

    const current = await enforceSessionLimits(c.env, session);
    const status = (params.CallStatus ?? params.StatusCallbackEvent ?? "").toLowerCase();
    const dur = Math.max(0, Number(params.CallDuration ?? 0) || 0);

    // Conference end event.
    if (leg === "conference") {
      if (status === "conference-end" || status === "end") {
        await finalizeSession(c.env, current, "completed", "webhook:conference", { callDurationS: dur });
      }
      return twimlResp(c);
    }

    // Monotonic SequenceNumber & status-order protection so out-of-order webhooks never regress state.
    const prevSeq = leg === "caller" ? current.caller_seq : current.protected_seq;
    const prevStatus = leg === "caller" ? current.caller_leg_status : current.protected_leg_status;
    if (seq !== null && seq <= prevSeq) {
      await recordEvent(c.env, current.id, "webhook.out_of_order_ignored", `webhook:${leg}`, { leg, seq, prev_seq: prevSeq, status });
      return twimlResp(c);
    }
    if (prevStatus && (LEG_ORDER[status] ?? 0) < (LEG_ORDER[prevStatus] ?? 0)) {
      await recordEvent(c.env, current.id, "webhook.out_of_order_ignored", `webhook:${leg}`, { leg, status, prev_status: prevStatus });
      return twimlResp(c);
    }

    const seqCol = leg === "caller" ? "caller_seq" : "protected_seq";
    const statusCol = leg === "caller" ? "caller_leg_status" : "protected_leg_status";
    const nextSeq = seq !== null ? seq : prevSeq + 1;
    await c.env.DB.prepare(`UPDATE guarded_voice_sessions SET ${seqCol} = ?, ${statusCol} = ?, updated_at = ? WHERE id = ?`)
      .bind(nextSeq, status || prevStatus, Date.now(), current.id).run();

    if (current.state === "ended") return twimlResp(c);

    // Budget / max-duration check.
    if (dur >= current.max_duration_s) {
      await finalizeSession(c.env, current, "budget_exhausted", `webhook:${leg}`, { callDurationS: dur, detail: { leg, status } });
      return twimlResp(c);
    }

    // Terminal leg failure before announcement/consent completes → announcement_failed.
    if (status === "failed" || status === "busy" || status === "no-answer" || status === "canceled") {
      const done = leg === "caller" ? current.announcement_caller_done : current.announcement_protected_done;
      const reason: EndReason = !done ? "announcement_failed" : leg === "caller" ? "caller_hangup" : "protected_hangup";
      await finalizeSession(c.env, current, reason, `webhook:${leg}`, { callDurationS: dur, detail: { leg, status } });
      return twimlResp(c);
    }

    // Normal party hangup (`completed`) terminates the whole guarded session and settles the hold.
    if (status === "completed") {
      const reason: EndReason = leg === "caller" ? "caller_hangup" : "protected_hangup";
      await finalizeSession(c.env, current, reason, `webhook:${leg}`, { callDurationS: dur, detail: { leg, status } });
      return twimlResp(c);
    }

    await recordEvent(c.env, current.id, "leg.status", `webhook:${leg}`, { leg, status, ...(seq !== null ? { seq } : {}) });
    return twimlResp(c);
  });
}

async function envSetScreening(env: Env, sessionId: string, status: "passed" | "flagged" | "failed", categories: string[], now: number) {
  await env.DB.prepare("UPDATE guarded_voice_sessions SET screening_status = ?, screening_categories = ?, updated_at = ? WHERE id = ?")
    .bind(status, JSON.stringify(categories), now, sessionId).run();
}
