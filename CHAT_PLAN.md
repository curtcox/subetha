# SubEtha Chat: design and remaining work

> A Slack-like web UI whose channels **are** SubEtha topics. Anything that can publish to or
> subscribe to a topic (curl, ntfy clients, SDKs, MCP agents, SMS, email, LoRa…) is a
> first-class chat participant, and the chat adds no private side channel the API can't reach.

Status: **built** (phases in §9), and serving `/chat/` from the relay. This file keeps the design,
its decisions (§11, cited as **[C n]** and, for search, **[S n]**) and the work that remains (§9).
How to use it: [docs/chat.md](docs/chat.md). How to run it: [docs/chat-operations.md](docs/chat-operations.md).
The protocol: [spec/chat.md](spec/chat.md).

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
| Reminder | scheduled publish to the member's inbox topic | delayed publish (§5.6) |
| Slash command | command message to a command topic, or a webhook | topics, webhooks, MCP |
| Custom emoji | workspace emoji pack (500 per workspace) | uploads |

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

- Up to **10 attachments per message** in the top-level `attachments` (the ntfy `attachment`
  field keeps the first, for compatibility), stored in R2 and charged rent.
- Uploads go through the Worker (`POST /v1/chat/{ws}/uploads`, 15 MB): the relay sniffs the type
  against an allowlist, meters the upload and holds the file for an hour until a post binds it.
  SVG is served as a download only. Encrypted rooms don't take uploads yet (§9).
- Inline players: images with WebP thumbnails (320 and 640 wide) from the Images binding, kept in
  R2 beside the file; `<audio>` and `<video>` straight from R2 with range requests and a poster
  frame made by the uploading client. No transcoding (Cloudflare Stream deferred) **[C7]**, and no
  autoplay.
- Link previews fetch pages server-side, so they're SSRF-guarded (no private addresses, size and
  time limits), cached in KV, and gated by `link_unfurl`, which the operator layer forbids unless
  `CHAT_LINK_UNFURL` is set. The app never loads a preview's image (`external_images`).

### 3.5 Emoji and reactions

- **System set**: generated from Emojibase (`sdk/js/scripts/emoji-data.mjs`, MIT) with Slack,
  GitHub and Emojibase shortcodes, rendered with the platform's emoji font.
- **Custom emoji**: images (PNG/GIF/WebP, ≤ 256 KB, ≤ 128×128), up to 500 per **workspace**
  only, not per channel or per user, and not shared across workspaces **[C5]**. Their names
  can't shadow system shortcodes. Who may add them is a role plus the mechanism
  `custom_emoji_upload`. Every upload is attributed, and admins can remove it.
- **Reactions**: `chat.kind = "react" | "unreact"`, `chat.target`, and the emoji as `:shortcode:`
  in the message. The projection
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
they go. The workspace owner pays for the notification publish and free transports. Paid
transports (SMS, voice, WhatsApp) are paid by the member, and need the workspace to allow
`paid_escalation` (off by default) and the member to opt in **[C1]**. For example: Web Push now,
SMS after 5 minutes if unread, voice for `@oncall` in `#incidents`.
Reading the message in the UI **acks** it, which stops escalation. This is the feature Slack can't
match, and it falls out of what SubEtha already does.

### 3.8 Reminders

`/remind in 2h rotate keys` (also `20m`, `1d`, `at <ISO time>`), or "Remind me" on a message
with fixed choices from 20 minutes to next week. A reminder is a stored, scheduled publish to
your inbox, listed, snoozable and cancelable, and exported as iCalendar
(`/v1/chat/{ws}/me/reminders.ics`). Scheduled posts to a channel use the same delayed publish
(API and CLI).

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
  - `mcp`: invoke a tool on a registered remote MCP server, with a stored bearer token (a
    DBA-brokered grant could replace it).
- Command invocation is itself a mechanism (`user_commands`) so an operator can forbid
  third-party commands globally while a channel opts in (§7).
- The argument schema drives composer autocomplete and the LSP, and is exported to MCP as a tool.

### 3.10 Channels: public, private, resources

- **Create**: name, public/private, description, topic line, icon, guidelines (Markdown),
  default notification level, retention (hot window, plus archive **[C2]**), E2EE on/off
  (off by default, fixed at creation **[C3]**), policy profile (§7).
- **Public**: readable by all workspace members (`allowed_readers` = workspace group). A
  "world-readable" option (`public_read`) for open communities and public RSS is designed but not
  built (§9).
- **Private**: members only; invite by admins/members per channel setting; optional E2EE
  **[C3]**. An E2EE channel has no server search, feeds, commands, unfurls or AI mechanisms,
  and the UI shows that before it is created.
- **World-readable channels** may accept anonymous posts only if mechanism `anonymous_post` is
  enabled (operator default `deny`), using the topic's existing anonymous rate and spend limits.
  Members may post from email, SMS or Telegram through the existing inbound paths, labeled
  `from.kind = gateway` **[C13]**.
- **Channel resources**: description, topic line, guidelines, **pinned messages**, and (not
  built yet) **bookmarks** and a **channel files** gallery; bound
  **bots/commands**, linked **SubEtha subscriptions** (e.g. bridged Slack/Discord/Matrix
  channels via the existing senders), and the policy. All editable through REST and `/describe`,
  `/pin`, `/bookmark` commands; changes post a `chat.kind = "system"` event.

## 4. Protocol and data model

### 4.1 Envelope extension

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
| `WorkspaceDO` (one per workspace) | channel directory, membership and roles, custom emoji, commands, feeds and webhooks, policy layers and consents, invitations, encrypted-room key directory, and member state: levels (follow/mute/ignore), read cursors, thread follows, notifications, reminders and scheduled posts (alarms) |
| TopicDO (existing) | + chat projection tables above, the archive index, the search outbox, abuse-limit buckets |
| D1 `0028_chat.sql` | cross-workspace lookups: handle → workspace, account → workspaces, public channel listing, mechanism registry |
| R2 | uploads, thumbnails, **history archive** (§5.7) |
| `SearchDO` (one per workspace) | keyword search index (SQLite FTS5), fed by the chat projection **[C8]** |

## 5. Server work

1. **Spec + SDK protocol** — `chat` / `from` fields, schema, vectors, canonical-form rule, TS +
   Rust + Python protocol updates (every SDK must keep passing vectors).
2. **Chat profile in TopicDO** — validation, projection, reporting each event to the workspace
   for notifications (`onChatEvent`), history queries
   (`GET /v1/chat/{ws}/channels/{c}/messages?before=&after=&thread=`).
3. **Workspaces & channels API** — `/v1/chat/{ws}/…`: workspaces, members, invites, roles,
   channels CRUD, resources, pins, emoji, commands, policies. In OpenAPI, errors in
   `errors.json`, MCP tools, CLI (`subetha chat …`).
4. **Member state** — in the WorkspaceDO (`durable/workspace-attention.ts`), which already knows
   who can see each room, so a message's recipients take one call. That caps a workspace at
   1,000 members; a per-member object can split off if the cap must rise. Unreads are fetched
   (`GET /me/unreads`) on open, on focus, every minute and when a notification arrives on the
   member's inbox WebSocket.
5. **Uploads** — through the Worker, MIME allowlist, thumbnails, rent (§3.4).
6. **Scheduler** — a **delayed publish** primitive on Durable Object alarms, for chat topics
   (the ntfy `X-Delay` header is still rejected on other topics). Reminders and scheduled posts
   use it.
7. **History beyond retention [C2]** — chat topics keep the hot window in the TopicDO. At
   retention, the room's alarm writes each message's current view to an R2 NDJSON segment (500
   messages or 512 KB) and keeps an index row in the TopicDO, so paging, threads and deletes never
   scan R2. Billed as storage rent (`chat_archive_mb_day`); while rent is unpaid, nothing new is
   archived, so messages stay hot rather than being lost. A delete marks the index at once, and
   a later pass rewrites the segment without the text.
8. **Commands** — registry (100 per workspace, each with a command topic `@ws/k_<name>`),
   dispatch (topic / webhook / MCP), `response` events (30 minutes, 5 per command): `ephemeral`
   ones go to the caller's inbox, `in_channel` ones are posted as the bot.
9. **Search [C8]** — one `SearchDO` per workspace, an FTS5 index whose rowids follow message
   time, fed by an outbox each room writes inside its publish transaction. The WorkspaceDO
   decides which rooms a caller may search. Cross-workspace search merges per-workspace results
   (§11, S1–S11).
10. **Policies & mechanisms** — §7.
11. **Pricing** — new SKUs in `pricing/costs.yaml` (chat event publish, reaction, projection
    write, archive storage, search index and queries, thumbnail, link preview), with the existing margin
    invariants. **Who pays** follows D2: the workspace owner pays fan-out, storage and reads;
    each poster pays their publish **[C1]**.

## 6. Web UI (`apps/chat`, served at `chat.subetha.us`)

- **Stack**: TypeScript, **Preact + signals** (small, fast, no build-time server), CodeMirror 6
  composer, the existing `@subetha/sdk` for transport (WebSocket with SSE fallback, E2EE,
  device keys), Vite build into `apps/site/public/chat` so the same Worker serves it, under the
  name **SubEtha Chat** **[C9]**.
- **Layout**: workspace switcher · sidebar (channels, DMs, unread and mention badges, muted
  dimmed, "Browse channels") · channel pane (day dividers, jump to the latest) · thread pane ·
  members, privacy, policy and integrations panels.
- **Message actions**: react, reply in thread, follow, remind, copy link, edit, delete, pin,
  "open as JSON" (shows the raw envelope and its trace for owners — a SubEtha touch).
- **Composer**: SubEtha Markdown with autocomplete (§3.3), drag-and-drop and paste uploads,
  emoji picker with search and custom emoji, and slash commands with their usage.
- **Sign-in**: an API token, or through the console (devicebasedauth.org or a token) and back.
  For encrypted rooms the browser registers its own per-workspace device key (§11, C3).
- **Accessibility**: keyboard reading (one Tab stop per message list, arrows, Escape to the
  composer), a skip link, a status live region, light and dark schemes checked with axe
  (WCAG 2.1 AA).
- **Search**: the sidebar box searches the workspace; the results panel switches to all
  workspaces and builds qualifiers from filter chips **[S4]**.
- **Tests**: Vitest for state and rendering (`apps/chat/test`), Playwright in
  `e2e/tests/chat*.spec.ts` against `wrangler dev`.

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
| **Streams** | the existing ntfy-compatible `/json`, `/sse`, `/ws` on channel topics and on each member's inbox topic |
| **Feeds** | **RSS 2.0, Atom 1.0 and JSON Feed** per channel, per thread, per member inbox, per search; authenticated with a feed-scoped read token in the URL (revocable, read-only, one room) that reads as the member who made it |
| **Webhooks** | incoming (post to a channel with a URL; Slack-compatible payload accepted) and outgoing (events filtered by kind) on the existing signed webhook sender |
| **MCP** | tools: `chat_post`, `chat_reply`, `chat_react`, `chat_history`, `chat_search`, `chat_list_channels`, `chat_follow`, `chat_remind`, `chat_wait_for_mention`; resources for channels and threads; each user command is exported as a tool |
| **CLI** | `subetha chat post #general "…"`, `tail`, `thread`, `react`, `remind`, with `$EDITOR` + LSP |
| **Bot accounts** | a member with role `bot`, authenticated with a scoped token (`publish:@acme/c_*`), `from.kind = bot`, mechanism-gated; rate limits are the account's |
| **AI agents** | `from.kind = agent` + the model/operator in `from.agent`; `llms.txt` section for chat; structured replies (`content_type: application/json` with a Markdown fallback) |
| **Bridges** | existing Slack/Discord/Matrix/Telegram senders become channel bridges |
| **Slack compatibility** | incoming webhooks accept Slack's payload (mrkdwn, Block Kit, legacy attachments, `username`, `icon_emoji`), outgoing webhooks and webhook commands send Slack's form fields, so many existing integrations work by changing a URL. No interactive Block Kit or Web API shim **[C11]** |

## 9. Status and remaining work

All ten phases are built and tested (`pnpm -r test`, vectors, Playwright, and the `chat-scale`
CI job, whose targets are in `workers/api/test-scale/`). Code comments cite these phase numbers.

| Phase | Scope | Proof |
|---|---|---|
| 0. Spec | `spec/chat.md`, envelope fields, Markdown dialect, vectors, mechanism registry, pricing SKUs | vectors pass in TS, Rust and Python |
| 1. Core backend | `from` attestation, chat profile in TopicDO, WorkspaceDO, channels, members, invites, posts, history, CLI | `workers/api/test/chat.test.ts`, `chat-cli.test.ts` |
| 2. Web app | `apps/chat`: sidebar, channel and thread panes, composer, permalinks, live updates | `e2e/tests/chat.spec.ts` |
| 3. Rich content | emoji, reactions, custom emoji, uploads, players, thumbnails, link previews | `e2e/tests/chat.spec.ts` |
| 4. Attention | levels, unreads, thread follows, inbox notifications with ack-on-read, reminders, scheduled posts, iCal | `chat-attention.test.ts`; e2e: a mention reaches SMS, reading stops it |
| 5. Policies | layered mechanisms, consent, operator kill switch, audit | `chat-policy.test.ts`: a `forbid` holds on every publish path |
| 6. Commands and bots | system and registered commands (topic, webhook, MCP), bots, MCP chat tools | `e2e/tests/chat-commands.spec.ts`, `chat-mcp.test.ts` |
| 7. Automation | feeds, incoming and outgoing webhooks (Slack formats), LSP and VS Code extension | `e2e/tests/chat-integrations.spec.ts`, `editors/*/test` |
| 8. History and search | R2 archive, per-workspace and cross-workspace search, export | `test-scale/chat-scale.scale.ts`, `chat-fanout.scale.ts`, `e2e/tests/chat-search.spec.ts` |
| 9. Hardening | encrypted rooms, abuse limits, load tests, accessibility | `chat-e2ee`, `chat-limits` tests, `test-scale/chat-load.scale.ts`, `e2e/tests/chat-a11y.spec.ts` |

### Remaining work

Tracked as parts of `^chat` in [TASKS.md](TASKS.md); the lists below are the detail.

- **Launch:** the "Before opening it to people" steps in
  [docs/chat-operations.md](docs/chat-operations.md#launch-checklist), including a chat section in
  the legal drafts and checking that no account or workspace in staging or production holds the
  now-reserved handle `search` (S5).
- **App:**
  - *(Done: virtualized message lists with "new messages" line & jump-to-date; Markdown formatting toolbar, per-room/thread drafts, and server-side Later list; offline outbox and in-app browser push toggle; typed string catalog; Clerk sign-in inside the app and Ed25519 signed posts as a DBA device; channel bookmarks and room files gallery; Fitzpatrick skin tones and Twemoji SVG image emoji set.)*
  - A screen-reader pass by a person.
- **Server:**
  - *(Done: notifications for edits and reactions; natural-language reminder times and reminders to channels (`reminders_to_channel`); world-readable channels (`public_read`) and their anonymous feeds; per-bot rate limits and bots as DBA devices; presigned direct uploads for large video (`large_media`); DBA-brokered grants for MCP command handlers.)*
  - Enforcing `external_shared_channel` once shared channels exist. `nsfw_content` stays an
    opt-in flag with no classifier.
- **Encrypted rooms:** *(Done: client-side AES-256-GCM encrypted uploads (`uploadEncrypted` / `downloadEncrypted`) wired in SDK and web app; room & per-device safety number verification UI (`privacy.tsx`); append-only hash-chained key transparency log (`GET /v1/chat/:ws/e2ee/log`) with client head pinning and tamper/fork detection (`verifyKeyLog`).)* Search inside them would have to run on the device (out of scope for the relay).
- **Editors:** publish the VS Code extension and `subetha-chat-lsp`.
- **Search:** nothing left. *(Done: semantic search, V1–V11 below; feeds across workspaces, F1–F7 below; restoring an export into a new workspace via `POST /v1/chat/:ws/import`.)*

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
- **Workspace size**: member state and public-channel access snapshots live in the WorkspaceDO,
  which caps a workspace at 1,000 members and 500 rooms.

## 11. Decisions

| # | Question | Decision |
|---|---|---|
| C1 | Tenancy and billing | A workspace is a handle owned by one paying account. Each poster pays for their publish; the owner pays fan-out, storage, reads, notification publishes and free notification transports. Paid notification transports (SMS, voice, WhatsApp) are paid by the member and need `paid_escalation` plus the member's opt-in. Organization accounts (several admins, shared balance) come later. |
| C2 | History retention | Unlimited history through an R2 archive tier, billed as storage rent; the TopicDO keeps the hot window (up to the 30-day retention). |
| C3 | Private channels and E2EE | E2EE is optional per channel (and per DM), off by default, chosen at creation, using the protocol's own topic-key E2EE rather than MLS or ratchets. Members' clients seal the room key to each member device (one Ed25519 key per device per workspace); the relay keeps only sealed copies. Removing a member makes the next client rotate the key; there's no forward secrecy within a key's lifetime. Reactions, mentions and threads stay in the clear. E2EE channels give up server search, feeds, webhooks, commands, previews and AI (`400 encryption_required`). |
| C4 | Editor support | The web composer (CodeMirror) plus a language server and a VS Code extension with a TextMate grammar. |
| C5 | Custom emoji scope | Per workspace only. |
| C6 | Deletion | Purge everywhere the relay controls, immediately, leaving a tombstone. |
| C7 | Media processing | Cloudflare Images for image thumbnails; audio and video from R2 with range requests and client-made posters; no transcoding (Stream deferred). |
| C8 | Search | Keyword search with SQLite FTS5 in a per-workspace `SearchDO`; search by meaning is opt-in (V1–V11). |
| C9 | Where it lives | `chat.subetha.us`, static files with a deploy of their own, named SubEtha Chat; Preact + signals + CodeMirror 6, built with Vite. Moved from `subetha.us/chat/`, which the relay served, on 2027-01-01: [CHAT_ORIGIN_PLAN.md](CHAT_ORIGIN_PLAN.md). |
| C10 | Consent for opt-in mechanisms | An enabled `deny` mechanism applies only to consenting members, and joining requires accepting the channel's opt-ins; mechanisms that can't be per member need every current member's consent. |
| C11 | Slack compatibility | Slack-format incoming webhooks and slash-command payloads; no Web API shim for now. |
| C12 | Federation | One relay for now. The reference grammar reserves `#@handle@host/channel` so federation can be added without a syntax change. |
| C13 | Guests and anonymous posters | Anonymous posting only in world-readable channels with `anonymous_post` enabled (operator default `deny`), within the topic's anonymous limits; members can post through inbound email, SMS and Telegram as `from.kind = gateway`. |

Search across workspaces:

| # | Decision |
|---|---|
| S1 | A cross-workspace search (`GET /v1/chat/search`), plus qualifiers that work in it and in per-workspace search alike. |
| S2 | Qualifiers: workspace (`in:@ws`, `in:@ws/#ch`), room type and DM partner (`is:dm`, `is:channel`, `with:`), mentions (`mentions:`, `to:me`), file and message kind (`has:image/video/audio/pdf`, `is:root`, `is:system`). Not pinned or reactions. |
| S3 | Each workspace's owner pays `chat_search_query` for their workspace's part; workspaces with search off or unpaid are skipped and named in `skipped`. |
| S4 | The sidebar box searches the current workspace; the results panel toggles to all workspaces; Home searches all of them. |
| S5 | `search` is a reserved handle so the route can sit beside `/v1/chat/workspaces`. |
| S6 | Handles resolve per workspace; no matching one person across workspaces by account, which would reveal which handles share an account. |
| S7 | Repeated `with:` means DMs that include every one named, so a group DM can be found. |
| S8 | A token searches only the workspaces its scopes cover, and the others aren't named in `skipped`. |
| S9 | Every workspace asked for a page is charged one `chat_search_query`, even if its part finds nothing. |
| S10 | `to:me` is mentions of the caller plus `@here`/`@channel`/`@everyone` in rooms they're a member of. |
| S11 | At most 50 workspaces per search (`MAX_SEARCH_WORKSPACES`), 8 at a time; results past the limit are skipped as `too_many`. Merged relevance ranking is approximate, since each index has its own term statistics. |

Feeds across workspaces (the owner chose "build it, reader pays" on 2026-12-15):

| # | Decision |
|---|---|
| F1 | A personal feed is one person's notifications, or one search, over every workspace they're in. Rooms and threads keep their own workspace's feeds. |
| F2 | Routes are under `/v1/chat/me/feeds` (`me` is a reserved handle); tokens (`pfeed_`) are hashed in D1, 50 per account, revocable, and in the account export. |
| F3 | The maker pays for everything a read causes, under their own caps, so S3 and S9 charge the maker here. No workspace owner pays for someone's feed reader polling. |
| F4 | One API request is charged before any work, so a maker who can't pay gets a 402 (403 past a cap) rather than an empty feed. |
| F5 | Each workspace still decides: where its `feeds` mechanism is off for the member it's left out, and the feed's description names it and says why. |
| F6 | At most 50 workspaces, 8 at a time, as in S11. |
| F7 | The token in the URL extends the approved §5.7/§10.5 deviation (AGENTS.md) to this one route. |

Search by meaning (the owner chose "build it, opt-in per workspace, its own SKU, never encrypted
rooms" on 2026-12-15; spec/chat.md §10.2.2):

| # | Decision |
|---|---|
| V1 | Provider: Cloudflare Workers AI, `@cf/baai/bge-m3`. Cloudflare already stores every message, so no new company sees any; no key to hold (§11.2); it's multilingual; $0.012 per million tokens (2026-12-15). Cloudflare says it neither trains on inputs nor keeps them. Checked against the real model on 2026-12-15: 1,024 dimensions; "the site is down" scores 0.76 against "the server has an outage", "pizza for lunch" 0.53. The DBA broker was the alternative, but its providers would be new processors and each owner would need a provider link. |
| V2 | Vectors live in the workspace's `SearchDO`, one byte per dimension, compared by a full scan. Vectorize would add a second store to keep in step on every delete and edit, for at most 20,000 vectors. |
| V3 | At most the newest 20,000 messages (`MAX_VECTORS`), which bounds the scan's CPU. Older ones stay in keyword search. |
| V4 | Off by default; only the owner may switch it (they pay), not admins. A workspace setting, not a mechanism: mechanisms let channels turn things on with members' consent, and this is the owner's decision alone. |
| V5 | Members can still refuse: a channel with `search` off or `ai_transforms` forbidden is left out, and so is a message denying either. Encrypted rooms never qualify. |
| V6 | `semanticRooms` is asked again for every batch and every query, so a room that stops qualifying drops out at once. |
| V7 | Two SKUs, `chat_semantic_index` and `chat_semantic_query`, reserved before the model call and released if it fails (PRINCIPLES.md §11.3). Storage is the existing `chat_search_mb_day`. |
| V8 | Embedding runs from the SearchDO's alarm, 50 messages a call, so posting never waits for a model. A failure or an empty balance pauses it for an hour. |
| V9 | A third order, `sort=semantic`, not mixed into keyword results: people can tell what they asked for and what it cost. One page, no cursor. |
| V10 | One workspace at a time. Across workspaces, each owner would be charged for a model call someone else made. |
| V11 | Turning it off deletes every embedding at once. |
