# P2PMFA: alert delivery, voice bridging and telephone-band research

What P2PMFA needs from SubEtha. Publishing, escalation, acks and E2EE are reused throughout.

## Alert delivery

Done: the contract is [Alerts and acknowledgements](alerts.md).

## Guarded-line two-way voice

Implemented and feature-gated off by default (`GUARDED_VOICE_ENABLED`) pending legal review of
[Guarded-Line Voice Bridge Consent & Privacy Policy (Draft)](legal/guarded-voice-consent.md).
The full contract is in [Guarded-line two-way voice bridge](guarded-voice.md):

- Explicit call/session state (`created` → `announcing` → `consent_pending` → `screening` →
  `holding` / `joined` → `ended`); Twilio webhook authentication (HMAC URL token + `X-Twilio-Signature`
  verified via DBA or operator token) and replay + monotonic sequence protection; idempotent
  `connect`/`hold`/`join`/`end`; fail-closed screening; abuse limits; maximum-duration prepaid
  cost holds; cleanup on cancellation, hold timeout, budget exhaustion, or DBA revocation.
- All-party transport consent and jurisdiction/announcement hooks: both the caller and the
  protected person hear the disclosure announcement and press `1` before any screening,
  transcription, or model processing can begin. No covert recording (`record="do-not-record"`),
  no voiceprints, and no stored third-party audio or raw transcripts.
- User-owned Twilio credentials stored only through devicebasedauth.org provider links (`lnk_…`).
- Covered in `workers/api/test/guarded-voice.test.ts` (fake signatures, duplicate/out-of-order
  webhooks, failed announcements, party hangup, rejected consent, hold timeout, budget exhaustion,
  provider outage, revocation cleanup, and a consented staged scam through DBA + mock Twilio) plus
  `scripts/guarded-voice-acceptance.mjs`.
- **Remaining before hosted release:** legal review of the consent policy and a live consented
  staged-scam check on real telephony once `GUARDED_VOICE_ENABLED=true` is approved.

## Research only: telephone-band machine channel

Not implemented. The 2–5 kHz [edge](edge.md) modem is not assumed to survive telephone codecs.

- Measure a separate narrowband profile on real consented calls, over narrowband, wideband and
  transcoding paths, and publish the codecs/routes, level/noise settings, bit/packet error rates,
  latency, failures and raw non-personal fixtures.
- Delivering a sound or QR payload proves no authentication or liveness. It is not enabled as a
  verification factor without a written protocol, threat analysis, independent review and
  reproducible measurements.

## Device policy readback checkpoint

DBA devices holding `subetha:subscribe` for one exact owned topic may GET its policy through
`/v1/topics/:topic`. They cannot list topics, read another owner's policy or change/delete a
topic. This permits the P2PMFA frame to verify private settings without an admin token.
Production merge and deployment remain separate from the isolated integration branch.
