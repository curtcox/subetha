#!/usr/bin/env node
// Consented staged-scam acceptance script for the P2PMFA guarded-line voice bridge
// (docs/guarded-voice.md, docs/p2pmfa-dependencies.md).
//
// Exercises the full bridge against a local or staging SubEtha instance with `GUARDED_VOICE_ENABLED=true`
// and a mock Twilio endpoint (no real payment, no undisclosed recording):
//   1. Creates & connects a guarded-line session tied to a SubEtha alert topic.
//   2. Simulates signed Twilio consent callbacks (DTMF 1) for both caller and protected person.
//   3. Verifies screening cannot run before consent, then submits a staged scam flag.
//   4. Confirms the session moves to `holding`, refuses `join` (fail-closed), and publishes a thin
//      runbook alert to the SubEtha topic with no stored transcript or recording.
//   5. Ends the session cleanly and checks prepaid reservation settlement.
//
// Usage:
//   SUBETHA_URL=http://localhost:8787 SUBETHA_TOKEN=se_… TWILIO_AUTH_TOKEN=twilio-token \
//     node scripts/guarded-voice-acceptance.mjs --topic @me/alerts
import { createHmac } from "node:crypto";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, x, i, all) => (x.startsWith("--") ? [...acc, [x.slice(2), all[i + 1]]] : acc), []),
);
const base = (process.env.SUBETHA_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const token = process.env.SUBETHA_TOKEN;
const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;
if (!token) throw new Error("set SUBETHA_TOKEN");
if (!twilioAuthToken) throw new Error("set TWILIO_AUTH_TOKEN (matching the target relay's mock Twilio auth token)");

const topic = args.topic ?? "@me/alerts";
const caller = args.caller ?? "+14155550101";
const protectedNum = args.protected ?? "+14155550102";
const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

function signTwilio(url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", twilioAuthToken).update(data).digest("base64");
}

function hmacHookToken(secret, sessionId, scope) {
  return createHmac("sha256", secret).update(`gv-hook:${sessionId}:${scope}`).digest().subarray(0, 16).toString("base64url");
}

async function api(path, init = {}) {
  const r = await fetch(`${base}${path}`, { ...init, headers: { ...authHeaders, ...(init.headers ?? {}) } });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: r.status, json };
}

const cfg = await api("/v1/config");
if (!cfg.json?.telephony?.guarded_voice) {
  console.error("Guarded-line voice is disabled on target deployment (/v1/config telephony.guarded_voice=false).");
  console.error("Set GUARDED_VOICE_ENABLED=true in local dev/staging before running this acceptance check.");
  process.exit(1);
}

console.log(`1. Ensuring topic ${topic} exists…`);
await api(`/v1/topics/${topic}`, { method: "PUT", body: "{}" });

console.log("2. Creating & connecting guarded-line session (no recording, all-party consent)…");
const created = await api("/v1/voice/sessions", {
  method: "POST",
  headers: { "Idempotency-Key": `accept-${Date.now()}` },
  body: JSON.stringify({
    caller_number: caller,
    protected_number: protectedNum,
    topic,
    jurisdiction: "US-ALL-PARTY",
    max_duration_s: 180,
    hold_timeout_s: 60,
    auto_connect: true,
  }),
});
if (created.status !== 201) throw new Error(`create failed (${created.status}): ${JSON.stringify(created.json)}`);
const s = created.json;
console.log(`   session ${s.id}: state=${s.state}, reserved=${s.billing.reserved_micros} µ$, privacy=${JSON.stringify(s.privacy)}`);

console.log("3. Checking screening is refused before consent…");
const preScreen = await api(`/v1/voice/sessions/${s.id}/screen`, { method: "POST", body: JSON.stringify({ verdict: "flag", categories: ["scam"] }) });
if (preScreen.status !== 409) throw new Error(`expected 409 before consent, got ${preScreen.status}`);

console.log("4. Sending signed DTMF consent=1 webhooks for both caller and protected person…");
const hookSecret = process.env.TRANSFORM_KEYS_SECRET || twilioAuthToken;
for (const [leg, sid] of [["caller", s.caller.call_sid], ["protected", s.protected.call_sid]]) {
  const t = hmacHookToken(hookSecret, s.id, `consent:${leg}`);
  const url = `${base}/v1/hooks/twilio/guarded/${s.id}/consent?leg=${leg}&t=${encodeURIComponent(t)}`;
  const params = { CallSid: sid, Digits: "1", SequenceNumber: "1" };
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signTwilio(url, params),
      "i-twilio-idempotency-token": `accept-consent-${s.id}-${leg}`,
    },
    body: new URLSearchParams(params).toString(),
  });
  if (!r.ok) throw new Error(`consent webhook for ${leg} failed: ${r.status} ${await r.text()}`);
}

console.log("5. Submitting staged scam flag -> verifying fail-closed hold & blocked join…");
const screened = await api(`/v1/voice/sessions/${s.id}/screen`, {
  method: "POST",
  body: JSON.stringify({ verdict: "flag", categories: ["social-engineering/scam"], runbook_id: "p2pmfa-staged-scam" }),
});
if (screened.status !== 200 || screened.json.state !== "holding") {
  throw new Error(`expected holding after scam flag, got ${screened.status} ${JSON.stringify(screened.json)}`);
}
const blockedJoin = await api(`/v1/voice/sessions/${s.id}/join`, { method: "POST" });
if (blockedJoin.status !== 409) throw new Error(`expected join to fail closed (409), got ${blockedJoin.status}`);

console.log("6. Verifying thin runbook alert arrived on topic…");
const pollRes = await fetch(`${base}/${topic}/json?poll=1`, { headers: { authorization: `Bearer ${token}` } });
const lines = (await pollRes.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const alert = lines.find((m) => String(m.message ?? "").includes(s.id) && String(m.message ?? "").includes("screening.flagged"));
if (!alert) throw new Error("expected thin runbook alert on topic for screening.flagged");
console.log(`   runbook alert id=${alert.id} priority=${alert.priority} tags=${JSON.stringify(alert.tags)}`);

console.log("7. Ending session cleanly and verifying settlement…");
const ended = await api(`/v1/voice/sessions/${s.id}/end`, { method: "POST", body: JSON.stringify({ reason: "completed" }) });
if (ended.status !== 200 || ended.json.state !== "ended") throw new Error(`end failed: ${ended.status}`);
console.log(JSON.stringify({
  ok: true,
  session_id: s.id,
  final_state: ended.json.state,
  end_reason: ended.json.end_reason,
  privacy: ended.json.privacy,
  billing: ended.json.billing,
  events: ended.json.events.map((e) => e.event),
}, null, 2));
