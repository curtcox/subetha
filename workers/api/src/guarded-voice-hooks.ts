// Twilio webhooks for guarded-voice sessions (auth + replay + sequence protection).
import type { Context, Hono } from "hono";
import { ApiError } from "./errors.ts";
import { type Vars } from "./transforms.ts";
import {
  getVoiceCred, verifyGuardedWebhookToken, verifyProviderWebhookSignature,
} from "./guarded-voice-creds.ts";
import { hangupTwiml, waitingScreenTwiml } from "./guarded-voice-twiml.ts";
import {
  type SessionState, type EndReason, type GuardedVoiceSessionRow, getSession, recordEvent,
  publishSessionAlert, claimWebhookKey, LEG_ORDER, currentTwimlFor,
} from "./guarded-voice-sessions.ts";
import { finalizeSession, enforceSessionLimits } from "./guarded-voice-lifecycle.ts";

export function registerGuardedVoiceHooks(app: Hono<Vars>) {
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
