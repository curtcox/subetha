# SubEtha Chat — plan

> A Slack-like web UI whose channels **are** SubEtha topics. Anything that can publish to or
> subscribe to a topic (curl, ntfy clients, SDKs, MCP agents, SMS, email, LoRa…) is a
> first-class chat participant, and the chat adds no private side channel the API can't reach.

Status: **draft for review**. Section 11 lists the questions that must be answered before
Phase 1 starts; the plan below uses the *recommended* answer for each, marked **[Q n]**.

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
6. **Degrade gracefully.** A chat event must still make sense on a dumb transport: every chat
   envelope carries a plain-text `message` fallback (`"↳ alice replied in #general: …"`,
   `"alice reacted 🎉 to …"`).

## 2. Concepts (mapping Slack → SubEtha)

| Slack | SubEtha Chat | Built on |
|---|---|---|
| Workspace | **Workspace** = a handle, e.g. `@acme` | an account (or org account **[Q1]**) that owns the topics and pays for fan-out |
| Member | **Member** = a SubEtha account with a workspace role (`owner`, `admin`, `member`, `guest`, `bot`) | accounts, DBA devices, API tokens |
| Channel | **Channel** `#general` = topic `@acme/c_general` | topic + chat profile (§4.2) |
| Private channel | topic with `allowed_readers` = member group, optionally E2EE **[Q3]** | topic policy, wrapped topic keys (spec §5.1) |
| DM / group DM | private channel with a generated name `@acme/d_<hash>` | same |
| Thread | replies whose `chat.thread` = root message id; one level only | envelope extension |
| Notifications | each member's **inbox topic** `@acme/u_<member>_inbox`, routed by SubEtha to push, email, SMS, Telegram… with escalation | subscriptions, escalation, acks |
| Reminder | scheduled publish to the member's inbox topic | new scheduler (§5.6) |
| Slash command | command message to a command topic, or a webhook | topics, webhooks, MCP |
| Custom emoji | workspace emoji pack in R2 | attachments |

The `c_`, `d_`, `u_` prefixes use the existing namespace-prefix grammar (spec §1.4), so tokens and
DBA grants can be scoped to "all channels" (`@acme/c_*`) or "my inbox" (`@acme/u_alice_*`).

## 3. Feature design

### 3.1 Posting, threads, links

- **Post** to a channel: `chat.kind = "post"`.
- **Reply** (one level): `chat.kind = "reply"`, `chat.thread = <root id>`. A reply to a reply is
  normalized by the relay to the root. Optional `chat.broadcast: true` = "also send to channel".
- **Edit / delete**: `chat.kind = "edit" | "delete"`, `chat.target = <id>`. Only the author (or
  a channel/workspace admin for delete). Edits carry the full new body; history keeps prior
  versions for the retention period. Deletes tombstone the projection; the original envelope
  expires on its normal schedule (and is purged immediately on admin delete **[Q6]**).
- **Permalinks**: `https://subetha.us/chat/@acme/general` (channel),
  `…/general/01JD5Z…` (message), `…/general/01JD5Z…?reply=01JD60…` (reply in thread). Also a
  compact in-text form `#general/01JD5Z…` and a URI `subetha:@acme/c_general#01JD5Z…` for
  native apps. Links to channels/messages the viewer can't read render as "private channel".

### 3.2 Rich text: SubEtha Markdown (`text/x-subetha-markdown`)

A small, specified, CommonMark-based dialect (spec + conformance vectors, like the envelope):

- CommonMark inline subset: bold, italic, strike, inline code, code blocks (with language),
  block quotes, lists, links (`[text](url)`) and autolinks. **No raw HTML**, no headings bigger
  than h3, images only via attachments or allowed hosts (mechanism `external_images`).
- **Channel references**: `#general` (same workspace), `#@other/general` (another workspace),
  `#general/01JD5Z…` (message link). Rendered as live chips with the channel's name and privacy.
- **Mentions**: `@alice`, `@here`, `@channel` (the last two are mechanism-gated, §7).
- **Emoji**: `:tada:` shortcodes and raw Unicode; custom emoji `:acme-shipit:`.
- The relay **parses on publish** and fills `chat.refs` (channels, messages), `chat.mentions`
  and `chat.emoji` so subscribers, bots and the notification fan-out don't need a parser, and so
  policy can be enforced on mentions server-side.
- Sanitizing renderer shared by the UI, RSS and email (`sdk/js/src/chat/markdown.ts`), tested
  against the vectors; a Rust/Python port can follow for native SDKs.

### 3.3 Editor support for channel references **[Q4]**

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
  message** in `chat.files[]` (the ntfy `attachment` field keeps the first, for compatibility).
- Inline players: `<img>` (with server-generated thumbnails via Cloudflare Images or a
  resize Worker **[Q7]**), `<audio>`, `<video>` with poster frames; no autoplay unless the
  channel enables mechanism `autoplay_media`.
- Uploads go straight to R2 with a presigned URL (`POST /v1/chat/{ws}/uploads`) so large video
  doesn't stream through the Worker; MIME sniffed and checked against an allowlist; SVG served
  as a download only.
- Link previews (unfurling) fetch remote pages server-side, so they are mechanism-gated
  (`link_unfurl`) and SSRF-guarded (no private IPs, size and time limits).

### 3.5 Emoji and reactions

- **System set**: Unicode 15.1 emoji with shortcodes and keywords from Emojibase (MIT) and
  rendered natively by default; an optional image set (Twemoji, CC-BY 4.0) for consistent
  look — vendored, hashed, served from the Worker's static assets.
- **Custom emoji**: images (PNG/GIF/WebP, ≤ 256 KB, ≤ 128×128) uploaded per **workspace**,
  optionally per **channel** **[Q5]**; shortcode namespace `:ws-name:`; who may add is a role +
  mechanism (`custom_emoji_upload`); every upload is attributed and can be removed by admins.
- **Reactions**: `chat.kind = "react" | "unreact"`, `chat.target`, `chat.emoji`. The projection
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
they go: Web Push now, SMS after 5 minutes if unread, voice for `@oncall` in `#incidents`…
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
  default notification level, retention **[Q2]**, policy profile (§7).
- **Public**: readable by all workspace members (`allowed_readers` = workspace group); optional
  "world-readable" (`public_read`) for open communities and public RSS.
- **Private**: members only; invite by admins/members per channel setting; optional E2EE.
- **Channel resources**: description, topic line, guidelines, **bookmarks** (links, files,
  other channels), **pinned messages**, **channel files** (a gallery of attachments), bound
  **bots/commands**, linked **SubEtha subscriptions** (e.g. bridged Slack/Discord/Matrix
  channels via the existing senders), and the policy. All editable through REST and `/describe`,
  `/pin`, `/bookmark` commands; changes post a `chat.kind = "system"` event.

## 4. Protocol and data model

### 4.1 Envelope extension (spec change, v0 → v0.x)

Add one optional object `chat` (preserved by all relays already, spec §2) and one relay-attested
field `from`:

```jsonc
{
  "id": "01JD5Z8W3V6X0M3K9Q2T4R7B1C", "topic": "@acme/c_general",
  "content_type": "text/x-subetha-markdown",
  "message": "Deployed :rocket: — see #ops/01JD5Y… cc @bob",
  "chat": {
    "v": 1,
    "kind": "reply",                         // post|reply|edit|delete|react|unreact|pin|unpin|system|command|response
    "thread": "01JD5Y…",                     // reply: thread root
    "target": null,                          // edit/delete/react/pin: message acted on
    "emoji": null,                           // react/unreact
    "files": [ { "name": "…", "url": "…", "type": "video/mp4", "size": 0, "w": 0, "h": 0, "dur_ms": 0, "thumb": "…" } ],
    "broadcast": false,
    "refs":     [ "@acme/c_ops#01JD5Y…" ],    // relay-filled
    "mentions": [ "acct_…" ],                // relay-filled
    "fallback": "alice replied in #general: Deployed 🚀 …"
  },
  "from": { "account": "acct_…", "handle": "alice", "name": "Alice", "kind": "human" }  // relay-set
}
```

- `from` is set by the relay from the authenticated caller (like `event`), excluded from the
  canonical form so signed envelopes stay valid, and stripped if a publisher tries to send it.
  `kind` is `human | bot | agent | gateway | anonymous`; it's how the UI labels bots and AIs.
- `content_type` gains `text/x-subetha-markdown`.
- New schema `spec/schema/chat.schema.json`, vectors `spec/vectors/chat-*.json` (envelopes,
  normalization of replies-to-replies, Markdown → AST, reference extraction).

### 4.2 Chat profile on a topic

A topic opts in with `policy.chat = { workspace: "@acme", kind: "channel"|"dm"|"inbox"|"commands" }`.
For chat topics the TopicDO additionally: validates `chat` events, enforces author rules
(edit/delete own), normalizes threads, fills `refs`/`mentions`, and updates projection tables:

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
| D1 FTS5 or Vectorize **[Q8]** | search index |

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
7. **History beyond retention [Q2]** — chat topics keep the hot window in the TopicDO and roll
   older messages into R2 NDJSON segments (per channel per day) with a small index, billed as
   storage rent; history API reads both transparently.
8. **Commands** — registry, dispatch (topic / webhook / MCP), response API, timeouts, ephemeral
   responses delivered only on the caller's live connection or inbox.
9. **Policies & mechanisms** — §7.
10. **Pricing** — new SKUs in `pricing/costs.yaml` (chat event publish, reaction, projection
    write, archive storage GB-month, thumbnail, unfurl fetch, reminder), with the existing margin
    invariants. **Who pays** follows D2: the workspace owner pays fan-out, storage and reads;
    each poster pays their publish **[Q1]**.

## 6. Web UI (`apps/chat`, served at `subetha.us/chat/`)

- **Stack**: TypeScript, **Preact + signals** (small, fast, no build-time server), CodeMirror 6
  composer, the existing `@subetha/sdk` for transport (WebSocket with SSE fallback, E2EE,
  device keys), Vite build into `apps/site/public/chat` so the same Worker serves it **[Q9]**.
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

### 7.3 Consent for opt-in mechanisms **[Q10]**

To turn on a `deny` mechanism in a channel:

1. A channel admin proposes the change; it's posted as a `system` event with the mechanism's
   risk text.
2. Members **consent** individually (a button / `/policy accept`); consent is recorded per
   member, per mechanism, per policy version, and is part of the audit log.
3. Recommended rule: the mechanism takes effect only for **consenting members** (e.g. only they
   receive `@channel` SMS escalation, only they see autoplayed video), and joining a channel
   whose policy has opt-ins requires accepting them. Alternatives in Q10.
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
| **Bridges** | existing Slack/Discord/Matrix/Telegram senders become channel bridges; optional Slack Web API shim (`chat.postMessage`, `conversations.history`) **[Q11]** |

## 9. Phases

Each phase ends with tests green (`pnpm -r test`, vectors, Playwright) and docs + samples in
`docs/` run in CI, per the repository's existing rules.

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Decisions & spec** | Answer §11; `spec/chat.md`, chat schema, Markdown dialect, vectors; mechanism registry v1; pricing SKUs | Vectors pass in TS, Rust, Python; pricing invariants green |
| **1. Core chat backend** | `from` attestation, chat profile in TopicDO, WorkspaceDO, channels/members/invites, posts/replies/edits/deletes, history API, OpenAPI, CLI basics | curl and CLI can run a workspace end to end |
| **2. Web UI MVP** | `apps/chat`: sign-in, sidebar, channel and thread panes, composer with Markdown and `#channel`/`@member` autocomplete, permalinks, live updates | Playwright: two users chat, thread, link a message |
| **3. Rich content** | emoji set + picker, reactions, custom emoji, multi-attachment uploads, image/audio/video players, thumbnails, unfurls (gated) | E2E: upload video, react with custom emoji |
| **4. Attention** | follow/mute/ignore, unreads, follow messages, inbox topics, notification routing + ack-on-read, reminders + delayed publish, iCal | Escalation test: unread mention → push → (staging) SMS |
| **5. Policies** | layered mechanisms, consent flow, operator kill switch, audit, UI explanations | Tests prove `forbid` can't be bypassed via REST, MCP, webhook or edge |
| **6. Commands & bots** | system commands, user commands (topic/webhook/MCP), bot accounts, MCP chat tools, response API | A Python bot over MQTT answers `/deploy`; an MCP agent answers a mention |
| **7. Automation surfaces** | RSS/Atom/JSON Feed, incoming/outgoing webhooks, LSP + VS Code extension, Slack shim (if Q11) | Feed validators pass; LSP tested in CI |
| **8. History & search** | R2 archive beyond retention, search index, export (JSON/NDJSON) | 1M-message channel loads and searches within targets |
| **9. Hardening** | private-channel E2EE (if Q3), load tests, abuse tuning, accessibility audit, docs | Launch checklist |

Phases 6–7 can run in parallel with 3–4 once Phase 1 lands.

## 10. Risks

- **TopicDO hot spots**: a busy channel is one DO. Projection writes add load; reactions are the
  most frequent event. Mitigation: batch projection writes, cap reactions per message, measure in
  the load test early (Phase 1).
- **E2EE vs server features**: E2EE channels can't have server-side search, unfurls, feeds,
  commands or AI transforms; the UI must make that trade-off visible.
- **Retention economics**: chat expects years of history; today's 30-day cap and rent model
  need an archive tier priced so storage never runs at a loss (§5.7).
- **Moderation and legal**: user-generated media and public channels need reporting, takedown
  and a content policy; the legal drafts in `docs/legal/` need a chat section.
- **Spec churn**: `from` and the canonical-form exclusion touch every SDK; land it first.

## 11. Questions

1. **Tenancy and billing.** Is a workspace simply a SubEtha handle owned by one paying account
   (recommended for v1), or do we need organization accounts with several admins and a shared
   balance? Should members ever pay for their own reads/notifications instead of the owner?
2. **History retention.** Chat users expect permanent history. Is an R2 archive tier (priced
   storage rent, unlimited age) acceptable, or should chat stay within the 30-day retention cap?
3. **Private channels and E2EE.** Should private channels/DMs be end-to-end encrypted by default
   (losing server search, feeds, commands, unfurls and AI there), optional per channel
   (recommended), or never?
4. **"Editor support" for channel references.** Is the in-browser composer enough, or do you also
   want the language server + VS Code extension (recommended) — or a different editor target?
5. **Custom emoji scope.** Per workspace only (recommended), or also per channel and per user?
   Shared across workspaces?
6. **Deletion semantics.** Should a delete purge the original envelope from storage and archives
   immediately (privacy), or tombstone it while keeping it until normal expiry (audit)?
7. **Media processing.** OK to depend on Cloudflare Images / Stream for thumbnails and video
   transcoding (cost, but simple), or keep to raw R2 with client-generated thumbnails?
8. **Search.** In scope for the first release? Keyword (D1 FTS5) only, or semantic search too?
9. **Where it lives.** `subetha.us/chat/` from the existing Worker (recommended), or a separate
   app/subdomain (e.g. `chat.subetha.us`) and product name? Is Preact + CodeMirror acceptable,
   or is there a preferred framework?
10. **Consent rule for opt-in mechanisms.** Recommended: an enabled `deny` mechanism applies only
    to members who consented, and joining requires accepting. Alternatives: a majority vote of
    members, admin-only decision with notice, or unanimous consent.
11. **Slack compatibility.** Should we accept Slack-format incoming webhooks and offer a Slack Web
    API shim so existing Slack bots work unchanged?
12. **Federation.** Should workspaces on self-hosted relays be able to share channels
    (`#@acme@other.example/general`), or is cross-workspace limited to one relay for now?
13. **Guests and anonymous participants.** Should world-readable channels allow anonymous or
    email/SMS-only participants to post (the topic already supports `public_publish`)?
