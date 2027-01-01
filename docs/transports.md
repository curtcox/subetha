# Transports

A transport is a path a message can take. Some are **live** (a device holds a connection), some
are **relay-pushed** to an endpoint (push, email, SMS…), and some are **edge** transports that run
entirely on devices and never touch the relay.

| Transport | id | Kind | Endpoint address | Verified by code? |
|---|---|---|---|---|
| WebSocket / SSE / JSON stream / poll | `ws`, `sse`, `poll` | live | – | – |
| Web Push | `webpush` | push | browser push subscription JSON | no (the browser owns it) |
| Apple Push (APNs) | `apns` | push | hex device token | no |
| Firebase Cloud Messaging | `fcm` | push | FCM registration token | no |
| Webhook | `webhook` | relay | `https://` URL | no (signed; secret shown once) |
| Email | `email` | relay, in/out | email address | **yes** |
| Slack | `slack` | relay, in/out | channel (via the Slack app) | OAuth install |
| Discord | `discord` | relay | `https://discord.com/api/webhooks/…` | no (token masked) |
| Telegram | `telegram` | relay, in/out | chat id (`123456`, `-100…`) or `@channel` | no (bot opt-in) |
| Matrix | `matrix` | relay | room id (`!room:server`) | no |
| MQTT | `mqtt` | gateway | MQTT topic (no `#`/`+` wildcards) | no |
| SMS | `sms` | relay, in/out | E.164, US or an opt-in country | **yes** |
| Voice | `voice` | relay | E.164, US or an opt-in country | **yes** |
| WhatsApp | `whatsapp` | relay, in/out | E.164, US or an opt-in country | **yes** |
| MCP | `mcp` | live (agents) | – | – |
| Reticulum / LXMF | `lxmf` | gateway | 32-hex LXMF destination | no |
| Meshtastic / LoRa | `meshtastic` | gateway | `!nodeid` (8 hex) or `channel:0`..`channel:7` | no |
| Another of your topics | `topic` | relay-internal | a topic you own (`@me/all-alerts`) | no |
| Bluetooth LE, audio, QR, LAN | `ble`, `audio`, `qr`, `lan` | edge | – | – (free, SDK only) |

The general recipe for relay-pushed transports:

1. `POST /v1/endpoints` with a `kind` and `address`. Email, SMS, voice, and WhatsApp endpoints
   receive a 6-digit code (charged like one delivery), which you confirm with
   `POST /v1/endpoints/{id}/verify` within 30 minutes (5 attempts). Until then an SMS or voice
   endpoint carries `consent`: what the number's owner agrees to by entering the code. Show it where
   the code is entered, as the console does.
2. `POST /v1/subscriptions` to deliver a topic to that endpoint, optionally with a `filter`
   (`priority`, `tags` that must all be present, `tags_any` of which one must be), `min_priority`,
   and `after_s` (an escalation delay).

Only the topic owner can subscribe endpoints to a topic, because the owner pays for delivery.
Deliveries are queued, retried with backoff on transient failures (timeouts, 429, 5xx), and
dropped on permanent ones (4xx, a revoked push token, an unverified endpoint). Every attempt is in
the message's [trace](pricing.md#traces). `GET /v1/status` shows which transports work with the
operator's credentials (`transports`) and which also work with your own (`byo_transports`: APNs,
FCM, Telegram, Matrix), and `GET /v1/config` reports `telephony: {sms, voice, whatsapp}`.

Each section below also lists the secrets an operator must set for the transport to work (see
[`infra/secrets.md`](https://github.com/curtcox/subetha/blob/main/infra/secrets.md) for where to
get each one).

## Live: WebSocket, SSE, JSON, poll

Covered in [Subscribing](subscribing.md). The cheapest transports, with no setup; `cheap` route
mode uses only these.

## Web Push

Browsers (desktop and Android, and iOS 16.4+ for installed web apps) receive notifications even
when the page is closed. The relay encrypts each push with aes128gcm (RFC 8291) and signs it with
a VAPID token (RFC 8292). Urgency follows priority (1–2 `low`, 3 `normal`, 4–5 `high`), the TTL
follows `expires` (default 24 h), and the push `Topic` is the message id, so a retried send
replaces an undelivered copy.

In the browser: read `vapid_public_key` from `GET /v1/config`, register a service worker, call
`subscribeWebPush()` from the SDK, and register the result as an endpoint. The site's
[`/sw.js`](https://github.com/curtcox/subetha/blob/main/apps/site/public/sw.js) shows the
notification, opens its click URL, and acks the message: each push carries `ack_url`, a
`POST /v1/hooks/webpush/ack` link signed for that one message, so a click stops escalation with no
credential in the service worker. A service worker of your own should do the same:

<!-- include: samples/web/webpush.js -->

On the relay's own site, where `/sw.js` is served, the SDK's `turnOnBrowserPush({ client, topics })` does all of
this from a button press, asking for permission first because Safari requires it, and
`turnOffBrowserPush({ client, topic })` undoes it. The console and chat use them. A site that serves a copy of
`/sw.js` itself passes the relay's origin too: `turnOnBrowserPush({ client, topics, relay: "https://subetha.us" })`. A static web app
does the same through the [devicebasedauth.org](https://devicebasedauth.org) (DBA) frame, with an
endpoint owned by its device (`subetha:notify`): see [Static web apps](static-web-apps.md#live-while-open-web-push-when-closed).

**Operator setup:** generate keys with `node workers/api/scripts/vapid-keys.mjs`, then set
`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (a `mailto:` or `https:` contact).

## APNs and FCM

Native apps register their push token with the SDK's `registerPush` (TypeScript, React Native,
Swift, Kotlin, Flutter; `register_push` in Python). In one `POST /v1/endpoints` with `topics`, it
creates the `apns` or `fcm` endpoint (`webpush` works too) and subscribes it to the topics, and
it returns the endpoint id for `unregisterPush`. Call it on every launch and whenever the token
changes: the same token gets its endpoint back (200, taking the new `credential_id` and `name`),
and only missing subscriptions are added. In Swift, `registerPush(apnsToken:topics:)` takes the
`Data` from `didRegisterForRemoteNotificationsWithDeviceToken`.

<!-- include: samples/ts/push-handling.ts#register -->

It works with an account API token that can manage endpoints, or, with no token in the app, as a
[devicebasedauth.org device](devices.md) with `subetha:notify` on the topics. A device's endpoint
is its own: it counts toward the device's 5, and it's deleted when the device is revoked or the
push service says the token is gone. The raw calls:

<!-- include: samples/curl/endpoint-push.sh -->

Each push shows an OS notification from the message's title and text, and carries the SubEtha
envelope under `subetha`: an object in the APNs payload, a JSON string in FCM `data`. The
envelope is trimmed to fit the service's payload limit: large optional fields go first, and `id`,
`topic`, `title`, `message`, and `priority` are always kept (the message may be shortened, and
ciphertext is dropped rather than cut). A trimmed envelope has `truncated: true`.

The SDK's `pushMessage` turns a notification into the whole message. It reads the envelope from
FCM data, an APNs `userInfo` or a Web Push payload, fetches the message by id when the push was
trimmed or encrypted (`GET /{topic}/json?id=<id>`, charged as a poll; `fetchMessage` in the SDKs),
and decrypts it with your topic keys. Then ack it (`ack`, or `POST /v1/ack`) so escalation stops:

<!-- include: samples/ts/push-handling.ts#snippet -->

When a push service says a token is gone (Web Push 404/410, FCM `UNREGISTERED`, APNs 410
`BadDeviceToken`/`Unregistered`), the endpoint is marked unverified and removed from its topics;
the app must register again. A device-owned endpoint (`subetha:notify`) is deleted instead.

**FCM setup:** set `FCM_SERVICE_ACCOUNT` to the service-account JSON from the Firebase console.
The relay mints and caches OAuth2 access tokens itself. FCM also reaches iOS apps that use
Firebase.

**APNs setup:** set `APNS_KEY_P8` (the `.p8` key, PEM), `APNS_KEY_ID`, `APNS_TEAM_ID`, and
`APNS_TOPIC` (the app's bundle id).

**BYO credentials (your own app):** to push to your own iOS bundle ID or Firebase project, upload
your APNs `.p8` key or Firebase service-account JSON via `POST /v1/push/credentials`. Private keys
are verified with WebCrypto on upload, stored write-only, and never returned by `GET`. The first
credential of each kind becomes your account default; you can also pin a specific `credential_id`
when creating or updating an `apns` or `fcm` endpoint (including `sandbox: true` for APNs
development builds). BYO credentials work wherever `GET /v1/status` lists `apns` or `fcm` in
`byo_transports`, even when `transports` (the operator's own credentials) says `false`.

**Keyless FCM (devicebasedauth.org link):** instead of uploading a service-account key, let your
Firebase project trust devicebasedauth.org through Workload Identity Federation (a DBA provider
link of kind `fcm`), then `POST /v1/push/credentials` with `kind: "fcm"`, `dba_link` (the link
id), `project_id` and an optional `budget_usd_per_month` (default 1). subetha asks your linked
devicebasedauth.org account for a credential that allows only `dba:links:token` on that one link;
approve it at the `dba.approval_url` and call `POST /v1/push/credentials/{id}/finish`. Each send
batch then uses a short-lived FCM token from the link (one DBA `link_token` fee, about an hour of
sends), and no Google key is stored anywhere. Deleting the push credential revokes the DBA
credential. Uploaded service-account keys keep working and are listed with `legacy: true`.

> **HTTP/2.** APNs only accepts HTTP/2, and a Worker's outbound `fetch()` isn't guaranteed to
> negotiate it with `api.push.apple.com`. Run the APNs relay in
> [`gateways/apns-relay`](https://github.com/curtcox/subetha/tree/main/gateways/apns-relay) (a
> zero-dependency Node service that forwards `POST /3/device/{token}` over one long-lived HTTP/2
> connection) and set `APNS_ENDPOINT` to its URL and `APNS_RELAY_SECRET` to its secret. The same
> relay sends `/sandbox/3/device/…` to Apple's sandbox, so set `APNS_SANDBOX_ENDPOINT` to its URL
> plus `/sandbox` for credentials with `sandbox: true`. Or deliver to iOS through FCM instead.

## Webhooks

The relay POSTs each message as JSON to your HTTPS URL, signed like Stripe webhooks. Webhooks
can't target the relay itself or private addresses. Requests time out after 10 seconds; 4xx
responses (other than 408 and 429) aren't retried.

<!-- include: samples/curl/endpoint-webhook.sh -->

<!-- include: samples/ts/webhook.ts#snippet -->

Verify the signature before trusting the body:

<!-- include: samples/ts/verify-webhook.ts#snippet -->

<!-- include: samples/python/verify_webhook.py -->

No operator secrets are needed: each endpoint gets its own signing secret. To run a Cronly job
per message, see [Cronly job triggers](cronly-webhooks.md).

### Teams and Google Chat

A `webhook` endpoint with `"format": "teams"` or `"format": "google_chat"` posts each message in
the chat service's own shape instead of the signed envelope: an Adaptive Card to a Teams
Workflows URL (in Teams, Workflows → "When a Teams webhook request is received"), or `{ text }`
to a Google Chat incoming webhook URL (`https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…`).
The URL is the credential: SubEtha checks it is the service's own host, never shows it back in
full, and sends no signature. Mentions (`<users/all>`, `<at>`) and markdown links in messages are
neutralized, so only what you configured in the chat tool can ping people. Priced as a webhook.
Create one with `POST /v1/endpoints` `{ "kind": "webhook", "format": "google_chat", "address": "…" }`.

### Posting as you (`as_me`)

An `as_me` endpoint posts each message **as you**: to a Teams channel (`mode: "teams"`, `team`,
`channel`), a Google Chat space (`google_chat`, `space`), a GitHub issue or pull request
(`github_comment`, `repository_id`, `issue`), a new GitHub issue per message (`github_issue`,
`repository_id`), a completed check run (`github_check_run`, `repository_id`, `check_name`), a
`repository_dispatch` that starts a workflow (`github_dispatch`, `repository_id`, `event_type`), or
as mail from your Outlook (`outlook`) or Gmail (`gmail`) to recipients fixed when you make it (`to`,
1–10 addresses). It goes through DBA's
vendor proxy, so SubEtha never holds a Microsoft, Google or GitHub token: the endpoint has its own
DBA credential that you approve for exactly one action on one resource (for example
`ms:teams:send` on `channel:<team>/<channel>`) with a monthly spend limit
(`budget_usd_per_month`, default 1). Your account must be linked to DBA, and the vendor must be
connected there.

1. `POST /v1/endpoints/as-me` `{ "mode": "teams", "team": "…", "channel": "19:…@thread.tacv2", "name": "ops" }`
   returns the endpoint (unverified) and an `approval_url`. You can subscribe it to topics now.
2. Approve on DBA, then `POST /v1/endpoints/{id}/as-me/finish`. The endpoint is
   verified and starts delivering. `GET /v1/endpoints/{id}/as-me` shows the credential's state.

Message text is data: markup, mentions (`@name` on GitHub) and header line breaks are neutralized.
A check run needs the commit, so each message for a `github_check_run` endpoint carries it in a
`github` field: `{ "github": { "head_sha": "<40 hex>", "conclusion": "failure" } }` (conclusion
defaults to `neutral`); a message without it fails without the surcharge. A `github_dispatch`
sends the message as `client_payload` (`topic`, `id`, `title`, `message`, `click`, `priority`,
`tags`) under the owner's `event_type`, for `on: repository_dispatch` workflows; it needs
`github:contents:write`, as GitHub requires.
The credential renews itself a week before it ends; if DBA refuses, the endpoint stops and you set
it up again. Deleting the endpoint revokes the credential. Each delivery costs a webhook delivery
plus the `as_me_send` surcharge, and DBA charges its own proxy fee to your DBA account; each setup, finish or renewal step costs `transform_setup`.
A refusal (no approval, missing scope, app not installed) fails the delivery; rate limits and
outages are retried.

### Posting as the devicebasedauth.org Chat app (`app`)

An `app` endpoint posts into a Google Chat space as **devicebasedauth.org's own Chat app**, not as
you, so it works in personal and Workspace spaces without an incoming webhook or your Google grant.
Add the devicebasedauth.org app to the space and run `/subetha subscribe <topic>` there with your
linked account: that binds the space to your devicebasedauth.org account, and the card shows its
id. Then `POST /v1/endpoints/app` with `mode: "google_chat_app"` and `space`, approve the
credential at `approval_url` (it allows only `dba:chat:send` on that space, within
`budget_usd_per_month`), and `POST /v1/endpoints/{id}/as-me/finish`. Messages go out as Chat text
with mentions neutralised. If the app is removed from the space, deliveries fail and the binding is
forgotten; add the app and subscribe again. Costs are as for `as_me` (DBA charges `provider_proxy`).
Teams bot delivery waits for the Teams app listing.

### Testing an endpoint

`POST /v1/endpoints/{id}/test` sends one sample message to a verified endpoint right away. For a
webhook, the response shows the exact request the relay sent (headers, `X-SubEtha-Signature`,
raw body) and what your server answered (status, headers, the first 4 KB of the body), so you can
debug a signature check without publishing. Other transports report the provider's outcome. A
test costs one delivery of that transport, whether or not the receiver accepts it.

<!-- include: samples/curl/endpoint-test.sh -->

The console's **Endpoints** tab has a **Test** button on each verified endpoint and a signature
checker that runs in the browser, so the secret never leaves the page.

## Email

**Outbound** email goes only to verified addresses. The subject is the message title (or the
topic and the start of the message), and the body has the message, the click URL, and a manage
link.

<!-- include: samples/curl/endpoint-email.sh -->

**Inbound:** mail sent to a topic's address publishes to the topic, charged to the topic owner.
The address is `<handle>.<name>@in.subetha.us` for `@handle/name`, or `t_…@in.subetha.us` for
a secret topic. The subject becomes the title and the plain-text body (quoted replies and
signatures removed) the message, tagged `email`. Only senders allowed by the topic's
`email_senders` policy get through: exact addresses, `@example.com` for a whole domain, or `*`.
Messages over 512 KB are rejected.

**Operator setup:** outbound uses the Cloudflare Email Service `send_email` binding `EMAIL` when
bound, otherwise Amazon SES (`SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_REGION`). Set
`EMAIL_FROM` (default `SubEtha <notify@subetha.us>`) and authenticate the sending domain (SPF,
DKIM, DMARC). Inbound needs Cloudflare Email Routing on `in.subetha.us` with a catch-all rule
that sends to the Worker (`INBOUND_EMAIL_DOMAIN`).

## Slack

Install the SubEtha Slack app in a workspace, then bind channels to topics. Outbound, topic
messages are posted to the channel; inbound, channel messages publish to the topic (tagged
`slack`, never echoed back into the same channel). In the console, **Endpoints → Add to Slack**
installs the app and **Bind channel** binds one; from scripts, `GET /v1/slack/teams` lists the
workspaces you installed it in (their `team_id`s):

<!-- include: samples/curl/slack.sh -->

**Operator setup:** create a Slack app with the bot scopes `chat:write`, `channels:history`,
`groups:history`, and `channels:read`, the OAuth redirect URL `https://subetha.us/v1/slack/oauth`,
and Event Subscriptions (`message.channels`, `message.groups`) sent to
`https://subetha.us/v1/hooks/slack/events`. Set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, and
`SLACK_SIGNING_SECRET`.

## SMS and voice

SMS, WhatsApp, and voice calls are for alarms and escalation. In production, US SMS and voice wait
on SubEtha's A2P 10DLC approval; until then `GET /v1/config` reports them as `false`. Limits:

- **US numbers by default** (`+1NXXNXXXXXX`), each verified with a code sent to it.
  Premium-rate (`+1 900`) and non-geographic codes are never served, and numbers in Canada, Puerto
  Rico, and the Caribbean are not US numbers (Twilio prices them separately).
- **Other countries are opt-in, one at a time**, and priced per destination: see
  [below](#numbers-outside-the-us).
- **Recipients stay in control.** Replying `STOP` (or `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`)
  unverifies the number for SMS and voice (or, sent on WhatsApp, for WhatsApp) on every account. `HELP` gets the help message. Replying
  `ACK <message id>` acknowledges a message; pressing 1 on a call does the same.
- **New-funds hold.** Until your first top-up is 7 days old, total SMS, WhatsApp, and voice spend
  is capped at $5 (protection against chargebacks and SMS pumping).
- **Circuit breaker.** If Twilio's US prices rise above what SubEtha's prices assume, SMS,
  WhatsApp, and voice pause (`GET /v1/status` shows `telephony_circuit`) until prices are regenerated.
- SMS bodies are cut to 459 characters (3 segments) and billed per segment; calls are billed per
  started minute. A topic policy can require a minimum priority (`"min_priority": {"sms": 4}`).
- **Texting in.** `PATCH /v1/endpoints/{id}` with `{"inbound_topic": "@you/texts"}` makes texts
  from that verified number to the SubEtha number publish to a topic you own (tagged `sms`,
  charged as `inbound_sms_us`). A text with a JPEG, PNG, or GIF picture is charged as
  `inbound_mms_us`, and the picture becomes the message's attachment (stored and billed like any
  other attachment). Replying `ACK <message id>` acknowledges an escalation instead.
- **Pictures go as MMS.** When a message has a JPEG, PNG, or GIF attachment of up to 5 MB (and
  isn't end-to-end encrypted), US numbers get one MMS with the picture and up to 1,600 characters
  of text, billed as one `deliver_mms_us` message instead of per segment. Numbers outside the US
  get the text as SMS. Dry runs show which SKU each subscriber will be billed.
- **WhatsApp** messages carry up to 1,600 characters and a picture attachment, billed per message
  (`deliver_whatsapp`). Texting in works as for SMS (`inbound_whatsapp`).

### Numbers outside the US

Enable each country you want to reach on the account, then add numbers there as usual:

```bash
curl -X PATCH -H "Authorization: Bearer $SUBETHA_TOKEN" -d '{"telephony_countries":["CA","GB"]}' \
  https://subetha.us/v1/account
curl https://subetha.us/v1/prices/destinations   # today's per-country prices (public)
```

- Countries on offer: CA, GB, IE, DE, FR, NL, BE, ES, IT, PT, AT, CH, SE, NO, DK, FI, PL, AU, NZ,
  JP, SG, MX, BR, IN, IL, ZA, and PR. Adding a number in a country that isn't enabled fails with
  `forbidden`.
- **Live prices.** A daily job reads Twilio's current prices for each country and prices SMS
  segments and call minutes from the highest of them (the `deliver_sms_intl` and
  `deliver_voice_intl` SKUs: same margin floor as every other SKU). Prices go in
  `GET /v1/prices/destinations` per tier.
- **Unknown means no.** A country with no current price (Twilio didn't report one, the price is
  above $0.50 a unit, or the table is more than three days old) can't get new endpoints
  (`provider_unavailable`), and its numbers drop out of delivery plans with the reason
  `destination price unknown` in the trace.
- Removing a country from `telephony_countries` stops deliveries to its numbers at once; the
  endpoints stay, and deliver again if you re-enable it.

### Escalation

<!-- include: samples/curl/escalation.sh -->

**Operator setup:** a Twilio account with a US number registered for A2P 10DLC. Set
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM`, and point the number's incoming
message webhook at `https://subetha.us/v1/hooks/twilio/sms` (HTTP POST). For WhatsApp, set
`TWILIO_WHATSAPP_FROM` and point its incoming webhook at `/v1/hooks/twilio/whatsapp`. Voice acks
call back to `/v1/hooks/twilio/voice-ack` automatically. The SMS consent, STOP, and HELP language is in the
[Acceptable Use Policy](legal/aup.md).

## MCP

AI agents connect to the remote MCP server at `/mcp` and publish, poll, and wait for messages
like any other device, with an API token or as a client connected through DBA (OAuth). See [Agents](agents.md).

## Reticulum / LXMF

Every mesh user on Sideband, NomadNet, or MeshChat can be a subscriber. Two directions:

- **Topic → an LXMF address:** add an `lxmf` endpoint; the hosted gateway delivers it over the mesh.
- **A topic gets its own LXMF address:** run the [Reticulum gateway](self-hosting.md#reticulum-gateway),
  which bridges both ways and lets mesh users `/subscribe`.

<!-- include: samples/curl/endpoint-lxmf.sh -->

**Operator setup:** `LXMF_GATEWAY_URL` (the gateway's base URL) and `LXMF_GATEWAY_SECRET` (the
HMAC secret it verifies `POST /deliver` with).

## Discord

Create an incoming webhook in a Discord channel's settings (`https://discord.com/api/webhooks/<id>/<token>`,
optionally with `?thread_id=<snowflake>`) and add it as a `discord` endpoint. The webhook token is
masked after creation and never returned. Messages render as color-coded Discord embeds (by
priority 1–5) with `allowed_mentions: { parse: [] }` so message text can never trigger `@everyone`
or role pings. No operator secrets are required.

## Telegram

Add a `telegram` endpoint with a numeric chat id (positive for DMs, negative for groups/channels)
or a public `@channel` username. Supply your own write-only `bot_token` (`<id>:<secret>`) or use
the deployment's shared bot (`TELEGRAM_BOT_TOKEN`). Messages are HTML-escaped (`parse_mode: "HTML"`).

When the operator configures `TELEGRAM_WEBHOOK_SECRET` and points Telegram's Bot webhook at
`https://subetha.us/v1/hooks/telegram`:

- Sending `/start` to the bot replies with your numeric chat id.
- Sending `/ack <message id>` acknowledges an alert on any topic subscribed to that chat.
- Setting `inbound_topic` via `PATCH /v1/endpoints/{id}` publishes messages from that chat to the
  topic (tagged `telegram`, billed as `inbound_telegram`, with `route.deny: ["telegram"]` to prevent
  echo loops).

## Matrix

Add a `matrix` endpoint with a Matrix room id (`!room:server`), optionally supplying a BYO
`https://` `homeserver` origin (SSRF-checked to public DNS hosts) and write-only `access_token`
(or relying on the deployment's `MATRIX_HOMESERVER_URL` and `MATRIX_ACCESS_TOKEN`). Deliveries use
`PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txnId}` with a deterministic
transaction id so retries are idempotent, sending `m.notice` for normal messages and `m.text` for
priority 4–5.

## MQTT

Bridges MQTT brokers (Mosquitto, EMQX, HiveMQ, Home Assistant) to SubEtha via
[`gateways/mqtt`](https://github.com/curtcox/subetha/tree/main/gateways/mqtt). Add an `mqtt`
endpoint with a concrete MQTT topic (no `#`/`+` wildcards) and optional `qos` (`0`, `1`, `2`) and
`retain` (`boolean`). You can also run `gateways/mqtt` directly against your own broker for
bidirectional topic and `/ack` bridging.

**Operator setup:** `MQTT_GATEWAY_URL` and `MQTT_GATEWAY_SECRET`.

## Meshtastic / LoRa

Bridges [Meshtastic](https://meshtastic.org) LoRa radios (serial, TCP, or BLE) to SubEtha via
[`gateways/meshtastic`](https://github.com/curtcox/subetha/tree/main/gateways/meshtastic). Add a
`meshtastic` endpoint with a node id (`!a1b2c3d4`) for direct messages or `channel:0`..`channel:7`
for channel broadcasts. Payloads are compacted safely to ≤ 228 bytes UTF-8; mesh nodes can use
`/subscribe`, `/unsubscribe`, `/ack <id>`, `/status`, and `/help`.

**Operator setup:** `MESHTASTIC_GATEWAY_URL` and `MESHTASTIC_GATEWAY_SECRET`.

## Topic forwarding

A `topic` endpoint's address is another of your own topics. Subscribing it to a topic forwards
each matching message there, so a publisher names one topic and readers who want a wider view
watch another: `@me/orders` and `@me/billing` can both feed `@me/all-alerts`. A forward is an
ordinary subscription, so `filter`, `min_priority`, pausing and `after_s` all apply: "forward to
`@me/oncall` if nobody has acked within 60 s" is one subscription.

<!-- include: samples/curl/forward.sh -->

- **Unchanged.** The message arrives with the same `id`, `time`, `sender`, `sig` and `enc`, and
  its `topic` field still names the topic it was published to. A signed message still verifies and
  an encrypted one stays sealed. The target's model transform doesn't run on forwarded messages.
- **Policy.** The source topic decides whether to forward; the target's own policy and
  subscriptions decide where the message goes from there. The publisher's `route` (mode, `deny`,
  `allow`, `max_cost_usd_micros`) travels with it, and the cost cap covers the
  whole chain: each topic the message reaches spends from what the ones before it left, and paid
  steps that no longer fit are dropped with the reason `max cost`. The first topic's trace shows
  each topic's share in `chain`.
- **Dry runs.** A dry run on the source lists the topics the message would reach in `forwards`,
  each with its own `plan`, and includes their cost in the price.
- **Loops.** A forward that reaches a topic already holding the message is a duplicate and goes no
  further, so `A → B → A` stops at `A`. A message is forwarded at most 4 times; the fifth forward
  fails.
- **Own topics only.** The target must exist and be yours, and can't be a chat topic. It's checked
  when you create the endpoint and again on every forward. Deleting a topic pauses the
  subscriptions that forward into it.
- **Billing.** Each forward is one `deliver_topic` delivery, paid by the owner. The target charges
  no second publish fee; its own deliveries and retention are charged as usual.
- **Traces and failures.** The source trace shows the forward as `delivered` with the target topic
  and depth; the target trace has `forwarded: {from, depth}`. A forward that fails for good (a
  missing target, the depth limit) [dead-letters](alerts.md#dead-letters) like any delivery.

**Operator setup:** none.

## Edge transports: BLE, audio, QR, LAN

Bluetooth LE, data-over-sound, animated QR codes, and LAN gossip run inside the SDKs between
nearby devices. They never touch the relay and are free; a device that bridges edge traffic to the
relay is billed for that leg as usual. See [Edge transports](edge.md).
