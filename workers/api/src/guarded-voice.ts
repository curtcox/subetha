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
import type { Hono } from "hono";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { ulid } from "@subetha/sdk/protocol";
import { accountQueries, accountTier, audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { checkTelephonyCircuit } from "./cron.ts";
import { parseCountries, phoneCountry } from "./delivery/destinations.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { idempotent } from "./idempotency.ts";
import { type PrincipalFn, type Vars } from "./transforms.ts";
import {
  checkVoiceCredActive, getVoiceCred, guardedWebhookToken, registerVoiceCredRoutes,
  requireGuardedVoiceEnabled, updateLegTwiml, type VoiceCredRow,
} from "./guarded-voice-creds.ts";
import { joinConferenceTwiml } from "./guarded-voice-twiml.ts";
import { ledgerRef } from "./ledger-refs.ts";
import {
  CATEGORY_RE, MAX_CONCURRENT_SESSIONS, MAX_SESSIONS_PER_HOUR, MIN_HOLD_TIMEOUT_S,
  MAX_HOLD_TIMEOUT_S, type EndReason, type GuardedVoiceSessionRow, getSession, requireOwnedSession,
  recordEvent, listEvents, sessionView, publishSessionAlert, bad, validateCreateSession,
  envSetScreening,
} from "./guarded-voice-sessions.ts";
import {
  finalizeSession, requireActiveOwnedSession, enforceSessionLimits, connectSession, holdSession,
  runDbaScreeningSnippet,
} from "./guarded-voice-lifecycle.ts";
import { registerGuardedVoiceHooks } from "./guarded-voice-hooks.ts";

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
      const acct = await accountQueries.deliveryControls(c.env.DB)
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
    const row = await requireOwnedSession(c.env, c.req.param("id"), requireAdmin(await principal(c)));
    const fresh = await enforceSessionLimits(c.env, row);
    return c.json(sessionView(fresh, await listEvents(c.env, fresh.id)));
  });

  // ---------------- connect (idempotent) ----------------
  app.post("/v1/voice/sessions/:id/connect", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const row = await requireOwnedSession(c.env, c.req.param("id"), requireAdmin(p));
    const { session, duplicate } = await connectSession(c.env, row, actorOf(p));
    return c.json(sessionView(session, await listEvents(c.env, session.id)), 200, duplicate ? { "x-duplicate": "1" } : {});
  });

  // ---------------- fail-closed screening ----------------
  app.post("/v1/voice/sessions/:id/screen", async (c) => {
    requireGuardedVoiceEnabled(c.env);
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const current = await requireActiveOwnedSession(c.env, c.req.param("id"), accountId);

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
    const row = await requireOwnedSession(c.env, c.req.param("id"), requireAdmin(p));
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
    const current = await requireActiveOwnedSession(c.env, c.req.param("id"), requireAdmin(p));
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
    const row = await requireOwnedSession(c.env, c.req.param("id"), requireAdmin(p));
    const alreadyEnded = row.state === "ended";
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const reason: EndReason = body.reason === "completed" ? "completed" : "cancelled";
    const ended = alreadyEnded ? row : await finalizeSession(c.env, row, reason, actorOf(p));
    return c.json(sessionView(ended, await listEvents(c.env, ended.id)), 200, alreadyEnded ? { "x-duplicate": "1" } : {});
  });

  registerGuardedVoiceHooks(app);
}
