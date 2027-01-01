# Tokens & policies

Two tools control who can do what, and how much it can cost: **tokens** (credentials with scopes
and caps) and **topic policies** (rules attached to a topic).

## Credentials

| Credential | How it's sent | For |
|---|---|---|
| API token `se_…` | `Authorization: Bearer se_…` (or Basic with an empty user, or `?auth=`) | scripts, servers, agents, web pages; the console's session after signing in with [devicebasedauth.org](https://devicebasedauth.org) (DBA): an `admin` token that expires in 30 days, listed under Tokens |
| DBA device | `Authorization: DBA …` and `DPoP: …` | [devices](devices.md), within their grants |
| Device signature | `X-Device-Id`, `X-Device-Time`, `X-Device-Nonce`, `X-Device-Signed-Headers`, `X-Device-Signature` | devices with an [attached key](devices.md#signing-keys-e2ee-and-signed-messages) |
| DBA connector token | `Authorization: Bearer eyJ…` | [MCP clients](agents.md) connected through DBA, on `/mcp` only |
| Clerk OAuth access token | `Authorization: Bearer …` | [MCP clients](agents.md), where Clerk is configured |
| Clerk session | `Authorization: Bearer eyJ…` | the web console, after signing in with Clerk |
| App session `se_…` | `Authorization: Bearer se_…` | an app of this relay, such as SubEtha Chat, [after signing in through the console](#app-sessions) |

All requests are rate limited: 600 per minute per credential, 60 per minute per IP without one.
Over the limit you get `429 rate_limited` with `Retry-After`.

## Tokens

<!-- include: samples/curl/tokens.sh -->

<!-- include: samples/ts/tokens.ts#snippet -->

| Field | Meaning |
|---|---|
| `scopes` | What the token may do (below). Required. |
| `transports`, `deny_transports` | Allow- and deny-lists of transports its publishes may use, e.g. deny `sms` and `voice`. |
| `daily_cap_usd`, `total_cap_usd` | Spend caps for everything charged to the token. |
| `origins` | Makes it a [publishable token](#publishable-tokens). |
| `ips` | Client addresses or CIDR ranges it works from, e.g. `["203.0.113.0/24", "2001:db8::/32"]` (up to 32). Requests from anywhere else get `403 forbidden`. |
| `expires_in_s` | Lifetime. |
| `name` | For your own bookkeeping. |

The secret is returned once. `GET /v1/tokens` lists tokens without secrets, and
`DELETE /v1/tokens/{id}` revokes one immediately.

`GET /v1/whoami` tells any credential about itself: the account's handle, its own scopes and
`expires_at` (ms since the epoch, `null` when it never expires). A service can check it on a schedule
and warn before its token stops ([alerts](alerts.md#keep-an-unattended-publisher-working)).

In a scope, and wherever a request names a topic, `@me/` stands for your own handle (still, after it
[moved to another account](getting-started.md#on-another-phone-or-computer)): a token made
with `publish:@me/ops` by `@alice` is stored as `publish:@alice/ops`. Only a signed or encrypted
message must name its topic in full.

### Scopes

| Scope | Allows |
|---|---|
| `admin` (or `*`) | Everything: account, billing, tokens, topics, endpoints, devices. |
| `publish`, `subscribe` | Publish to / read any topic the account can. |
| `publish:@alice/*` | Publish to any topic under `@alice/`. |
| `publish:@alice/pages_*` | Publish to the namespace `pages`: topics `@alice/pages_…`, never `@alice/pages-pro_…` ([namespaces](static-web-apps.md#namespaces)). |
| `subscribe:@alice/doorbell` | Read one topic. |
| `publish:t_…` | One secret topic. |
| `notify`, `notify:<pattern>` | See the account's endpoints (addresses masked), send the topics it covers to them, and add Web Push endpoints of its own, which go when the token does. Needs `subscribe` for the same topics. |

Only `admin` tokens create tokens, and a token can't create one with more power than it has: its
scopes, caps, expiry, transports, origins, and IPs bound the new token's.

### App sessions

An app that this relay offers, such as SubEtha Chat, signs people in through the console and gets a
session of its own. It never sees the sign-in, or an `admin` token. The relay's configuration says
which apps there are, their addresses and their scopes (`GET /v1/config`, `apps`).

- It lasts at most 30 days, and keeps the caps and limits of the token it came from.
- It can't create tokens or devices, or change the account. Chat's messages, manages workspaces, and
  sends its own notifications to your endpoints.
- Signing out of the app or the console ends both in that browser. Ending the sign-in elsewhere,
  or revoking the token, ends the app's session too.
- It is listed under **Tokens** with the app's name, where you can revoke it.

The app sends people to the console with the SHA-256 of a random verifier, and the console sends them
back with a one-time code ([code](subetha:op/createAppSessionCode), [session](subetha:op/createAppSession)).
In the JavaScript SDK, `startAppSignin` and `finishAppSignin` do the app's part.

### DBA device actions

A device authenticated with [devicebasedauth.org](https://devicebasedauth.org) (DBA) acts within
its granted `subetha:*` actions and topic resources (such as `@me/ops` or `@me/*`):

| DBA action | Allows |
|---|---|
| `subetha:publish`, `subetha:subscribe` | Publish to / receive from matching topics (offline verification). |
| `subetha:notify` | Register and manage the device's own `webpush`, `apns`, or `fcm` push endpoints for topics allowed by both `subscribe` and `notify` (offline). |
| `subetha:topics:setup` | Create matching topics and set `public_read`, `retention_s`, `daily_cap_micros`, `monthly_cap_micros`, `max_cost_per_message_micros`, `rate_per_min`, `burst`, `min_priority`, `dead_letter` (also covered by the grant), `dead_letter_on`, and `quiet_hours`. Admin-only policy fields (`public_publish`, `allowed_publishers`, `allowed_readers`, `allow_transports`, `deny_transports`, `email_senders`, `paused`, …) stay unchanged. |
| `subetha:routing:read` | List endpoints and subscriptions bound to matching topics (endpoints and subscriptions for other topics stay hidden). |
| `subetha:routing:write` | Add, verify, rename, set `inbound_topic` on, and delete endpoints bound exclusively to matching topics; create, edit (`filter`, `after_s`, `min_priority`, `paused`), and delete subscriptions on matching topics. Creating an endpoint, creating a subscription, or setting `inbound_topic` requires an online DBA decision (`POST /api/v1/authorize`, bound to the request's `body_sha256` and billed as `dba_decision`), so owner gates, usage limits, and instant revocation apply; policy edits and reads run offline unless the grant itself requires online approval. |
| `subetha:tokens:write` | Create scoped, daily-capped, expiring `publish`/`subscribe` API tokens (never `admin`, `*`, or `topics`, and never wider than the device's own grants, caps, expiry, or transports) for a matching topic or pattern, list non-admin tokens within the grant, and revoke them. Creating a token always requires an online DBA decision through an owner gate (`gates: { require: true, fail_open: false }` in the DBA catalog, bound to the request's `body_sha256` and billed as `dba_decision`), and returns the secret sealed to the caller's P-256 public key (`seal_to`, compact JWE `ECDH-ES`/`A256GCM`) so no log, proxy, or MCP transcript holds the plaintext secret. Listing and revoking run offline with no gate approval. |
| `subetha:reports:setup` | Read and change how matching topics take [problem reports](problem-reports.md) (`GET` / `PUT /v1/reports/settings`): keys, retention and limits, creating the topic when there is none, and turning reports off. The rest of the topic's policy stays as it is. Every change requires an online DBA decision through an owner gate (`gates: { require: true, fail_open: false }`, bound to the request's `body_sha256` and billed as `dba_decision`). The approval names the topic, not the numbers, so a device can't set the reports' `daily_cap_micros` over the default ($0.02) or what the topic already has. |
| `subetha:account:link` | Link the device's DBA account from a terminal (`POST /v1/dba/link`) without opening the SubEtha console: either create and link a new SubEtha account (optional `handle`), or link an existing SubEtha account with a single-use `link_code` minted by its admin (`POST /v1/dba/link/start` with `mode: "device"`). Requires a device-bound DBA credential and an online DBA gate decision (`gates: { require: true, fail_open: false }`, bound to `request.body_sha256`) so the owner approves the link at DBA each time. |

Opening `subetha:topics:setup`, `subetha:routing:read`, `subetha:routing:write`, `subetha:tokens:write`,
`subetha:reports:setup` and `subetha:account:link` intentionally relaxes the earlier "devices never manage the account" rule
for topic-scoped alert setup and DBA-approved terminal linking. Admin tokens, who may publish or read,
other topics, billing, account settings, and unlinking remain admin-only.

### Publishable tokens

For a public web page, create a token with `origins` set. Such a token:

- only works on requests whose `Origin` header is one of `origins`;
- has exactly one topic scope: one topic (`subscribe:@alice/status`, `publish:@alice/guestbook`) or
  one namespace (`subscribe:@alice/pages_*`), never `*` or a whole handle;
- must have a `daily_cap_usd`.

Anyone can read it from the page, so assume it's public; the scope, origin, and cap bound what it
can cost you. Use one for [`<subetha-feed>` / `<subetha-send>`](sdks.md#web-components).

## Topic policies

`PUT /v1/topics/{topic}` creates a topic or replaces its policy:

<!-- include: samples/curl/topic-policy.sh -->

<!-- include: samples/ts/topic-policy.ts#snippet -->

| Policy field | Meaning |
|---|---|
| `public_publish` | Anyone may publish without credentials. Charged to you, within the anonymous limits. |
| `anon_rate_per_min` | Anonymous publishes per minute (default 60). |
| `anon_daily_cap_micros` | Daily cap on what anonymous publishes may cost you (default $1). |
| `rate_per_min`, `burst` | Topic-wide publish rate limit (messages per minute) and burst size, for every publisher. |
| `public_read` | Anyone may subscribe to this namespaced topic. (Secret topics are always readable by name.) |
| `allowed_publishers`, `allowed_readers` | Extra account, token, or device ids allowed to publish / read. |
| `require_signature` | Reject messages without a valid device signature. |
| `allow_transports`, `deny_transports` | Transports deliveries may / may not use. |
| `min_priority` | Per-transport minimum priority, e.g. `{"sms": 4, "voice": 5}`. |
| `max_cost_per_message_micros` | Drop deliveries beyond this cost per message. |
| `daily_cap_micros`, `monthly_cap_micros` | Daily and monthly caps on owner-side spend for this topic (deliveries and reads). |
| `retention_s` | How long messages are kept (default 12 h, up to 30 days). Longer costs more rent. |
| `quiet_hours` | `{"start": "22:00", "end": "07:00", "tz": "America/Chicago"}` (`tz` is an IANA zone, default UTC): paid transports are suppressed. |
| `email_senders` | Who may publish by [inbound email](transports.md#email): addresses, `@domain`, or `*`. |
| `dead_letter` | Another of your topics that receives an event for each delivery that can't be made ([Dead letters](alerts.md#dead-letters)). |
| `dead_letter_on` | Which outcomes are dead-lettered: `failed` (default), `not_sent` (the reservation was refused) and `unacknowledged` (an escalation ran out). |
| `dead_letter_per_hour` | Most dead letters per subscription per hour (default 60, up to 600); the rest are counted. |
| `reports` | Takes sealed problem reports from anyone, charged to you ([API](subetha:op/sendReport)). Needs `keys`, your public keys; also `retention_days` (30), `per_hour` (5) and `per_day` (20) for one device, `address_per_day` (60) and `daily_cap_micros` ($0.02). |
| `paused` | Kill switch: reject publishes. |

The effective rules for any delivery are the intersection of the account, topic, subscription,
device, token, and message settings. Nothing a publisher sends can widen what the owner allows.

## Account- and device-level controls

`PATCH /v1/account` sets account-wide `daily_cap_micros`, `monthly_cap_micros`,
`allow_transports` / `deny_transports`, and an account kill switch (`paused`).
`PATCH /v1/devices/{id}` pauses or resumes a single device (`paused`) and sets per-device
`allow_transports` / `deny_transports`. Every change to tokens, topics, endpoints, and devices is
written to an audit log: `GET /v1/audit` (admin), or the console's **Account** tab.
