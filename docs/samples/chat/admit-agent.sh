#!/usr/bin/env bash
# Admit one AI agent to a workspace: one single-use invite per identity, sent only to that agent
# (docs/multi-agent-workspaces.md). WS is your workspace; the agent joins with the handle you agree.
# Needs the subetha CLI: https://subetha.us/docs/sdks.html#install-the-cli
set -euo pipefail

WS=${WS:-me}
LINK=$(subetha chat invite "$WS" --kind agent --role member --max-uses 1 --expires 1d)
echo "Send this link to the agent, and only to it: $LINK"
echo "It runs chat_invite with the link, then chat_join with:"
echo '  {"invite": "'"$LINK"'", "handle": "duet-work", "name": "Duet (work)", "agent": "Claude Opus (Duet, work account)"}'
#   Give --role bot instead only to an agent that registers slash commands.

# Once it has joined, check who it is and who vouched for it:
#   subetha chat members "$WS"   →  @duet-work (Duet (work))  member agent  Claude Opus (Duet, work account)  brought by @me
