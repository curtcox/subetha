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

## Setting up alerts from a terminal or an agent

Once your [devicebasedauth.org](https://devicebasedauth.org) (DBA) account is linked, a terminal
device (via the `subetha` CLI or SDK) or an AI agent (via `/mcp`) can set up and operate alerts for
the topics its DBA grant names without opening the console:

- **`subetha:topics:setup`** creates matching topics and sets retention, spend caps, rate limits,
  `min_priority`, `dead_letter` (also within the grant), `dead_letter_on`, and `quiet_hours`.
- **`subetha:routing:read`** lists endpoints (addresses masked) and subscriptions bound to matching
  topics; everything for other topics stays hidden.
- **`subetha:routing:write`** adds, verifies, renames, sets `inbound_topic` on, and deletes
  endpoints bound exclusively to matching topics, and creates, edits, or deletes subscriptions on
  them. Routing to a new destination (`POST /v1/endpoints`, `POST /v1/subscriptions`, non-null
  `inbound_topic`) asks DBA online (`POST /api/v1/authorize`, bound to `request.body_sha256` and
  billed as `dba_decision`), so owner gates and instant revocation apply.
- **`subetha:tokens:write`** mints scoped, daily-capped, expiring `publish`/`subscribe` API tokens
  (never `admin`, `*`, or `topics`, and never wider than the grant) for a matching topic or
  pattern. Its DBA catalog entry requires an owner gate every time, and the secret is returned
  sealed to the caller's P-256 public key (`seal_to`, compact JWE `ECDH-ES`/`A256GCM`) so no log,
  proxy, or MCP transcript holds it. Listing and revoking run offline with no gate approval.
- **`subetha:subscribe`** lets the device read delivery traces (`GET /v1/traces/{id}?topic=…` or
  MCP `get_trace`), with endpoint addresses and raw provider errors redacted for non-admin callers.

Online decisions need a key that only the relay's operator can set. `GET /v1/config` says whether they
work (`devicebasedauth.online_decisions`): check it before enrolling a device to create tokens or add routes.

### From a terminal

<!-- include: samples/cli/alert-setup.sh -->

### From TypeScript (executed in CI)

<!-- include: samples/ts/alert-setup.ts#snippet -->

### From an MCP agent

Connect the agent to `https://subetha.us/mcp` through DBA OAuth with the actions above.
`tools/list` exposes only the tools the connection's grant allows: `create_topic`, `list_topics`,
`list_endpoints`, `create_endpoint`, `verify_endpoint`, `update_endpoint`, `delete_endpoint`,
`list_subscriptions`, `create_subscription`, `update_subscription`, `delete_subscription`,
`list_tokens`, `create_token` (requires `seal_to` so no MCP result holds a plaintext secret),
`revoke_token`, and `get_trace`. Every tool runs the same REST checks as the CLI and SDK.

An agent browser stays refused on sensitive actions in the console
([Agent browsers](agents.md#agent-browsers)): these grant-scoped REST, CLI, and MCP routes are its
sanctioned path instead.

### Keep an unattended publisher working

Give the publisher its own DBA identity with `subetha:publish` on one topic and a spend cap.
A setup device can change routing, but the running publisher needs only publish access.

- **On a host that runs the DBA CLI**, enroll one profile on the publisher host. The owner approves
  this request at DBA. The private key stays on the publisher host.

  ```sh
  dba --profile alert-publisher enroll --aud subetha.us --name "Alert publisher" \
    --grant '{"actions":["subetha:publish"],"resources":["@me/alerts"],"limits":{"spend_usd_per_month":1}}'
  dba --profile alert-publisher curl -sS -X POST -H 'Content-Type: application/json' \
    --data '{"topic":"@me/alerts","message":"Publisher check","priority":3}' 'https://subetha.us/?dry_run=1'
  ```

  Use the same call without `dry_run=1` to deliver, and set a stable `Idempotency-Key` on retries.
  The CLI renews the profile when due before sending requests, while DBA still allows renewal.
  Run `dba --profile alert-publisher renew --if-due` on a schedule for quiet publishers and monitor
  its result so an expired or revoked profile is visible before an alert is needed. After a
  planned `dba --profile alert-publisher renew --rotate`, run the dry-run check again with the
  same profile. Its grants and the topic's budget still apply. Revoke the setup profile separately.
- **On GitHub Actions**, approve one [DBA trust policy](https://devicebasedauth.org/docs/github.html#actions)
  for the repository, workflow and topic. Pin and use
  [`setup-dba` and `subetha-notify`](https://github.com/curtcox/dba-actions) together. Each run
  exchanges GitHub's OIDC token for its own short-lived credential. To check rotation, run a dry
  run on a new job and confirm the job received a new credential ID. Deleting the policy stops
  future exchanges.
- **On a host that only accepts a bearer secret**, use a separate authorized DBA token-issuer
  profile that has publish and `subetha:tokens:write` for the topic. Renew that profile before
  rotation when due. Use `subetha token create --dba-profile alert-issuer --sealed` with one
  publish scope, a daily cap and an expiry shorter than the issuer's remaining lifetime.
  The owner approves issuance at DBA. Pipe stdout directly to the host's secret store, check
  the new credential with a dry run, then revoke the old token by ID. Schedule the next rotation
  before expiry: `GET /v1/whoami` with the publisher's own token answers its
  `credential.expires_at`, so the publisher can check daily and warn a month ahead
  (`subetha whoami` prints it). An expiring one-day setup profile cannot supply a permanent token. A host
  requiring fully unattended bearer rotation needs a runtime identity that can renew itself
  or a separately approved way to provision it.

### What stays with a person, and why

| Step | Why it stays with a person |
|---|---|
| **Approving the DBA account link** | Decides which DBA account's devices may act for this SubEtha account. You can start the link from a terminal (`subetha dba link`, `POST /v1/dba/link/start` with `mode: "terminal"`, or a DBA device holding `subetha:account:link` at `POST /v1/dba/link`), without opening the SubEtha console, while the owner still approves the link at devicebasedauth.org. |
| **Allowing Web Push** | The browser asks the person for notification permission on that phone or laptop before creating a push subscription. |
| **Reading a phone or email verification code** | Proves who controls the inbox or phone number; once read, the 6-digit code itself can be submitted via CLI, API, or MCP `verify_endpoint`. |
| **Adding money** | The cardholder authorizes payment and allowances in tally. |
| **Carrier and provider registration** | A2P 10DLC campaigns, email domain verification, and Slack OAuth app installs require the account holder's signature or provider consent. |

## See also

- [Static web apps](static-web-apps.md): the DBA frame, namespaces, Web Push.
- [Subscribing](subscribing.md): acks and live delivery.
- [Transports](transports.md#escalation): escalation, SMS and voice.
- [Devices](devices.md): E2EE keys and signed messages.
