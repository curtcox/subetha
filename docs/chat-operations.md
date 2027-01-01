# Running SubEtha Chat

For whoever runs a SubEtha relay (subetha.us or your own; see [Self-hosting](self-hosting.md)).
SubEtha Chat is part of the relay Worker: there is nothing else to deploy, unless you want the web
app on [an address of its own](#an-address-of-its-own). This page covers what it needs, the knobs, what to watch and what to do when something goes wrong, and ends with the
launch checklist. The user guide is [SubEtha Chat](chat.md).

## What it uses

| | |
|---|---|
| Durable Objects | `TOPIC` (one per channel, DM, inbox and command topic: messages, threads, reactions, the archive index, the search outbox), `WORKSPACE` (one per workspace: members, rooms, policy, attention, commands, integrations, encrypted-room devices and sealed keys), `SEARCH` (one per workspace: the FTS5 index) |
| R2 (`FILES`) | uploads (`att/…`), thumbnails, and the history archive (`chat-archive/<topic>/<n>.ndjson`) |
| Images (`IMAGES`) | thumbnails; without it, images show full size |
| KV (`CACHE`) | link-preview cache |
| D1 (`DB`) | the operator policy and its audit (`chat_operator_policy`), plus everything accounts and billing already use |
| `/chat/` | the web app, built into `apps/site/public/chat` |

Everything chat does is metered through the same ledger as the rest of the relay; the SKUs are in
[Pricing](pricing.md).

## Configuration

Worker variables (`vars` in `wrangler.jsonc`, or the dashboard); unset means the default.

| Name | Default | What it does |
|---|---|---|
| `CHAT_OPERATOR_TOKEN` (secret) | — | Enables `PUT /v1/chat/operator/policy` (header `X-Operator-Token`). Without it the operator layer can't be changed. |
| `CHAT_ORIGIN` | — | Another origin that serves SubEtha Chat, such as `https://chat.example.com`: people can then sign in to chat there through this relay's console. Chat at the relay's own `/chat/` always works. |
| `CHAT_MOVED` | — | `1` makes `CHAT_ORIGIN` chat's address: links in notifications, search, feeds and webhooks point there, and the relay's `/chat/` and invite links lead browsers on to it. See [An address of its own](#an-address-of-its-own). |
| `CHAT_POLICY_TTL_S` | `10` | Seconds each isolate caches the operator policy: how long a kill switch takes to reach every isolate. |
| `CHAT_LINK_UNFURL` | off | `1` lets the operator layer allow link previews; otherwise `link_unfurl` is forbidden relay-wide. |
| `CHAT_RATE_PER_MIN`, `CHAT_RATE_BURST` | `60`, `20` | Chat events (posts, replies, edits, reactions, pins, deletes) a member may send per room per minute, and how many at once. |
| `CHAT_BOT_RATE_PER_MIN`, `CHAT_BOT_RATE_BURST` | `30`, `10` | The same for bots and agents. |
| `CHAT_MAX_MENTIONS` | `50` | People one message can mention. |
| `CHAT_BROAD_MENTIONS_PER_HOUR` | `10` | `@channel`, `@here` and `@everyone` per member per room per hour. |
| `CHAT_DMS_PER_DAY` | `100` | New DMs a member opens per day (opening an existing one is free). |
| `CHAT_INVITES_PER_DAY` | `50` | Invites a member makes per day. |
| `CHAT_OPEN_INVITES` | `200` | Unexpired, unexhausted invites a workspace holds at once. |

The sending and mention limits are token buckets kept in each room's Durable Object, so they hold
per room however many Worker isolates there are, and reset if the object is evicted — they bound
bursts, not totals. The invite and DM limits are counted from the workspace's own records. Past one, the relay answers `429 rate_limited` with `Retry-After`. These sit
inside the relay's per-credential request limit (`RL_AUTH`, 600 a minute) and the balance every
publish draws on, which remain the outer bounds.

## An address of its own

The relay serves the web app at `/chat/`. The same app can also be a site of its own, static files
only, on another origin. It uses the relay's public API and nothing else. A browser keeps what it
stores apart for each address, so the two don't share a sign-in, drafts, or keys for encrypted rooms.

1. Build it, naming the relay:
   `VITE_RELAY_URL=https://relay.example.com pnpm --filter @subetha/chat build`. The site is
   `apps/chat/dist`. With Cloudflare, put your domain and Worker name in `apps/chat/wrangler.jsonc`
   and deploy it with `wrangler deploy --env production`.
2. On another host, serve `index.html` for paths that have no file, and send the headers in
   `dist/_headers`. They let the page run only its own scripts and talk only to the relay.
3. Set `CHAT_ORIGIN` on the relay to the site's origin, or nobody can sign in there.
4. If the relay has R2 S3 credentials (`R2_ACCESS_KEY_ID`), large files can go straight to the bucket:
   allow the site's origin in the bucket's CORS rule, and the bucket's address in the page's policy
   (`apps/chat/site-files.ts`).

5. To move people there, have each of them first sign in at the new address and, while it is open, open their
   encrypted rooms at the old one, so that the new one gets the room keys. They then turn notifications
   off at the old and on at the new. Then set `CHAT_MOVED=1`. Invite links keep the relay's address and still
   answer agents and `curl`. Unsetting it brings the old address back with everything it had stored.

`node scripts/chat-site.mjs smoke https://chat.example.com --relay https://relay.example.com` checks
that the two work together.

## The operator policy (kill switches)

Every mechanism in `spec/chat-mechanisms.json` can be set relay-wide. `forbid` overrides every
workspace and channel at once (within `CHAT_POLICY_TTL_S`), on every path — the chat API, plain
publishes, MCP, webhooks, edges, scheduled posts:

```bash
curl -X PUT https://subetha.us/v1/chat/operator/policy \
  -H "X-Operator-Token: $CHAT_OPERATOR_TOKEN" -H "content-type: application/json" \
  -d '{"mechanisms": {"mention_channel": "forbid"}, "reason": "@channel spam wave"}'
```

States are `forbid`, `deny` or `allow`; `null` returns a mechanism to its default.
`GET /v1/chat/mechanisms` shows what the relay allows now; every change is audited in D1 with its
reason. Useful switches in an incident: `link_unfurl` (outbound fetches), `outgoing_webhooks`,
`webhook_commands` and `mcp_commands` (calls to third-party servers), `paid_escalation` (SMS,
voice, WhatsApp), `custom_emoji_upload` and `video_upload` (storage), `bots_post` and
`agents_post` (automation), `mention_channel` and `mention_here` (noise), `guests`.

## What to watch

- `GET /v1/status` and `/v1/health` as for the rest of the relay.
- Analytics Engine (`ANALYTICS`) by SKU: `chat_event`, `chat_search_query`, `chat_history_page`,
  `chat_archive_mb_day`, `attachment_upload`, `deliver_webhook`. A jump in one workspace's
  `chat_event` with many `429`s is a flood; in `deliver_webhook` with failures, a dead endpoint
  (hooks disable themselves after 20 failures in a row).
- Worker logs: `chat notify` and `chat inbox publish` (inbox notifications that failed),
  `chat outgoing webhooks`, `chat reminder`, `chat search flush` (index updates; the outbox keeps
  them and retries on the room's next alarm), `chat archive purge`.
- R2 size under `chat-archive/` and per-workspace SearchDO size (`stats()`); one object holds up
  to 10 GB, so a workspace near that needs its index split (CHAT_PLAN.md §10).

## When something goes wrong

| Symptom | Do |
|---|---|
| Spam or abuse in one workspace | Ask the owner or an admin to remove the member (`DELETE /v1/chat/{ws}/members/{handle}`); removal ends their access at once, open streams included. If the workspace itself is the problem, act on the owner's account as for any other abuse of the relay. |
| Spam across workspaces through one feature | `forbid` the mechanism in the operator policy (above), with a reason. Lower the matching `CHAT_*` limit and redeploy. |
| Outbound fetches abused (previews, webhooks, MCP commands) | `forbid` `link_unfurl`, `outgoing_webhooks`, `webhook_commands`, `mcp_commands`. All of them already refuse private and link-local addresses. |
| SMS or voice cost spike | `forbid` `paid_escalation`; members are charged for their own, so check whose balance drains. |
| Search wrong or missing for a workspace | The rooms' outboxes resend on their next alarm; a room that predates search backfills once. Export the workspace (`GET /v1/chat/{ws}/export`) to compare. |
| A member can't read an encrypted room | Expected until another member's client opens the room and seals the key to their device; ask a member to open it. The relay can't help: it never had the key. |
| Lost or leaked data request | Deleting a message purges its text, versions, reactions, pin and files, archive included; deleting a workspace removes everything it holds. Copies already delivered (email, SMS) can't be recalled. |

## Launch checklist

The relay-side work is done and tested in CI; these are the steps for a deployment.

**Automated in CI**
- [x] Protocol vectors in TypeScript, Rust and Python; OpenAPI and error catalogue checks.
- [x] Relay tests for every chat surface, including policy holding on every publish path,
      encrypted rooms, abuse limits and billing.
- [x] Scale: a 1,000,000-message channel loads and searches within the targets in `workers/api/test-scale/`.
- [x] Load: a busy channel (100 members, 50 watching) within the latency and throughput
      targets, with no lost or reordered deliveries and floods held to their burst.
- [x] Browser: the app end to end (chat, media, escalation, policy, commands over MQTT,
      integrations, search, encrypted rooms) and an axe-core WCAG 2.1 AA audit with keyboard
      navigation.

**Before opening it to people**
- [ ] `CHAT_OPERATOR_TOKEN` set as a GitHub Environment secret for staging and production (the
      deploy workflow pushes it to the Worker); a test `PUT` of the
      operator policy succeeds and shows in the audit.
- [ ] Decide `CHAT_LINK_UNFURL` (off by default) and review the `CHAT_*` limits for the audience.
- [x] `FILES`, `IMAGES`, `CACHE`, `WORKSPACE` and `SEARCH` bound in each environment (the
      Durable Object migrations deploy with the Worker).
- [x] Pricing reviewed: `pnpm pricing` leaves no diff, and the chat SKUs cover their cost
      (archive storage and R2 reads included).
- [x] The legal pages (`docs/legal/`) have a chat section: user content, uploads, reporting and
      takedown, encrypted rooms (what the operator can and can't see). *(Approved by the owner and
      published on 2026-12-31.)*
- [ ] Verify no existing account holds the reserved handle `search` (S5):
      `wrangler d1 execute DB --env production --remote --command "SELECT id, handle FROM accounts WHERE handle = 'search'"` returns 0 rows.
- [ ] A reporting address for abuse is published, and someone is on the hook to act on it.
- [ ] Staging smoke test: make a workspace, invite a second account, post with a file, reply,
      react, search, make an encrypted channel and read it from a second browser, run `/remind`,
      fire an incoming webhook, read a feed. Run `SUBETHA_URL=https://staging.subetha.us SUBETHA_TOKEN=se_… node scripts/chat-smoke.mjs` (pass `SUBETHA_SECOND_TOKEN` to include the invite and second-account checks, and verify E2EE decryption in a second browser).
- [ ] Web Push checked on a real device (it can't run under `wrangler dev`); SMS escalation
      checked against Twilio with a verified number.
- [ ] Backups: the nightly D1 backup covers the operator policy; R2 (`FILES`) has its own
      lifecycle and isn't in it — decide whether that's acceptable for the archive.
- [ ] Watch the signals above for the first week; keep the operator token where the on-call
      person can reach it.
