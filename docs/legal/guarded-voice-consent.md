# Guarded-Line Voice Bridge Consent & Privacy Policy (Draft)

> **DRAFT, NOT LEGAL ADVICE.** This policy must be reviewed by qualified legal counsel, completed
> with `[ENTITY]` and `[JURISDICTION]` details, and approved before `GUARDED_VOICE_ENABLED=true`
> is set in any hosted deployment.

## 1. Feature gate

The guarded-line two-way voice bridge is **disabled by default** in staging and production
(`GUARDED_VOICE_ENABLED` unset) and must remain disabled in hosted deployments until this policy
is reviewed and adopted by `[ENTITY]`.

## 2. All-party consent and pre-screening disclosure

1. Every guarded-line session enforces **all-party consent** (`US-ALL-PARTY` default and all
   jurisdiction profiles).
2. Both the caller and the protected person hear an explicit voice disclosure announcement before
   any screening, transcription, model evaluation, or two-way conference bridge can start.
3. Each party must actively press `1` on their keypad to grant consent. Pressing any other key,
   failing to respond before timeout, or hanging up immediately terminates the call for all
   parties (`consent_rejected` or `announcement_failed`).
4. SubEtha rejects API requests that attempt to skip announcements or bypass consent.

## 3. No covert recording, no voiceprints, no stored third-party audio

1. **No recording:** Every Twilio `<Conference>` leg is configured with `record="do-not-record"`.
   SubEtha never emits `<Record>` verbs and rejects requests asking for call recording.
2. **No voiceprints / biometric identifiers:** SubEtha does not extract, compute, or store
   voiceprints or biometric voice templates.
3. **No stored third-party audio or raw transcripts:** SubEtha does not store call audio blobs or
   raw transcripts of third-party speech in D1, R2, KV, audit logs, or SubEtha topics. Ephemeral
   text submitted to fail-closed safety screening is forwarded to the owner's chosen
   devicebasedauth.org moderation broker only after all-party consent and is discarded immediately
   after classification. Only structured metadata (state transitions, verdict, category labels,
   and billing totals) is retained.

## 4. User-owned provider credentials

User-owned Twilio credentials are stored only through [devicebasedauth.org](https://devicebasedauth.org)
provider links (`lnk_…`). SubEtha never accepts or stores raw user Twilio Account SIDs or Auth
Tokens. Revoking the credential at devicebasedauth.org or deleting it in SubEtha immediately
terminates active sessions using that credential.

## 5. Abuse prevention and emergency calls

1. Guarded-line sessions are capped by maximum duration (1–15 minutes), concurrent active session
   limits, hourly creation limits, country allow-lists, and prepaid cost holds.
2. The guarded-line bridge is **not** a substitute for emergency services (911 / 112 / 999) and
   must never be used to route emergency calls.
3. Contact `[CONTACT EMAIL]` at `[ENTITY]`, `[ADDRESS]` for compliance or consent inquiries.
