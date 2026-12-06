#!/usr/bin/env bash
# Dead letters: deliveries from @me/orders that can't be made become messages on @me/dlq, which you
# can watch, route like any topic, and replay.
set -euo pipefail
SUBETHA_URL="${SUBETHA_URL:-https://subetha.us}"
AUTH=(-H "Authorization: Bearer $SUBETHA_TOKEN" -H "Content-Type: application/json")

# The dead-letter topic must exist and be yours. Keep its messages for a week.
curl -sS "${AUTH[@]}" -X PUT -d '{"policy":{"retention_s":604800}}' "$SUBETHA_URL/v1/topics/@me/dlq"
# Keep orders for a day too, so failed ones can still be redelivered.
curl -sS "${AUTH[@]}" -X PUT \
  -d '{"policy":{"retention_s":86400,"dead_letter":"@me/dlq","dead_letter_on":["failed"],"dead_letter_per_hour":60}}' \
  "$SUBETHA_URL/v1/topics/@me/orders"

# Page someone when webhook or Slack deliveries start failing (EMAIL_ENDPOINT is a verified endpoint id).
curl -sS "${AUTH[@]}" -d "{\"topic\":\"@me/dlq\",\"endpoint_id\":\"$EMAIL_ENDPOINT\",\"filter\":{\"tags_any\":[\"webhook\",\"slack\"]}}" \
  "$SUBETHA_URL/v1/subscriptions"

# Each dead letter's message is JSON: the topic, the original id, the reason and, for a failed
# delivery, the subscription and the last error. Replay the failed ones still waiting:
curl -sS -H "Authorization: Bearer $SUBETHA_TOKEN" "$SUBETHA_URL/@me/dlq/json?poll=1&tags=dead-letter,failed" |
  jq -c '.message | fromjson | {topic, id, subscription}' |
  while read -r body; do
    curl -sS "${AUTH[@]}" -d "$body" "$SUBETHA_URL/v1/redeliver"
  done
