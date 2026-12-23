#!/usr/bin/env bash
# The subetha CLI, once installed (see above).
set -euo pipefail

subetha login "$SUBETHA_TOKEN"                  # saves the token (and --url) to your config
subetha pub @me/backups "Backup done" -t nightly -p high --tags backup
echo "from stdin" | subetha pub @me/backups
subetha cost @me/alarm "Smoke" -p 5 --mode all   # dry run: route plan + estimate
subetha poll @me/backups --since 1h
subetha sub @me/backups,@me/alarm --json         # stream (Ctrl-C to stop)
subetha tail @me/backups                         # everything retained, then live
subetha balance
subetha token create --scopes "publish:@me/*" --daily-cap 1 --name ci
subetha token list

# Offline: gossip with SubEtha peers on the local network (no relay, no charge)
subetha lan @me/doorbell --send "Door opened" --for 10
