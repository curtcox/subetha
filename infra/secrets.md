# Secrets and configuration manifest

Everything the Worker reads from its environment (`Env` in
[`workers/api/src/types.ts`](../workers/api/src/types.ts)). Every provider is optional: a Worker
without Twilio secrets simply has no SMS or voice, and `GET /v1/status` shows which transports are
configured (`transports`), and which accounts can still use with their own credentials
(`byo_transports`).

- **Bindings** are declared in `workers/api/wrangler.jsonc` (see [`README.md`](README.md)).
- **Vars** are plain-text `vars` in `wrangler.jsonc`.
- **Secrets** are set per environment with `wrangler secret put NAME --env staging|production`,
  or by the deploy workflow from GitHub Environment secrets of the same name. Locally, put them in
  `workers/api/.dev.vars`.

Use test-mode credentials (a Twilio test or trial account, a Clerk development
instance, a separate Firebase project) for staging.

## Bindings

| Name | Type | Notes |
|---|---|---|
| `DB` | D1 | Accounts, tokens, topics, endpoints, subscriptions, devices, files, ledger journal. Migrations in `workers/api/migrations`. |
| `CACHE` | KV | Token/account cache, Slack OAuth state, telephony circuit breaker. |
| `FILES` | R2 | Attachments (`att/<id>`). Without it, `X-Filename` uploads return `unsupported`. |
| `TOPIC`, `ACCOUNT` | Durable Objects | `TopicDO` (fan-out, buffer, traces), `AccountDO` (balance ledger). |
| `DOMAIN_PROOFS` | Durable Object | `DomainProofDO`: the one short-lived DBA domain proof served at `/.well-known/devicebasedauth.json` on `BASE_URL` ([self-hosting](../docs/self-hosting.md#automated-dba-domain-ownership-proof)). |
| `WORKSPACE`, `SEARCH` | Durable Objects | SubEtha Chat: `WorkspaceDO` (members, rooms, policy, notifications, encrypted-room keys), `SearchDO` (per-workspace FTS5 index). See [docs/chat-operations.md](../docs/chat-operations.md). |
| `IMAGES` | Images (optional) | Chat image thumbnails; without it, images are served full size. |
| `DELIVERY` | Queue (producer + consumer) | Paid deliveries. Without it, only live transports work. |
| `ASSETS` | Static assets | `apps/site/public` (landing page, console, docs, `sdk.js`, `sw.js`). |
| `RL_AUTH`, `RL_ANON` | Rate Limiting | Per-credential and per-IP request limits. |
| `EMAIL` | `send_email` (optional) | Cloudflare Email Service for outbound email; when absent, SES is used. |
| `BACKUPS` | R2 (optional) | Nightly D1 backups (`d1/<YYYY-MM-DD>/`, gzip'd NDJSON per table plus `manifest.json`). |
| `ANALYTICS` | Analytics Engine (optional) | Per-account/SKU usage and cost telemetry. |

## Vars

| Name | Values | Notes |
|---|---|---|
| `ENVIRONMENT` | `local`, `staging`, `production` | Set per environment in `wrangler.jsonc`. |
| `BASE_URL` | `http://localhost:8787`, `https://staging.subetha.us`, `https://subetha.us` | Used in links, OAuth redirects, attachment URLs, and Twilio signature checks. |
| `BACKUP_RETENTION_DAYS` | integer (default `35`) | Days to retain nightly D1 backups in `BACKUPS`. |
| `DBA_ISSUER` | default `https://devicebasedauth.org` | The devicebasedauth.org issuer whose credentials and sign-ins are accepted (`dba.ts`). The e2e tests point it at `e2e/mock-dba.mjs`. `DBA_JWKS` (inline JWKS) is honored only when `ENVIRONMENT=local` (tests); `DBA_STATUS_TTL` caps status-list caching in seconds (default 300). |
| `DEV_BOOTSTRAP_SECRET` | `local-dev-only` | **Local only.** Enables `POST /v1/dev/bootstrap` when `ENVIRONMENT=local`. Never set it for staging or production. |
| `PROBLEM_REPORTS` | JSON `{"topic":"@you/reports","key":{…},"days":30}` | Where people report problems with this relay ([how to set it up](../docs/problem-reports.md#for-the-operator-of-a-relay)). The key is public. Unset, nobody sees a button. Use your own topic, never another relay's. Deploys take it from the GitHub **environment's variable** `PROBLEM_REPORTS`, not from `wrangler.jsonc`, so a fork doesn't inherit it: `gh variable set PROBLEM_REPORTS --env production` asks for the line. A wrong one stops the deploy (`scripts/problem-reports-var.mjs`). |
| `CLERK_SIGNUP_MODE` | `public`, `restricted`, `waitlist` | Optional console display hint. Production is `restricted`; admission is enforced by Clerk's Invite-only access mode, not by this variable. DBA sign-in is independent. |

## Secrets

### Auth (Clerk, optional)

`CLERK_ISSUER`, `CLERK_PUBLISHABLE_KEY` and `CLERK_AUTHORIZED_PARTIES` aren't secret; production
keeps them in `wrangler.jsonc` vars.

| Name | Where to get it |
|---|---|
| `CLERK_ISSUER` | Clerk dashboard → API Keys → "Frontend API URL" (e.g. `https://clerk.subetha.us`). Used to verify browser session JWTs; MCP advertises devicebasedauth.org. |
| `CLERK_PUBLISHABLE_KEY` | Clerk dashboard → API Keys → Publishable key (`pk_live_…` / `pk_test_…`). Not secret; served by `GET /v1/config` to the console. |
| `CLERK_JWKS_URL` | Optional override; defaults to `<CLERK_ISSUER>/.well-known/jwks.json`. |
| `CLERK_AUTHORIZED_PARTIES` | Comma-separated origins allowed as the JWT `azp`, e.g. `https://subetha.us`. |
| `CLERK_WEBHOOK_SECRET` | Optional. Clerk dashboard → Webhooks → endpoint `https://<host>/v1/hooks/clerk` (`user.updated`, `user.deleted`, `organization.deleted`, `session.ended`, `session.removed`, `session.revoked`) → Signing Secret (`whsec_…`). |
| `CLERK_JWKS` | Inline JWKS JSON. Tests and local development only. |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` | Optional. Credentials the relay uses to introspect **opaque** OAuth access tokens (RFC 7662) from MCP clients. Create them for the relay in Clerk (Configure → OAuth applications). Without them, only JWT access tokens are accepted. |
| `OAUTH_INTROSPECTION_URL` | Optional. Defaults to `<CLERK_ISSUER>/oauth/token_info`. |

The console signs people in with devicebasedauth.org (DBA) directly (`/v1/dba/signin/*`, callback
`https://<host>/auth/dba/callback`), which needs no secrets. Set the Clerk values only to offer
Clerk sign-in as well; no Clerk secret API key is needed (the API fetches the issuer's JWKS).
Production's Clerk setup is in [`production-onboarding.md`](production-onboarding.md).

For "Sign in with OAuth" in MCP clients, also enable dynamic client registration for OAuth
applications in the Clerk dashboard, so clients can register themselves.

### Money (tally)

subetha.us keeps no money and talks to no card processor: tally (`../tally`,
tally.devicebasedauth.org) does both. `TALLY_ORIGIN` is a var in `wrangler.jsonc`:
the real tally in production, and in staging `tally-preview.devicebasedauth.org`, which has its own
book and takes only Stripe test payments ([setup](README.md#staging-money)).

| Name | Where to get it |
|---|---|
| `TALLY_KEY` | tally's service key for `subetha` (`tly_subetha_…`): the tally operator registers the service (`POST /v1/admin/services {"id":"subetha","name":"subetha.us"}`) and gets the key once. Without it paid work fails closed. |

The old `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are no longer read; delete them
(`wrangler secret delete … --env production`) and the Stripe webhook endpoint for
`/v1/hooks/stripe`.

Production setup for the three push transports, including the Apple and Firebase accounts, is in
[PUSH_PLAN.md](../PUSH_PLAN.md).

### Web Push

| Name | Where to get it |
|---|---|
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | `node workers/api/scripts/vapid-keys.mjs`, one pair per environment. Keep them stable: changing them invalidates every browser subscription. GitHub secrets can't be read back, so keep a copy elsewhere. |
| `VAPID_SUBJECT` | A contact URL for push services: a `mailto:` address someone reads, or a site URL. Staging and production use `https://subetha.us`. |

### FCM

| Name | Where to get it |
|---|---|
| `FCM_SERVICE_ACCOUNT` | Firebase console → Project settings → Service accounts → Generate new private key. The whole JSON file as one value. |

### APNs

| Name | Where to get it |
|---|---|
| `APNS_KEY_P8` | Apple Developer → Certificates, IDs & Profiles → Keys → new key with APNs → download the `.p8` (PEM text). |
| `APNS_KEY_ID` | The key's 10-character Key ID. |
| `APNS_TEAM_ID` | Apple Developer → Membership → Team ID. |
| `APNS_TOPIC` | The iOS app's bundle id. |
| `APNS_ENDPOINT` | Optional. Default `https://api.push.apple.com`. APNs requires HTTP/2, which a Worker's `fetch()` may not negotiate: run [`gateways/apns-relay`](../gateways/apns-relay/README.md) and set this to its URL (e.g. `https://apns-relay.subetha.us`), or use FCM for iOS. |
| `APNS_SANDBOX_ENDPOINT` | Optional. Default `https://api.sandbox.push.apple.com`. Used when a BYO APNs credential has `sandbox: true`. With the relay, its `/sandbox` path (e.g. `https://apns-relay.subetha.us/sandbox`). |
| `APNS_RELAY_SECRET` | With the relay: the same random value as its `RELAY_SECRET` (at least 16 characters), sent as `x-relay-secret`. |

### Push key rotation

- **Never rotate VAPID (`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`).** Every browser's push
  subscription is cryptographically bound to the VAPID public key that created it; rotating the pair
  breaks every existing Web Push subscription until each user unsubscribes and re-subscribes. Keep
  offline backups of the staging and production pairs (GitHub Environment secrets cannot be read
  back).
- **APNs (`APNS_KEY_P8` + `APNS_KEY_ID`):**
  1. In Apple Developer → Certificates, Identifiers & Profiles → Keys, create a new key with APNs
     enabled and download the `.p8` (a team may hold at most two APNs keys at once, allowing
     zero-downtime overlap). Record the new 10-character Key ID.
  2. Update `APNS_KEY_P8` and `APNS_KEY_ID` in the target GitHub Environment (`staging` first, then
     `production`) — or directly with `wrangler secret put` — and deploy so the Worker signs new
     APNs JWTs with the new key (cached JWTs expire within 50 minutes; a deploy clears isolate
     memory immediately).
  3. Send a test push (`POST /v1/endpoints/{id}/test`) and confirm the trace shows an accepted
     delivery (`apns_id` in detail).
  4. Only after staging and production succeed, revoke the old key in Apple Developer. A revoked
     key appears in message traces as permanent failure `403 InvalidProviderToken`.
- **FCM (`FCM_SERVICE_ACCOUNT`):**
  1. In Firebase Console → Project settings → Service accounts (or Google Cloud IAM for that
     service account), generate a new JSON private key.
  2. Replace `FCM_SERVICE_ACCOUNT` in the target GitHub Environment (`staging` first, then
     `production`) with the full JSON and deploy (clearing cached OAuth access tokens).
  3. Send a test push (`POST /v1/endpoints/{id}/test`) and confirm delivery in traces.
  4. Delete the old private key in Google Cloud IAM. A revoked key appears in traces as permanent
     failure `401`/`403`.
- **APNs relay (`APNS_RELAY_SECRET`):** if hosting `gateways/apns-relay`, update `RELAY_SECRET` on
  the relay and `APNS_RELAY_SECRET` in GitHub Environment secrets together, then redeploy.

### Slack

| Name | Where to get it |
|---|---|
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` | api.slack.com/apps → your app → Basic Information → App Credentials. Redirect URL: `https://<host>/v1/slack/oauth`. Bot scopes: `chat:write`, `channels:history`, `groups:history`, `channels:read`. |
| `SLACK_SIGNING_SECRET` | Same page → Signing Secret. Event Subscriptions request URL: `https://<host>/v1/hooks/slack/events` (events `message.channels`, `message.groups`). |
| `SLACK_BOT_TOKEN` | Optional fallback bot token (`xoxb-…`) for Slack endpoints created without an OAuth install. |

### Twilio (SMS and voice, US)

| Name | Where to get it |
|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Twilio console → Account Info. The auth token also verifies inbound webhook signatures. |
| `TWILIO_FROM` | A Twilio US number in E.164 (`+1…`), registered to an approved **A2P 10DLC** campaign (US SMS and voice wait on this approval). Set its "A message comes in" webhook to `https://<host>/v1/hooks/twilio/sms` (POST). |
| `TWILIO_WHATSAPP_FROM` | Optional. Twilio WhatsApp sender (`whatsapp:+1…` or `+1…`). Point its inbound webhook to `https://<host>/v1/hooks/twilio/whatsapp` (POST). |
| `TWILIO_API_BASE` | Optional. Leave unset in staging and production; the E2E tests set it to a local mock Twilio. |
| `GUARDED_VOICE_ENABLED` | Optional (`"true"` / `"1"`). Feature gate for the P2PMFA guarded-line two-way voice bridge (`/v1/voice/*`). Leave unset (off) in hosted deployments until [`docs/legal/guarded-voice-consent.md`](../docs/legal/guarded-voice-consent.md) completes legal review. |

### Email

| Name | Where to get it |
|---|---|
| `EMAIL_FROM` | Sender, e.g. `SubEtha <notify@subetha.us>`. The domain needs SPF/DKIM/DMARC for the sending provider. |
| `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` | AWS IAM user with `ses:SendEmail` only. Not needed when the `EMAIL` binding (Cloudflare Email Service) is configured. |
| `SES_REGION` | The SES region with the verified domain (default `us-east-1`). |
| `INBOUND_EMAIL_DOMAIN` | `in.subetha.us` (`in.staging.subetha.us` for staging); must match the Email Routing setup in `cloudflare-zone.md`. |

### Reticulum / LXMF, MQTT, and Meshtastic gateways

| Name | Where to get it |
|---|---|
| `LXMF_GATEWAY_URL` | Base URL of the hosted Reticulum gateway (`gateways/reticulum`), which serves `POST /deliver`. |
| `LXMF_GATEWAY_SECRET` | A random string (`openssl rand -hex 32`); the same value goes in the gateway's config to verify `X-SubEtha-Signature`. |
| `MQTT_GATEWAY_URL`, `MQTT_GATEWAY_SECRET` | Base URL and HMAC secret for the hosted MQTT gateway (`gateways/mqtt`). |
| `MESHTASTIC_GATEWAY_URL`, `MESHTASTIC_GATEWAY_SECRET` | Base URL and HMAC secret for the hosted Meshtastic/LoRa gateway (`gateways/meshtastic`). |

### Telegram and Matrix

| Name | Where to get it |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Optional operator bot token from `@BotFather` (users can also supply per-endpoint BYO `bot_token`). |
| `TELEGRAM_WEBHOOK_SECRET` | Random secret passed to `setWebhook` (`secret_token`) for `POST /v1/hooks/telegram`. |
| `MATRIX_HOMESERVER_URL`, `MATRIX_ACCESS_TOKEN` | Optional operator Matrix homeserver `https://` origin and access token (users can also supply per-endpoint BYO credentials). |

### Topic transforms

| Name | Where to get it |
|---|---|
| `TRANSFORM_KEYS_SECRET` | A random string (`openssl rand -hex 32`) that seals topic transforms' devicebasedauth.org keys and credentials in D1 (`transform-keys.ts`). Without it `PUT /v1/transforms` answers 503 (outside local development). Changing it makes existing transforms unusable: their owners set them up again. |
| `MCP_STATE_SECRET` | Optional. A random string that seals MCP `requestState` for elicitation retries (`mcp-elicit.ts`; see [docs/agents.md](../docs/agents.md#when-the-server-asks-the-person)). Without it the key is derived from `TRANSFORM_KEYS_SECRET`; with neither, `/mcp` never asks the person and answers as for clients without elicitation. Changing it only makes questions asked in the last 10 minutes be asked again. |

### SubEtha Chat

| Name | What it is |
|---|---|
| `CHAT_OPERATOR_TOKEN` | A random value (32+ characters) that authorizes `PUT /v1/chat/operator/policy` (the relay-wide kill switches). Without it the operator layer can't be changed. |

Chat's variables (`CHAT_LINK_UNFURL`, `CHAT_POLICY_TTL_S` and the abuse limits `CHAT_RATE_PER_MIN`,
`CHAT_RATE_BURST`, `CHAT_BOT_RATE_PER_MIN`, `CHAT_BOT_RATE_BURST`, `CHAT_MAX_MENTIONS`,
`CHAT_BROAD_MENTIONS_PER_HOUR`, `CHAT_DMS_PER_DAY`, `CHAT_INVITES_PER_DAY`, `CHAT_OPEN_INVITES`) are
described in [docs/chat-operations.md](../docs/chat-operations.md#configuration); all are optional.

### Site events (devicebasedauth.org joined accounts)

| Name | Where to get it |
|---|---|
| `SITE_EVENT_KEYS` | `node workers/api/scripts/generate-site-event-keys.mjs \| gh secret set SITE_EVENT_KEYS --env production --repo curtcox/subetha`, one keyring per environment ([site events](../workers/api/docs/site-events.md)). |
| `DBA_EVENTS_KEY` | A devicebasedauth.org API key of the subetha.us audience owner with scope `events:issue`. |
| `DBA_API_KEY` | A devicebasedauth.org API key of the subetha.us audience owner with scope `authorize`, used for online decisions (`POST /api/v1/authorize`) when a DBA device routes alerts to a new destination (`subetha:routing:write`). Without it, online-gated device routing actions fail closed with `403 online_required`. |
| `DBA_DOMAIN_PROOF_KEY` | Optional. A random base64url value of 32–128 characters, different in each environment (e.g. `openssl rand -base64 48 \| tr '+/' '-_' \| tr -d = \| gh secret set DBA_DOMAIN_PROOF_KEY --env production --repo curtcox/subetha`). Sent as `X-DBA-Domain-Proof-Key` to publish DBA domain proofs at `/v1/dba/domain-proof`; without it the route and `/.well-known/devicebasedauth.json` answer 404. |

One command makes either devicebasedauth.org key, stores it, deploys and checks it. It needs `gh`, signed in to
the repository, and the `dba` CLI (`npm install -g @devicebasedauth/cli`), 0.3.0 or later:

```sh
node scripts/dba-key.mjs DBA_API_KEY
```

You approve twice at devicebasedauth.org, signed in to the account that owns the audience: this computer, for a
day and for keys only, then the key. The key works for that audience only, and its secret goes straight to
`gh secret set`. Running it again replaces the key and revokes the earlier ones it made, once the new one is live;
revoke a key made another way yourself. Then the computer gives up its access. A self-hosted relay adds
`--audience`, `--repo` and `--env` (the environment's name; only `production` is checked at the end).

## GitHub Actions secrets (not Worker secrets)

| Name | Where | Notes |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Environments `staging`, `production`; `database` and `restore-drill` once migrations need approval | See `README.md` for the permissions ("Approving migrations" for the narrow ones). |
| `CLOUDFLARE_ACCOUNT_ID` | The same environments | Cloudflare dashboard → Account ID. |
| `SAMPLES_TOKEN` | Environment `staging` | Admin API token for a dedicated account (e.g. handle `samples`, a few dollars of balance) used by `nightly.yml` to run the docs samples against staging. Optional variables: `STAGING_URL`, `SAMPLES_TOPIC`. |

Repository variables (optional): `PAGES_BASE_PATH`, `PAGES_URL`, `APP_URL` for `pages.yml`; `MIGRATIONS_NEED_APPROVAL` for `deploy.yml` and `restore-drill.yml`.
