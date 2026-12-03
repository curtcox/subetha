# P2PMFA: alert delivery, voice bridging and telephone-band research

What P2PMFA needs from SubEtha. Publishing, escalation, acks and E2EE are reused throughout.

## Phase 2: alert delivery

Done: the contract is [Alerts and acknowledgements](alerts.md).

## Planned: guarded-line two-way voice

Not implemented. Outbound notification plus DTMF acknowledgement is not a two-way call bridge.
Requirements:

- Explicit call/session state; Twilio webhook authentication and replay protection; idempotent
  connect/hold/join/end; fail-closed screening; abuse limits; maximum-duration prepaid cost holds;
  cleanup on cancellation or revocation.
- Transport consent and jurisdiction/announcement hooks: the caller and the protected person hear
  the announcement before any transcription or model processing starts. No covert recording,
  voiceprints or stored third-party audio by default.
- User-owned provider credentials stored only through devicebasedauth.org's existing link pattern.
- A reviewed consent/legal policy before a hosted release.
- Tests: fake provider signatures, duplicate/out-of-order webhooks, failed announcements, party
  hangup, rejected consent, hold timeout, budget exhaustion and provider outage. Acceptance is a
  consented staged scam through the real bridge (announced, transcribed, flagged, held, runbook
  started), with no real payment and no undisclosed recording.

## Research only: telephone-band machine channel

Not implemented. The 2–5 kHz [edge](edge.md) modem is not assumed to survive telephone codecs.

- Measure a separate narrowband profile on real consented calls, over narrowband, wideband and
  transcoding paths, and publish the codecs/routes, level/noise settings, bit/packet error rates,
  latency, failures and raw non-personal fixtures.
- Delivering a sound or QR payload proves no authentication or liveness. It is not enabled as a
  verification factor without a written protocol, threat analysis, independent review and
  reproducible measurements.
