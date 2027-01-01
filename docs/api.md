# API reference

The complete HTTP API is described in OpenAPI 3.1:
**[openapi.yaml](/openapi.yaml)** (source:
[`spec/openapi.yaml`](https://github.com/curtcox/subetha/blob/main/spec/openapi.yaml)). Load it
into any OpenAPI viewer or client generator. A test fails the build if a route the relay serves
is missing from it.

The [generated reference](/docs/api/) has one anchor per [operation](/docs/api/operations.html),
[error code](/docs/api/errors.html), [price](/docs/api/prices.html) and
[MCP tool](/docs/api/tools.html), and [concept pages](/docs/concepts/) explain each idea once.
They are published with a `dba-docs/1` manifest (`/docs/manifest.json`) and a search index, so
devicebasedauth.org, hashbin.org and cronly.org can link to and search them.

Base URLs: `https://subetha.us` (production), `https://staging.subetha.us` (staging, providers
in test mode), `http://localhost:8787` (`wrangler dev`).

## Routes by area

Every route, with its access, price and parameters, is in the generated
[operations reference](/docs/api/operations.html), built from `spec/openapi.yaml` so it can't
list a route that doesn't exist. Where to start in it, by area:

- **Publish and subscribe** (ntfy-compatible): [publish](subetha:op/publish) with
  [`PUT`](subetha:op/publishPut) or `POST /{topic}`, or [`POST /` with JSON](subetha:op/publishJson);
  [subscribe](subetha:op/subscribeJson) with `GET /{topics}/json`, `/sse`, `/raw` or `/ws`;
  [attachments](subetha:op/downloadAttachment). Guides: [Publishing](publishing.md),
  [Subscribing](subscribing.md).
- **Meta:** [health](subetha:op/health), [status](subetha:op/status), [prices](subetha:op/prices)
  and [destination prices](subetha:op/destinationPrices).
- **Sign-in:** [sign in with devicebasedauth.org](dba:concept/sign-in)
  ([start](subetha:op/startDbaSignin), [finish](subetha:op/finishDbaSignin)), or
  [add](subetha:op/linkClerk) and [remove](subetha:op/unlinkClerk) Google and GitHub sign-ins.
  An app of the relay gets [a session of its own](tokens.md#app-sessions).
- **Account and billing:** [whoami](subetha:op/whoami), [the account](subetha:op/getAccount),
  [the free self-serve export](subetha:op/exportAccount), [balance](subetha:op/getBalance) and
  [ledger](subetha:op/getLedger). Topics can [move to another account](subetha:op/offerAccountMove)
  of yours, which [accepts them](subetha:op/acceptAccountMove). Money is added in tally ([Pricing](pricing.md)).
- **Tokens, topics, endpoints, subscriptions:** [tokens](subetha:op/createToken),
  [topics](subetha:op/putTopic), [endpoints](subetha:op/createEndpoint) (and
  [`as_me`](transports.md#posting-as-you-as_me) endpoints), [subscriptions](subetha:op/createSubscription),
  [push credentials](subetha:op/createPushCredential) (your own APNs/FCM keys).
- **Delivery:** [traces](subetha:op/getTrace), [problem reports](subetha:op/sendReport), [acks](subetha:op/ack) and
  [dead-letter replay](subetha:op/redeliver) ([Alerts](alerts.md#dead-letters)).
- **Encryption and transforms:** [wrapped topic keys](subetha:op/putWrappedKeys),
  [transforms](subetha:op/putTransform) and [asking a topic](subetha:op/askTopic)
  ([Topic transforms](transforms.md)).
- **Devices:** [devices](subetha:op/listDevices) and [attaching a signing key](subetha:op/attachDeviceKey)
  ([Devices](devices.md)).
- **Agents:** [the MCP server](subetha:op/mcp) and its [protected-resource metadata](subetha:op/oauthProtectedResource)
  ([Agents](agents.md)).
- **Ingest:** [ingest sources](subetha:op/createIngestSource) and [deliveries](subetha:op/ingestDelivery)
  (Standard Webhooks, Anthropic, OpenAI, GitHub, Azure Event Grid, Google Pub/Sub push → thin
  events on your topic, tagged `ingest`, the provider and the vendor's event type).
- **Slack, voice and chat:** [Slack](subetha:op/slackInstall), [guarded-line voice sessions](subetha:op/createVoiceSession)
  ([Guarded-line voice](guarded-voice.md)), and the `/v1/chat/` routes ([SubEtha Chat](chat.md)).
- **Provider hooks** (Clerk, Slack, Twilio, Web Push) and the routes devicebasedauth.org calls are
  listed there too; `POST /v1/dev/bootstrap` exists only locally.

## Conventions

- **Auth:** `Authorization: Bearer <token>`; HTTP Basic with an empty user and the token as the
  password; `?auth=<base64url("Bearer <token>")>`; a devicebasedauth.org device credential
  (`Authorization: DBA …` + `DPoP`); or device request signatures
  ([Credentials](tokens.md#credentials), [Devices](devices.md)).
- **Money** is integer micro-dollars in responses (`*_usd_micros`); request fields that take
  dollars are named `*_usd`.
- **Times** are Unix seconds in messages and milliseconds in control-plane records
  (`created_at`).
- **CORS** is open: the API is meant to be called from web pages with publishable tokens.
  `X-Cost-Micros`, `X-Message-Id`, `X-Duplicate`, `Retry-After`, `DPoP-Nonce`, and
  `WWW-Authenticate` are exposed to scripts.
- **Rate limits:** 600 requests/minute per credential, 60/minute per IP without one; `429` with
  `Retry-After` when exceeded.

## Errors

Every error is JSON with a stable `error` code, the HTTP status, and a human-readable `message`,
plus fields specific to the error (`shortfall_usd_micros` on 402):

```json
{ "error": "spend_cap_exceeded", "http": 403, "message": "topic daily cap reached", "cap": "topic_daily" }
```

<!-- errors-table -->

The codes come from [`spec/errors.json`](https://github.com/curtcox/subetha/blob/main/spec/errors.json)
and won't change meaning; new ones may be added.

## Protocol

The message envelope, canonical JSON, signatures, encryption, dedupe, and topic grammar are
specified in [`spec/README.md`](https://github.com/curtcox/subetha/blob/main/spec/README.md), with
a [JSON Schema](https://github.com/curtcox/subetha/blob/main/spec/schema/message.schema.json) and
cross-SDK [test vectors](https://github.com/curtcox/subetha/tree/main/spec/vectors).

## DBA domain ownership proof

Use `PUT`, `GET` and `DELETE` on `/v1/dba/domain-proof` with the deployment's
`X-DBA-Domain-Proof-Key` header. Send the DBA challenge document as the `PUT` body.
`PUT` and `GET` return the active proof and its `ETag`. Send that tag as `If-Match`
on `DELETE`. A `412` response means a different proof is active.

The public proof at `/.well-known/devicebasedauth.json` is served on the exact
configured `BASE_URL`. It returns `404` after removal or expiry. See
[self-hosting](self-hosting.md#automated-dba-domain-ownership-proof) for key setup and
the executable REST and MCP example.
