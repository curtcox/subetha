#!/usr/bin/env bash
# SubEtha Chat over plain HTTP: a workspace, an invite, a channel, a thread, and history.
# Run as the workspace owner (your handle is the workspace); "me" below is your handle.
set -euo pipefail
SUBETHA_URL="${SUBETHA_URL:-https://subetha.us}"
H=(-H "Authorization: Bearer $SUBETHA_TOKEN" -H "Content-Type: application/json")

curl -sS "${H[@]}" -d '{"name":"Acme"}' "$SUBETHA_URL/v1/chat/workspaces"          # @me + #general
# An invite link for 10 people, each starting with $5 of credit (held from your balance now).
LINK=$(curl -sS "${H[@]}" -d '{"role":"member","max_uses":10,"credit_usd":5}' "$SUBETHA_URL/v1/chat/me/invites" | jq -r .url)
curl -sS "$LINK"                          # what the recipient sees: instructions, commands filled in
curl -sS -X POST "$LINK" -d handle=bob    # joining with no account: makes one and prints its token
curl -sS "${H[@]}" -d '{"name":"ops","private":true,"topic_line":"On call"}' "$SUBETHA_URL/v1/chat/me/channels"

# Post (SubEtha Markdown by default), then reply in its thread.
ROOT=$(curl -sS "${H[@]}" -d '{"message":"Disk 91% on db-1 cc @bob"}' "$SUBETHA_URL/v1/chat/me/channels/ops/messages" | jq -r .id)
curl -sS "${H[@]}" -d "{\"message\":\"Cleared old WAL files\",\"thread\":\"$ROOT\"}" "$SUBETHA_URL/v1/chat/me/channels/ops/messages"
curl -sS "${H[@]}" -X PUT "$SUBETHA_URL/v1/chat/me/channels/ops/messages/$ROOT/reactions/%3Aeyes%3A"

# Files: upload the bytes, then post with the returned file as an attachment.
FILE=$(curl -sS -H "Authorization: Bearer $SUBETHA_TOKEN" --data-binary @graph.png "$SUBETHA_URL/v1/chat/me/uploads?name=graph.png")
curl -sS "${H[@]}" -d "{\"message\":\"Disk usage this week\",\"attachments\":[$FILE]}" "$SUBETHA_URL/v1/chat/me/channels/ops/messages"
# Custom emoji (PNG, GIF or WebP up to 128×128 and 256 KB), then react with it.
curl -sS -H "Authorization: Bearer $SUBETHA_TOKEN" -X PUT --data-binary @shipit.png "$SUBETHA_URL/v1/chat/me/emoji/shipit"
curl -sS "${H[@]}" -X PUT "$SUBETHA_URL/v1/chat/me/channels/ops/messages/$ROOT/reactions/%3Ashipit%3A"

# Any ntfy-style publish to a channel topic is a post, attributed to you by the relay.
curl -sS -H "Authorization: Bearer $SUBETHA_TOKEN" -d "backup finished" "$SUBETHA_URL/@me/c_ops"

# History: the channel's main list, then one thread; page with ?before=ID / ?after=ID.
curl -sS "${H[@]}" "$SUBETHA_URL/v1/chat/me/channels/ops/messages?limit=20" | jq '.messages[] | {id, from: .from.handle, message, reply_count}'
curl -sS "${H[@]}" "$SUBETHA_URL/v1/chat/me/channels/ops/messages?thread=$ROOT"

# Live: the channel is a topic, so every subscribe transport works.
curl -sS -N -H "Authorization: Bearer $SUBETHA_TOKEN" "$SUBETHA_URL/@me/c_ops/json"

# Slash commands (spec/chat.md §3.5). A built-in one answers in "ephemeral", only for you.
curl -sS "${H[@]}" -d '{"text":"/remind in 20m check the WAL cleanup"}' "$SUBETHA_URL/v1/chat/me/channels/ops/commands"
# Register /deploy (registered commands need the user_commands mechanism) with a webhook handler:
# it gets Slack's slash-command form, signed in X-SubEtha-Signature, and answers within 3 seconds.
curl -sS "${H[@]}" -X PUT -d '{"mechanisms":{"user_commands":"allow","webhook_commands":"allow"}}' "$SUBETHA_URL/v1/chat/me/policy"
curl -sS "${H[@]}" -X PUT -d '{"description":"Deploy the app","handler":{"type":"webhook","url":"https://ci.example.com/slack/deploy"},"bot":"me"}' "$SUBETHA_URL/v1/chat/me/commands/deploy"
curl -sS "${H[@]}" -d '{"text":"/deploy prod"}' "$SUBETHA_URL/v1/chat/me/channels/ops/commands"
# Later answers: POST the invocation's response_url (no credential needed), like Slack's.

# An incoming webhook (spec/chat.md §9.2): POST it exactly what you'd send Slack.
HOOK=$(curl -sS "${H[@]}" -d '{"direction":"incoming","channel":"ops","name":"CI"}' "$SUBETHA_URL/v1/chat/me/webhooks" | jq -r .url)
curl -sS -H 'Content-Type: application/json' -d '{"text":"Build *passed* for <https://ci.example.com/42|build 42>"}' "$HOOK"   # ok
# A feed of #ops (§9.1): its URLs carry a read-only token, so a feed reader needs nothing else.
curl -sS "${H[@]}" -d '{"channel":"ops"}' "$SUBETHA_URL/v1/chat/me/feeds" | jq .urls

# Search the workspace (spec/chat.md §10.2) and export a channel's whole history, archive included (§10.3).
curl -sS "${H[@]}" -G --data-urlencode 'q=deploy* in:#ops from:me after:2026-01-01' "$SUBETHA_URL/v1/chat/me/search" | jq '.results[] | {channel, snippet, permalink}'
curl -sS "${H[@]}" "$SUBETHA_URL/v1/chat/me/channels/ops/export" > ops.ndjson   # one message per line, oldest first
