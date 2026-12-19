# Cloudflare Spending Caps, Billing Alerts & Circuit Breakers

Runbook for configuring Cloudflare usage alerts, spending caps, and SubEtha's relay-wide circuit breaker (PRINCIPLES.md §4.3.1, §4.3.3; `^loss-budget`).

## 1. Cloudflare Dashboard billing & usage notifications

Cloudflare Workers Paid does not enforce a hard automatic dollar shutoff for all bindings, so configure **Notifications** in the Cloudflare Dashboard (**Account → Notifications → Add**) targeting the operator's on-call email / SubEtha webhook:

| Product / Metric | Notification type | Suggested warning threshold | Suggested critical threshold |
|---|---|---|---|
| **Account billing** | Billing Usage Based | 50% of monthly loss budget (`$12.50`) | 80% of monthly loss budget (`$20`) |
| **Workers Paid** | Workers Usage | 5,000,000 requests/day | 15,000,000 requests/day |
| **Durable Objects** | Usage Based (requests & GB-s) | 2,000,000 requests/day | 10,000,000 requests/day |
| **D1** | Rows read / written & storage | 50% of included allowance | 80% of included allowance |
| **R2** | Storage & Class A/B operations | 50% of budget | 80% of budget |
| **Queues** | Operations | 500,000 ops/day | 2,000,000 ops/day |

Set explicit per-Worker CPU limits in `workers/api/wrangler.jsonc` (`limits.cpu_ms`) if tighter per-request ceilings are desired, and keep `RL_AUTH` / `RL_ANON` rate-limit bindings active in both `staging` and `production`.

## 2. Automated daily spend cap (`RELAY_DAILY_COST_CAP_MICROS`)

In addition to Twilio's daily pricing check (`checkTwilioPrices`) and daily provider divergence check (`checkProviderDivergence`), the daily cron (`17 3 * * *`) runs `checkRelayDailyCap`:

- `RELAY_DAILY_COST_CAP_MICROS` (in micro-dollars) is `25000000`, `$25/day`, in `staging` and `production` (`workers/api/wrangler.jsonc`; owner decision 2026-12-19).
- When prior-UTC-day net metered spend across all SKUs exceeds `RELAY_DAILY_COST_CAP_MICROS`, the cron trips `circuit:relay` for 48 hours and emits a `circuit` metric (`transport: "relay"`).
- When `circuit:relay` is open:
  - `GET /v1/status` reports `relay_circuit: "open: …"`.
  - Live publishes (`POST /`, `POST /@handle/…`) return `503 provider_unavailable` (dry runs with `X-Dry-Run: 1` still work for diagnostics).
  - All queued deliveries (non-telephony and telephony alike) fail closed and release their reservations.

## 3. Manual emergency circuit breaker (`PUT /v1/operator/circuits`)

When a Cloudflare billing alert or abuse incident fires, immediately inspect or trip the global relay or telephony circuit breaker using `CHAT_OPERATOR_TOKEN`:

```bash
# Inspect current circuits
curl -H "X-Operator-Token: $CHAT_OPERATOR_TOKEN" \
  https://subetha.us/v1/operator/circuits

# Trip the relay-wide circuit (halts publishes and all queued deliveries)
curl -X PUT https://subetha.us/v1/operator/circuits \
  -H "X-Operator-Token: $CHAT_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"circuit":"relay","open":true,"reason":"Cloudflare billing alert investigation","ttl_s":86400}'

# Clear once the incident is resolved
curl -X PUT https://subetha.us/v1/operator/circuits \
  -H "X-Operator-Token: $CHAT_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"circuit":"relay","open":false}'
```

For chat-specific spikes (e.g. link unfurling, webhooks, uploads, or `@channel` floods), use the finer-grained chat kill switch (`PUT /v1/chat/operator/policy`; see [`docs/chat-operations.md`](../docs/chat-operations.md)).

## 4. Verification checklist (for `^loss-budget`)

- [x] Owner approves loss budget and reserve targets in [`pricing/reserve.yaml`](../pricing/reserve.yaml) (2026-12-16).
- [ ] Cloudflare Billing & Usage Notifications configured for `staging` and `production` accounts.
- [x] `RELAY_DAILY_COST_CAP_MICROS` set in `staging` and `production` environments.
- [ ] Emergency `PUT /v1/operator/circuits` trip/clear tested in staging.
- [ ] First monthly books entry published in [`docs/books.md`](../docs/books.md) and logged in [`docs/review-log.md`](../docs/review-log.md).
