#!/usr/bin/env bash
# Set up an alert topic, endpoints, escalation, a sealed CI token, and trace inspection
# from a terminal using an enrolled devicebasedauth.org device (no console needed once DBA is linked).
# Needs the subetha CLI: https://subetha.us/docs/sdks.html#install-the-cli
set -euo pipefail

# 1. Enroll this machine at devicebasedauth.org for the alert namespace (owner approves at DBA):
#    Creating a token needs a gate, here you approving each one ("owner"), so it is a grant of its own.
#    dba enroll --aud subetha.us \
#      --grant '{"actions":["subetha:topics:setup","subetha:routing:read","subetha:routing:write","subetha:publish","subetha:subscribe"],"resources":["@me/alerts*"]}' \
#      --grant '{"actions":["subetha:tokens:write"],"resources":["@me/alerts*"],"require":{"gates":[{"any":["owner"],"timeout_s":600}]}}'

# 2. Configure the dead-letter topic and the alert topic's policy (offline via subetha:topics:setup):
subetha topics set @me/alerts_dlq --dba --retention-s 604800
subetha topics set @me/alerts --dba \
  --retention-s 86400 --daily-cap 2 \
  --min-priority '{"sms":4,"voice":5}' \
  --dead-letter @me/alerts_dlq --dead-letter-on failed,unacknowledged \
  --quiet-hours '{"start":"22:00","end":"07:00","tz":"America/Chicago"}'

# 3. Add a destination (asks DBA online; waits if your grant requires gate approval):
EP_ID=$(subetha endpoints add email oncall@example.com --dba --topics @me/alerts --name "On-call" | jq -r .id)
# After reading the 6-digit code sent to oncall@example.com, post it via CLI:
subetha endpoints verify "$EP_ID" "$VERIFICATION_CODE" --dba

# 4. Add an escalation subscription (after 60 s if unacked, priority ≥ 4):
subetha subscriptions add @me/alerts "$EP_ID" --dba --after-s 60 --min-priority 4

# 5. Mint a scoped, daily-capped CI publish token sealed to an ephemeral P-256 key.
#    Waits for owner gate approval at DBA; stdout holds ONLY the unsealed secret:
subetha token create --dba --sealed \
  --name "ci-alerts" --scopes "publish:@me/alerts" --daily-cap 0.5 --expires-hours 24 \
  | gh secret set SUBETHA_ALERT_TOKEN

# 6. Publish a test alert and inspect its (redacted) delivery trace:
MSG_ID=$(subetha pub @me/alerts "Disk 95% full" -p 5 --dba --json | jq -r .id)
subetha trace @me/alerts "$MSG_ID" --dba
