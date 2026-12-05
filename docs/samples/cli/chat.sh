#!/usr/bin/env bash
# SubEtha Chat from the CLI (subetha chat help). ROOM is WORKSPACE/CHANNEL or WORKSPACE/dm:ID.
set -euo pipefail

npx subetha chat create --name "Acme"                 # your handle becomes workspace @me, with #general
LINK=$(npx subetha chat invite me --max-uses 5 --credit 5)   # an invite link; each joiner gets $5
#   npx subetha chat join "$LINK" --handle bob   (with no token, this makes bob's account too)
npx subetha chat invite me --role bot --kind agent    # an AI agent joins with this one
npx subetha chat invites me                            # open invites; `chat invite revoke me ID` refunds credit
npx subetha chat channel create me ops --private --description "On call"
npx subetha chat channel add me/ops bob

npx subetha chat post me/ops "Disk 91% on db-1 cc @bob"
npx subetha chat history me/ops                       # [12:03] @me: Disk 91% … 01JD…
npx subetha chat reply me/ops 01JD5Z8W3V6X0M3K9Q2T4R7B1C "Cleared old WAL files"
npx subetha chat thread me/ops 01JD5Z8W3V6X0M3K9Q2T4R7B1C
npx subetha chat react me/ops 01JD5Z8W3V6X0M3K9Q2T4R7B1C :eyes:
echo "multi-line\nnotes" | npx subetha chat post me/general
npx subetha chat dm me bob "got a minute?"
npx subetha chat post me/ops "Dashboard after the fix" --file before.png,after.png
npx subetha chat emoji add me shipit shipit.gif     # custom emoji (PNG, GIF or WebP, ≤ 128×128)
npx subetha chat react me/ops 01JD5Z8W3V6X0M3K9Q2T4R7B1C :shipit:
npx subetha chat tail me/ops                          # live (Ctrl-C to stop)

# Slash commands: built-ins answer only you; registered ones go to their bot (spec/chat.md §3.5).
npx subetha chat run me/ops /remind in 20m check the WAL cleanup
npx subetha chat policy set me user_commands=allow   # registered commands are off by default
npx subetha chat command set me deploy --description "Deploy the app" --bot deploybot \
  --args '{"type":"object","properties":{"env":{"type":"string","enum":["staging","prod"]}},"required":["env"]}'
npx subetha chat run me/ops /deploy prod             # → /deploy sent (01JD…); its handler answers in chat
npx subetha chat respond me deploy 01JD5Z8W3V6X0M3K9Q2T4R7B1C "Deployed :rocket:" --in-channel   # as the bot

# Feeds, webhooks and editors (spec/chat.md §9).
npx subetha chat feed me/ops                          # RSS, Atom and JSON Feed URLs (shown once)
npx subetha chat webhook add me/ops --incoming --name CI   # a URL that takes Slack's payloads
npx subetha chat webhook add me/ops --url https://ci.example.com/hook --trigger deploy --slack
npx subetha chat complete me "#o"                     # what an editor completes: #ops
npx subetha chat post me/ops -e                       # write the message in $EDITOR

# Search and export (spec/chat.md §10).
npx subetha chat search me 'deploy* in:#ops from:me has:link'   # newest first; --relevant ranks
npx subetha chat feed me --search 'in:#ops "rolling back"'      # a feed of new matches
npx subetha chat export me/ops > ops.ndjson                     # everything, archive included
