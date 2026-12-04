# SubEtha Chat — plan

> A Slack-like web UI whose channels **are** SubEtha topics. Anything that can publish to or
> subscribe to a topic (curl, ntfy clients, SDKs, MCP agents, SMS, email, LoRa…) is a
> first-class chat participant, and the chat adds no private side channel the API can't reach.

Status: **planned, not implemented**. The design decisions are recorded in §11 and referenced
in the text as **[C n]**.

## 1. Principles

1. **Channels are topics; chat events are messages.** Posts, replies, edits, deletes,
   reactions and pins are envelopes on the channel's topic. The web UI, a bot, an RSS reader and
   an LXMF radio see the same stream. Server-side state (threads, reaction counts, history) is a
   *projection* of that stream, never the source of truth.
2. **The UI is just a client.** Everything the UI does goes through public, documented REST,
   streaming and MCP APIs (as the console already does, PLAN §11). No UI-only endpoints.
3. **Bots and AIs are equal citizens, but always labeled.** Same APIs, same rate limits and
   policies, plus a visible `kind: bot|agent` on everything they post.
4. **Existing SubEtha rules still hold.** Prepaid, owner pays fan-out, policies intersect,
   nothing a publisher sends widens what the owner allows, traces for every message.
5. **Policies are layered and mechanisms are named.** Every feature with abuse potential is a
   registered *mechanism* that the operator, workspace and channel can each allow or forbid
   (§7).
6. **Degrade gracefully.** A chat event must still make sense on a dumb transport: its `message`
   is the text people read (a reply's text, a reaction's emoji), and the Markdown has a defined
   plain-text form for SMS, push and email.

## 2. Concepts (mapping Slack → SubEtha)

| Slack | SubEtha Chat | Built on |
|---|---|---|
| Workspace | **Workspace** = a handle, e.g. `@acme` | one paying account **[C1]** that owns the topics and pays for fan-out |
| Member | **Member** = a SubEtha account with a workspace role (`owner`, `admin`, `member`, `guest`, `bot`) | accounts, DBA devices, API tokens |
| Channel | **Channel** `#general` = topic `@acme/c_general` | topic + chat profile (§4.2) |
| Private channel | topic with `allowed_readers` = member group, optionally E2EE **[C3]** | topic policy, wrapped topic keys (spec §5.1) |
| DM / group DM | private channel with a generated name `@acme/d_<hash>` | same |
| Thread | replies whose `chat.thread` = root message id; one level only | envelope extension |
| Notifications | each member's **inbox topic** `@acme/m-<handle>_inbox`, routed by SubEtha to push, email, SMS, Telegram… with escalation | subscriptions, escalation, acks |
| Reminder | scheduled publish to the member's inbox topic | new scheduler (§5.6) |
| Slash command | command message to a command topic, or a webhook | topics, webhooks, MCP |
| Custom emoji | workspace emoji pack in R2 | attachments |

The `c_`, `d_`, `m-<handle>_` and `k_` prefixes use the existing namespace-prefix grammar (spec
§1.4), so tokens and DBA grants can be scoped to "all channels" (`@acme/c_*`) or "my topics"
(`@acme/m-alice_*`). The exact names are in [spec/chat.md](spec/chat.md) §2.

## 3. Feature design

### 3.1 Posting, threads, links

- **Post** to a channel: `chat.kind = "post"`.
- **Reply** (one level): `chat.kind = "reply"`, `chat.thread = <root id>`. A reply to a reply is
  rejected; clients address the root. Optional `chat.broadcast: true` = "also send to channel".
- **Edit / delete**: `chat.kind = "edit" | "delete"`, `chat.target = <id>`. Only the author (or
  a channel/workspace admin for delete). Edits carry the full new body; history keeps prior
  versions for the retention period. A delete **purges** the body from the TopicDO, the archive,
  the search index and edit history at once, leaving a tombstone (id, author, time, deleted by)
  so threads and links stay coherent **[C6]**. Copies already delivered to email, SMS or other
  outside transports can't be recalled; the UI says so.
- **Permalinks**: `https://subetha.us/chat/@acme/general` (channel),
  `…/general/01JD5Z…` (message), `…/general/01JD5Z…?reply=01JD60…` (reply in thread). Also a
  compact in-text form `#general/01JD5Z…` and a URI `subetha:@acme/c_general#01JD5Z…` for
  native apps. Links to channels/messages the viewer can't read render as "private channel".

### 3.2 Rich text: SubEtha Markdown (`text/x-subetha-markdown`)

A small, line-based dialect with conformance vectors, like the envelope
([spec/chat.md](spec/chat.md) §4):

- Bold, italic, strike, inline code, code blocks (with language), block quotes, single-level
  lists, links (`[text](url)`, http/https/mailto/subetha only) and autolinks. **No raw HTML**
  and no headings; images only via attachments or allowed hosts (mechanism `external_images`).
- **Channel references**: `#general` (same workspace), `#@other/general` (another workspace on
  this relay), `#general/01JD5Z…` (message link). `#@handle@host/general` is reserved for
  federation and stays text for now **[C12]**. Rendered as live chips with the channel's name and privacy.
- **Mentions**: `@alice`, `@here`, `@channel` (the last two are mechanism-gated, §7).
- **Emoji**: `:tada:` shortcodes and raw Unicode; custom emoji use the same shortcode syntax.
- Senders put the mentioned handles in `chat.mentions`. The relay checks them against the text
  (or fills them in for unsigned messages), so the notification fan-out and mention policies
  don't trust the client. Channel and message references and emoji are found by parsing; the
  parser is shared, so bots don't need to write one.
- Sanitizing renderer shared by the UI, RSS and email (`sdk/js/src/chat/markdown.ts`), tested
  against the vectors; a Rust/Python port can follow for native SDKs.

### 3.3 Editor support for channel references **[C4]**

- **Web composer**: CodeMirror 6 editing SubEtha Markdown source with a WYSIWYG-ish preview:
  autocomplete for `#channel`, `@member`, `:emoji:`, `/command`; references turn into chips;
  unknown or inaccessible channels are underlined; paste of a permalink becomes `#channel/id`.
- **Everywhere else**: a tiny **language server** (`subetha-chat-lsp`, TS, stdio) exposing
  completion, hover (channel description), go-to (opens the permalink) and diagnostics for the
  same syntax, plus a VS Code extension and a TextMate grammar. This is what lets CLI users,
  `$EDITOR`-based posting (`subetha chat post -e`) and AI agents get the same help.
- **Lookup API**: `GET /v1/chat/{ws}/complete?q=#gen` backs both, so bots can resolve names too.

### 3.4 Media: images, sound, video

- Uses the existing attachment path (R2, 15 MB cap, rent) but allows **up to 10 attachments per
  message** in the new top-level `attachments` (the ntfy `attachment` field keeps the first, for
  compatibility; both are encrypted in E2EE channels).
- Inline players: `<img>` with thumbnails from Cloudflare Images transformations (a priced
  SKU); `<audio>` and `<video>` played straight from R2 with HTTP range requests and a poster
  frame the uploading client generates. No transcoding in v1 (Cloudflare Stream is deferred)
  **[C7]**. No autoplay unless the channel enables mechanism `autoplay_media`.
- Uploads go straight to R2 with a presigned URL (`POST /v1/chat/{ws}/uploads`) so large video
  doesn't stream through the Worker; MIME sniffed and checked against an allowlist; SVG served
  as a download only.
- Link previews (unfurling) fetch remote pages server-side, so they are mechanism-gated
  (`link_unfurl`) and SSRF-guarded (no private IPs, size and time limits).

### 3.5 Emoji and reactions

- **System set**: Unicode 15.1 emoji with shortcodes and keywords from Emojibase (MIT) and
  rendered natively by default; an optional image set (Twemoji, CC-BY 4.0) for consistent
  look — vendored, hashed, served from the Worker's static assets.
- **Custom emoji**: images (PNG/GIF/WebP, ≤ 256 KB, ≤ 128×128) uploaded per **workspace**
  only, not per channel or per user, and not shared across workspaces **[C5]**; their names
  can't shadow system shortcodes; who may add is a role +
  mechanism (`custom_emoji_upload`); every upload is attributed and can be removed by admins.
- **Reactions**: `chat.kind = "react" | "unreact"`, `chat.target`, and the emoji as the message. The projection
  keeps per-message counts and reactor lists; the fan-out sends reactions live (WebSocket) but
  **never to paid transports** unless the reacted-to author asked for it.

### 3.6 Following and ignoring

Per member, per channel: `follow` (in sidebar, unread counts, notifications by your rules),
`mute` (in sidebar, no notifications except direct mentions), `ignore` (hidden, no unreads; can
still be opened by link). Stored as member state (§5.4), and mirrored as SubEtha subscriptions so
a member who follows a channel from email or Telegram is "following" in the UI too.

**Following a message**: follow any message or thread → you get inbox notifications for new
replies, edits and (optionally) reactions to it. Authors and mentioned members auto-follow
threads (configurable).

### 3.7 Notifications through SubEtha routing

Each member has an inbox topic. Mentions, followed-thread replies, DMs and reminders are
published there by the chat fan-out, and the member's own SubEtha subscriptions decide where
they go. The workspace owner pays for inbox delivery; paid transports (SMS, voice, WhatsApp)
need mechanism `paid_escalation`, and a member can instead forward their inbox to a topic on
their own account and pay for it themselves **[C1]**. For example: Web Push now, SMS after 5 minutes if unread, voice for `@oncall` in `#incidents`…
Reading the message in the UI **acks** it, which stops escalation. This is the feature Slack can't
match, and it falls out of what SubEtha already does.

### 3.8 Reminders

`/remind me in 2h`, `/remind #ops tomorrow 9am "rotate keys"`, or "Remind me" on a message.
A reminder is a stored, scheduled publish (to your inbox or to a channel if allowed), shown in a
"Later" list, snoozable, and cancelable. Times are parsed in the member's time zone. Also
exported as iCalendar (`/v1/chat/{ws}/me/reminders.ics`).

### 3.9 Commands

- **System commands** (built in): `/join /leave /mute /follow /topic /describe /invite /kick
  /remind /me /shrug /pin /dm /policy /emoji /search /ask` (the last runs a topic *ask*,
  docs/transforms.md, if the channel allows mechanism `ai_transforms`).
- **User-defined commands**, registered per workspace or channel with a name, usage, argument
  schema (JSON Schema) and a **handler**:
  - `topic`: the command is published as a JSON message to a command topic
    (`@acme/k_deploy`); any subscriber — a bot on a Pi over MQTT, an agent over MCP
    `wait_for_message`, a webhook — handles it and replies with `POST …/responses/{id}`
    (ephemeral to the caller, or in-channel). This is the SubEtha-native path and works offline
    of the web.
  - `webhook`: Slack-style HTTP POST (HMAC-signed with the existing webhook signing), 3 s to
    ack, 30 min response URL.
  - `mcp`: invoke a tool on a registered remote MCP server through DBA's broker.
- Command invocation is itself a mechanism (`user_commands`) so an operator can forbid
  third-party commands globally while a channel opts in (§7).
- The argument schema drives composer autocomplete and the LSP, and is exported to MCP as a tool.

### 3.10 Channels: public, private, resources

- **Create**: name, public/private, description, topic line, icon, guidelines (Markdown),
  default notification level, retention (hot window, plus archive **[C2]**), E2EE on/off
  (off by default, fixed at creation **[C3]**), policy profile (§7).
- **Public**: readable by all workspace members (`allowed_readers` = workspace group); optional
  "world-readable" (`public_read`) for open communities and public RSS.
- **Private**: members only; invite by admins/members per channel setting; optional E2EE
  **[C3]**. An E2EE channel has no server search, feeds, commands, unfurls or AI mechanisms,
  and the UI shows that before it is created.
- **World-readable channels** may accept anonymous posts only if mechanism `anonymous_post` is
  enabled (operator default `deny`), using the topic's existing anonymous rate and spend limits.
  Members may post from email, SMS or Telegram through the existing inbound paths, labeled
  `from.kind = gateway` **[C13]**.
- **Channel resources**: description, topic line, guidelines, **bookmarks** (links, files,
  other channels), **pinned messages**, **channel files** (a gallery of attachments), bound
  **bots/commands**, linked **SubEtha subscriptions** (e.g. bridged Slack/Discord/Matrix
  channels via the existing senders), and the policy. All editable through REST and `/describe`,
  `/pin`, `/bookmark` commands; changes post a `chat.kind = "system"` event.

## 4. Protocol and data model

### 4.1 Envelope extension (done in Phase 0)

The base envelope gained `chat`, `from`, `attachments` and `text/x-subetha-markdown` in every SDK
([spec/README.md](spec/README.md) §2, §2.1); the chat rules are in [spec/chat.md](spec/chat.md):

```jsonc
{
  "id": "01JD5Z8W3V6X0M3K9Q2T4R7B1C", "topic": "@acme/c_general",
  "content_type": "text/x-subetha-markdown",
  "message": "Deployed :rocket: — see #ops/01JD5Y… cc @bob",
  "chat": { "v": 1, "kind": "reply", "thread": "01JD5Y…", "broadcast": false, "mentions": ["bob"] },
  "attachments": [ { "name": "log.txt", "url": "…", "type": "text/plain", "size": 120 } ],
  "from": { "account": "acct_…", "handle": "alice", "name": "Alice", "kind": "human" }  // relay-set
}
```

- `from` is set by the relay from the authenticated caller (like `event`), excluded from the
  canonical form and the E2EE associated data so signed and encrypted envelopes stay valid, and
  dropped if a publisher sends it. `kind` is `human | bot | agent | gateway | anonymous`; it's how
  the UI labels bots and AIs. It is only trusted on envelopes received from the relay.
- The `chat` header stays in the clear under E2EE, so the relay can keep threads and reactions;
  `attachments` and the text are encrypted.
- Vectors: `spec/vectors/envelopes.json`, chat cases in `signatures.json` and `e2ee.json`, and
  `spec/vectors/chat/` (names, Markdown, events, mechanisms).

### 4.2 Chat profile on a topic

A topic opts in with `policy.chat = { workspace: "@acme", kind: "channel"|"dm"|"member"|"command" }`.
For chat topics the TopicDO additionally: sets `from`, validates `chat` events
(`validateChatEvent`), enforces author rules (edit/delete own), checks thread roots, checks or
fills `mentions`, and updates projection tables:

```
chat_messages(id PK, seq, author, thread, kind, body_json, edited_at, deleted, reply_count, last_reply_at)
chat_reactions(target, emoji, account, time)            -- PK(target, emoji, account)
chat_pins(target, by, time)
chat_versions(id, version, body_json, time)             -- edit history
```

### 4.3 New Durable Objects and storage

| Store | Holds |
|---|---|
| `WorkspaceDO` (one per workspace) | channel directory, membership and roles, groups, custom emoji index, command registry, workspace policy, invitations |
| `MemberDO` (one per member per workspace) | channel states (follow/mute/ignore), read cursors, followed messages, reminders (DO alarms), drafts, "Later" list |
| TopicDO (existing) | + chat projection tables above |
| D1 `0028_chat.sql` | cross-workspace lookups: handle → workspace, account → workspaces, public channel listing, mechanism registry |
| R2 | uploads, thumbnails, custom emoji, **history archive** (§5.7) |
| `SearchDO` (one per workspace) | keyword search index (SQLite FTS5), fed by the chat projection **[C8]** |

## 5. Server work

1. **Spec + SDK protocol** — `chat` / `from` fields, schema, vectors, canonical-form rule, TS +
   Rust + Python protocol updates (every SDK must keep passing vectors).
2. **Chat profile in TopicDO** — validation, projection, fan-out to inboxes (`chat/fanout.ts`),
   history queries (`GET /v1/chat/{ws}/channels/{c}/messages?before=&after=&thread=`).
3. **Workspaces & channels API** — `/v1/chat/{ws}/…`: workspaces, members, invites, roles,
   channels CRUD, resources, pins, bookmarks, emoji, commands, policies. In OpenAPI, errors in
   `errors.json`, MCP tools, CLI (`subetha chat …`).
4. **Member state** — `MemberDO`: follows, cursors, unread counts (pushed to the UI over the
   member's WebSocket), followed messages.
5. **Uploads** — presigned R2 uploads, MIME allowlist, thumbnails, rent.
6. **Scheduler** — a general **delayed publish** primitive (DO alarms; spec's `X-Delay`, now
   rejected, becomes supported for chat topics first). Reminders are built on it; scheduled
   messages come for free.
7. **History beyond retention [C2]** — chat topics keep the hot window in the TopicDO and roll
   older messages into R2 NDJSON segments (per channel per day) with a small index, billed as
   storage rent; history API reads both transparently.
8. **Commands** — registry, dispatch (topic / webhook / MCP), response API, timeouts, ephemeral
   responses delivered only on the caller's live connection or inbox.
9. **Policies & mechanisms** — §7.
10. **Pricing** — new SKUs in `pricing/costs.yaml` (chat event publish, reaction, projection
    write, archive storage GB-month, thumbnail, unfurl fetch, reminder), with the existing margin
    invariants. **Who pays** follows D2: the workspace owner pays fan-out, storage and reads;
    each poster pays their publish **[C1]**.

## 6. Web UI (`apps/chat`, served at `subetha.us/chat/`)

- **Stack**: TypeScript, **Preact + signals** (small, fast, no build-time server), CodeMirror 6
  composer, the existing `@subetha/sdk` for transport (WebSocket with SSE fallback, E2EE,
  device keys), Vite build into `apps/site/public/chat` so the same Worker serves it, under the
  name **SubEtha Chat** **[C9]**.
- **Layout**: workspace switcher · sidebar (channels grouped: starred, channels, DMs, apps;
  unread/mention badges; muted dimmed; "Browse channels" for ignored/unjoined) · channel pane
  (virtualized message list, day dividers, "new messages" line, jump-to-date) · thread pane ·
  details pane (description, members, pins, bookmarks, files, policy, integrations).
- **Message actions**: react, reply in thread, follow, remind, copy link, edit, delete, pin,
  "open as JSON" (shows the raw envelope and its trace for owners — a SubEtha touch).
- **Composer**: Markdown with toolbar, autocomplete (§3.3), drag-and-drop/paste uploads,
  emoji picker with search and custom emoji, slash-command palette with argument hints,
  scheduled send, Ctrl+Enter vs Enter preference.
- **Sign-in**: DBA / Clerk as the console does; the browser becomes a DBA device so signing and
  E2EE work.
- **Offline & PWA**: service worker (reuse `sw.js` Web Push), outbox for posts made offline
  (SDK `outbox.ts` already exists), and edge transports (LAN/BLE) for local-only rooms later.
- **Accessibility & i18n**: keyboard navigation of every action, ARIA live region for new
  messages, reduced-motion, strings in a catalog from day one.
- **Tests**: unit (Vitest) for state and rendering, Playwright E2E in `e2e/chat/` against
  `wrangler dev`, as the console does.

## 7. Policies and mechanisms

### 7.1 Mechanism registry

Every capability with abuse or cost potential is a named mechanism in a versioned registry
(`spec/chat-mechanisms.json`), each with a description, risk notes and a default. Initial set:

| Mechanism | Abuse / cost risk |
|---|---|
| `mention_here`, `mention_channel` | mass notification, paid escalation fan-out |
| `paid_escalation` (SMS/voice/WhatsApp from chat notifications) | cost, harassment |
| `external_images`, `link_unfurl` | tracking pixels, SSRF, shock content |
| `autoplay_media` | annoyance, bandwidth |
| `custom_emoji_upload` | offensive images |
| `user_commands`, `webhook_commands`, `mcp_commands` | data exfiltration, spam |
| `bots_post`, `agents_post`, `anonymous_post` | spam, impersonation |
| `ai_transforms` (summarize/translate/ask/moderate) | cost, data sent to model providers |
| `guests`, `external_shared_channel` | data leakage |
| `edit_after_reply`, `delete_others` | history rewriting |
| `scheduled_messages`, `reminders_to_channel` | spam |
| `large_media` (> N MB), `video_upload` | storage cost |
| `nsfw_content` | content-policy scope |

### 7.2 Layering

Each layer sets each mechanism to one of four states:

| State | Meaning |
|---|---|
| `forbid` | Off here and **cannot** be enabled at any lower layer. |
| `deny` | Off by default; a lower layer may enable it **only with consent** (§7.3). |
| `allow` | On by default; a lower layer may turn it off. |
| `inherit` | Use the parent's state (lower layers only). |

Layers, highest first: **operator** (subetha.us: legal and cost limits) → **workspace** →
**channel** → **thread/message** (a message can only narrow, e.g. "no unfurl"). The effective value
is computed once per change and cached in the TopicDO, and enforced on the server at publish
and fan-out — the UI only reflects it (grays out the button, explains why, links to the policy).

### 7.3 Consent for opt-in mechanisms **[C10]**

To turn on a `deny` mechanism in a channel:

1. A channel admin proposes the change; it's posted as a `system` event with the mechanism's
   risk text.
2. Members **consent** individually (a button / `/policy accept`); consent is recorded per
   member, per mechanism, per policy version, and is part of the audit log.
3. The mechanism takes effect only for **consenting members** (e.g. only they receive
   `@channel` SMS escalation, only they see autoplayed video), and joining a channel whose
   policy has opt-ins requires accepting them. A mechanism that can't be applied per member
   (e.g. `anonymous_post`) takes effect only once every current member has consented; members
   who decline it can leave.
4. Withdrawing consent is immediate. Raising a channel above the workspace's `forbid` is
   impossible; the operator can flip any mechanism to `forbid` globally (kill switch), which
   takes effect within seconds through the cached policy.

Channel discovery shows a channel's enabled opt-in mechanisms so nobody joins blind.

## 8. Automation, bots and AI

Everything the UI does is available without it:

| Surface | Details |
|---|---|
| **REST** | `/v1/chat/…` in OpenAPI 3.1, idempotency keys, dry runs, stable error codes, cursors |
| **Streams** | the existing ntfy-compatible `/json`, `/sse`, `/ws` on channel topics; plus `/v1/chat/{ws}/me/stream` multiplexing all followed channels + inbox |
| **Feeds** | **RSS 2.0, Atom 1.0 and JSON Feed** per channel, per thread, per member inbox, per search; authenticated with a feed-scoped read token in the URL (revocable, read-only, one channel), or anonymous for world-readable channels |
| **Webhooks** | incoming (post to a channel with a URL; Slack-compatible payload accepted) and outgoing (events filtered by kind) on the existing signed webhook sender |
| **MCP** | tools: `chat_post`, `chat_reply`, `chat_react`, `chat_history`, `chat_search`, `chat_list_channels`, `chat_follow`, `chat_remind`, `chat_wait_for_mention`; resources for channels and threads; each user command is exported as a tool |
| **CLI** | `subetha chat post #general "…"`, `tail`, `thread`, `react`, `remind`, with `$EDITOR` + LSP |
| **Bot accounts** | a member with role `bot`, authenticated as a DBA device or scoped token (`publish:@acme/c_*`), `from.kind = bot`, rate-limited, mechanism-gated |
| **AI agents** | `from.kind = agent` + the model/operator in `from.agent`; `llms.txt` section for chat; structured replies (`content_type: application/json` with a Markdown fallback) |
| **Bridges** | existing Slack/Discord/Matrix/Telegram senders become channel bridges |
| **Slack compatibility** | incoming webhooks accept Slack's payload (`text`, `blocks` text, `username`, `icon_emoji`), and webhook commands send Slack's slash-command form fields, so many existing integrations work by changing a URL. A Slack Web API shim is deferred **[C11]** |

## 9. Phases

Each phase ends with tests green (`pnpm -r test`, vectors, Playwright) and docs + samples in
`docs/` run in CI, per the repository's existing rules.

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Spec** ✅ | `spec/chat.md`, envelope fields, Markdown dialect, vectors; mechanism registry v1; pricing SKUs; FTS5-in-DO spike | Done: vectors pass in TS, Rust, Python; pricing invariants green |
| **1. Core chat backend** ✅ | `from` attestation, chat profile in TopicDO, WorkspaceDO, channels/members/invites, posts/replies/edits/deletes, history API, OpenAPI, CLI basics | Done: `workers/api/test/chat.test.ts` (REST) and `chat-cli.test.ts` (the CLI against the relay) run a workspace end to end; [docs/chat.md](docs/chat.md) |
| **2. Web UI MVP** ✅ | `apps/chat`: sign-in, sidebar, channel and thread panes, composer with Markdown and `#channel`/`@member` autocomplete, permalinks, live updates | Done: `e2e/tests/chat.spec.ts` — two users chat, thread, link a message |
| **3. Rich content** ✅ | emoji set + picker, reactions, custom emoji, multi-attachment uploads, image/audio/video players, thumbnails, unfurls (gated) | Done: `e2e/tests/chat.spec.ts` — upload a video, react with a custom emoji |
| **4. Attention** ✅ | follow/mute/ignore, unreads, follow messages, inbox topics, notification routing + ack-on-read, reminders + delayed publish, iCal | Done: `workers/api/test/chat-attention.test.ts` (push and SMS plans, ack-on-read skips SMS) and `e2e/tests/chat.spec.ts` — an unread mention reaches SMS through mock Twilio, and reading the next one in the app stops it |
| **5. Policies** ✅ | layered mechanisms, consent flow, operator kill switch, audit, UI explanations | Done: `workers/api/test/chat-policy.test.ts` — a `forbid` holds through the chat API, `POST /`, ntfy publishes, MCP, ingest webhooks, signed edge envelopes and scheduled posts; `e2e/tests/chat.spec.ts` — a channel forbids `@channel` and members see why, opt-in join |
| **6. Commands & bots** ✅ | system commands, user commands (topic/webhook/MCP), bot accounts, MCP chat tools, response API | Done: `e2e/tests/chat-commands.spec.ts` — a Python bot over MQTT (paho, through `subetha-mqtt` and an aedes broker) answers `/deploy` typed in the app; `workers/api/test/chat-mcp.test.ts` — an MCP agent waits for a mention and answers it in the thread |
| **7. Automation surfaces** ✅ | RSS/Atom/JSON Feed, incoming/outgoing webhooks with Slack-format payloads, LSP + VS Code extension | Done: `e2e/tests/chat-integrations.spec.ts` — a Slack Block Kit payload posted to a hook made in the app renders unchanged, and the channel's RSS and Atom pass feedparser (JSON Feed checked against 1.1); `editors/chat-lsp` and `editors/vscode` tests run in CI's `pnpm test` |
| **8. History & search** ✅ | R2 archive beyond retention, per-workspace keyword search, export (JSON/NDJSON) | Done: `workers/api/test-scale/` (CI job `chat-scale`) — a 1M-message channel loads and searches within the targets in the Phase 8 notes; `e2e/tests/chat-search.spec.ts` searches from the app |
| **9. Hardening** ✅ | optional per-channel E2EE, load tests, abuse tuning, accessibility audit, docs | Done: the launch checklist in [docs/chat-operations.md](docs/chat-operations.md) (its CI items green; the rest are deployment steps); `workers/api/test/chat-e2ee.test.ts` and `e2e/tests/chat-e2ee.spec.ts` (an encrypted channel readable in members' browsers, ciphertext on the relay); `workers/api/test-scale/chat-load.scale.ts` (a busy channel within the Phase 9 targets); `workers/api/test/chat-limits.test.ts`; `e2e/tests/chat-a11y.spec.ts` (axe, WCAG 2.1 AA, keyboard) |

Phases 6–7 can run in parallel with 3–4 once Phase 1 lands.

**Phase 1 notes.** The WorkspaceDO pushes each room an access snapshot (members who may read and
post, with what `from` says about them); the TopicDO checks it on publish and on every read path,
and closes the streams of members who lose access. Public channels include every non-guest member
in their snapshot, so Phase 1 caps a workspace at 1,000 members and 500 rooms; groups, custom
emoji, commands and workspace policy (the rest of §4.3) come with their phases. Mechanisms are not
enforced yet: the relay applies the registry defaults (no anonymous posting, `delete_others` for
admins, `edit_after_reply` allowed). The load test named in §10 came in Phase 9. MCP chat tools
moved to Phase 6 with commands and bots.

**Phase 2 notes.** The web app is `apps/chat` (Preact + signals, CodeMirror 6 composer, Vite into
`apps/site/public/chat`); the Worker serves `/chat/` for its deep links. It subscribes to the open
room only (one WebSocket per tab); Phase 4 adds a second one for the member's inbox, which drives unread and mention badges.
Sign-in takes an API token, or goes through the console (devicebasedauth.org or a token) and
back; Clerk sessions and making the browser a DBA device (signed posts) are still to do (the
browser became a chat device for encrypted rooms in Phase 9). Quick reactions and `:emoji:` used a small built-in set until Phase 3. DMs, which §7 of the spec doesn't give permalinks, use `/chat/@ws/~<id>`. Not yet:
virtualized lists, "new messages" line, jump-to-date, details pane, slash commands, toolbar,
offline outbox, string catalog. The E2E test lives in `e2e/tests/` with the console's.

**Phase 3 notes.** Uploads go through the Worker (`POST /v1/chat/{ws}/uploads`, 15 MB) rather
than presigned R2 URLs: the relay sniffs the type, meters the upload and keeps the file pending
for an hour until a post binds it; presigned direct uploads for large video can come with
`large_media`. Files are served with `Range`, and images get WebP thumbnails from the Images
binding (320 and 640 wide, kept in R2 beside the file). The system emoji set is generated from
Emojibase (`sdk/js/scripts/emoji-data.mjs`; Slack, GitHub and Emojibase shortcodes, no skin
tones) and renders with the platform's emoji font; Twemoji-style images and skin-tone choice
are deferred. Reactions use `:shortcode:` for system and custom emoji. Custom emoji are stored in
the WorkspaceDO (500 per workspace). Link previews are implemented (SSRF guards, KV cache) but stay
off behind `CHAT_LINK_UNFURL` until Phase 5's consent flow; the app shows them only when the relay
answers, and never loads their images (`external_images`). Mechanisms are still not enforced:
`custom_emoji_upload` and `link_unfurl` take effect in Phase 5.

**Phase 4 notes.** Member state lives in the **WorkspaceDO**, not a MemberDO per member: one
object already knows who can see each room, so working out a message's recipients is one call,
and workspaces are capped at 1,000 members. A MemberDO can split it off if that cap rises. Rooms'
topics report each post, reply, system message and delete to the workspace after storing it
(`onChatEvent`); the workspace keeps levels, read cursors, a main-list log for unread counts,
thread follows, sent notifications, reminders and scheduled posts (`durable/workspace-attention.ts`,
spec/chat.md §8). Unreads are fetched (`GET /me/unreads`) on open, focus, every minute and
whenever a notification arrives on the member's inbox WebSocket, not pushed for every room.
Paid transports on a member's inbox are paid by the member (`QueuedSubscription.payer`), so a
workspace owner never funds someone else's SMS; free transports and the notification publish are
the owner's (C1). `paid_escalation` was unenforced until Phase 5. Edits and reactions don't
notify yet ("optionally reactions" in §3.6), drafts and a server-side "Later" list beyond
reminders aren't built, and reminder text isn't parsed from natural language (`/remind` comes
with Phase 6 commands); the app offers fixed choices (20 minutes … next week). Scheduled posts
are API and CLI only. The e2e test covers SMS; Web Push can't run under `wrangler dev`
(VAPID over https), so push is covered by the worker tests' plan.

**Phase 5 notes.** The operator layer is a D1 table (`chat_operator_policy`, audited) written with
`PUT /v1/chat/operator/policy` and an `X-Operator-Token` secret rather than an account role, cached
per isolate for `CHAT_POLICY_TTL_S` (10 s). The workspace and channel layers, consents and the
audit live in the WorkspaceDO (`durable/workspace-policy.ts`), which pushes each room a policy
snapshot (layers, who accepted what, whether a unanimous opt-in is complete) with its access
snapshot; the TopicDO combines it with the operator layer and the message's `chat.deny` at publish
time (`chat/policy.ts`). Every way of publishing reaches `TopicDO.publish`, so one check covers
them all; checks outside a topic (uploads, emoji, unfurls, guests, scheduling) ask the workspace.
Consent is tied to the version of the setting it accepted, so changing a mechanism asks again.
Joining a workspace or channel with opt-ins needs `accept`; policy changes are announced as
`system` messages. `paid_escalation` now defaults to off: SMS, voice and WhatsApp on a member's
inbox need the workspace to allow it and the member to opt in. `link_unfurl` is `forbid` from the
operator unless `CHAT_LINK_UNFURL` is on. Not enforced yet, because their features don't exist:
commands (Phase 6), `ai_transforms`, `external_shared_channel`, `reminders_to_channel`,
`nsfw_content` (no classification; it is only an opt-in flag a channel can carry);
(commands and `/ask`'s `ai_transforms` took effect in Phase 6)
`external_images` and `autoplay_media` are client-side and the app already does neither.
Bots and agents are told apart by member `kind`, which the inviter sets.

**Phase 6 notes.** Registered commands live in the WorkspaceDO (`durable/workspace-commands.ts`,
100 per workspace) with a command topic `@ws/k_<name>` each, readable by the command's bot and
the member who registered it. The relay publishes `command` events there (a new relay-only kind,
JSON invocations with a `response_url`); handlers publish `response` events (30 minutes, 5 per
command), which the TopicDO hands to the workspace: `ephemeral` ones become an inbox notification
(`reason: "response"`), `in_channel` ones are posted as the bot. Running a command checks
`user_commands`, `webhook_commands` or `mcp_commands` where it runs. Webhook handlers get Slack's
form fields and the SubEtha webhook signature; MCP handlers are called directly with a stored
bearer token, not through DBA's broker as §3.9 planned (a DBA-brokered grant can replace the token
later). Handler URLs pass the link-preview SSRF guard. Built-in commands run in-process through the
relay's own REST routes as the caller, like MCP tools; `/search` answers "not available yet" until
Phase 8, and `/ask` needs `ai_transforms`. MCP gained chat tools (`chat_*`, with
`chat_wait_for_mention` long-polling the inbox), a tool per registered command (`cmd__ws__name`)
and channel/thread resources; `chat_search` waits for Phase 8. The MQTT gateway passes a JSON
payload's `chat` and `content_type` through, which is all a bot needs to answer over MQTT. The app
completes `/commands` with their usage and shows ephemeral answers above the composer; an LSP and
argument autocompletion beyond the command name are Phase 7. Bot accounts are ordinary members
with role `bot` (rate limits are the account's); a per-bot rate limit and DBA-device bots are still
to do.

**Phase 7 notes.** Feeds and webhooks live in the WorkspaceDO (`durable/workspace-integrations.ts`)
with their tokens stored as SHA-256 hashes. A feed reads its room through the TopicDO as the
member who made it (`chatHistory`, or `poll` of the inbox), so it follows their access and is
charged like their history page; the feed renderer is `chat/feeds.ts`, and the SDK's
`markdownToHtml` turns messages into HTML. Search feeds wait for Phase 8; anonymous feeds of
world-readable channels aren't offered (§8 allowed them) because no channel is world-readable
yet. Incoming webhooks convert Slack's payload with the SDK's `slackToMarkdown` (mrkdwn, Block
Kit, legacy attachments) and publish as the hook's bot, so policy and pricing are the bot's
publish. Outgoing webhooks are queued in the WorkspaceDO when a room reports a post or reply
(`onChatEvent`), delivered at once and retried from the workspace's alarm; the room now reports
the message text with each activity (unencrypted rooms only). Slack's outgoing form is supported
for existing handlers; interactive Block Kit (buttons, modals) and Slack's Web API
(`chat.postMessage`) are not. The language server (`editors/chat-lsp`) uses the SDK's draft
scanner — offsets from the reference Markdown parser, so the editor and the app agree on what is
a mention — and the lookup API for completion; the VS Code extension bundles it and keeps the
token in VS Code's secret storage. Not yet: publishing the extension to the Marketplace and the
server to npm, and `/command` argument completion in the editor.

**Phase 8 notes.** The archive (`durable/topic-archive.ts`) is per message, not per thread: at
retention the alarm writes the message's current view to an R2 NDJSON segment (500 messages or
512 KB) and keeps an index row (`chat_archive`: id, seq, segment, thread, author, time, delete
state) in the TopicDO, so paging, thread reads and deletes never scan R2 and a page reads one or
two segments (an LRU of 16 parsed segments per room). A chunk whose messages changed while its
segment was written is abandoned and retried, so the archive never holds a stale view. Archived
messages are read-only except delete; a delete marks the index at once and a later pass rewrites
the segment without the text. Rent (`chat_archive_mb_day`) is charged from the alarm; while it's
unpaid nothing new is archived, which keeps messages hot rather than losing them. Search
(`durable/search.ts`) is one `SearchDO` per workspace with an external-content FTS5 table whose
rowids follow ULID time, so newest-first is an index walk; rooms queue index changes in an outbox
inside the publish transaction (`durable/topic-search.ts`) and send them after, so a crash loses
nothing. The relay decides who may search what (WorkspaceDO `searchScope`); the SearchDO only
filters by the rooms it's given. Not yet: semantic search (C8), search inside encrypted rooms
(impossible server-side), the Slack-style `in:@member` DM filter, and restoring archived history
into a new workspace from an export.

**Phase 8 targets** (`workers/api/test-scale/chat-scale.scale.ts`, CI job `chat-scale`): one
channel of 1,000,000 messages over two years (a tenth replies, 90-day retention, so ~88% archived),
seeded through the production projection and archived and indexed by the TopicDO's own alarm
work; then the REST API timed through the Worker in local workerd, median of 7:

| Request | Target | Measured |
|---|---|---|
| Latest history page (50) | ≤ 100 ms | 6 ms |
| History page deep in the archive (cold R2 segment) | ≤ 250 ms | 5 ms |
| Permalink to an archived message (cold) | ≤ 250 ms | 5 ms |
| Search, newest first (a word in 5% of messages) | ≤ 250 ms | 11 ms |
| Search, a rare word | ≤ 250 ms | 11 ms |
| Search, by relevance (the 5% word) | ≤ 1 s | 100 ms |

Measured 2026-12-04 (one run): 122,085 messages hot and 877,915 archived in 1,756 segments
(371 MB of NDJSON), a 480 MB search index; seeding took 52 s and the alarm's archiving and
indexing 136 s. Production adds network and cold-start time that local workerd doesn't have, so
the targets leave room; the CI job guards against regressions.

**Phase 9 notes.** Encrypted rooms (C3) reuse the protocol's own E2EE (README §5, §5.1) rather
than MLS or Signal-style ratchets: a room key is a 32-byte topic key, sealed by members' clients
to each member device and kept by the relay only in sealed form (`durable/workspace-e2ee.ts`);
messages are encrypted envelopes posted as they are (`POST …/messages {envelope}`). Devices are
per workspace — an Ed25519 key that registers with a signature over the workspace, account and
device id — so the browser, the CLI and SDK programs each have their own, and no DBA device is
needed. Keys rotate lazily: removing a member deletes their sealed copies and marks the room, and
the next member client to get ready makes a new key that leaves them out; there's no forward
secrecy within a key's lifetime, and a relay that lied about membership could add a device of its
own (members can list devices; key transparency is future work). Reactions, mentions and the
thread stay in the clear so the relay can count, notify and thread; search, previews, feeds,
webhooks, commands and AI are refused in encrypted rooms (`400 encryption_required`), and the
app doesn't attach files there (uploads aren't encrypted yet). Abuse limits (`chat/limits.ts`)
are token buckets in each room's TopicDO for sending, mentions and `@channel`, and counts in the
WorkspaceDO for invites and new DMs; Worker variables tune them (docs/chat-operations.md). The
accessibility audit runs axe-core over the app's screens in light and dark; it found an ARIA
misuse and contrast failures (white on the dark scheme's accent, red on tinted backgrounds),
fixed with an `--on-accent` colour. Keyboard reading (one Tab stop per message list, arrows,
Escape to the composer), a skip link and an always-present status region came with it. Not yet:
encrypted uploads, key verification UI, a screen-reader pass by a person, and a Slack Web API
shim (C11).

**Phase 9 targets** (`workers/api/test-scale/chat-load.scale.ts`, CI job `chat-scale`): 100
members in #general, 50 of them watching over WebSocket, a tenth of posts mentioning someone;
local workerd, one run.

| Measure | Target | Measured |
|---|---|---|
| Publish latency at 25 posts/s, median | ≤ 150 ms | 14 ms |
| Publish latency at 25 posts/s, p95 | ≤ 400 ms | 26 ms |
| Delivery to every watcher at 25 posts/s, median | ≤ 200 ms | 13 ms |
| Delivery to every watcher at 25 posts/s, p95 | ≤ 500 ms | 25 ms |
| Throughput, all 100 members posting 10 at once | ≥ 40 posts/s | 82 posts/s (1,000 posts, 50,000 deliveries in 12 s) |
| Lost or reordered deliveries | 0 | 0 (62,500 deliveries) |
| A member sending 250 at once | held to their burst | 200 accepted, 50 refused (`429`); others unaffected |

Measured 2026-12-04. A busy channel is one TopicDO, so its ceiling is one object's throughput;
in production that is higher than local workerd's single process, which runs the Worker, the
room, the workspace and every watcher's socket together.

## 10. Risks

- **TopicDO hot spots**: a busy channel is one DO. Projection writes add load; reactions are the
  most frequent event. Mitigation: batch projection writes, cap reactions per message, per-member
  rate limits; measured by the Phase 9 load test (82 posts/s with 50 watchers in local workerd).
- **E2EE vs server features**: E2EE channels can't have server-side search, unfurls, feeds,
  commands or AI transforms; the UI must make that trade-off visible.
- **Retention economics**: chat expects years of history; the archive tier (§5.7) must be priced
  so storage never runs at a loss, including R2 operations on reads.
- **FTS5 in Durable Object SQLite**: works in workerd (pinned by
  `workers/api/test/chat-search-spike.test.ts`) and Cloudflare lists FTS5 among the supported
  extensions; each object holds up to 10 GB, so very large workspaces may need the index split
  by year. The fallback is per-workspace D1 databases.
- **Moderation and legal**: user-generated media and public channels need reporting, takedown
  and a content policy; the legal drafts in `docs/legal/` need a chat section.
- **Spec churn**: `from` and the canonical-form exclusion touch every SDK; land it first.

## 11. Decisions

| # | Question | Decision |
|---|---|---|
| C1 | Tenancy and billing | A workspace is a handle owned by one paying account. Each poster pays for their publish; the owner pays fan-out, storage, reads and inbox delivery. Paid notification transports need `paid_escalation`; members may forward their inbox to a topic on their own account. Organization accounts (several admins, shared balance) come later. |
| C2 | History retention | Unlimited history through an R2 archive tier, billed as storage rent; the TopicDO keeps the hot window (up to the 30-day retention). |
| C3 | Private channels and E2EE | E2EE is optional per channel (and per DM), off by default, chosen at creation. E2EE channels give up server search, feeds, commands, unfurls and AI. |
| C4 | Editor support | The web composer (CodeMirror) plus a language server and a VS Code extension with a TextMate grammar. |
| C5 | Custom emoji scope | Per workspace only. |
| C6 | Deletion | Purge everywhere the relay controls, immediately, leaving a tombstone. |
| C7 | Media processing | Cloudflare Images for image thumbnails; audio and video from R2 with range requests and client-made posters; no transcoding (Stream deferred). |
| C8 | Search | Keyword search in the first release (Phase 8), SQLite FTS5 in a per-workspace `SearchDO`; semantic search later. |
| C9 | Where it lives | `subetha.us/chat/`, served by the existing Worker, named SubEtha Chat; Preact + signals + CodeMirror 6, built with Vite. |
| C10 | Consent for opt-in mechanisms | An enabled `deny` mechanism applies only to consenting members, and joining requires accepting the channel's opt-ins; mechanisms that can't be per member need every current member's consent. |
| C11 | Slack compatibility | Slack-format incoming webhooks and slash-command payloads; no Web API shim for now. |
| C12 | Federation | One relay for now. The reference grammar reserves `#@handle@host/channel` so federation can be added without a syntax change. |
| C13 | Guests and anonymous posters | Anonymous posting only in world-readable channels with `anonymous_post` enabled (operator default `deny`), within the topic's anonymous limits; members can post through inbound email, SMS and Telegram as `from.kind = gateway`. |
