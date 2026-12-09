#!/usr/bin/env bash
# Balance, ledger, prices, and where to add money (tally).
set -euo pipefail
SUBETHA_URL="${SUBETHA_URL:-https://subetha.us}"
AUTH=(-H "Authorization: Bearer $SUBETHA_TOKEN")

curl -sS "${AUTH[@]}" "$SUBETHA_URL/v1/balance"
# {"available_usd_micros":4981234,"reserved_usd_micros":15000}

curl -sS "${AUTH[@]}" "$SUBETHA_URL/v1/ledger?limit=20"
curl -sS "$SUBETHA_URL/v1/prices" | jq '.skus.publish'

# Money is kept by tally: open this URL to add money and give subetha.us an allowance.
curl -sS "${AUTH[@]}" "$SUBETHA_URL/v1/account" | jq -r .topup_url

# A 402 looks like this:
#   {"error":"insufficient_balance","http":402,"message":"…","shortfall_usd_micros":1234}
