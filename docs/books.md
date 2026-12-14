# SubEtha Published Books & Reserve Policy (DRAFT)

_Status: Draft awaiting owner sign-off on target figures in [`pricing/reserve.yaml`](../pricing/reserve.yaml) and first live monthly reconciliation (`^loss-budget`, PRINCIPLES.md §4.3.1, §4.3.3, §4.3.4, §4.3.5)._

SubEtha is prepaid and priced to cover variable provider costs, fixed infrastructure, and an operating reserve without surprise bills or investor subsidies. Monthly revenue, provider invoices, fixed costs, loss-budget burn, and operating reserve coverage are published here.

## Policy (draft defaults — confirm in `pricing/reserve.yaml`)

- **Loss budget:** `$50.00 / month` (`$300.00 / year`) maximum unrecovered operating loss (billing bugs, unbilled provider drift, disputes).
  - `>= 50%` (`warn`): inspect metered revenue vs provider invoices and update `pricing/costs.yaml` if needed.
  - `>= 80%` (`critical`): freeze price discounts and verify circuit breakers (`GET /v1/operator/circuits`).
  - `>= 100%` (`exceeded`): trip the affected circuit breaker (`PUT /v1/operator/circuits`) until the root cause is fixed.
- **Operating reserve target:** `6 months` of monthly fixed costs (`pricing/fixed-costs.yaml`, currently `$55.65/mo` → `$333.90`) + `$150.00` provider invoice lag buffer + `$100.00` dispute buffer = **`$583.90`**.
- **Review cadence:** Monthly (every 30 days), logged in [`docs/review-log.md`](review-log.md).

## Generating a monthly entry

1. Export the billing window from the operator metering endpoint:
   ```bash
   curl -H "X-Operator-Token: $CHAT_OPERATOR_TOKEN" \
     "https://subetha.us/v1/operator/metering?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z" \
     > metering-2026-12.json
   ```
2. Compile the monthly books table and review-log row from metering + exported provider invoices:
   ```bash
   pnpm --filter @subetha/pricing books \
     --period 2026-12 \
     --metering metering-2026-12.json \
     --invoice cloudflare:cloudflare-2026-12.csv \
     --invoice twilio:twilio-2026-12.json \
     --opening-reserve 500 \
     --losses 0 \
     --reviewer curt \
     --action "No price changes"
   ```
3. Paste the generated section below and append the review-log row to [`docs/review-log.md`](review-log.md).

## Monthly books

_(No live months published yet — owner to publish the first period once `pricing/reserve.yaml` targets are approved and live Cloudflare/Twilio invoices are reconciled.)_
