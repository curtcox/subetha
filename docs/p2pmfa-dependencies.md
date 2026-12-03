# P2PMFA: alert delivery, voice bridging and telephone-band research

Owner accepted these dependencies on 2026-12-02 (P2PMFA D9). The design is
`../P2PMFA/todo/master_plan.md` §8. Existing publish, escalation, acks and E2EE are reused.

## Phase 2: alert/check integration contract (done 2026-12-03)

**Published as [Alerts and acknowledgements](alerts.md)**, with tests in
`workers/api/test/alerts.test.ts`. Changes it needed: traces summarize `delivery.state`
(`pending`, `unacknowledged`, `undelivered`, `acknowledged`); acks are accepted only for
published messages; no escalation step runs after the publisher's `expires`; traces of escalating
messages outlive a short retention; `GET /v1/config` reports `telephony` availability. The staged
two-minute call target still needs a live staging run once SMS/voice are available.

The original requirement:

Document browser DBA-scoped publish/subscribe and push enrollment, encrypted message size and
retention limits, delivery/ack states, expiry and idempotency. An alert must say who asked and
what to do (call them now); no code, pair secret or sensitive request detail in SMS/push previews.
A provider receipt is not a human acknowledgement. Acknowledging an alert is not approving a
protected action. Stop-sharing immediately removes subscriptions and future fan-out to that
person; disabling approval is a separate DBA policy change. Test unsubscribe/revocation races,
no funds, push failure, exhausted escalation, replay and the two-minute staged-call target.
US SMS remains unavailable until A2P 10DLC and a live acceptance check succeed; never show
an SMS as sent when it was refused. Approval enforcement stays in DBA.

## Later: guarded-line two-way voice

Outbound notification plus DTMF acknowledgement is not a two-way call bridge. Design explicit
call/session state, Twilio webhook authentication and replay protection, idempotent connect/hold/
join/end, fail-closed screening, transport consent, jurisdiction/announcement hooks, abuse limits,
maximum-duration/prepaid cost holds, and cancellation/revocation cleanup. The caller and the
protected person hear the announcement before any transcription or model processing starts.
No covert recording, voiceprints or stored third-party audio by default. Store user-owned
provider credentials only through DBA's existing link pattern. This work requires a reviewed
consent/legal policy before a hosted release; the plan does not provide legal approval.

Test fake provider signatures, duplicate/out-of-order webhooks, failed announcements, party
hangup, rejected consent, hold timeout, budget exhaustion and provider outage. Acceptance is a
consented staged scam through the real bridge: announced, transcribed, flagged, held, and a
runbook started. No real payment and no undisclosed recording.

## Research only: telephone-band machine channel

Measure a separate narrowband profile on real consented calls. The existing 2–5 kHz edge modem
is not assumed to survive telephone codecs. Publish the codecs/routes, level/noise settings,
bit/packet error rates, latency, failures and raw non-personal fixtures. Test over narrowband,
wideband and transcoding paths. No authentication or liveness claim follows from a sound or
QR payload merely being delivered. Do not enable this as a verification factor without a
written protocol, threat analysis, independent review and reproducible measurements.
