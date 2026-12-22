# Static web apps

A static web app (HTML and JavaScript on any origin, no server of its own) can publish, receive
live, and get Web Push notifications through SubEtha without ever holding a credential. It reaches
subetha.us through the **[devicebasedauth.org](https://devicebasedauth.org) (DBA) frame**: an iframe on `https://devicebasedauth.org`
that keeps a device credential for the app's origin and signs each request the app asks it to make.
The app's page and its service worker never see a token, a key, or a DBA credential (DBA's side:
[static web apps](dba:guide/static-web-apps)).

## How it fits together

1. **Link DBA once** in the console (**Devices → Link devicebasedauth.org**), as for
   any device ([Devices](devices.md)).
2. **The app connects.** From a click, the app opens the frame. DBA asks you to
   approve a device for the app's origin, audience `subetha.us`, with the grants the app asks for
   (below). Each app origin gets its own device, listed under **Devices** as `dba:<id>`.
3. **The frame makes requests.** The app posts `{method, url, headers, body}` to the frame; the frame
   adds `Authorization: DBA <credential>` and a `DPoP` proof and calls `https://subetha.us`
   directly. SubEtha checks the credential offline, as for every DBA device.

Because those requests come from the frame's origin, SubEtha's CORS allows `Authorization`, `DPoP`,
and `DBA-Confirmation` explicitly (Fetch's `Access-Control-Allow-Headers: *` never covers
`Authorization`), along with `Content-Type`, `Idempotency-Key`, `X-Dry-Run`, `X-Max-Cost`, every
publish header, `Last-Event-ID`, and `If-None-Match`. Responses expose `X-Cost-Micros`,
`X-Message-Id`, `X-Duplicate`, and `Retry-After` to the app.

## Namespaces

An app gets a **namespace** in your account rather than every topic: its topics are
`@<handle>/<ns>_<name>`, and its grants name the pattern `@me/<ns>_*`. The app learns the handle
from `GET /v1/whoami`, which answers `{"handle": "alice", "credential": {…}}` (the handle is `null`
while the account has none) to any device holding a `subetha:` action: what that device itself may
do and when it expires, and nothing else about the account. Like every API call it costs one `api_request` (`X-Cost-Micros`), so the app should keep the answer.

| Grant resource | Means | Matches | Doesn't match |
|---|---|---|---|
| `@me/pages_*` | the namespace `pages` of the linked account | `@alice/pages_notes` | `@alice/pages-pro_x`, `@alice/other`, `@bob/pages_notes` |
| `@me/*` | every topic of the linked account | `@alice/anything` | `@bob/anything` |
| `*` | every topic | | |

- `@me/` stands for the handle of the account the DBA account is linked to, so the
  app can ask for its grant before it knows your handle. With no handle set it matches nothing.
- A namespace prefix has no `_` (`[A-Za-z0-9-]{1,63}`), so the `_` before `*` is a separator:
  `pages_*` never reaches `pages-pro_*`.
- The same patterns work in API token scopes (`publish:@alice/pages_*`), including
  [publishable tokens](tokens.md#publishable-tokens), which may be bound to one namespace. The
  grammar is in spec §1.4, with shared vectors in `spec/vectors/scopes.json`.

The grants an app asks for:

| Action | Lets the app |
|---|---|
| `subetha:publish` | send to topics in its namespace |
| `subetha:subscribe` | receive them live (`GET /<topic>/json`, NDJSON over fetch) and poll, ack |
| `subetha:notify` | register Web Push for this browser (below); needs `subetha:subscribe` on the same topics |
| `subetha:topics:setup` | create its topics and set their `public_read`, `retention_s`, `daily_cap_micros`, `monthly_cap_micros`, `max_cost_per_message_micros`, `rate_per_min` and `burst` (`PUT /v1/topics/<topic>`); the rest of a topic's policy stays as the account set it |

A spend cap on the grant (`limits.spend_usd_per_month`) bounds everything the app's device does.
Every paid call can be quoted first with `X-Dry-Run: 1`.

## Live while open, Web Push when closed

While the app is open it subscribes over fetch through the frame, keeps the last message id per
topic, and catches up with `?since=<id>` when it opens again. When it's closed, Web Push wakes its
service worker.

With `subetha:notify` the app's device registers a `webpush` endpoint **that belongs to that
device**:

1. The page (from a click) asks for notification permission, reads `vapid_public_key` from
   `GET /v1/config`, and subscribes its own service worker with `pushManager.subscribe()`.
2. Through the frame, it registers the subscription with the topics it wants:

```http
POST /v1/endpoints
Authorization: DBA …            (added by the frame)
DPoP: …                         (added by the frame)
Content-Type: application/json

{ "kind": "webpush", "address": "<PushSubscription JSON, as a string>", "topics": ["@alice/pages_notes"] }
```

   The answer (201, or 200 when the same push subscription registers again) has the endpoint's
   `id`, `owner_device`, its `subscriptions`, `delivery_usd_micros_per_message`, and
   `endpoint_rent_usd_micros_per_day`. With `X-Dry-Run: 1` it returns just those prices and changes
   nothing.
3. The service worker shows each push (the message envelope, encrypted per RFC 8291) as a
   notification. It holds no credential and never contacts the frame. On click it POSTs the
   push's `ack_url`, which acks that one message; the page can fetch the full message through
   the frame.

The device can only:

- register push endpoints of its own (up to 5: `webpush` here, or `apns`/`fcm` for a device in a
  native app), subscribed to topics allowed by **both** its
  `subetha:subscribe` and `subetha:notify` grants, and only your account's topics (you pay for
  delivery; topics in your own namespace are created if needed);
- list its own endpoints (`GET /v1/endpoints`), add a subscription to one
  (`POST /v1/subscriptions {topic, endpoint_id}`), and delete its own subscriptions and endpoints.

Every other endpoint kind, every other endpoint, and every admin route (`PATCH`, verification,
other accounts' endpoints, tokens, billing) still need an admin credential, as
`POST /v1/endpoints` and `POST /v1/subscriptions` do for every other caller.

The endpoint is deleted when:

- the app deletes it (turning notifications off);
- the push service says the subscription is gone (HTTP 404 or 410);
- you revoke the device, here or at DBA (a revoked credential is noticed at the
  next delivery and by a daily check);
- you unlink DBA from the account.

Each delivery costs the push price, and the endpoint costs rent per day while it exists
([Pricing](pricing.md)). iOS delivers Web Push only to web apps added to the home screen.

## See also

- [Devices](devices.md): enrolling devices at DBA, pausing, revoking.
- [Transports → Web Push](transports.md#web-push): how pushes are encrypted and signed.
- [Tokens & policies](tokens.md): the other way to put SubEtha in a web page (publishable tokens).
