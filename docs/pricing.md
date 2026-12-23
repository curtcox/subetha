# Pricing & billing

SubEtha is **prepaid**. You add money in advance, every action is priced above what it costs to run,
and every action is checked against your balance *before* it runs. There's no subscription, no
free tier, and no bill after the fact. Edge transports (BLE, audio, QR, LAN) never touch the relay
and are free.

## The rules

1. **Prepaid only.** Your money is kept by [tally](https://tally.devicebasedauth.org/?service=subetha),
   the ledger subetha.us shares with devicebasedauth.org, [hashbin.org](hashbin:concept/balance) and [cronly.org](cronly:guide/getting-started). Add money there
   with a card (from $5) and give subetha.us an allowance. tally adds card processing at cost, and may
   add a top-up fee towards the services' fixed costs; its
   [published prices](https://tally.devicebasedauth.org/v1/prices) give both. They are separate lines on
   top, shown before you pay, so the whole credit is spendable. subetha.us keeps neither. The payer is
   the devicebasedauth.org identity linked to the account (an organisation's account is paid by the
   identity linked to it).
2. **Reserve before acting.** Each action reserves its worst-case cost first, then settles to the
   actual cost (an SMS's real segment count, for example) and releases the rest. If the balance
   can't cover the reservation, the request fails with **HTTP 402** and nothing happens.
3. **Every SKU has a positive margin**, at every volume tier. Prices are generated from measured
   costs in [`pricing/costs.yaml`](https://github.com/curtcox/subetha/blob/main/pricing/costs.yaml),
   and CI fails if any margin drops below 15% of the revenue kept after refunds and disputes (92%
   of the price). SKUs above 50% are listed with the reason and the plan to lower them in the
   [pricing report](https://github.com/curtcox/subetha/blob/main/pricing/generated/report.md). The
   live table is at `GET /v1/prices`.
4. **State costs rent.** Retained messages, attachments, enrolled devices, verified endpoints, and
   open connections are metered by time.
5. **Live prices where providers' prices vary.** SMS and voice outside the US are priced per
   country every day from Twilio's current prices (`GET /v1/prices/destinations`); a destination
   without a current price is rejected. See [Transports](transports.md#numbers-outside-the-us).
6. **Volume tiers** lower prices as trailing-12-month top-ups grow (`standard`, `bulk` from $500,
   `volume` from $5,000), without ever crossing the margin floor: a discount stops there. tally reports the paying
   identity's top-ups while the subetha allowance is funded; subetha.us refreshes the tier when you
   open the console and nightly. Once tally reports the allowance is empty, the cached total is
   cleared and the standard tier applies. Temporary tally outages keep the cached tier.

## Prices

Money in the API is integer **micro-dollars** (µ$): 1,000,000 µ$ = $1. The table below is
generated from the price list at build time, so it always matches what the relay charges.

<!-- embed: ../pricing/generated/report.md -->

### Price changes

**2026-12-16, for usage from this date.** Twenty-four prices went up, because measuring the storage writes
behind each charge showed they cost more than they charged. They now sit at the lowest price that
keeps the 15% margin, the same at every volume tier. Earlier usage isn't repriced. Spending caps
you set stay as they are, so a small cap now allows fewer actions.

| Action | Before | Now |
|---|---:|---:|
| Publish a message | 6 µ$ | 28 µ$ |
| Webhook, Slack, Discord, Telegram or Matrix delivery | 10 µ$ | 28 µ$ |
| Push delivery | 6 µ$ | 27 µ$ |
| Forward to another topic | 11 µ$ | 28 µ$ |
| API request | 3 µ$ | 12 µ$ |
| Inbound Telegram message | 10 µ$ | 16 µ$ |
| MQTT delivery | 27 µ$ | 35 µ$ |
| Posting as you through devicebasedauth.org (`as_me_send`, on top of the webhook) | 14 µ$ | 19 µ$ |
| Each setup, finish or renewal of a devicebasedauth.org credential (`transform_setup`) | 20 µ$ | 34 µ$ |
| Running a topic's transform on a message | 12 µ$ | 17 µ$ |
| Asking a topic a question | 13 µ$ | 18 µ$ |
| Chat search | 12 µ$ | 16 µ$ |
| Scheduled post or reminder | 12 µ$ | 25 µ$ |
| Guarded-line screening check | 18 µ$ | 28 µ$ |
| Small chat change, such as marking read or inviting (`chat_change`) | 3 µ$ | 20 µ$ |
| Chat setup step, such as joining or a new channel (`chat_setup`) | 3 µ$ | 35 µ$ |
| Creating or deleting a chat workspace (`chat_workspace`) | 3 µ$ | 52 µ$ |
| Uploading wrapped keys, or changing a global name's sale price (`record_change`) | 3 µ$ | 20 µ$, plus 4 µ$ for each key after the first (`key_upload`) |
| Reading an account summary, as devicebasedauth.org does to show your balance (`account_summary`) | 3 µ$ | 16 µ$ |
| Event sent to your devicebasedauth.org topic (`site_event`) | 53 µ$ | 61 µ$ |
| Email delivery (`deliver_email`) | 443 µ$ | 281 µ$ (bulk 246, volume 211) |
| Inbound email (`inbound_email`) | 70 µ$ | 26 µ$ |
| Chat link preview (`chat_link_preview`) | 30 µ$ | 26 µ$ |
| Chat image thumbnail (`chat_thumbnail`) | 1,061 µ$ | 1,093 µ$ (bulk 959, volume 825) |
| Semantic chat index (`chat_semantic_index`) | 61 µ$ (volume 46) | 59 µ$ |
| Semantic chat search (`chat_semantic_query`) | 118 µ$ (volume 89) | 96 µ$ |
| Live delivery (`deliver_live`) | 2 µ$ | 1 µ$ |
| MCP delivery (`deliver_mcp`) | 7 µ$ | 2 µ$ |
| Chat event (`chat_event`) | 13 µ$ | 10 µ$ (bulk 9, volume 8) |
| Chat archive history page (`chat_history_page`) | 4 µ$ | 2 µ$ |
| Chat search index (`chat_search_index`) | 29 µ$ | 26 µ$ (bulk 23, volume 20) |
| Enrolled device rent (`device_day`) | 2.0 µ$/day | 0.949 µ$/day |
| Verified endpoint rent (`endpoint_day`) | 9.2 µ$/day | 3.969 µ$/day |
| Retention, attachment, archive and search-index rent | fixed-cost floors | cut to cost + margin (amortized batch writes included) |

A custom emoji was 17 µ$ and is now a chat setup step. [Which chat calls cost what](chat.md#pricing).

Attaching a file stays 17 µ$, but the 2 to 3 µ$ volume discount on it has ended.

## Who pays for what

| Action | Paid by |
|---|---|
| Publish (and dry runs, and uploads) | the publisher's token or account |
| Live delivery, push, webhook, email, Slack, SMS, voice, LXMF, topic forwards | the topic owner |
| Reading: polls, stream connections and connection time, attachment downloads | the topic owner |
| Message retention and attachment storage | the topic owner (retention), the publisher (attachment storage) |
| Anonymous publishes (when the topic allows them) | the topic owner, within the topic's anonymous caps |
| Problem reports, when the topic takes them (`report`, 27 µ$, and `report_day` for each day kept) | the topic owner, within the topic's limits; a sender who asks to go past them |
| Endpoint verification codes | the account adding the endpoint |
| Inbound email and SMS | the owner of the receiving topic |
| A [global topic name](concepts.md#global-names) | its buyer, once |

### Unmetered control-plane and discovery routes

Every data-plane call (publishes, dry runs, deliveries, polls, live streams, downloads, chat API
routes, key reads/writes, `GET /v1/whoami`, `GET /v1/dba/summary`, transforms, `ask`, guarded voice,
and state rent) is metered. Low-volume account, control-plane, acknowledgement, and discovery routes
are folded into the `overhead` component of metered SKUs rather than charged per call
([PRINCIPLES.md §4.1.2](https://github.com/curtcox/Tools-for-pages-with-state-in-URL-fragments/blob/main/PRINCIPLES.md#41-prepaid-metered-reserved)):

| Route group | Examples | Marginal cost per call | Per-call metering cost |
|---|---|---|---|
| Public discovery & health | `/v1/health`, `/v1/prices`, `/v1/status`, `/v1/config`, `/.well-known/*`, `/mcp/server-card` | ~0.3 µ$ (1 Worker request) | N/A (unauthenticated) |
| Billing, audit & self-serve export | `/v1/account`, `/v1/balance`, `/v1/ledger`, `/v1/usage`, `/v1/audit`, `/v1/payments`, `/v1/export` | ~0.5–1.3 µ$ (Worker + D1/DO read) | ~8 µ$ (`AccountDO.charge`: ~8 SQLite/journal rows + DO round-trip) |
| Control-plane CRUD & revocations | `/v1/tokens`, `/v1/topics`, `/v1/endpoints`, `/v1/subscriptions`, `/v1/devices`, `DELETE /v1/keys`, `/v1/push/credentials`, `/v1/ingest-sources` | ~0.5–1.3 µ$ (Worker + 1 D1 op) | ~8 µ$ (6–16× the request cost) |
| Traces & delivery acks | `GET /v1/traces/{id}`, `POST /v1/ack` | ~0.5–0.7 µ$ (Worker + TopicDO op) | ~8 µ$ (11–16× the request cost) |
| Docs | `/docs/*`, `/llms*.txt`, the MCP tool `docs_search` (answered from the published search index, read once per isolate) | ~0.3–1 µ$ (Worker request + static asset reads) | ~8 µ$ |

Metering these calls individually would cost **10–40× more than serving them** (see the same ledger
write cost note in `workers/api/src/rent-period.ts`), and billing, export, and revocation routes
must remain reachable even when an account balance is `$0`. Abuse is bounded by `RL_AUTH` (600/min
per credential) and `RL_ANON` (60/min per IP), and any aggregate Worker/D1 overhead drift is caught
and folded back into `pricing/costs.yaml` by monthly invoice reconciliation (below).

## Balance and allowance

<!-- include: samples/curl/billing.sh -->

The balance subetha.us shows is your subetha allowance in tally, less what has been used here and
not yet settled. subetha.us draws on it as you use the relay and settles with tally in batches.
Credit it gives back (an unused reservation, a funded invite's unclaimed credit, a joiner's invite
credit) goes into the subetha allowance, so it can be spent here at once. Auto-recharge is an
auto-allowance rule in tally: tally moves money from your tally balance into the allowance when it
runs low.

`POST /v1/billing/checkout` and `PATCH /v1/account` with `auto_recharge` now answer
`money_moved` (410) with `topup_url`.

### Payments and receipts from before tally

`GET /v1/payments` (admin) lists the card payments credited to the account before money moved to
tally: amount paid, top-up fee, credit added, and any refund or dispute.
`GET /v1/payments/{id}/receipt` returns a printable HTML receipt for one of them. Payments made in
tally are on tally's statement.

### Ledger

subetha.us's own ledger is append-only: `charge` (a fixed-price action, in one entry), `reserve`,
`settle`, `release`, `lease`, `lease_return`, `topup` and `adjust` entries, journaled nightly.
Money drawn from tally for an action is noted on its entry (`tally=28`). Until 2026-12-16 a charge
was three entries: `topup`, `reserve` and `settle`. It keeps spend caps, usage
and history; the money itself is in tally's double-entry book, where refunds and disputes are
handled.

A message you publish to your own topic is charged on its own (a `pub:` entry) when it comes alone.
After a few messages in a row, the topic draws a small lease (up to $0.01) and pays for the rest from it;
what is left comes back once the topic has been idle for a minute or two. The price per message is
the same. The `lease_return` entry says what was published: `pub=280 n=10` is ten messages for 280 µ$.

Polls, history pages and opening a stream work the same way: a `live:` entry when one comes alone,
the lease in a run. Connection time is 3 µ$ for each hour a
connection is open. It is billed once a topic's open connections owe 30 µ$ together (one connection
for ten hours, or ten for one); what a closed connection still owes is added to the topic's next
charge. If the topic owner's balance is empty, a quiet connection can therefore stay open until that
bill comes due.

### Usage

`GET /v1/usage?days=30` (admin) breaks spend down by category and day, computed from the
ledger: publishing, paid deliveries, live delivery and storage (with the top topics), device and
endpoint rent, and API requests and other charges. In-flight deliveries and credit that topics
still hold are reported as `pending_micros`, so counted plus pending equals what left the
balance. The console's Billing tab charts it. To estimate future spend, use the
[pricing calculator](/tools/pricing.html).

### Invoice reconciliation (operators)

To reconcile metered usage against monthly Cloudflare and Twilio invoices and feed cost drift
back into `pricing/costs.yaml`:

1. Export the billing window from the operator metering endpoint (authenticated with `X-Operator-Token`):
   ```bash
   curl -H "X-Operator-Token: $CHAT_OPERATOR_TOKEN" \
     "https://subetha.us/v1/operator/metering?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z" \
     > metering.json
   ```
2. Run the reconciliation CLI against exported Cloudflare / Twilio CSV or JSON invoices:
   ```bash
   pnpm --filter @subetha/pricing reconcile \
     --metering metering.json \
     --invoice cloudflare:cloudflare-2026-11.csv \
     --invoice twilio:twilio-2026-11.json
   ```
3. Review the component gap table and suggested `pricing/costs.yaml` adjustments. Pass `--apply`
   to apply upward cost adjustments (validated against pricing invariants), then run `pnpm pricing`
   to regenerate `pricing/generated/prices.json` and `pricing/generated/report.md`. Fixed monthly
   fees are broken out separately to cross-check against `pricing/fixed-costs.yaml`.

### Books, reserve, and loss budget (operators)

Monthly revenue, provider invoices, fixed costs, loss-budget burn, and reserve coverage are tracked
with `pnpm --filter @subetha/pricing books` against `pricing/reserve.yaml` and published in
[Books](books.md) and the [Review log](review-log.md). Cloudflare billing alerts and the
relay-wide circuit breaker (`PUT /v1/operator/circuits`) are documented in
[`infra/cloudflare-alerts.md`](https://github.com/curtcox/subetha/blob/main/infra/cloudflare-alerts.md).

## 402 Payment Required

```json
{ "error": "insufficient_balance", "http": 402, "message": "…", "shortfall_usd_micros": 1234 }
```

- `insufficient_balance`: the payer can't cover the worst-case cost. `shortfall_usd_micros` says
  how much more is needed. `"payer": "topic_owner"` means the *topic owner's* balance is short
  (for delivery), not yours.
- `no_funded_owner`: an anonymous publish to a topic whose owner can't pay.

Every 402 also carries `links.deposit` (the console's top-up page). Clients should treat 402 as
permanent until someone tops up; retrying won't help.

## Caps and holds

Several independent limits stop spending before it surprises anyone. Each returns
`403 spend_cap_exceeded` when it would be crossed:

| Limit | Set with |
|---|---|
| Per token, per day and in total | `daily_cap_usd`, `total_cap_usd` on [`POST /v1/tokens`](tokens.md) |
| Per topic, per day and per month (owner-side spend, including reads) | topic policy `daily_cap_micros`, `monthly_cap_micros` |
| Per message | topic policy `max_cost_per_message_micros`; per publish `X-Max-Cost` |
| Problem reports, per topic per day | topic policy `reports.daily_cap_micros` (default $0.02) |
| Anonymous publishing, per topic per day | topic policy `anon_daily_cap_micros` (default $1) |
| Per account, per day and per month | `PATCH /v1/account {"daily_cap_micros": …, "monthly_cap_micros": …}` |
| **New-funds hold** | automatic: until your first top-up is 7 days old, SMS, WhatsApp, and voice spend is capped at $5 in total |

Plus a kill switch at every level: `paused` on a topic policy, on a device (`PATCH /v1/devices/{id}`), or on the account.

## Running out

With a zero balance, every paid action fails with 402 before it runs. Rent for devices and
endpoints is reserved in advance for each rent period (at least weekly, extended when daily rent
is small so each cycle bills at least 100 µ$, capped at 365 days) and settled at period end
for the exact days each existed, releasing any unused hold back to available balance. Search-index
and chat-archive rent likewise accrue to 50 µ$ before charging. When a rent hold or bill can't be covered the account is **frozen** (records are kept); a top-up
unfreezes it immediately. After 30 days frozen, its endpoints and subscriptions are deleted and its
devices revoked. An account with an email address gets a notice when it's frozen, a warning 7
days before the deletion date, and a notice when the deletion happens (each also in the audit log
as `account.notice`).

## Traces

Every message has a trace, visible only to the topic owner: the route plan, what was dropped and
why, each delivery attempt and its result, acks, and the µ$ charged for each step. A credential of
the owner with `subscribe` on the topic can also read it, with endpoint addresses and raw provider
error bodies hidden.

<!-- include: samples/ts/trace.ts#snippet -->

## Estimating before you spend

`X-Dry-Run: 1` on any publish returns the plan and a worst-case price without sending anything
([Dry runs](publishing.md#dry-runs)). `subetha cost <topic>` does the same from the CLI, and the
MCP tool `estimate_cost` does it for agents.
