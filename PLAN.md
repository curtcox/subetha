# SubEtha — Project Plan

> **subetha.us**: send and receive ntfy-style messages between any devices, over any transport,
> without either side knowing how (or to whom) the message is being delivered.

This file describes the design, the current status and what remains. Developer docs are in
[`docs/`](docs/index.md), the protocol in [`spec/README.md`](spec/README.md), and released
changes in [CHANGELOG.md](CHANGELOG.md).

## 1. Vision and principles

1. **Topics, not addresses.** Devices only know topic names (and optionally keys), never which
   other devices exist or how they're reached.
2. **The SDK and relay pick the route.** Transport selection, fallback, escalation, retry, dedupe
   and store-and-forward happen inside the SDK and the relay.
3. **The owner stays in control.** Owners restrict, cap, prioritize and audit every transport,
   device, token and topic. Every message has a trace of its route and cost.
4. **ntfy compatible on the wire.** `curl -d "hi" subetha.us/mytopic` works, and ntfy clients can
   point at subetha.us.
5. **No user can cost the service money.** Every metered action is prepaid, priced above its
   marginal cost, and checked against the balance before it runs.
6. **Profit grows with volume.** Every SKU has a strictly positive margin; fixed costs are bounded.
7. **Built for agents and scripts.** curl-able, OpenAPI, MCP, CLI, `llms.txt`, dry runs,
   idempotency keys, spend-capped tokens.

## 2. Like hashbin / unlike hashbin

Same stack and business model as hashbin.org: Cloudflare, prepaid balances with no
subscriptions (kept by tally since December 2026, see §8), thin but never negative margins enforced by generated pricing, and developer docs
with working samples. The difference: device-to-device, transport-agnostic delivery, with SDKs
for every major platform and devicebasedauth.org for devices and sign-in.

## 3. Concepts

| Concept | Description |
|---|---|
| **Account** | Signed in with devicebasedauth.org (DBA) or, optionally, Clerk. Holds the balance; owns topics, devices, tokens, endpoints and policies. |
| **Device** | Anything running an SDK: browser, phone, server, CLI, agent. Enrolled at DBA; may attach an Ed25519 key for signing and E2EE. |
| **Endpoint** | A non-SDK destination: email, phone, Slack channel, webhook, push subscription, LXMF address. Paid outbound endpoints are verified. |
| **Topic** | `@handle/name`, or an unguessable `t_<random>` name. Carries policies and an optional E2EE key. |
| **Subscription** | Endpoint × topic, with filters and an escalation delay (`after_s`). |
| **Transport** | **Relay-side** (Cloudflare or a hosted gateway; metered) or **edge-side** (BLE, audio, QR, LAN inside the SDK; free). |
| **Gateway** | Bridges a transport to the relay. Hosted gateways are metered; anyone can run their own. |
| **Policy** | Rules on account, topic, device, token and message: transports, cost caps, rates, quiet hours, publishers. |
| **Trace** | Per-message record of every hop, attempt, ack and µ$ charged; visible to the topic owner only. |

**Who pays:** the publisher pays for the publish; the **topic owner** pays for fan-out and delivery.
Anonymous publishes to topics without a funded owner are refused (402).

## 4. Message format

The envelope is a superset of ntfy's JSON message (id, topic, title, message, priority, tags,
actions, attachment) with optional `sig`, `enc`, `route` and `hops`. [spec/README.md](spec/README.md)
and `spec/vectors` are the source of truth for every implementation.

## 5. Routing and delivery

Publish is authenticated, policies are intersected (`account ∩ topic ∩ subscription ∩ token ∩
message`), the worst-case cost is reserved, and the topic's Durable Object fans out. Route modes:
`any` (cheapest, escalating while unacked), `fast`, `all` (every allowed transport, for alarms),
`cheap` (free transports only). Escalation steps are delayed queue jobs that re-check acks,
policies and expiry before sending; unused reservations are released. Messages are retained
(metered) for catch-up with `since=`. SDKs gossip messages over edge transports with hop limits;
signatures and E2EE keep edge relays from forging or reading them.

## 6. Transports

| Transport | Side | Implementation |
|---|---|---|
| HTTP publish, JSON/SSE/WebSocket/poll | relay | Worker + Topic DO (WebSocket hibernation) |
| Web Push, APNs, FCM | relay | VAPID from the Worker; APNs through an HTTP/2 relay; BYO credentials |
| Webhook | relay | Queue, HMAC-signed; presets for chat services, Cronly, and posting as the owner through DBA |
| Email in/out | relay | Email Routing in; Cloudflare Email Service or SES out (verified addresses) |
| Slack | relay | OAuth install, channel ↔ topic |
| Discord | relay | Channel incoming webhooks (priority embeds, mentions disabled, token masked) |
| Telegram | relay | Bot API out (operator or BYO `bot_token`); `/v1/hooks/telegram` in (`/start`, `/ack`, `inbound_topic`) |
| Matrix | relay | Client-Server API v3 (`PUT .../send/m.room.message/{txnId}`, operator or BYO credentials) |
| MQTT | gateway | Python broker bridge (`gateways/mqtt`), QoS 0–2, retain, ack topic, HMAC `/deliver` |
| Twilio SMS, MMS, WhatsApp, voice (DTMF ack) | relay | US plus opt-in countries priced daily; verified numbers |
| MCP | relay | `/mcp`: API tokens or DBA connector tokens |
| Ingest | relay | Vendor webhooks (Standard Webhooks, Anthropic, OpenAI, GitHub, Azure Event Grid) published as events |
| Reticulum / LXMF | gateway | Python RNS/LXMF bridge (`gateways/reticulum`) |
| Meshtastic / LoRa | gateway | Python Meshtastic radio bridge (`gateways/meshtastic`, serial/TCP/BLE, ≤ 228-byte UTF-8 frames) |
| BLE, audio, animated QR, LAN | edge | Rust core + TS SDK, platform shims; free |

Topic **transforms** (summarize, translate, classify, moderate) and **asking a topic** run models
through DBA's broker on the owner's own provider link ([docs/transforms.md](docs/transforms.md)).

## 7. Architecture

One Hono API Worker on Cloudflare: `TopicDO` per topic (fan-out, buffer, traces, acks),
`AccountDO` per account (single-threaded prepaid ledger with credit leases), D1 (accounts,
devices, topics, subscriptions, journal), KV caches, R2 (attachments, backups), Queues (paid
deliveries, site events), Analytics Engine (usage and cost telemetry) and a daily cron (rent,
freezing, reconciliation, Twilio repricing, backups). Money is integer micro-dollars (µ$) in an
append-only ledger. Environments: local (`wrangler dev`), staging (`staging.subetha.us`),
production (`subetha.us`).

## 8. Pricing model

0. **No free relay usage.** Only edge transports and public docs are free.
1. **Prepaid only:** money is kept by tally (`../tally`, tally.devicebasedauth.org), shared with
   devicebasedauth.org, hashbin.org and cronly.org. The linked devicebasedauth.org identity adds
   money there (min $5, card cost added at cost) and gives subetha.us an allowance, which the
   AccountDO meters against tally's lease and settles in batches (`src/tally.ts`). Auto-recharge is
   tally's auto-allowance rule; no subscriptions. Until December 2026 this was Stripe Checkout here.
2. **Price = cost × (1 + markup) + floor**, generated from `pricing/costs.yaml`; CI fails if any
   SKU's margin drops below the floor.
3. **Reserve before act**, settle to actual cost; insufficient balance is a 402 with the shortfall.
4. **State costs rent** (messages, attachments, devices, endpoints), billed weekly in arrears;
   at zero balance resources freeze, then are deleted after a grace period.
5. **Variable-cost providers are priced live** (Twilio, daily); unpriced destinations are refused.
6. **Fixed costs are covered** by per-SKU floors (the top-up fee went with the move to tally).
7. **Volume tiers** lower the markup but never cross the floor.

Fraud controls: Stripe Radar/3DS (in tally), a new-funds hold on SMS/voice, verified paid endpoints,
per-country telephony opt-in, and global and per-account circuit breakers.
Prices: [docs/pricing.md](docs/pricing.md).

## 9. Auth and access control

- **Humans:** sign in with devicebasedauth.org (OIDC + PKCE; a 30-day revocable admin token is the
  session), or optionally Clerk (production: invitation-only, Google and GitHub). One account can
  link both.
- **Devices:** enrolled at DBA for the audience `subetha.us`; their credentials are verified offline
  with the vendored `@devicebasedauth/verify` and act within their grants (`subetha:publish`,
  `subetha:subscribe`, `subetha:notify`, topic resources such as `@me/<ns>_*`). Static web apps use
  DBA's frame ([docs/static-web-apps.md](docs/static-web-apps.md)).
- **API tokens:** scoped, capped, expiring, origin- or IP-bound; publishable tokens for web pages.
- **MCP:** API tokens, or DBA connector tokens (Clerk OAuth tokens where configured).
- **E2EE:** per-topic keys shared out of band or wrapped to device keys; the relay routes ciphertext.

## 10. Developer and agent experience

- `curl -d "Backup done" subetha.us/@me/backups`, ntfy-compatible.
- SDKs: Swift, Kotlin, Dart/Flutter and React Native on a shared Rust core (D3); hand-written
  TypeScript (browser, Node, Deno, Bun, Workers) and Python; `<script src="https://subetha.us/sdk.js">` with
  `<subetha-feed>` / `<subetha-send>` web components; CLI `npx subetha pub|sub|tail|route|cost|…`.
- Agents: MCP server, `llms.txt`, OpenAPI 3.1, stable error codes, idempotency keys, dry runs,
  `wait_for_message`.
- Site tools: API explorer, composer with "copy as" six languages, route simulator, token builder,
  pricing calculator, trace viewer, endpoint inspector, Edge lab.
- Every docs snippet is a file under `docs/samples/` run in CI (and nightly against staging).

## 11. Web console

`subetha.us/console` is an SDK client: send and receive, topics and policies, devices, endpoints
and subscriptions, E2EE keys, tokens, billing (top-up, auto-recharge, receipts, usage), traces and
the audit log.

## 12. Repository layout

See [README.md](README.md#repository-layout). Tooling: pnpm workspaces (TS), a Cargo workspace
(Rust), Vitest with the Workers pool, Playwright for console E2E, GitHub Actions (CI, mobile,
pages, deploy, nightly, release).

## 13. Publishing

GitHub Pages (`curtcox.github.io/subetha`) holds build info (versions, CI status, tests, the pricing
invariant report), the docs and sample app builds. Production (`subetha.us`, also
`mcp.subetha.us`) is a Worker with static assets: every push to `main` deploys staging and then
production, with D1 migrations in the deploy job ([infra/README.md](infra/README.md)).

## 14. Status

"Done" means implemented and tested in this repository (`pnpm -r test`, `cargo test`, `pytest`,
Playwright E2E in CI). Production (`subetha.us`) and staging are deployed; production has DBA and
Clerk sign-in, Stripe, and live, webhook, Discord, Web Push and MCP delivery. Provider transports
(FCM, APNs, email, Slack, Telegram, Matrix, Twilio, gateways) are not configured in production yet; `GET /v1/status`
shows what is live.

| Area | Done | Remaining |
|---|---|---|
| Core relay, ledger, console, TS SDK + CLI | Done | — |
| Control plane: DBA devices and sign-in, policies, traces, dry runs, escalation, webhooks, alerts ([docs/alerts.md](docs/alerts.md)) | Done | Escalation E2E in staging |
| Web Push, FCM, APNs (operator and BYO credentials) | Code done; Web Push keys live in staging and production | Real-device checks; FCM and APNs keys, sample-app registration, SDK helpers: [PUSH_PLAN.md](PUSH_PLAN.md) |
| Static web apps through DBA | Done | Live check through DBA's frame |
| Email, Slack | Done | Provider setup in production |
| MCP: hosted `/mcp` and the chat bridge | Done (MCP 2026-07-28, elicitation, tasks, prompts, MCP Registry entry) | Refresh-balance decision, live stay-connected check: [MCP_PLAN.md](MCP_PLAN.md) |
| SubEtha Chat ([docs/chat.md](docs/chat.md)) | Done (workspaces, threads, media, attention, policies, commands, feeds, search, encrypted rooms) | Launch checklist and later features: [CHAT_PLAN.md §9](CHAT_PLAN.md#9-status-and-remaining-work) |
| Chat bridges (stdio, Node, a Worker in the user's account) | Done | Live acceptance with ChatGPT and Claude.ai; hashbin provenance; cronly: [CHAT_BRIDGE_HOSTING_PLAN.md](CHAT_BRIDGE_HOSTING_PLAN.md) |
| Twilio SMS/voice | Code done | **A2P 10DLC approval**; staging escalation test |
| P2PMFA guarded-line voice bridge ([docs/guarded-voice.md](docs/guarded-voice.md)) | Code + adversarial tests done (feature-gated off by default) | Legal review of [draft consent policy](docs/legal/guarded-voice-consent.md); live consented staged-scam check |
| Reticulum gateway | Done | Hosted deployment; Sideband round trip |
| Discord, Telegram, Matrix, MQTT, Meshtastic/LoRa | Done (relay senders, Telegram inbound hook, MQTT & Meshtastic gateways) | Hosted gateway deployments & operator credentials in production |
| Rust core + Swift, Kotlin, Flutter, React Native SDKs and samples | Done (CI builds) | Scripted flow on physical devices |
| Edge transports (BLE, audio, QR, LAN) | Done (protocol, shims, sample apps) | Demos on physical phones; Apple multicast entitlement for LAN |
| Transforms, asking, moderation, ingest, posting as the owner | Done | — |
| Any-of tag filters, dead-letter topics, topic forwarding | Done: [ROUTING_PLAN.md](ROUTING_PLAN.md) | Open questions in ROUTING_PLAN.md §7 |
| Docs and tools | Done | `SAMPLES_TOKEN` for nightly samples against staging |
| Launch hardening | Rate limits, status page, nightly backups + restore script, security review, legal drafts | Load tests, abuse tuning, legal review, restore drill in staging |

Live acceptance still needed in production: an account holder's Google/GitHub sign-in and
Clerk ↔ DBA linking, and a real Stripe top-up.

## 15. Decisions and open questions

### Decisions

| # | Topic | Decision |
|---|---|---|
| D1 | Free usage | None for relay or gateway actions; only edge transports are free. |
| D2 | Who pays for delivery | The topic owner; the publisher pays for the publish. |
| D3 | SDK architecture | Rust core with bindings (UniFFI, flutter_rust_bridge, uniffi-bindgen-react-native), plus a hand-written TS SDK. |
| D4 | Early transports | Email + Slack + MCP, Twilio SMS/voice (US), Reticulum, BLE/audio/QR edge, all in parallel. |
| D5 | Auth | devicebasedauth.org for devices and sign-in; Clerk optional. |

### Plans

- [PUSH_PLAN.md](PUSH_PLAN.md): Web Push, FCM and APNs in production.
- [MCP_PLAN.md](MCP_PLAN.md): what's left for the hosted MCP server and the chat bridge.
- [CHAT_PLAN.md](CHAT_PLAN.md): SubEtha Chat's design, decisions and remaining work.
- [ROUTING_PLAN.md](ROUTING_PLAN.md): any-of tag filters, dead-letter topics and topic forwarding.
- [CHAT_BRIDGE_HOSTING_PLAN.md](CHAT_BRIDGE_HOSTING_PLAN.md): encrypted-room bridges for every MCP
  client, with no operator able to read encrypted rooms.
- **Telephone-band machine channel research**: requirements in
  [docs/p2pmfa-dependencies.md](docs/p2pmfa-dependencies.md).

### Open questions

Numbered as referenced elsewhere in the repository.

2. **GitHub Pages domain:** `curtcox.github.io/subetha`, or a subdomain such as `dev.subetha.us`?
3. **Refunds:** is unused balance refundable (minus fees) or non-refundable credit? Until decided,
   balances are reported as non-refundable (Terms §2).
4. **Code sharing with hashbin:** reuse hashbin.org's billing ledger, Clerk integration or docs
   tooling?
5. **Entity and accounts:** is there a business entity for A2P 10DLC? Apple Developer and
   Google Cloud accounts probably exist (to confirm); a Twilio account is needed. PUSH_PLAN.md step 2
   covers creating the Apple and Firebase ones.
6. **Topic namespace:** global ntfy-style names (`subetha.us/anything`) in addition to `@handle/…`
   and `t_<random>`? Friendlier, but invites squatting.
