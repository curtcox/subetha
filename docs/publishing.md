# Publishing

There are three ways to publish, all equivalent:

| Form | Request | Use it for |
|---|---|---|
| ntfy headers | `PUT`/`POST /{topic}`, the body is the message, options in headers | `curl`, shell scripts, ntfy clients |
| Query string | `POST /{topic}?title=…&priority=…&message=…` | places that can't set headers |
| JSON | `POST /` with a JSON envelope | signed or encrypted messages, extension fields, SDKs |

The publisher's token (or account) is charged for the publish; the topic owner pays for delivery
([who pays](concepts.md#who-pays)).

## Headers

<!-- include: samples/curl/publish-headers.sh -->

| Header | Aliases (and query parameter) | Meaning |
|---|---|---|
| `X-Title` | `Title`, `t` (`?title=`) | Title. Non-ASCII works with RFC 2047 encoded words, or use JSON. |
| `X-Priority` | `Priority`, `prio`, `p` (`?priority=`) | `1`–`5`, or `min`, `low`, `default`, `high`, `max`/`urgent`. |
| `X-Tags` | `Tags`, `Tag`, `ta` (`?tags=`) | Comma-separated. ntfy clients show emoji for tags like `warning` or `white_check_mark`. |
| `X-Click` | `Click` | URL opened when the notification is tapped. |
| `X-Icon` | `Icon` | Notification icon URL. |
| `X-Actions` | `Actions` | Up to three ntfy action buttons: `view, Label, url; http, Label, url, clear=true`, or a JSON array. |
| `X-Markdown` | `Markdown`, `md` | `yes` sets `content_type: text/markdown`. |
| `X-Attach` | `Attach`, `a` | Link an attachment by URL. |
| `X-Filename` | `Filename`, `f` | Upload the body as an attachment with this name (see [Attachments](#attachments)). |
| `X-Message` | `Message`, `m` (`?message=`) | Message text when the body is empty or is an attachment. |
| `X-Expires` | | Unix seconds; capped at the topic's retention. |
| `X-Route-Mode` | | `any`, `fast`, `all`, `cheap` (see [Routing and cost](#routing-and-cost)). |
| `X-Max-Cost` | | Maximum delivery cost for this message, in USD. |
| `X-Deny` / `X-Allow` | | Comma-separated transport ids never to use / the only ones to use. |
| `X-Deadline` | | Seconds: escalation steps due at or after it are left out, and late ones skipped ([Alerts](alerts.md#escalation)). |
| `Idempotency-Key` | | Makes retries safe (see [Idempotency](#idempotency)). |
| `X-Dry-Run` | (`?dry_run=1`) | `1`: plan and price only, nothing delivered (see [Dry runs](#dry-runs)). |
| `X-Sender`, `X-Signature`, `X-Message-Id`, `X-Time` | | A signed message in header form. JSON is easier. |
| `X-Delay` | `Delay`, `X-At`, `X-In` | Scheduled delivery isn't supported: rejected with `unsupported`. |

The same thing from code, without the SDK:

<!-- include: samples/ts/publish-fetch.ts#snippet -->

## JSON

`POST /` takes a whole envelope. ntfy's JSON aliases work too: `priority` as a name, `attach` and
`filename`, and `markdown: true`.

<!-- include: samples/curl/publish-json.sh -->

## Routing and cost

Per message you can choose the [route mode](concepts.md#routing), cap the delivery cost, and
allow or deny transports. These narrow what the topic owner's policies already allow; they can
never widen it.

<!-- include: samples/curl/publish-route.sh -->

If no allowed transport is left for a delivery, it is dropped from the plan. The trace says why
(`transport denied by policy`, `below minimum priority`, `quiet hours`, `route mode cheap`, …).

## Dry runs

`X-Dry-Run: 1` returns the delivery plan and a worst-case estimate in µ$, and delivers nothing.
It costs one API request. The plan lists each subscriber's transport, its price, and its
escalation delay; it is shown only to the topic owner (others see an empty plan and the price).

The estimate (`price_microdollars`, also given as `estimate_usd_micros`) is what the same publish
would charge you, and what it would answer in `X-Cost-Micros`. On someone else's topic the owner
pays for the deliveries, so they are not in your price. On your own topic `retention_usd_nanos` is
the storage rent you also pay, in nano-dollars: it is metered in fractions of a µ$ and is in neither
number. An escalation step that turns out not to be needed is not charged, so you can pay less.

If the topic [forwards](transports.md#topic-forwarding) to others of yours, `forwards` gives the
plan for each one (`topic`, `depth`, `plan`, `cost_micros`, `retention_usd_nanos`, or `error` if it
would refuse the message). Their cost is in the estimate too, but not in `X-Cost-Micros`, because
it is charged as each forward arrives. Each topic planned this way costs one more API request. A
dry run follows 32 at most, and says so with `forwards_truncated`.

<!-- include: samples/curl/dry-run.sh -->

<!-- include: samples/ts/dry-run.ts#snippet -->

## Idempotency

Networks fail after the server has acted. Send an `Idempotency-Key` and a retry returns the
original message with `X-Duplicate: 1` instead of delivering and charging again. Reusing a key
with a *different* request is `409 conflict`. A message's `id` works the same way: publishing an
`id` that already exists returns the stored message.

<!-- include: samples/curl/idempotency.sh -->

<!-- include: samples/ts/idempotency.ts#snippet -->

## Attachments

Send a file as the request body with `X-Filename` (up to 15 MB). The relay stores it until the
message expires and puts a download URL in `attachment.url`. The message text goes in
`X-Message`. The publisher pays an upload fee plus storage for the message's lifetime; each
download is charged to the topic owner as one API request. Images, audio, video, plain text, and
PDF open inline; everything else downloads.

<!-- include: samples/curl/attachment.sh -->

<!-- include: samples/ts/attachment.ts#snippet -->

To link something that's already hosted, use `X-Attach: <url>` instead; nothing is uploaded.

## Signed messages

A device can sign a message with its Ed25519 key. The signature covers the whole envelope except
`sig` and `hops`, and the public key is inside the `sender` id, so any receiver (or edge relay)
can verify it without a lookup. A topic policy can require signatures (`require_signature`); then
unsigned or badly signed messages get `401 signature_required` / `bad_signature`.

<!-- include: samples/ts/signed.ts#snippet -->

Signed and encrypted messages must carry their own `id` and `time` (the SDKs set them), with
`time` no more than 5 minutes ahead or 7 days behind the relay's clock. The relay delivers them
exactly as sent apart from `event` (and, on chat topics, the relay-attested `from`), which are
outside the signature, so they still verify on the way out.

## Messages that carry their own permission

A devicebasedauth.org device can sign a request to another device, and let that one signature pay for
its delivery too. Name the topic when signing, then anyone can post it, with no token:

```sh
dba message sign --act portal:login:request --to portal.example --via subetha.us/@alice/portal > message.json
curl --data-binary @message.json https://subetha.us/@alice/portal
```

The device needs a credential for `subetha.us` that allows `subetha:publish` on that topic. The message
can be posted there once, within 10 minutes, as plain text with no other headers. Your account pays, and
subscribers see the device's id in `from.device`. Without `--via` it is ordinary text, published by
whoever posts it. Rules: [spec §8.3](https://github.com/curtcox/subetha/blob/main/spec/README.md).

## End-to-end encryption

With a 32-byte topic key shared out of band, the SDK encrypts `title`, `message`, `attachment`,
`attachments`, `click`, `actions`, and `content_type` with XChaCha20-Poly1305 before the message leaves the
device. The relay routes ciphertext and never sees keys. Push, email, SMS, and Slack deliveries of
encrypted messages show a short "encrypted message" notice instead of the text.

<!-- include: samples/ts/e2ee.ts#snippet -->

If you sign *and* encrypt, the SDK encrypts first and signs the ciphertext.

### Sharing keys with devices

Instead of copying the key to each device by hand, the owner can seal it to devices'
[attached keys](devices.md#signing-keys-e2ee-and-signed-messages) and leave the sealed copies on the relay ([spec §5.1](https://github.com/curtcox/subetha/blob/main/spec/README.md#51-wrapped-topic-keys)).
Each device fetches only the copies addressed to it, with a signed request, and opens them with
its own key; the relay can't. To rotate, share a new `kid`: devices switch to the newest one the
next time they load keys (the SDK holds one key per topic, so messages sent under the old `kid`
need the old key to read). To stop sharing with a device, delete its copies (and rotate, since it may
have kept the old key).

<!-- include: samples/ts/key-sharing.ts#snippet -->

In the console, **Topics → End-to-end encryption keys** does the same without code: **New key**
makes a key, wraps it for the devices you tick, and shows it once so you can share it by
hand. The console then encrypts what it sends to the topic and decrypts its inbox. Keys pasted
under **Keys in this browser** work the same way; they're kept in memory unless you choose to
remember them in the browser's local storage.

| Endpoint | Who | Does |
|---|---|---|
| `PUT /v1/keys` | admin | Stores up to 100 wrapped keys (`{"keys": [...]}`) for topics you own; same topic + kid + device replaces. Costs one `record_change`, plus `key_upload` for each key after the first. |
| `GET /v1/keys[?topic=]` | device | The wrapped keys addressed to the calling device. |
| `GET /v1/keys[?topic=]` | admin | Every wrapped key for your topics. |
| `DELETE /v1/keys?topic=[&kid=][&device=]` | admin | Deletes matching wrapped keys. |

Each call is metered as one API request. In the TS SDK: `shareTopicKey`, `loadTopicKeys`,
`listWrappedKeys`, `deleteWrappedKeys`, and `setTopicKey` (use a key you already hold); in the Rust core, `keywrap::wrap_topic_key` and
`unwrap_topic_key`.

## Responses and errors

A successful publish returns `200` with the stored envelope, plus `X-Message-Id` and
`X-Cost-Micros` headers. Errors are JSON with a stable code:

```json
{ "error": "insufficient_balance", "http": 402, "message": "…", "shortfall_usd_micros": 1234 }
```

The ones you'll meet most when publishing: `invalid_topic`, `message_too_large` (body over 4096
bytes without `X-Filename`), `forbidden` (token scope or policy), `insufficient_balance` /
`no_funded_owner` (402), `spend_cap_exceeded`, `topic_paused`, `rate_limited` (429, with
`Retry-After`). The full list is in the [API reference](api.md#errors).
