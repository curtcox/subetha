# SubEtha Published Books & Reserve Policy

_Status: the owner set the figures in [`pricing/reserve.yaml`](../pricing/reserve.yaml) on 2026-12-16. No month is published yet: the first waits for a live monthly reconciliation (`^loss-budget`, PRINCIPLES.md §4.3.1, §4.3.3, §4.3.4, §4.3.5)._

SubEtha is prepaid and priced to cover variable provider costs, fixed infrastructure, and an operating reserve without surprise bills or investor subsidies. Monthly revenue, provider invoices, fixed costs, loss-budget burn, and operating reserve coverage are published here.

## Policy

- **Loss budget:** `$25.00 / month` (`$300.00 / year`) maximum unrecovered operating loss (billing bugs, unbilled provider drift, disputes).
  - `>= 50%` (`warn`): inspect metered revenue vs provider invoices and update `pricing/costs.yaml` if needed.
  - `>= 80%` (`critical`): freeze price discounts and verify circuit breakers (`GET /v1/operator/circuits`).
  - `>= 100%` (`exceeded`): trip the affected circuit breaker (`PUT /v1/operator/circuits`) until the root cause is fixed.
- **Operating reserve target:** **`$455.88`** before any revenue, the sum of the parts below. It is the same model as [devicebasedauth.org's](https://devicebasedauth.org/books.html).

  | Part | Amount | Why |
  |---|---:|---|
  | Twelve months of fixed costs | $155.88 | `pricing/fixed-costs.yaml`, $12.99 a month |
  | Prepaid work | 78.2% of the last twelve months' revenue | Retention and rent are paid for before they cost anything. Every price keeps at least a 15% margin on the 92% of revenue kept, so what is still owed cannot exceed this |
  | Chargebacks | $0 | tally takes every payment and keeps its own buffer |
  | Incidents and bill spikes | $300.00 | One year's loss budget |

  Users' unspent balances are never part of the reserve. They are the users' money, held in tally.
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
     --trailing-revenue 1200 \
     --losses 0 \
     --reviewer curt \
     --action "No price changes"
   ```
   `--trailing-revenue` is the revenue of the twelve months ending with this one; without it, only this month's counts.
3. Paste the generated section below and append the review-log row to [`docs/review-log.md`](review-log.md).

## Monthly books

_(No live months published yet — owner to publish the first period once live Cloudflare/Twilio invoices are reconciled.)_
