#!/usr/bin/env bash
# Topic forwarding: @me/orders and @me/billing each keep their own subscribers, and every urgent
# message from either also lands on @me/all-alerts, unchanged (same id, signature and encryption).
set -euo pipefail
SUBETHA_URL="${SUBETHA_URL:-https://subetha.us}"
AUTH=(-H "Authorization: Bearer $SUBETHA_TOKEN" -H "Content-Type: application/json")

# The target must be an existing topic of yours; a topic endpoint needs no verification code.
curl -sS "${AUTH[@]}" -X PUT -d '{"policy":{}}' "$SUBETHA_URL/v1/topics/@me/all-alerts"
FORWARD=$(curl -sS "${AUTH[@]}" -d '{"kind":"topic","address":"@me/all-alerts","name":"all alerts"}' \
  "$SUBETHA_URL/v1/endpoints" | jq -r .id)

# Subscribe it like any endpoint: filters, min_priority and after_s all apply.
for topic in @me/orders @me/billing; do
  curl -sS "${AUTH[@]}" -d "{\"topic\":\"$topic\",\"endpoint_id\":\"$FORWARD\",\"min_priority\":4}" \
    "$SUBETHA_URL/v1/subscriptions"
done

# Or escalate: forward to the on-call topic only if nobody has acked within a minute.
ONCALL=$(curl -sS "${AUTH[@]}" -d '{"kind":"topic","address":"@me/oncall"}' "$SUBETHA_URL/v1/endpoints" | jq -r .id)
curl -sS "${AUTH[@]}" -d "{\"topic\":\"@me/orders\",\"endpoint_id\":\"$ONCALL\",\"after_s\":60}" \
  "$SUBETHA_URL/v1/subscriptions"
