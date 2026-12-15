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

## Routes at a glance

| Area | Routes |
|---|---|
| Publish (ntfy) | `PUT`/`POST /{topic}`, `POST /` (JSON), `GET /file/{id}/{name}` (attachments) |
| Subscribe (ntfy) | `GET /{topics}/json`, `/sse`, `/raw`, `/ws`, `/auth`; `?poll=1`, `since`, `priority`, `tags` |
| Meta | `GET /v1/health`, `/v1/status`, `/v1/prices`, `/v1/prices/destinations`, `/v1/config` |
| Sign-in | `POST /v1/dba/signin/start`, `/v1/dba/signin/finish`, `GET /auth/dba/callback` (devicebasedauth.org); `GET`/`POST /v1/clerk/link` (link a Clerk sign-in: admin credential plus the Clerk session) |
| Account & billing | `GET /v1/whoami` (just the handle; tokens of any scope and DBA devices), `GET`/`POST`/`PATCH /v1/account`, `GET /v1/export` (free self-serve JSON export of the whole account), `GET /v1/balance`, `/v1/ledger`, `/v1/usage`, `/v1/audit`, `/v1/payments`, `/v1/payments/{id}/receipt` (card payments from before tally), `POST /v1/billing/checkout` (answers `money_moved`: money is added in tally) |
| Tokens | `GET`/`POST /v1/tokens`, `DELETE /v1/tokens/{id}` |
| Topics | `GET /v1/topics`, `GET`/`PUT`/`DELETE /v1/topics/{topic}` |
| Traces & acks | `GET /v1/traces/{id}?topic=`, `POST /v1/ack`, `POST /v1/redeliver` ([dead-letter replay](alerts.md#dead-letters)) |
| Endpoints | `GET`/`POST /v1/endpoints`, `PATCH`/`DELETE /v1/endpoints/{id}`, `POST /v1/endpoints/{id}/verify`, `/v1/endpoints/{id}/test`; [`as_me`](transports.md#posting-as-you-as_me): `POST /v1/endpoints/as-me`, `GET /v1/endpoints/{id}/as-me`, `POST /v1/endpoints/{id}/as-me/finish` |
| Subscriptions | `GET`/`POST /v1/subscriptions`, `PATCH`/`DELETE /v1/subscriptions/{id}` |
| Push credentials | `GET`/`POST /v1/push/credentials`, `PATCH`/`DELETE /v1/push/credentials/{id}` (your own APNs/FCM keys) |
| Topic keys (E2EE) | `GET`/`PUT`/`DELETE /v1/keys` (wrapped topic keys) |
| Transforms | `GET`/`PUT`/`DELETE /v1/transforms`, `POST /v1/transforms/finish`, `POST /v1/ask` ([Topic transforms](transforms.md)) |
| Slack | `GET /v1/slack/install`, `/v1/slack/oauth`, `/v1/slack/teams`, `GET`/`POST`/`DELETE /v1/slack/bindings` |
| Devices | `GET /v1/devices`, `PATCH`/`DELETE /v1/devices/{id}`, `POST /v1/devices/dba` (attach a signing key), `GET`/`DELETE /v1/dba/link`, `POST /v1/dba/link/start`, `/v1/dba/link/finish` |
| Agents | `GET`/`POST /mcp`, `GET /.well-known/oauth-protected-resource` (and `…/mcp`) |
| Ingest | `GET`/`POST /v1/ingest-sources`, `POST /v1/ingest-sources/{id}/secret`, `DELETE /v1/ingest-sources/{id}`, `POST /v1/ingest/{provider}/{id}` (Standard Webhooks, Anthropic, OpenAI, GitHub, Azure Event Grid, Google Pub/Sub push → thin events on your topic, tagged `ingest`, the provider and the vendor's event type for subscription tag filters) |
| Provider hooks | `POST /v1/hooks/clerk`, `/v1/hooks/slack/events`, `/v1/hooks/twilio/sms`, `/whatsapp`, `/voice-ack`, `/voice-status`, `/v1/hooks/webpush/ack`; from devicebasedauth.org: `POST /v1/dba/events`, `/v1/dba/leaked-keys`, `GET /v1/dba/summary`, `/v1/dba/link-status`, `/.well-known/dba-site.json`, `/.well-known/jwks.json` |
| Local only | `POST /v1/dev/bootstrap` |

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
