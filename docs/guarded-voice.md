# Guarded-line two-way voice bridge (P2PMFA)

A guarded-line two-way voice bridge for P2PMFA call screening and scam interruption. It extends
[Alerts and acknowledgements](alerts.md) with an explicit two-party call state machine, mandatory
all-party consent disclosure, fail-closed screening, prepaid maximum-duration holds, and
user-owned Twilio credentials through [devicebasedauth.org](https://devicebasedauth.org).

> **Hosted rollout gate:** Disabled by default (`GUARDED_VOICE_ENABLED` unset) until
> [Guarded-Line Voice Bridge Consent & Privacy Policy](legal/guarded-voice-consent.md) completes
> legal review. Check `GET /v1/config` (`telephony.guarded_voice`) before offering the flow.

## Privacy and consent invariants

- **All-party disclosure first.** Both the caller and the protected person hear the disclosure
  announcement and must press `1` to consent **before** any screening, transcription, model
  processing, or two-way conference join can begin. Calling `POST /v1/voice/sessions/:id/screen`
  or `/join` before both consents are granted returns `409 conflict` (`consent_required`).
- **No covert recording, no voiceprints, no stored third-party audio.** Every conference sets
  `record="do-not-record"`. Requests carrying `record`, `recording`, `voiceprints`, `store_audio`,
  `skip_announcement`, or `skip_consent` are rejected (`400 bad_request`). Screening snippets are
  evaluated ephemerally and never written to D1, audit logs, or SubEtha topics.
- **Fail-closed screening.** Any `flag`, `error`, timeout, or moderation-provider failure moves
  the call to `holding` (with a bounded `hold_timeout_s`) or `ended` (`fail_closed_action: "end"`)
  and blocks `join` (`409 screening_not_passed`).
- **No raw user provider secrets.** User-owned Twilio credentials live only in devicebasedauth.org
  provider links (`lnk_…`), never in SubEtha.

## State machine

| State | Meaning | Allowed transitions |
|---|---|---|
| `created` | Max-duration cost hold reserved; no calls placed yet | `connect` → `announcing`, `end` → `ended` |
| `announcing` | Both legs dialed with mandatory disclosure `<Gather>` TwiML | First party consents → `consent_pending`; failure/reject/hangup → `ended` |
| `consent_pending` | One party consented; waiting on the second party | Second party consents → `screening`; reject/timeout/hangup → `ended` |
| `screening` | Both parties heard disclosure and consented; screening allowed | `screen` pass → stays `screening` (`passed`); flag/error → `holding` or `ended`; `join` (only when `passed`) → `joined` |
| `holding` | Call placed on neutral hold with bounded `hold_expires_at` | `screen` pass + `join` → `joined`; hold timeout / hangup / `end` → `ended` |
| `joined` | Two-way `<Conference record="do-not-record">` active | `hold` → `holding`; hangup / budget / revocation / `end` → `ended` |
| `ended` | Terminal; legs hung up and prepaid hold settled/released | None (idempotent) |

Terminal `end_reason` values: `completed`, `caller_hangup`, `protected_hangup`,
`consent_rejected`, `announcement_failed`, `screening_flagged`, `screening_failed`,
`hold_timeout`, `budget_exhausted`, `provider_outage`, `cancelled`, `credential_revoked`.

## User-owned provider credentials (DBA links)

SubEtha enrolls a scoped P-256 DBA credential (`aud: api.twilio.com`, `action: twilio:voice:bridge`,
`resource: twilio/link:<lnk_…>`) sealed with `TRANSFORM_KEYS_SECRET`:

1. `POST /v1/voice/credentials` with `{ provider: "twilio", link: "lnk_…", from_number: "+1…", budget_usd_per_month: 20 }` → `202` with `approval_url`.
2. Approve on devicebasedauth.org, then `POST /v1/voice/credentials/:id/finish` → `state: "active"`.
3. `GET /v1/voice/credentials` lists metadata only (never secrets).
4. `DELETE /v1/voice/credentials/:id` (or revoking at DBA, or unlinking DBA via `DELETE /v1/dba/link`)
   immediately terminates active sessions using that credential (`credential_revoked`), hangs up
   active legs, settles reservations, and revokes the credential at DBA.

## Session API

All session control routes require an admin credential. Sensitive actions (`POST /v1/voice/credentials`,
`/finish`, `POST /v1/voice/sessions`, `/connect`, `/join`) are refused to agent browsers
(`403 agent_not_allowed`); `hold`, `end`, and `DELETE` stay open for safety.

| Method & path | Purpose |
|---|---|
| `POST /v1/voice/sessions` | Create session & reserve max-duration hold (`Idempotency-Key` supported; optional `auto_connect: true`) |
| `GET /v1/voice/sessions` | List sessions (`?state=active` for live calls); lazily enforces timeouts, budget, and revocation |
| `GET /v1/voice/sessions/:id` | Inspect session state, consent/screening status, billing, and event timeline |
| `POST /v1/voice/sessions/:id/connect` | Idempotently dial caller and protected legs with announcement TwiML |
| `POST /v1/voice/sessions/:id/screen` | Run fail-closed screening (`{ verdict, categories }` or ephemeral `{ text_snippet }` via DBA moderation) |
| `POST /v1/voice/sessions/:id/hold` | Idempotently place legs on neutral hold with bounded `hold_timeout_s` |
| `POST /v1/voice/sessions/:id/join` | Idempotently join both legs into `<Conference record="do-not-record">` (requires announcement + consent + `passed`) |
| `POST /v1/voice/sessions/:id/end` | Idempotently end call, hang up legs, and settle/release reservation (allowed even if feature flag is turned off) |

## Webhook authentication and replay protection

Twilio callbacks hit `/v1/hooks/twilio/guarded/:id/{consent,announcement-failed,status}`:

- **Dual authentication:** Every callback verifies both the HMAC URL token (`?t=…`, bound to
  session + event + leg) and `X-Twilio-Signature` (verified via DBA's `/api/v1/twilio/verify-webhook`
  for user-owned DBA credentials, or `TWILIO_AUTH_TOKEN` for local/operator Twilio).
- **Cross-session protection:** `CallSid` must match the session's recorded leg.
- **Replay & sequence protection:** `I-Twilio-Idempotency-Token` (or event tuple) is claimed once
  in D1 (`guarded_voice_webhooks`); duplicates return idempotent TwiML without mutating state or
  double-settling. Monotonic `SequenceNumber` and status ordering ignore late/out-of-order callbacks.

## Pricing and abuse limits

- **Prepaid holds:** `POST /v1/voice/sessions` reserves `ceil(max_duration_s / 60)` minutes upfront
  (`guarded_voice_bridge_minute` for DBA-linked credentials, `guarded_voice_hosted_minute` for
  operator Twilio) under the `"telephony"` hold category, and settles to actual billed minutes on
  completion (0 µ$ on provider outage or pre-announcement failure). Each screening check charges
  `guarded_voice_screen`.
- **Limits:** `max_duration_s` 60–900 s (default 300 s); `hold_timeout_s` 10–300 s (default 60 s);
  max 3 concurrent active sessions and 20 sessions/hour per account; telephony circuit breaker and
  per-country opt-in enforced.

## Staged-scam acceptance runbook

Run the local consented staged-scam acceptance flow against a local `wrangler dev` + mock Twilio
(zero real payment, zero undisclosed recording):

```bash
SUBETHA_URL=http://localhost:8787 SUBETHA_TOKEN=se_… TWILIO_AUTH_TOKEN=… \
  node scripts/guarded-voice-acceptance.mjs --topic @me/alerts
```

See also [P2PMFA dependencies](p2pmfa-dependencies.md) and
[Guarded-Line Voice Bridge Consent & Privacy Policy (Draft)](legal/guarded-voice-consent.md).
