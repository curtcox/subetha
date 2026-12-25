// Guarded-voice session model: limits, row types, D1 helpers and session views (see guarded-voice.ts).
import { isTopic } from "@subetha/sdk/protocol";
import { phoneCountry } from "./delivery/destinations.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import type { Env } from "./types.ts";
import { hangupTwiml, holdTwiml, validateAnnouncement, validateJurisdiction, waitingScreenTwiml } from "./guarded-voice-twiml.ts";

const E164_RE = /^\+[1-9]\d{7,14}$/;
export const CATEGORY_RE = /^[a-z0-9][a-z0-9_./-]{0,63}$/;

export const MAX_CONCURRENT_SESSIONS = 3;
export const MAX_SESSIONS_PER_HOUR = 20;
const MIN_DURATION_S = 60;
const MAX_DURATION_S = 900; // 15-minute ceiling for max-duration prepaid holds
const DEFAULT_DURATION_S = 300;
export const MIN_HOLD_TIMEOUT_S = 10;
export const MAX_HOLD_TIMEOUT_S = 300;
const DEFAULT_HOLD_TIMEOUT_S = 60;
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

export const getSession = (env: Env, id: string) =>
  env.DB.prepare("SELECT * FROM guarded_voice_sessions WHERE id = ?").bind(id).first<GuardedVoiceSessionRow>();

export async function requireOwnedSession(env: Env, id: string, accountId: string): Promise<GuardedVoiceSessionRow> {
  const session = await getSession(env, id);
  if (session?.account_id !== accountId) throw new ApiError("not_found", "no such guarded-voice session");
  return session;
}

const maskPhone = (n: string) => (n.length > 6 ? `${n.slice(0, 3)}…${n.slice(-4)}` : "…");

export async function recordEvent(env: Env, sessionId: string, event: string, actor: string, detail?: Record<string, unknown>) {
  await env.DB.prepare("INSERT INTO guarded_voice_events (session_id, event, actor, detail, time) VALUES (?, ?, ?, ?, ?)")
    .bind(sessionId, event, actor, detail ? JSON.stringify(detail) : null, Date.now()).run();
}

export async function listEvents(env: Env, sessionId: string): Promise<Array<{ event: string; actor: string; detail: Record<string, unknown> | null; time: number }>> {
  const { results } = await env.DB.prepare("SELECT id, event, actor, detail, time FROM guarded_voice_events WHERE session_id = ? ORDER BY id ASC LIMIT 200")
    .bind(sessionId).all<SessionEventRow>();
  return results.map((r) => ({ event: r.event, actor: r.actor, detail: r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) : null, time: r.time }));
}

export function sessionView(row: GuardedVoiceSessionRow, events?: Array<{ event: string; actor: string; detail: Record<string, unknown> | null; time: number }>) {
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
export async function publishSessionAlert(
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

export const bad = (message: string) => new ApiError("bad_request", message);

export function validateCreateSession(body: unknown) {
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

/** Replay-protection claim in D1 (`INSERT OR IGNORE`). Returns true if first sight, false if duplicate. */
export async function claimWebhookKey(env: Env, sessionId: string, webhookKey: string, callSid: string | null, seqNum: number | null): Promise<boolean> {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO guarded_voice_webhooks (session_id, webhook_key, call_sid, seq_num, received_at) VALUES (?, ?, ?, ?, ?)")
    .bind(sessionId, webhookKey, callSid, seqNum, Date.now()).run();
  return (r.meta.changes ?? 0) > 0;
}

export const LEG_ORDER: Record<string, number> = {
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

export function currentTwimlFor(session: GuardedVoiceSessionRow): string {
  if (session.state === "ended") return hangupTwiml("This guarded call has ended. Goodbye.");
  if (session.state === "holding") return holdTwiml();
  return waitingScreenTwiml();
}

export async function envSetScreening(env: Env, sessionId: string, status: "passed" | "flagged" | "failed", categories: string[], now: number) {
  await env.DB.prepare("UPDATE guarded_voice_sessions SET screening_status = ?, screening_categories = ?, updated_at = ? WHERE id = ?")
    .bind(status, JSON.stringify(categories), now, sessionId).run();
}

/** Queries on guarded_voice_sessions and guarded_voice_webhooks used outside this module. */
export const sessionQueries = {
  end: (db: D1Database) => db.prepare(`UPDATE guarded_voice_sessions
        SET state = 'ended', end_reason = ?, hold_expires_at = NULL, ended_at = ?, updated_at = ?
      WHERE id = ? AND state != 'ended'`),
  settle: (db: D1Database) => db.prepare("UPDATE guarded_voice_sessions SET settled_micros = ?, billed_minutes = ?, updated_at = ? WHERE id = ?"),
  openForCredential: (db: D1Database) => db.prepare("SELECT * FROM guarded_voice_sessions WHERE credential_id = ? AND state != 'ended'"),
  open: (db: D1Database) => db.prepare("SELECT * FROM guarded_voice_sessions WHERE state != 'ended'"),
  startAnnouncing: (db: D1Database) => db.prepare(`UPDATE guarded_voice_sessions
        SET state = 'announcing', caller_call_sid = ?, protected_call_sid = ?,
            caller_leg_status = 'initiated', protected_leg_status = 'initiated',
            connected_at = ?, max_ends_at = ?, updated_at = ?
      WHERE id = ? AND state = 'created'`),
  hold: (db: D1Database) => db.prepare("UPDATE guarded_voice_sessions SET state = 'holding', hold_expires_at = ?, updated_at = ? WHERE id = ? AND state != 'ended'"),
  advanceConsentState: (db: D1Database) => db.prepare("UPDATE guarded_voice_sessions SET state = ?, updated_at = ? WHERE id = ? AND state IN ('announcing', 'consent_pending')"),
  openOnTopics: (db: D1Database) => db.prepare("SELECT topic FROM guarded_voice_sessions WHERE state != 'ended' AND topic IN (SELECT value FROM json_each(?)) LIMIT 1"),
  countOpenForAccount: (db: D1Database) => db.prepare("SELECT COUNT(*) AS n FROM guarded_voice_sessions WHERE account_id = ? AND state != 'ended'"),
  countCreatedSince: (db: D1Database) => db.prepare("SELECT COUNT(*) AS n FROM guarded_voice_sessions WHERE account_id = ? AND created_at > ?"),
  insert: (db: D1Database) => db.prepare(`INSERT INTO guarded_voice_sessions
          (id, account_id, credential_id, topic, state, caller_number, protected_number, from_number, conference_name,
           jurisdiction, announcement_text, fail_closed_action, max_duration_s, hold_timeout_s,
           reservation_ref, reserved_micros, sku, per_minute_micros, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  recentForAccount: (db: D1Database) => db.prepare("SELECT * FROM guarded_voice_sessions WHERE account_id = ? ORDER BY created_at DESC LIMIT 50"),
  recentOpenForAccount: (db: D1Database) => db.prepare("SELECT * FROM guarded_voice_sessions WHERE account_id = ? AND state != 'ended' ORDER BY created_at DESC LIMIT 50"),
  join: (db: D1Database) => db.prepare("UPDATE guarded_voice_sessions SET state = 'joined', hold_expires_at = NULL, joined_at = ?, updated_at = ? WHERE id = ? AND state != 'ended'"),
  deleteWebhooksBefore: (db: D1Database) => db.prepare("DELETE FROM guarded_voice_webhooks WHERE received_at < ?"),
  /** One leg's answer to the consent prompt (any leg but the caller's is the protected one). */
  setConsent: (db: D1Database, callerLeg: boolean, consent: "granted" | "rejected") => {
    const col = legColumns(callerLeg);
    return db.prepare(`UPDATE guarded_voice_sessions SET ${col.announced} = 1, ${col.consent} = '${consent}', updated_at = ? WHERE id = ? AND state != 'ended'`);
  },
  setLegStatus: (db: D1Database, callerLeg: boolean) => {
    const col = legColumns(callerLeg);
    return db.prepare(`UPDATE guarded_voice_sessions SET ${col.seq} = ?, ${col.status} = ?, updated_at = ? WHERE id = ?`);
  },
};

function legColumns(callerLeg: boolean) {
  return callerLeg
    ? { announced: "announcement_caller_done", consent: "consent_caller", seq: "caller_seq", status: "caller_leg_status" }
    : { announced: "announcement_protected_done", consent: "consent_protected", seq: "protected_seq", status: "protected_leg_status" };
}
