#!/usr/bin/env bash
#
# doorbell-cli.sh - the doorbell flow with the `subetha` CLI (sdk/js in this checkout, built).
#
#   samples/cli/doorbell-cli.sh <token> [@me/doorbell]
#
# Env: SUBETHA_URL to target a local relay (wrangler dev) instead of https://subetha.us;
#      SUBETHA_CLI to use another command (e.g. "subetha" when it is installed).

set -euo pipefail

token="${1:?usage: doorbell-cli.sh <token> [topic]}"
topic="${2:-@me/doorbell}"
if [[ -n "${SUBETHA_CLI:-}" ]]; then read -r -a cli <<< "$SUBETHA_CLI"
else cli=(node "$(dirname "${BASH_SOURCE[0]}")/../../sdk/js/bin/subetha.js"); fi
subetha() { "${cli[@]}" "$@"; }

echo "== login (saves the token for later commands)"
subetha login "$token" ${SUBETHA_URL:+--url "$SUBETHA_URL"}

echo "== subscribe in the background"
subetha sub "$topic" --since 1h &
sub=$!
trap 'kill $sub 2>/dev/null' EXIT
sleep 1

echo "== ring"
subetha pub "$topic" ding -t Doorbell --tags bell

echo "== route & cost (dry run)"
subetha cost "$topic" ding --mode all --max-cost 0.05

echo "== balance"
subetha balance

sleep 2
