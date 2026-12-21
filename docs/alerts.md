# Alerts and acknowledgements

The contract for apps that use SubEtha to alert a person and learn whether they responded (for
example P2PMFA's "call them now" alerts). It is built from publishing, subscriptions with
escalation delays, acks, traces and E2EE.

SubEtha delivers alerts and records acknowledgements. It does **not** approve anything: an
acknowledged alert means a person saw it, not that a protected action may go ahead. Approval stays
with [devicebasedauth.org](https://devicebasedauth.org) (DBA) policy.

## Who does what

| Party | Credential | Does |
|---|---|---|
| The app asking for help (a static web app) | a DBA device for its origin, through the [frame](static-web-apps.md) | publishes the alert to a topic in its namespace (`subetha:publish` on `@me/<ns>_*`) |
| The person being asked | their own app's DBA device, or a verified phone | subscribes (`subetha:subscribe`), registers push (`subetha:notify`), acks |
| The topic owner (the account) | its balance | pays every delivery and escalation step |

A browser registers Web Push for itself with `subetha:notify` (a `webpush` endpoint owned by that
device: [Static web apps → Web Push](static-web-apps.md#live-while-open-web-push-when-closed)), and
a native app its APNs or FCM token the same way ([Transports](transports.md#apns-and-fcm)).
Telephone steps (SMS, voice) use endpoints the account verifies; see [Transports](transports.md).

## Writing an alert

An alert must say **who asked and what to do** ("Alice asks you to call her now"). It must never
carry a code, a pairing secret or the details of the request in anything a lock screen, SMS or
provider can show.

- **Previews.** Push banners, SMS, voice and email show the `title` and `message`. For an
  E2EE message (spec §5) the title is encrypted too, so previews show the topic name and
  "encrypted message — open in a SubEtha app", and SMS/MMS never carry an encrypted attachment.
- **The recommended shape** is two messages on the topic:
  1. an unencrypted alert whose `title`/`message` hold only who asked and what to do, with
     `priority: 5` so the escalation steps (below) apply;
  2. an E2EE message (any priority) with the request details, read in the app after it opens.
- SubEtha cannot tell a secret from other text. Keeping secrets out of the cleartext alert is the
  publishing app's job.

## Size, retention and expiry

| Limit | Value |
|---|---|
| Message body (`message`, after encryption and base64url) | 4 KB (`message_too_large`) |
| JSON publish body | 16 KB |
| Web Push payload | ~3.8 KB; larger envelopes are trimmed (`truncated: true`) and ciphertext is dropped rather than cut, so fetch by id |
| Retention | the topic's `retention_s` (default 12 hours, at most 30 days), never past the message's own `expires` |
| Signed or encrypted messages | must carry `id` and `time`; `time` within 5 minutes ahead and 7 days back |

Set `expires` (epoch seconds, or the `X-Expires` header) on every alert. **No escalation step runs
after the publisher's `expires`**: a queued step that comes due later is skipped and its
reservation released (`skipped: message expired` in the trace). A topic's short retention does not
cut an alert short: its trace, and so its acknowledgement, are kept until an hour after its last
escalation step.

## Escalation

Each subscription has `after_s` (its delay) and `min_priority`. A priority-5 alert typically plans:

| Step | Subscription | `after_s` |
|---|---|---|
| Live (the app is open) | stream or WebSocket | 0 |
| Web Push | `webpush` endpoint | 0 |
| SMS | verified phone, `min_priority: 4` | 30 |
| Voice call (press 1 to acknowledge) | verified phone, `min_priority: 5` | 60 |

Use `X-Deadline: 120` (`route.deadline_s`) for a two-minute target: steps at or after the
deadline are left out of the plan, and a step that runs late is skipped. `X-Dry-Run: 1` returns
the plan and its price first.

Each step reserves its price from the owner's balance when the alert is published, and checks
again before it sends: a step is skipped (and its reservation released) once the alert is
acknowledged, after the deadline or expiry, or if the subscription was removed or paused, the
topic or account paused or frozen, or the device's DBA credential revoked.

**Telephony availability.** `GET /v1/config` answers `telephony: {sms, voice, whatsapp}`. In
production, US SMS and voice stay off until SubEtha's A2P 10DLC registration is approved. While
`sms` is false, an app must not offer or promise a text, and a refused text is never shown as sent.

## Delivery and acknowledgement states

`GET /v1/traces/<id>?topic=<topic>` (topic owner: an `admin` credential, or a credential with
`subscribe` on that topic — endpoint addresses and raw provider error bodies are hidden without
`admin`) returns the plan, one event per attempt, the `ack` and a `delivery` summary:

```json
{ "ack": null,
  "delivery": { "state": "pending", "delivered": 1, "pending": 2, "failed": 0, "skipped": 0, "not_sent": 0 } }
```

| `delivery.state` | Means |
|---|---|
| `pending` | at least one step has not run yet |
| `unacknowledged` | every step has run, at least one reached a live connection or a provider, and **nobody acknowledged**: the escalation is exhausted |
| `undelivered` | every step has run and none reached anyone (refused, failed, skipped) |
| `acknowledged` | a person acknowledged it (`ack` has `time` and `via`) |

A provider's receipt (Twilio accepted the text, the push service accepted the push, the webhook
answered 2xx) counts as `delivered`, **never** as an acknowledgement. Only these are
acknowledgements:

- `POST /v1/ack {topic, id, via}` from a caller who can read the topic (the app, after the person
  opens it);
- `{"event":"ack","id":…}` on a subscribed WebSocket;
- an SMS reply `ACK <id>` from the verified number, or pressing 1 in the voice call.

Event `result`s per step: `delivered`, `retrying`, `failed` (the provider refused it or retries ran
out; e.g. a Twilio refusal is `failed` with its error), `not sent` (the reservation was refused,
for example **no funds**), and `skipped: <reason>`.

## Acknowledgements are idempotent and can't come early

- Only a message the topic has published, and still stores or traces, can be acknowledged. An ack
  for any other id is refused (`404 not_found` from `POST /v1/ack`; ignored on other transports;
  "This alert has expired" in a call), so nobody can acknowledge an id before it is published.
- The first acknowledgement wins. Repeats, over the same or another transport, answer success and
  change nothing (`ack.via` stays the first one).
- An acknowledgement on one topic never reaches a message on another.

## Publishing once

- `Idempotency-Key` on a publish: a retry with the same key and body returns the first message
  with `X-Duplicate: 1` and plans no second fan-out; the same key with another body is
  `409 conflict`.
- A message `id` chosen by the app (required for signed and encrypted messages) is deduplicated
  the same way. A signed message can't be published again for its whole acceptance window, even
  after its retention ends.

## Stopping sharing

When a person stops sharing, delete their subscriptions (or, for a browser, the `webpush` endpoint
its device owns). That takes effect immediately for:

- **future alerts**: they are no longer planned for that person;
- **steps already queued**: each re-checks its subscription before sending and is skipped
  (`skipped: subscription deleted`) with its reservation released.

Revoking the person's DBA device does the same for that device's endpoints. Stopping sharing does
not change any approval policy at DBA; that is a separate change there.

## Failure cases to handle

| Case | What SubEtha does | What the app should show |
|---|---|---|
| No funds | the publish or the step is refused (`402`, or `not sent` in the trace) | "could not alert"; never "sent" |
| Push service failure | step `failed` (a gone subscription is removed); later steps still run; a [dead letter](#dead-letters) if the topic has one | keep waiting for the next step |
| SMS refused or unavailable | `failed` / not planned | never "texted" |
| Exhausted escalation | `unacknowledged`; a [dead letter](#dead-letters) with `dead_letter_on: ["unacknowledged"]` | "no response": fall back to another way of reaching them |
| Late acknowledgement after expiry | refused | treat as unacknowledged |
| Replay of an ack or a publish | no change / `X-Duplicate: 1` | nothing |

## Dead letters

A topic can name a **dead-letter topic**: another topic of yours that receives an event for each
delivery that can't be made. Set it with `dead_letter` in the topic's
[policy](tokens.md#topic-policies). Without one, a failed delivery is only in the
[trace](pricing.md#traces).

| Reason (`dead_letter_on`) | When |
|---|---|
| `failed` (default) | A delivery failed for good: a `4xx`, the 5th attempt, or past its `X-Deadline` |
| `not_sent` | The delivery's payment reservation was refused (usually an empty balance, so the dead letter may be refused too) |
| `unacknowledged` | An [escalation](#escalation) ran every step, at least one reached someone, and nobody acknowledged: the message's state became `unacknowledged`. Once per message, and only for plans with an `after_s` step, so a topic of plain webhooks doesn't dead-letter every message |

Each dead letter is a thin event that refers to the original rather than copying it:

- **Tags:** `dead-letter`, the reason and the transport, so subscriptions on the dead-letter
  topic can route by them (`"filter": {"tags_any": ["webhook", "slack"]}`).
- **Title:** `Delivery failed: webhook`, `Not sent: sms` or `No acknowledgement`.
- **Message:** JSON with `topic`, `id`, `reason` and `suppressed`. A failed or unsent delivery adds
  `subscription`, `endpoint`, `transport`, `error` and `attempts`. An unacknowledged one is about
  the whole message: it adds `steps` (planned) and `delivered` (how many reached someone), and
  its tags carry no transport.

Each dead letter is a publish charged to you, plus the dead-letter topic's own fan-out. A broken
endpoint on a busy topic would publish one per message, so at most `dead_letter_per_hour` (default
60) are sent per subscription each hour. When the hour ends, one more event says how many were held
back: its tags are `dead-letter`, `suppressed` and the transport, and its JSON has `topic`,
`subscription`, `endpoint`, `transport`, `reason: "suppressed"`, the count in `suppressed`, and
`hour` (when that hour began, epoch seconds). If that event can't be sent, or another dead letter
goes out first, the next dead letter carries the count in its own `suppressed`.

A failure delivering a dead letter is never dead-lettered again. The original message's trace
records each dead letter (`dead-lettered`, `dead letter suppressed` or `dead letter failed`).

**Replay:** republishing a message with its original id would be dropped as a duplicate, so use
`POST /v1/redeliver {"topic", "id", "subscription"}`. It queues one new delivery to that
subscription under the topic's current policy, charged as an API request plus the delivery. It
needs the original message to still be stored, so give the source topic a `retention_s` that
covers how long you might take to replay.

<!-- include: samples/curl/dead-letter.sh -->

## See also

- [Static web apps](static-web-apps.md): the DBA frame, namespaces, Web Push.
- [Subscribing](subscribing.md): acks and live delivery.
- [Transports](transports.md#escalation): escalation, SMS and voice.
- [Devices](devices.md): E2EE keys and signed messages.
