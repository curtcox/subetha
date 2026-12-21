// Adversarial & acceptance tests for the P2PMFA guarded-line two-way voice bridge
// (docs/guarded-voice.md, docs/p2pmfa-dependencies.md).
//
// Covers: feature gate, DBA-linked user credentials, fake provider signatures, duplicate and
// out-of-order webhooks, consent/announcement invariants, failed announcements, rejected consent,
// party hangup, fail-closed screening, idempotent connect/hold/join/end, hold timeout, budget
// exhaustion, abuse limits, provider outage, cancellation/revocation cleanup, and the full
// consented staged-scam acceptance flow.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import { twilioSignature } from "../src/delivery/twilio.ts";
import { renewVoiceCredentials } from "../src/guarded-voice-creds.ts";
import { sweepExpiredVoiceSessions } from "../src/guarded-voice-lifecycle.ts";
import { MAX_CONCURRENT_SESSIONS } from "../src/guarded-voice-sessions.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, publishStatus } from "./dba.ts";
import { fakeDba, owner } from "./fake-broker.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const ENABLED_ENV: Env = { ...E, GUARDED_VOICE_ENABLED: "true" };

afterEach(() => vi.unstubAllGlobals());

/** Invoke the Worker directly with GUARDED_VOICE_ENABLED=true while keeping SELF.fetch default-off. */
async function callEnabled(path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const req = new Request(`${BASE}${path}`, init);
  const res = await app.fetch(req, ENABLED_ENV, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

interface MockTwilioCall {
  path: string;
  params: Record<string, string>;
  via: "direct" | "dba_proxy";
}

function extractHookUrl(twiml: string, kind: "consent" | "announcement-failed"): string {
  const re = kind === "consent" ? /action="([^"]+)"/ : /<Redirect method="POST">([^<]+)<\/Redirect>/;
  const m = re.exec(twiml);
  if (!m) throw new Error(`missing ${kind} URL in TwiML: ${twiml}`);
  return m[1]!.replace(/&amp;/g, "&");
}

function setupMockTwilio(opts: {
  failCallNumber?: number;
  failUpdates?: boolean;
  failAfterCreates?: number;
} = {}) {
  const calls: MockTwilioCall[] = [];
  let createCount = 0;
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin === "https://api.twilio.com") {
      const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      const isCreate = url.pathname.endsWith("/Calls.json");
      calls.push({ path: url.pathname, params, via: "direct" });
      if (isCreate) {
        createCount++;
        if (opts.failCallNumber === createCount || (opts.failAfterCreates !== undefined && createCount > opts.failAfterCreates)) {
          return new Response("Twilio upstream 503", { status: 503 });
        }
        return Response.json({ sid: `CA_test_${createCount}`, status: "queued" });
      }
      if (opts.failUpdates) return new Response("Twilio update error", { status: 500 });
      return Response.json({ sid: url.pathname.split("/").pop()!.replace(".json", ""), status: params.Status ?? "in-progress" });
    }
    return realFetch(input, init);
  });
  return { calls };
}

/** Post a signed Twilio form webhook to the enabled Worker. */
async function postTwilioHook(
  fullUrl: string,
  params: Record<string, string>,
  opts: { signature?: string; idempotencyToken?: string; tamperUrl?: string } = {},
): Promise<Response> {
  const sig = opts.signature ?? (await twilioSignature(E.TWILIO_AUTH_TOKEN!, fullUrl, params));
  const u = new URL(opts.tamperUrl ?? fullUrl);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    "x-twilio-signature": sig,
    ...(opts.idempotencyToken ? { "i-twilio-idempotency-token": opts.idempotencyToken } : {}),
  };
  return callEnabled(`${u.pathname}${u.search}`, {
    method: "POST",
    headers,
    body: new URLSearchParams(params).toString(),
  });
}

async function createAndConnect(token: string, topic?: string, extra: Record<string, unknown> = {}) {
  const res = await callEnabled("/v1/voice/sessions", {
    method: "POST",
    headers: auth(token),
    body: JSON.stringify({
      caller_number: "+14155550101",
      protected_number: "+14155550102",
      ...(topic ? { topic } : {}),
      max_duration_s: 180,
      hold_timeout_s: 30,
      auto_connect: true,
      ...extra,
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Record<string, any>;
}

describe("guarded-line voice bridge", () => {
  it("returns 404 on every session operation for a different account", async () => {
    const owner = await bootstrap("gvowner", 5);
    const other = await bootstrap("gvother", 5);
    const session = await createAndConnect(owner.token, undefined, { auto_connect: false });
    const path = `/v1/voice/sessions/${session.id}`;

    expect((await callEnabled(path, { headers: auth(other.token) })).status).toBe(404);
    for (const action of ["connect", "screen", "hold", "join", "end"]) {
      expect((await callEnabled(`${path}/${action}`, { method: "POST", headers: auth(other.token) })).status).toBe(404);
    }
    const owned = await callEnabled(path, { headers: auth(owner.token) });
    expect(owned.status).toBe(200);
    expect(await owned.json()).toMatchObject({ id: session.id, state: "created" });
  });

  it("is feature-gated off by default until legal review completes", async () => {
    const a = await bootstrap("gvoff", 5);
    const before = await balance(a.token);

    const cfg = (await (await SELF.fetch(`${BASE}/v1/config`)).json()) as { telephony: Record<string, boolean> };
    expect(cfg.telephony.guarded_voice).toBe(false);

    const st = (await (await SELF.fetch(`${BASE}/v1/status`)).json()) as { transports: Record<string, boolean> };
    expect(st.transports.guarded_voice).toBe(false);

    const r1 = await SELF.fetch(`${BASE}/v1/voice/sessions`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ caller_number: "+14155550101", protected_number: "+14155550102" }),
    });
    expect(r1.status).toBe(403);
    expect(await r1.json()).toMatchObject({ error: "forbidden", code: "guarded_voice_disabled" });

    const r2 = await SELF.fetch(`${BASE}/v1/voice/credentials`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ link: "lnk_0123456789ABCDEF", from_number: "+14155550100" }),
    });
    expect(r2.status).toBe(403);
    expect(await balance(a.token)).toBe(before);
  });

  it("rejects covert recording, voiceprints, stored audio, raw provider secrets, and agent browsers", async () => {
    const a = await owner("gvguard");

    // Privacy & consent guardrails on session creation
    for (const badField of [
      { record: true },
      { recording: true },
      { voiceprints: true },
      { store_audio: true },
      { skip_announcement: true },
      { skip_consent: true },
      { announcement: "hello there without the magic word" },
      { jurisdiction: "MARS" },
    ]) {
      const r = await callEnabled("/v1/voice/sessions", {
        method: "POST",
        headers: auth(a.token),
        body: JSON.stringify({ caller_number: "+14155550101", protected_number: "+14155550102", ...badField }),
      });
      expect(r.status).toBe(400);
    }

    // Rejects raw Twilio Account SID / Auth Token on credential setup
    const rawCred = await callEnabled("/v1/voice/credentials", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ link: "lnk_0123456789ABCDEF", from_number: "+14155550100", auth_token: "super-secret" }),
    });
    expect(rawCred.status).toBe(400);

    // Agent browsers cannot enroll credentials or start guarded voice calls
    const agentRes = await callEnabled("/v1/voice/sessions", {
      method: "POST",
      headers: auth(a.token, { "Signature-Agent": '"https://chatgpt.com"' }),
      body: JSON.stringify({ caller_number: "+14155550101", protected_number: "+14155550102" }),
    });
    expect(agentRes.status).toBe(403);
    expect(await agentRes.json()).toMatchObject({ code: "agent_not_allowed" });
  });

  it("rejects fake provider signatures, tampered tokens, and cross-session CallSids", async () => {
    const twilio = setupMockTwilio();
    const a = await bootstrap("gvsig", 5);
    const s = await createAndConnect(a.token);

    const callerCreate = twilio.calls[0]!;
    const consentUrl = extractHookUrl(callerCreate.params.Twiml!, "consent");
    const statusUrl = callerCreate.params.StatusCallback!;

    // 1. Missing X-Twilio-Signature
    const u = new URL(consentUrl);
    const noSig = await callEnabled(`${u.pathname}${u.search}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ CallSid: s.caller.call_sid, Digits: "1" }).toString(),
    });
    expect(noSig.status).toBe(401);

    // 2. Forged X-Twilio-Signature
    const badSig = await postTwilioHook(consentUrl, { CallSid: s.caller.call_sid, Digits: "1" }, { signature: "ZmFrZV9zaWc=" });
    expect(badSig.status).toBe(401);

    // 3. Tampered URL HMAC token `?t=`
    const badTokUrl = consentUrl.replace(/t=[^&]+/, "t=tampered_token");
    const badTok = await postTwilioHook(badTokUrl, { CallSid: s.caller.call_sid, Digits: "1" });
    expect(badTok.status).toBe(403);

    // 4. Cross-session / wrong CallSid injection (even with a valid signature!)
    const wrongSid = await postTwilioHook(statusUrl, { CallSid: "CA_someone_else", CallStatus: "completed", SequenceNumber: "2" });
    expect(wrongSid.status).toBe(403);

    // Session state must be completely untouched
    const check = (await (await callEnabled(`/v1/voice/sessions/${s.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(check.state).toBe("announcing");
    expect(check.caller.consent).toBe("pending");
  });

  it("handles duplicate and out-of-order webhooks idempotently without state regression", async () => {
    const twilio = setupMockTwilio();
    const a = await bootstrap("gvdup", 5);
    const s = await createAndConnect(a.token);

    const callerConsentUrl = extractHookUrl(twilio.calls[0]!.params.Twiml!, "consent");
    const callerStatusUrl = twilio.calls[0]!.params.StatusCallback!;

    // First consent webhook with I-Twilio-Idempotency-Token
    const c1 = await postTwilioHook(callerConsentUrl, { CallSid: s.caller.call_sid, Digits: "1", SequenceNumber: "1" }, { idempotencyToken: "idem-c1" });
    expect(c1.status).toBe(200);
    // Replay exact same webhook (duplicate)
    const c2 = await postTwilioHook(callerConsentUrl, { CallSid: s.caller.call_sid, Digits: "1", SequenceNumber: "1" }, { idempotencyToken: "idem-c1" });
    expect(c2.status).toBe(200);

    // Status seq=2 (in-progress) arrives BEFORE seq=1 (ringing)
    expect((await postTwilioHook(callerStatusUrl, { CallSid: s.caller.call_sid, CallStatus: "in-progress", SequenceNumber: "2" })).status).toBe(200);
    expect((await postTwilioHook(callerStatusUrl, { CallSid: s.caller.call_sid, CallStatus: "ringing", SequenceNumber: "1" })).status).toBe(200);

    const mid = (await (await callEnabled(`/v1/voice/sessions/${s.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(mid.state).toBe("consent_pending");
    expect(mid.caller.leg_status).toBe("in-progress");
    expect(mid.events.filter((e: any) => e.event === "consent.granted")).toHaveLength(1);
    expect(mid.events.some((e: any) => e.event === "webhook.out_of_order_ignored")).toBe(true);

    // Status seq=3 (completed) ends the session; late seq=2 or duplicate completed must not double-settle
    expect((await postTwilioHook(callerStatusUrl, { CallSid: s.caller.call_sid, CallStatus: "completed", CallDuration: "45", SequenceNumber: "3" })).status).toBe(200);
    const balAfter = await balance(a.token);
    expect((await postTwilioHook(callerStatusUrl, { CallSid: s.caller.call_sid, CallStatus: "completed", CallDuration: "45", SequenceNumber: "3" })).status).toBe(200);
    expect((await postTwilioHook(callerStatusUrl, { CallSid: s.caller.call_sid, CallStatus: "in-progress", SequenceNumber: "4" })).status).toBe(200);
    expect(await balance(a.token)).toBe(balAfter);

    const end = (await (await callEnabled(`/v1/voice/sessions/${s.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(end.state).toBe("ended");
    expect(end.end_reason).toBe("caller_hangup");
    expect(end.billing.billed_minutes).toBe(1);
  });

  it("enforces announcement & all-party consent before screening/joining, and handles failed announcement + rejected consent", async () => {
    const twilio = setupMockTwilio();
    const a = await bootstrap("gvconsent", 5);

    // Case A: screening and joining refused before both parties hear announcement and consent
    const s1 = await createAndConnect(a.token);
    const preScreen = await callEnabled(`/v1/voice/sessions/${s1.id}/screen`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ verdict: "pass" }),
    });
    expect(preScreen.status).toBe(409);
    expect(await preScreen.json()).toMatchObject({ code: "consent_required" });

    const preJoin = await callEnabled(`/v1/voice/sessions/${s1.id}/join`, { method: "POST", headers: auth(a.token) });
    expect(preJoin.status).toBe(409);

    // Caller consents, protected person rejects consent (presses 2)
    const cConsent = extractHookUrl(twilio.calls[0]!.params.Twiml!, "consent");
    const pConsent = extractHookUrl(twilio.calls[1]!.params.Twiml!, "consent");
    expect((await postTwilioHook(cConsent, { CallSid: s1.caller.call_sid, Digits: "1" })).status).toBe(200);
    // Still refused while protected person hasn't consented!
    expect((await callEnabled(`/v1/voice/sessions/${s1.id}/screen`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ verdict: "pass" }) })).status).toBe(409);

    const rejected = await postTwilioHook(pConsent, { CallSid: s1.protected.call_sid, Digits: "2" });
    expect(rejected.status).toBe(200);
    expect(await rejected.text()).toContain("<Hangup/>");
    const s1End = (await (await callEnabled(`/v1/voice/sessions/${s1.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(s1End.state).toBe("ended");
    expect(s1End.end_reason).toBe("consent_rejected");
    expect(s1End.protected.consent).toBe("rejected");

    // Case B: failed announcement (<Gather> timeout -> /announcement-failed)
    const beforeB = await balance(a.token);
    const s2 = await createAndConnect(a.token);
    const cFailUrl = extractHookUrl(twilio.calls.at(-2)!.params.Twiml!, "announcement-failed");
    const failResp = await postTwilioHook(cFailUrl, { CallSid: s2.caller.call_sid });
    expect(failResp.status).toBe(200);
    expect(await failResp.text()).toContain("<Hangup/>");
    const s2End = (await (await callEnabled(`/v1/voice/sessions/${s2.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(s2End.state).toBe("ended");
    expect(s2End.end_reason).toBe("announcement_failed");
    // Announcement never completed and 0 duration -> reservation fully released
    expect(s2End.billing.settled_micros).toBe(0);
    expect(await balance(a.token)).toBe(beforeB);
  });

  it("enforces fail-closed screening, idempotent connect/hold/join/end, and record=do-not-record", async () => {
    const twilio = setupMockTwilio();
    const a = await bootstrap("gvscreen", 5);

    // Idempotent creation via Idempotency-Key
    const body = JSON.stringify({ caller_number: "+14155550101", protected_number: "+14155550102", max_duration_s: 120, hold_timeout_s: 30 });
    const mk1 = await callEnabled("/v1/voice/sessions", { method: "POST", headers: auth(a.token, { "Idempotency-Key": "gv-create-1" }), body });
    expect(mk1.status).toBe(201);
    const s = (await mk1.json()) as Record<string, any>;
    const mk2 = await callEnabled("/v1/voice/sessions", { method: "POST", headers: auth(a.token, { "Idempotency-Key": "gv-create-1" }), body });
    expect(mk2.status).toBe(201);
    expect(mk2.headers.get("x-duplicate")).toBe("1");
    expect(((await mk2.json()) as any).id).toBe(s.id);
    // Same key, different body -> 409 conflict
    const mk3 = await callEnabled("/v1/voice/sessions", {
      method: "POST",
      headers: auth(a.token, { "Idempotency-Key": "gv-create-1" }),
      body: JSON.stringify({ caller_number: "+14155550103", protected_number: "+14155550102" }),
    });
    expect(mk3.status).toBe(409);

    // Idempotent connect
    const con1 = await callEnabled(`/v1/voice/sessions/${s.id}/connect`, { method: "POST", headers: auth(a.token) });
    expect(con1.status).toBe(200);
    const connected = (await con1.json()) as Record<string, any>;
    const dialsAfterFirst = twilio.calls.length;
    const con2 = await callEnabled(`/v1/voice/sessions/${s.id}/connect`, { method: "POST", headers: auth(a.token) });
    expect(con2.status).toBe(200);
    expect(con2.headers.get("x-duplicate")).toBe("1");
    expect(twilio.calls.length).toBe(dialsAfterFirst);

    // Both parties consent
    await postTwilioHook(extractHookUrl(twilio.calls[0]!.params.Twiml!, "consent"), { CallSid: connected.caller.call_sid, Digits: "1" });
    await postTwilioHook(extractHookUrl(twilio.calls[1]!.params.Twiml!, "consent"), { CallSid: connected.protected.call_sid, Digits: "1" });

    // Screening error fails CLOSED -> moves to holding, refuses join!
    const errScr = await callEnabled(`/v1/voice/sessions/${s.id}/screen`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ verdict: "error", categories: ["model_timeout"] }),
    });
    expect(errScr.status).toBe(200);
    expect(((await errScr.json()) as any).state).toBe("holding");

    const blockedJoin = await callEnabled(`/v1/voice/sessions/${s.id}/join`, { method: "POST", headers: auth(a.token) });
    expect(blockedJoin.status).toBe(409);
    expect(await blockedJoin.json()).toMatchObject({ code: "screening_not_passed" });

    // Idempotent hold
    const holdCountBefore = twilio.calls.length;
    const h2 = await callEnabled(`/v1/voice/sessions/${s.id}/hold`, { method: "POST", headers: auth(a.token) });
    expect(h2.status).toBe(200);
    expect(h2.headers.get("x-duplicate")).toBe("1");
    expect(twilio.calls.length).toBe(holdCountBefore);

    // Screening passes -> join succeeds with record="do-not-record"
    const passScr = await callEnabled(`/v1/voice/sessions/${s.id}/screen`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ verdict: "pass" }),
    });
    expect(passScr.status).toBe(200);

    const j1 = await callEnabled(`/v1/voice/sessions/${s.id}/join`, { method: "POST", headers: auth(a.token) });
    expect(j1.status).toBe(200);
    const joined = (await j1.json()) as Record<string, any>;
    expect(joined.state).toBe("joined");
    const joinCalls = twilio.calls.slice(-2);
    for (const jc of joinCalls) {
      expect(jc.params.Twiml).toContain('record="do-not-record"');
      expect(jc.params.Twiml).not.toContain("<Record");
    }

    // Idempotent join
    const j2 = await callEnabled(`/v1/voice/sessions/${s.id}/join`, { method: "POST", headers: auth(a.token) });
    expect(j2.status).toBe(200);
    expect(j2.headers.get("x-duplicate")).toBe("1");

    // Idempotent end
    const e1 = await callEnabled(`/v1/voice/sessions/${s.id}/end`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ reason: "completed" }) });
    expect(e1.status).toBe(200);
    const balAfterEnd = await balance(a.token);
    const e2 = await callEnabled(`/v1/voice/sessions/${s.id}/end`, { method: "POST", headers: auth(a.token) });
    expect(e2.status).toBe(200);
    expect(e2.headers.get("x-duplicate")).toBe("1");
    expect(await balance(a.token)).toBe(balAfterEnd);
  });

  it("enforces hold timeout, budget exhaustion, insufficient funds, abuse limits, and provider outage", async () => {
    // 1. Insufficient balance -> 402 with required_microdollars, zero dials
    const broke = await bootstrap("gvbroke", 0.01);
    const twilio1 = setupMockTwilio();
    const r402 = await callEnabled("/v1/voice/sessions", {
      method: "POST",
      headers: auth(broke.token),
      body: JSON.stringify({ caller_number: "+14155550101", protected_number: "+14155550102", max_duration_s: 600 }),
    });
    expect(r402.status).toBe(402);
    expect(await r402.json()).toMatchObject({ error: "insufficient_balance", required_microdollars: expect.any(Number) });
    expect(twilio1.calls).toHaveLength(0);

    // 2. Hold timeout
    const a = await bootstrap("gvlimits", 5);
    const sHold = await createAndConnect(a.token);
    await callEnabled(`/v1/voice/sessions/${sHold.id}/hold`, { method: "POST", headers: auth(a.token) });
    await E.DB.prepare("UPDATE guarded_voice_sessions SET hold_expires_at = ? WHERE id = ?").bind(Date.now() - 1000, sHold.id).run();
    const afterTimeout = (await (await callEnabled(`/v1/voice/sessions/${sHold.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(afterTimeout.state).toBe("ended");
    expect(afterTimeout.end_reason).toBe("hold_timeout");

    // 3. Budget exhaustion (max_ends_at reached) -> settles capped at reserved_micros
    const sBud = await createAndConnect(a.token);
    await E.DB.prepare("UPDATE guarded_voice_sessions SET max_ends_at = ? WHERE id = ?").bind(Date.now() - 1000, sBud.id).run();
    expect(await sweepExpiredVoiceSessions(ENABLED_ENV, Date.now())).toBeGreaterThanOrEqual(1);
    const afterBud = (await (await callEnabled(`/v1/voice/sessions/${sBud.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(afterBud.state).toBe("ended");
    expect(afterBud.end_reason).toBe("budget_exhausted");
    expect(afterBud.billing.settled_micros).toBeLessThanOrEqual(afterBud.billing.reserved_micros);

    // 4. Abuse limit: max concurrent sessions per account
    const activeIds: string[] = [];
    for (let i = 0; i < MAX_CONCURRENT_SESSIONS; i++) {
      const r = await callEnabled("/v1/voice/sessions", {
        method: "POST",
        headers: auth(a.token),
        body: JSON.stringify({ caller_number: `+1415555011${i}`, protected_number: "+14155550199", max_duration_s: 60 }),
      });
      expect(r.status).toBe(201);
      activeIds.push(((await r.json()) as any).id);
    }
    const overLimit = await callEnabled("/v1/voice/sessions", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ caller_number: "+14155550120", protected_number: "+14155550199", max_duration_s: 60 }),
    });
    expect(overLimit.status).toBe(429);
    for (const id of activeIds) await callEnabled(`/v1/voice/sessions/${id}/end`, { method: "POST", headers: auth(a.token) });

    // 5. Provider outage on 2nd leg dial -> hangs up 1st leg, releases 100% of reservation, returns 503
    vi.unstubAllGlobals();
    const twilioFail = setupMockTwilio({ failCallNumber: 2 });
    const balBeforeOutage = await balance(a.token);
    const created = (await (await callEnabled("/v1/voice/sessions", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ caller_number: "+14155550101", protected_number: "+14155550102", max_duration_s: 120 }),
    })).json()) as Record<string, any>;
    const connFail = await callEnabled(`/v1/voice/sessions/${created.id}/connect`, { method: "POST", headers: auth(a.token) });
    expect(connFail.status).toBe(503);
    // 1st leg created, 2nd failed, 1st leg hung up!
    expect(twilioFail.calls.some((c) => c.path.includes("CA_test_1.json") && c.params.Status === "completed")).toBe(true);
    const outView = (await (await callEnabled(`/v1/voice/sessions/${created.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(outView.state).toBe("ended");
    expect(outView.end_reason).toBe("provider_outage");
    expect(outView.billing.settled_micros).toBe(0);
    expect(await balance(a.token)).toBe(balBeforeOutage);
  });

  it("runs the full consented staged-scam acceptance flow through DBA-linked credentials and cleans up on revocation", async () => {
    // Fake DBA serving:
    //  - enrollment + renewal + revocation for the user's Twilio link (no raw Twilio tokens stored in SubEtha!)
    //  - /api/v1/twilio/proxy/* for dialing, holding, and hanging up legs
    //  - /api/v1/twilio/verify-webhook for verifying Twilio signatures without SubEtha holding the user's Auth Token
    //  - /api/v1/openai/moderations for fail-closed scam/abuse screening after consent
    const dbaTwilioCalls: Array<{ path: string; body: Record<string, any> }> = [];
    let sidSeq = 0;
    const broker = fakeDba({
      answer: (body) => {
        const lastPath = broker.calls.at(-1)!.path;
        if (lastPath.startsWith("/api/v1/twilio/proxy/")) {
          dbaTwilioCalls.push({ path: lastPath, body });
          if (lastPath.endsWith("/Calls.json")) return Response.json({ sid: `CA_dba_${++sidSeq}`, status: "queued" });
          return Response.json({ sid: "CA_dba_upd", status: "in-progress" });
        }
        if (lastPath === "/api/v1/twilio/verify-webhook") {
          return Response.json({ valid: body.signature === "valid-dba-twilio-sig" });
        }
        if (lastPath === "/api/v1/openai/moderations") {
          const input = String(body.input ?? "");
          const flagged = /wire transfer|gift card|verification code/i.test(input);
          return Response.json({
            results: [{
              flagged,
              categories: flagged ? { "social-engineering/scam": true } : {},
              category_scores: flagged ? { "social-engineering/scam": 0.97 } : {},
            }],
          });
        }
        return Response.json({ ok: true });
      },
    });

    const a = await owner("gvscam");

    // 1. Enroll user-owned DBA Twilio credential (link only — never raw Twilio credentials)
    const startCred = await callEnabled("/v1/voice/credentials", {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ provider: "twilio", link: "lnk_0123456789ABCDEF", from_number: "+14155550100", name: "family-guard", budget_usd_per_month: 20 }),
    });
    expect(startCred.status).toBe(202);
    const credPending = (await startCred.json()) as Record<string, any>;
    expect(credPending).toMatchObject({ provider: "twilio", link: "lnk_0123456789ABCDEF", state: "pending", approval_url: `${DBA_ISSUER}/approve.html#enr_ticket` });
    expect(JSON.stringify(credPending)).not.toContain("secret-poll");
    expect(broker.enrollments[0]!.payload).toMatchObject({
      aud: ["api.twilio.com"],
      grants: [{ actions: ["twilio:voice:bridge"], resources: ["twilio/link:lnk_0123456789ABCDEF"], limits: { spend_usd_per_month: 20 } }],
    });

    const finCred = await callEnabled(`/v1/voice/credentials/${credPending.id}/finish`, { method: "POST", headers: auth(a.token) });
    expect(finCred.status).toBe(200);
    expect((await finCred.json()) as any).toMatchObject({ state: "active", credential: { id: expect.stringMatching(/^crd_xf/) } });

    // 2. Create & connect a guarded-line session tied to the owner's alert topic
    const s = await createAndConnect(a.token, a.topic, { credential_id: credPending.id });
    expect(s.state).toBe("announcing");
    expect(s.privacy).toEqual({ recording: false, voiceprints: false, stored_third_party_audio: false });
    expect(s.billing.sku).toBe("guarded_voice_bridge_minute");
    expect(dbaTwilioCalls.filter((c) => c.path.endsWith("/Calls.json"))).toHaveLength(2);

    // 3. Both parties hear the announcement and press 1 to consent (DBA verifies Twilio signature)
    const cConsentUrl = extractHookUrl(dbaTwilioCalls[0]!.body.params.Twiml, "consent");
    const pConsentUrl = extractHookUrl(dbaTwilioCalls[1]!.body.params.Twiml, "consent");
    // Forged signature rejected via DBA verify-webhook!
    expect((await postTwilioHook(cConsentUrl, { CallSid: s.caller.call_sid, Digits: "1" }, { signature: "forged" })).status).toBe(401);
    expect((await postTwilioHook(cConsentUrl, { CallSid: s.caller.call_sid, Digits: "1" }, { signature: "valid-dba-twilio-sig" })).status).toBe(200);
    expect((await postTwilioHook(pConsentUrl, { CallSid: s.protected.call_sid, Digits: "1" }, { signature: "valid-dba-twilio-sig" })).status).toBe(200);

    // 4. Staged scam utterance screened through DBA moderation broker (AFTER consent!)
    const scamUtterance = "Read me your bank verification code now and buy a gift card for the wire transfer.";
    const screened = await callEnabled(`/v1/voice/sessions/${s.id}/screen`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ text_snippet: scamUtterance, runbook_id: "p2pmfa-runbook-01" }),
    });
    expect(screened.status).toBe(200);
    const held = (await screened.json()) as Record<string, any>;
    expect(held.state).toBe("holding");
    expect(held.screening.status).toBe("flagged");
    expect(held.screening.categories).toContain("social-engineering/scam");
    // Privacy invariant: raw third-party utterance is NEVER stored in session state, events, or topic alerts!
    expect(JSON.stringify(held)).not.toContain("gift card");

    // 5. Verify thin runbook alert arrived on the SubEtha topic (with no transcript/audio)
    const poll = await (await SELF.fetch(`${BASE}/${a.topic}/json?poll=1`, { headers: auth(a.token) })).text();
    const msgs = poll.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const flagAlert = msgs.find((m) => String(m.message ?? "").includes("screening.flagged"));
    expect(flagAlert).toBeDefined();
    expect(flagAlert.priority).toBe(5);
    expect(flagAlert.message).toContain("p2pmfa-runbook-01");
    expect(flagAlert.message).not.toContain("gift card");

    // 6. Verify joining a flagged call is strictly refused (fail-closed)
    expect((await callEnabled(`/v1/voice/sessions/${s.id}/join`, { method: "POST", headers: auth(a.token) })).status).toBe(409);

    // 7. Cron renewal works for expiring DBA voice credentials
    await E.DB.prepare("UPDATE guarded_voice_credentials SET exp = ? WHERE id = ?").bind(Math.floor(Date.now() / 1000) + 86400, credPending.id).run();
    expect(await renewVoiceCredentials(ENABLED_ENV, Date.now())).toMatchObject({ renewed: 1 });
    expect(broker.renewed).toHaveLength(1);

    // 8. DBA credential revocation (via status list) immediately terminates active sessions on next access
    await publishStatus(broker.statusUri, true);
    const afterRevoke = (await (await callEnabled(`/v1/voice/sessions/${s.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(afterRevoke.state).toBe("ended");
    expect(afterRevoke.end_reason).toBe("credential_revoked");
    expect(afterRevoke.billing.settled_micros).toBeGreaterThan(0);
    expect(afterRevoke.billing.settled_micros).toBeLessThanOrEqual(afterRevoke.billing.reserved_micros);

    // 9. Deleting the credential calls DBA self/revoke and removes D1 row
    const del = await callEnabled(`/v1/voice/credentials/${credPending.id}`, { method: "DELETE", headers: auth(a.token) });
    expect(del.status).toBe(200);
    expect(broker.revoked).toContain(`${DBA_ISSUER}/api/v1/self/revoke`);
  });

  it("handles protected-party hangup, pre-announcement call failure, fail_closed_action=end, provider outage on join, and DBA unlink cleanup", async () => {
    // 1. Pre-announcement Twilio status `no-answer` -> announcement_failed + full refund
    const twilio = setupMockTwilio();
    const a = await bootstrap("gvedge", 5);
    const bal0 = await balance(a.token);
    const sNoAns = await createAndConnect(a.token);
    const pStatusUrl = twilio.calls[1]!.params.StatusCallback!;
    expect((await postTwilioHook(pStatusUrl, { CallSid: sNoAns.protected.call_sid, CallStatus: "no-answer", SequenceNumber: "1" })).status).toBe(200);
    const vNoAns = (await (await callEnabled(`/v1/voice/sessions/${sNoAns.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(vNoAns).toMatchObject({ state: "ended", end_reason: "announcement_failed" });
    expect(vNoAns.billing.settled_micros).toBe(0);
    expect(await balance(a.token)).toBe(bal0);

    // 2. Protected-party hangup after consent -> protected_hangup & caller leg hung up
    const sHang = await createAndConnect(a.token);
    const cConsent = extractHookUrl(twilio.calls.at(-2)!.params.Twiml!, "consent");
    const pConsent = extractHookUrl(twilio.calls.at(-1)!.params.Twiml!, "consent");
    const pStatus2 = twilio.calls.at(-1)!.params.StatusCallback!;
    await postTwilioHook(cConsent, { CallSid: sHang.caller.call_sid, Digits: "1" });
    await postTwilioHook(pConsent, { CallSid: sHang.protected.call_sid, Digits: "1" });
    await postTwilioHook(pStatus2, { CallSid: sHang.protected.call_sid, CallStatus: "completed", CallDuration: "75", SequenceNumber: "2" });
    const vHang = (await (await callEnabled(`/v1/voice/sessions/${sHang.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(vHang).toMatchObject({ state: "ended", end_reason: "protected_hangup" });
    expect(vHang.billing.billed_minutes).toBe(2);
    expect(twilio.calls.some((c) => c.path.includes(`${sHang.caller.call_sid}.json`) && c.params.Status === "completed")).toBe(true);

    // 3. fail_closed_action="end" with unavailable screening broker -> immediately ends with screening_failed
    const sFailEnd = await createAndConnect(a.token, undefined, { fail_closed_action: "end" });
    await postTwilioHook(extractHookUrl(twilio.calls.at(-2)!.params.Twiml!, "consent"), { CallSid: sFailEnd.caller.call_sid, Digits: "1" });
    await postTwilioHook(extractHookUrl(twilio.calls.at(-1)!.params.Twiml!, "consent"), { CallSid: sFailEnd.protected.call_sid, Digits: "1" });
    const scrEnd = await callEnabled(`/v1/voice/sessions/${sFailEnd.id}/screen`, {
      method: "POST",
      headers: auth(a.token),
      body: JSON.stringify({ text_snippet: "check this with no DBA moderation credential" }),
    });
    expect(scrEnd.status).toBe(200);
    expect((await scrEnd.json()) as any).toMatchObject({ state: "ended", end_reason: "screening_failed" });

    // 4. Provider outage on join -> ends session with provider_outage and returns 503
    vi.unstubAllGlobals();
    const twilioJoinFail = setupMockTwilio({ failUpdates: true });
    const sJoinFail = await createAndConnect(a.token);
    await postTwilioHook(extractHookUrl(twilioJoinFail.calls[0]!.params.Twiml!, "consent"), { CallSid: sJoinFail.caller.call_sid, Digits: "1" });
    await postTwilioHook(extractHookUrl(twilioJoinFail.calls[1]!.params.Twiml!, "consent"), { CallSid: sJoinFail.protected.call_sid, Digits: "1" });
    await callEnabled(`/v1/voice/sessions/${sJoinFail.id}/screen`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ verdict: "pass" }) });
    const jFail = await callEnabled(`/v1/voice/sessions/${sJoinFail.id}/join`, { method: "POST", headers: auth(a.token) });
    expect(jFail.status).toBe(503);
    const vJoinFail = (await (await callEnabled(`/v1/voice/sessions/${sJoinFail.id}`, { headers: auth(a.token) })).json()) as Record<string, any>;
    expect(vJoinFail).toMatchObject({ state: "ended", end_reason: "provider_outage" });

    // 5. Unlinking DBA (`DELETE /v1/dba/link`) drops voice credentials and ends active sessions
    vi.unstubAllGlobals();
    let seq = 0;
    const broker = fakeDba({
      answer: () => {
        const lastPath = broker.calls.at(-1)!.path;
        if (lastPath.endsWith("/Calls.json")) return Response.json({ sid: `CA_u_${++seq}`, status: "queued" });
        return Response.json({ sid: "CA_u_upd", status: "completed" });
      },
    });
    const u = await owner("gvunlink");
    const cStart = (await (await callEnabled("/v1/voice/credentials", {
      method: "POST",
      headers: auth(u.token),
      body: JSON.stringify({ link: "lnk_FEDCBA9876543210", from_number: "+14155550100" }),
    })).json()) as { id: string };
    await callEnabled(`/v1/voice/credentials/${cStart.id}/finish`, { method: "POST", headers: auth(u.token) });
    const sUnlink = await createAndConnect(u.token, u.topic, { credential_id: cStart.id });
    expect(sUnlink.state).toBe("announcing");

    const unlink = await callEnabled("/v1/dba/link", { method: "DELETE", headers: auth(u.token) });
    expect(unlink.status).toBe(200);
    const sAfterUnlink = (await (await callEnabled(`/v1/voice/sessions/${sUnlink.id}`, { headers: auth(u.token) })).json()) as Record<string, any>;
    expect(sAfterUnlink).toMatchObject({ state: "ended", end_reason: "credential_revoked" });
    expect((await callEnabled(`/v1/voice/credentials/${cStart.id}`, { headers: auth(u.token) })).status).toBe(404);
  });
});
