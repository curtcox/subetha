# SubEtha chat profile — v1 (draft)

The chat profile turns topics into Slack-like channels: posts, one level of threads, edits,
deletes, reactions, pins, mentions and references, all carried as ordinary envelopes
([README.md](README.md)). Anything that can publish or subscribe to a topic can take part; the web
chat ([CHAT_PLAN.md](../CHAT_PLAN.md)) is one client among many.

- `vectors/chat/*.json` pin names, Markdown, event rules and mechanism evaluation. The TypeScript
  reference is `sdk/js/src/chat` (`@subetha/sdk/chat`); where this prose and the vectors disagree,
  fix the prose.
- `chat-mechanisms.json` is the registry of policy-controlled mechanisms (§6).

Status: **draft**. The envelope fields (`chat`, `from`, `attachments`, the Markdown content type)
are in the base spec and every SDK. The relay enforces §2–§3 on channel and DM topics, and
`/v1/chat` (spec/openapi.yaml) manages workspaces, members, channels and DMs. Mechanisms (§6)
are specified but not yet enforced; until they are, the relay applies their registry defaults
(e.g. no anonymous posting, admins may delete others' messages, edits after replies allowed).

## 1. Words

| Word | Meaning |
|---|---|
| **Workspace** | A handle (`@acme`) whose account owns the chat topics and pays for fan-out (D2). |
| **Member** | An account with a handle and a workspace role: `owner`, `admin`, `member`, `guest` or `bot`. |
| **Channel** | A topic `@acme/c_<name>`, public or private to its members. |
| **DM** | A topic `@acme/d_<id>` shared by 1–32 accounts. |
| **Thread** | A root message and its replies. Replies are one level deep. |
| **Event** | One envelope with a `chat` header (§3). |

## 2. Chat topics

| Topic | Form | Purpose |
|---|---|---|
| Channel | `@ws/c_<channel>` | Channel `<channel>`: `[a-z]([a-z0-9_-]{0,60}[a-z0-9])?`. |
| DM | `@ws/d_<id>` | `<id>` = the first 26 characters of base32(SHA-256(`"subetha-dm-v1\n" + ws + "\n" + ids`)), where `ids` are the members' sorted, unique account ids joined by `"\n"`. The same members always share one DM; their end-to-end encrypted DM (§5) hashes `"subetha-dm-e2ee-v1"` instead. |
| Member | `@ws/m-<handle>_<suffix>` | A member's own topics; `inbox` receives their notifications. `<suffix>`: `[a-z0-9-]{1,16}`. |
| Command | `@ws/k_<command>` | Where a registered command's invocations are published and its handler answers (§3.5). `<command>`: `[a-z]([a-z0-9_-]{0,30}[a-z0-9])?`. |

The prefixes are namespaces (README §1.4), so a token or DBA grant can cover every channel
(`@acme/c_*`), every DM (`@acme/d_*`), or one member's topics (`@acme/m-alice_*`; the `_`
separator keeps that from matching `m-alice-smith_inbox`).

A topic is a chat topic when its policy says so: `policy.chat = { "workspace": "@acme", "kind":
"channel" | "dm" | "member" | "command" }`. Only the workspace sets it, when it creates the room;
the topic-management API refuses to configure or delete chat topics, and publishing to a
workspace's unused room name doesn't create a topic. On chat topics the relay:

1. accepts envelopes only from members who may see the room (§2.1), and sets `from`
   (README §2.1) on every envelope it accepts;
2. applies §3 to channel and DM topics (and §3.5 to command topics), rejecting violations with `400 invalid_message` (and
   `403 forbidden` or `409 conflict` for author and state rules);
3. keeps a projection (threads, reply counts, reactions, pins, edit history) for history and
   search, archives it past retention (§10.1), and applies deletes (§3.3).

### 2.1 Workspaces and access

A workspace's owner is the account holding its handle. Members join with an invite code and pick
a member handle (unique in the workspace; not a mention keyword); `from.handle` is that handle.

| Role | Reads and posts in | Can also |
|---|---|---|
| `owner` | every public channel, private channels and DMs they're in | everything an admin can; delete the workspace |
| `admin` | same | change roles and kinds, remove members, delete others' messages, delete channels, invite admins and bots, add guests to channels |
| `member` | same | create channels, invite members and guests, add members to private channels they're in |
| `bot` | same | create channels, add members to private channels they're in |
| `guest` | only channels and DMs they were added to | — |

`from.kind` is the member's kind (`human`, `bot`, `agent`), set when invited and changed only by
admins; `from.agent` is the member's own label for the program or model behind it. The member
listing (`GET /v1/chat/{ws}/members`) also gives each member's `invited_by`: the handle of the member who
created the invite they joined with, or who brought an AI client in (null for the owner, or once
that member has left); the relay records it and members can't set it. A room's
readers are exactly its posters: anyone who may post may subscribe through any transport, and
nobody else may. Losing access (removal, leaving a private channel) closes open streams.

#### Invite links

An invite is shared as a link, `https://<relay>/join/@<workspace>/<code>`, made by
`POST /v1/chat/{ws}/invites` (`url`). The link serves every kind of recipient:

- `GET` needs no credential and never uses the invite up. A browser (`Accept: text/html`) gets the
  chat app's join page, with the invite's title and description in the page head for link
  previews, and the instructions as plain HTML for clients without JavaScript.
  `Accept: application/json` (or `?format=json`) gets a JSON description: what the invite is (workspace, inviter,
  role, kind, credit, expiry, uses left, opt-ins) and exactly how to join. Anything else (curl) gets
  plain text with the commands filled in. A dead link (invalid, used up, revoked, expired) answers
  `404` in each format. Responses are `no-store`, `noindex` and `Referrer-Policy: no-referrer`.
- `POST` joins. With a credential, as that account (as `POST /v1/chat/{ws}/join`). With none, it
  creates an account named `handle` (the account handle and the member handle), joins, and returns
  the account's first API token (admin scope, no expiry) once; the relay checks the invite, the
  handle and the opt-ins before creating anything. It takes JSON or a form (`accept` comma-separated
  in a form) and answers JSON when asked for it, else text.

An invite can carry **credit** (`credit_usd`, at most $25 a person, whole cents). Making one needs
`max_uses` and an admin-scoped credential: `credit × max_uses` is charged to the inviter at once
(ledger ref `invfund:<invite>`, within their spend caps). Each join credits the new member
(`invgift:<invite>:<account>`, an adjustment: it doesn't count toward pricing tiers or start the
new-funds clock that caps SMS and voice). What nobody claimed returns to the inviter
(`invrefund:<invite>`) when the invite is revoked, expires (the workspace's alarm) or the workspace
is deleted. Gifts are recorded with the membership and retried until paid; every movement is
idempotent by its ref.

`here`, `channel`, `everyone` and `chat` are reserved handles (they are mention keywords).

## 3. Events

The `chat` header:

```jsonc
"chat": {
  "v": 1,                          // profile version
  "kind": "reply",                 // §3 table
  "thread": "01JD5Z…",             // reply: the thread's root message id
  "target": "01JD5Z…",             // edit, delete, react, unreact, pin, unpin: the message acted on
  "broadcast": true,               // reply: also show in the channel
  "mentions": ["bob", "here"]      // §3.2
}
```

| Kind | Needs | Must not have | Message |
|---|---|---|---|
| `post` | a message or attachments | `thread`, `target`, `broadcast` | the post (§4) |
| `reply` | `thread`; a message or attachments | `target` | the reply |
| `edit` | `target`, a message | `thread`, `broadcast` | the full new text |
| `delete` | `target` | `thread`, `broadcast`, `mentions`, attachments, message, title | — |
| `react`, `unreact` | `target`, a message that is one emoji (§3.4) | `thread`, `broadcast`, `mentions`, attachments | the emoji |
| `pin`, `unpin` | `target` | `thread`, `broadcast`, `mentions`, attachments, message, title | — |
| `system` | a message; published by the relay only | `thread`, `target`, `broadcast` | what happened, for people |
| `command` | a message (JSON, §3.5); published by the relay only, on a command topic | `thread`, `target`, `broadcast`, `mentions`, attachments | the invocation |
| `response` | `target` (a `command` id), a message; on a command topic | `thread`, `broadcast`, `mentions`, attachments | the answer (§4) |

- `post`, `reply`, `edit`, `system` and `response` use `content_type` `text/x-subetha-markdown`
  or `text/plain` (the default); `command` uses `application/json`.
- An unsigned, unencrypted envelope without a `chat` header on a channel or DM topic is read as
  `{ "v": 1, "kind": "post" }`, so ntfy-style publishes (`curl -d hi …/@acme/c_general`) are
  posts. A signed or encrypted one without a header is rejected.
- A relay rejects `v` other than 1 and kinds it doesn't know. Base validation (README §2) accepts
  them, so older SDKs pass newer events through.
- Every event is an ordinary message, so it keeps working on dumb transports: an ntfy client or
  an SMS shows a reply as its text, a reaction as its emoji.

### 3.1 Threads

A reply names its thread's **root**. A relay rejects a reply whose `thread` is itself a reply, or
isn't a message in the topic. Clients that reply to a reply address its root. With `broadcast`
the reply also appears in the channel's main list.

### 3.2 Mentions

`chat.mentions` lists the handles a Markdown message mentions (§4: `mention` nodes), sorted by
code point and unique, including `here`, `channel` and `everyone`. The relay uses it for
notifications, so it must be honest:

- On a readable (unencrypted) message the relay recomputes it and rejects a mismatch; plain text
  mentions no one, so its `mentions` must be absent or empty.
- If it is missing on an unsigned, unencrypted Markdown `post`, `reply` or `edit`, the relay fills
  it in (signed envelopes are never changed, README §4).
- On an encrypted message the relay can't check it; a client may send it to get notifications
  delivered, or leave it out to keep who it mentions private.

`@here`, `@channel` and `@everyone` are mechanisms (§6); without them they are just text.

### 3.3 Edits and deletes

- Only the author (same `from.account`) may edit or delete a message. Channel and workspace
  admins may also delete it when `delete_others` applies (§6). Editing a message that has
  replies needs `edit_after_reply`.
- An edit replaces the body (message, title, content type, mentions; attachments unless the edit
  carries new ones); the relay keeps earlier versions in the projection while the message is
  retained. Edits, deletes, reactions and pins act on a `post` or `reply` of the same topic that
  isn't deleted (`409 conflict` once it is).
- A delete **purges** the target's body, attachments, edit history, archived copy and search
  entries from everything the relay controls (§10), and keeps a tombstone (id, author, time, who deleted it) so
  threads and links stay coherent. The stored original and its edit events leave the topic's
  replay (`since=…`); the `delete` event stays. A reply's delete lowers its root's reply count.
  Copies already delivered to other transports can't be recalled.
- Edits, deletes, reactions, unreactions, pins and unpins are delivered live (and kept for
  replay) but never escalate to paid transports.

### 3.4 Reactions

A reaction is one emoji: `:shortcode:` (§4.3, not all digits), a keycap (`1️⃣`), or a Unicode
emoji sequence of at most 64 bytes with no whitespace or ASCII letters and at least one
`Extended_Pictographic` or `Regional_Indicator` code point. `react` adds the publisher's reaction
and `unreact` removes it; the projection keeps one per (message, emoji, account). Reactions are
delivered live but never escalate to paid transports.

### 3.5 Commands

A message that starts with `/name` runs a command: `/remind in 20m check the deploy`,
`/deploy prod`. Clients send it to `POST /v1/chat/{ws}/channels/{c}/commands` (or
`…/dms/{id}/commands`) as `{"text": "/deploy prod", "thread"?: ID}`; it is not posted. A message
that starts with `//` posts a literal `/`.

**Built-in commands** run in the relay as the person who typed them, through the same API and
rules as everything else: `/help`, `/me`, `/shrug`, `/join`, `/leave`, `/mute`, `/follow`,
`/topic`, `/describe`, `/invite`, `/kick`, `/remind`, `/pin`, `/dm`, `/policy`, `/emoji`,
`/search` (§10.2) and `/ask` (needs `ai_transforms`). Their names are reserved. What
they say back is in the result's `ephemeral` (Markdown, only for the caller).

**Registered commands.** Admins register workspace commands, and a channel's creator or an admin
registers commands limited to that channel, with `PUT /v1/chat/{ws}/commands/{name}`:

```jsonc
{ "description": "Deploy the app",                  // 1-200 characters
  "args": { "type": "object",                       // optional: a flat JSON Schema
            "properties": { "env": { "type": "string", "enum": ["staging", "prod"] },
                            "force": { "type": "boolean" } },
            "required": ["env"] },
  "usage": "<staging|prod> [force]",                // optional: made from args
  "handler": { "type": "topic" },                   // or webhook {url}, or mcp {url, tool, token?}
  "bot": "deploybot",                               // who answers: the caller, or a member with the bot role
  "channel": "ops" }                                // optional: only in #ops
```

`name` is `[a-z]([a-z0-9_-]{0,30}[a-z0-9])?`; a workspace has at most 100. The answer includes
a `secret` (`whsec_…`) on create and with `"rotate_secret": true`, and never otherwise.
`GET /v1/chat/{ws}/commands` lists them (and the built-ins); `DELETE` removes one. Arguments are
strings, integers, numbers or booleans (at most 16; enums of 1-50 values). The text is read
against them: `key=value` words set an argument, other words fill the remaining arguments in
order, the last string argument takes the rest, `"double quotes"` group words, and booleans take
`true|false|yes|no|on|off`. A text that doesn't fit is refused with `400` and the usage.

Running one needs the mechanism its handler type needs where it runs (§6): `user_commands`
(topic), `webhook_commands` or `mcp_commands`; all are off by default and unanimous. Then the
relay publishes a **`command` event** to the command topic `@ws/k_<name>`, with the caller as
`from`, `content_type` `application/json` and this message:

```jsonc
{ "command": "deploy", "text": "prod", "args": { "env": "prod" },
  "workspace": "acme", "room": "c_general", "channel": "general",   // or "dm": ID
  "thread": "01JD…",                                                 // if run in a thread
  "user": "alice",
  "response_url": "https://subetha.org/v1/chat/acme/commands/deploy/responses/01JD…?sig=…" }
```

The command topic is readable by the command's bot and the member who registered it, and only
the relay publishes `command` events. The result is `{"command", "id", "handler"}`: `id` is the
`command` event's id.

**Answering.** A handler answers with a **`response` event**, `{"chat": {"v": 1, "kind":
"response", "target": <command id>, "visibility": "ephemeral" | "in_channel"}}`, within 30
minutes and at most 5 times per command, in one of three ways:

- publish it to the command topic as the bot (any transport: HTTP, MQTT through `subetha-mqtt`,
  …);
- `POST /v1/chat/{ws}/commands/{name}/responses/{id}` with `{"message", "visibility"?,
  "content_type"?}` (or Slack's `{"text", "response_type"}`), as the bot;
- `POST` the same to the invocation's `response_url`, with no credential: its `sig` is
  `hex(HMAC-SHA256(secret, "subetha-response-v1\n" + id))`, and it answers as the bot.

`ephemeral` (the default) reaches only the person who ran the command, as an inbox notification
with `reason` `response` (priority 2; `chat.command` and `chat.response` are the ids,
`chat.by` the bot). `in_channel` is posted in the room (in the thread, if run in one) as the
bot; if that's refused, the caller gets the reason instead.

**Webhook handlers** get Slack's slash-command form (`command`, `text`, `user_name`,
`channel_name`, `team_domain`, `response_url`, `trigger_id`, …, plus `args` as JSON) as
`application/x-www-form-urlencoded`, signed like SubEtha webhooks with the command's secret in
`X-SubEtha-Signature`. They have 3 seconds; what they answer (Slack's JSON `{"text",
"response_type"}`, SubEtha's `{"message", "visibility"}`, or plain text) is the first response.
Redirects aren't followed. **MCP handlers** get `initialize` then `tools/call` of `tool` with the
arguments (or `{"text"}` without a schema), with `token` as a bearer token, and have 10 seconds;
the tool's text content is the response, `structuredContent.visibility` may say `in_channel`.
Handler URLs are https on public hosts. Their failures come back in the result's `error`, only
for the caller.

### 3.6 Files and media

A message carries up to 10 `attachments` (`name`, `url`, optional `size`, `type`, `expires`).
Chat adds media hints, all optional: `width` and `height` (pixels, for images and video),
`duration` (whole seconds, for audio and video; canonical JSON has integers only) and `poster`
(the URL of a still image for a video). ntfy clients read `attachment`, so the relay sets it to
the first of `attachments`.

- **Upload, then post.** `POST /v1/chat/{ws}/uploads?name=…` with the raw bytes (at most 15 MB)
  stores a pending file for the caller and answers its `url`. A post whose attachment `url` (or
  `poster`) names the caller's own pending upload in that workspace binds the file to the
  message; the relay then rewrites `name`, `size` and `type` from what it stored (the type is
  sniffed from the bytes, not taken from the client). A pending upload expires after an hour
  and is deleted by the relay's daily cleanup. Attachments with other URLs are kept as plain links.
- **Lifetime and payment.** A bound file lives as long as its message: it expires with the room's
  retention, and a delete purges it (§3.3). The poster pays `attachment_upload` per attachment;
  the workspace owner pays the file's rent and its downloads, like any topic attachment.
- **Serving.** `/file/{id}/{name}` serves images, audio, video, PDF and text inline and anything
  else (SVG included) as a download. It answers `Range` requests (`206`, or `416`) so players can
  seek. `?w=320` or `?w=640` returns a WebP thumbnail of a PNG, JPEG, WebP or AVIF image, made
  once and kept with the file (`chat_thumbnail`, paid by the file's owner); other types get the
  original.
- **Rendering.** Clients show only files the relay serves inline: images as thumbnails linking to
  the original, audio and video in players with `preload=metadata` that never autoplay
  (mechanism `autoplay_media`). Images at other URLs are not loaded (mechanism
  `external_images`); they render as links. Video posters are generated by the uploading client
  (no transcoding in v1).

### 3.7 Custom emoji

A workspace has up to 500 custom emoji. `PUT /v1/chat/{ws}/emoji/{name}` with a PNG, GIF or WebP
image of at most 128×128 pixels and 256 KB adds one (members and admins; not guests or bots);
`GET` lists them with their image URLs; `DELETE` removes one (its creator or an admin). Names
follow the `:shortcode:` rule (`[a-z0-9_+-]{1,64}`, not all digits) and may not shadow a system
emoji. Custom emoji images last as long as the workspace and are deleted with it. Renderers
resolve `:name:` to a custom emoji first (§4.3); a client that meets a name it doesn't know
should re-read the list, since emoji can be added at any time.

The system set is Unicode's emoji (without skin-tone variants) with Slack, GitHub and Emojibase
shortcodes, from Emojibase; the reference is `@subetha/sdk/chat` (`emojiForShortcode`,
`searchSystemEmoji`). Reactions (§3.4) use the `:shortcode:` form for system and custom emoji
alike, so the same emoji groups into one reaction whatever client sent it.

### 3.8 Link previews

`GET /v1/chat/{ws}/unfurl?url=…` returns a preview of a web page (`title`, `description`,
`site_name`, `image`) read from its Open Graph, Twitter card or HTML tags, or `unavailable` with a
reason. Previews are mechanism `link_unfurl` and stay off (`403`) until operators enable them.
The relay fetches only `http(s)` URLs on standard ports, never private, loopback or link-local
addresses or internal names, re-checks every redirect, and reads at most 512 KB of HTML within
5 s. Previews are cached for a day (an hour when unavailable); a miss costs `chat_link_preview`.
Clients don't load a preview's `image` unless `external_images` allows it.

## 4. SubEtha Markdown

`content_type: text/x-subetha-markdown`. A small, line-based dialect chosen to be reproduced
exactly in any language; parsers never fail (anything unrecognized is text). Output is an AST
(`vectors/chat/markdown.json`):

```
Doc     = { type: "doc", children: Block[] }
Block   = paragraph{children} | code_block{lang?, text} | quote{children: Block[]}
        | list{ordered, start?, items: Inline[][]}
Inline  = text{text} | strong | em | strike {children} | code{text} | link{url, children}
        | autolink{url} | mention{handle} | channel{workspace?, name}
        | message_ref{workspace?, channel, id} | emoji{name} | break
```

### 4.1 Blocks

Lines are split on `\n` (`\r\n` and `\r` are normalized first). In order of precedence:

1. **Code block**: a line `` ``` `` (up to 3 leading spaces, then an optional language
   `[A-Za-z0-9_+.#-]{0,32}`) opens it; a line of just `` ``` `` closes it, or the end of the
   message does. Content is verbatim.
2. **Quote**: consecutive lines starting with `>` (up to 3 leading spaces, then `>` and one
   optional space). The stripped lines are parsed as blocks, up to 4 levels deep; deeper `>`
   is text.
3. **List**: consecutive lines starting with `-`, `*` or `+` and a space (bulleted), or 1–9 digits,
   `.` or `)` and a space (numbered, `start` = the first number). The two kinds don't mix. Each
   item is one line of inline content; lists don't nest.
4. **Blank** lines separate blocks.
5. Otherwise a **paragraph** runs until a blank line or the start of another block. Each line is
   trimmed of spaces and tabs, and lines are joined with `break` nodes (a newline is a line
   break, as in chat).

There are no headings, tables, raw HTML or indented code blocks; `#` starts a channel reference.

### 4.2 Inlines

Inline content never spans lines. A line is scanned left to right for atoms; text between them
is collected; then emphasis is matched.

| Atom | Syntax | Rule |
|---|---|---|
| Escape | `\` + ASCII punctuation | The punctuation is literal text. |
| Code | `` `…` `` | A run of N backticks to the next run of exactly N; verbatim. Unclosed runs are text. |
| Link | `[text](url)` | `text` is non-empty and runs to the first unescaped `]`; `url` has no whitespace, ≤ 2048 bytes, and starts with `http://`, `https://`, `mailto:` or `subetha:` (case-insensitive). Text is parsed for code, emoji and emphasis only. Anything else is text. |
| Autolink | `http://…`, `https://…` | At a word boundary (not after a letter or digit), up to whitespace, `<` or `>`. Trailing `.,:;!?'"` are dropped, and a trailing `)` when the URL has more `)` than `(`. |
| Mention | `@handle` | Not after a word character, `@`, `.` or `#`. A handle (README §1.2, any case, folded to lower case) not followed by a word character or `@`. So `bob@example.com` and `@bob_x` are text. |
| Channel | `#name`, `#@ws/name` | Not after a word character, `&`, `#` or `/`. `name` starts with a letter (`#123` is text), case-folded; not followed by a word character. |
| Message ref | `#name/ID`, `#@ws/name/ID` | As a channel, then `/` and a ULID (upper-cased) not followed by a word character. |
| Emoji | `:name:` | Not after a letter or digit; `name` is `[a-z0-9_+-]{1,64}`, not all digits. Names are resolved by renderers (§4.3). |

Word characters are `[A-Za-z0-9_]`. `#@ws@host/…` is reserved for federation and stays text.

**Emphasis**: `**` (strong), `*` or `_` (em), `~~` (strike). A run of three or more `*`, two or
more `_`, or a single `~` is text. A delimiter can open if the next character isn't whitespace
and the previous one isn't a letter or digit; it can close if the previous character isn't
whitespace and the next isn't a letter or digit (so `2*3*4`, `snake_case` and `foo**bar**` are
text). Delimiters are matched with a stack: a closer pairs with the nearest earlier opener of the
same kind with something between them, and openers between the two become text. Unpaired
delimiters are text.

### 4.3 Rendering

- Renderers escape all text; they never emit HTML from the source.
- `emoji` names resolve to the workspace's custom emoji, then the system set; unknown names
  render as `:name:`.
- `channel` and `message_ref` render as chips with the channel's current name and privacy; one
  the viewer can't read renders as "private channel".
- `toPlainText` (in the reference) gives the plain form used by SMS, push and email subjects;
  its output is in the vectors.
- `extractRefs` gives the sorted, unique mentions, channels (`name` or `@ws/name`), messages
  (`channel/ID`) and emoji a message refers to.

## 5. Encrypted channels and DMs

A channel or DM can be end-to-end encrypted (README §5), chosen when it is created: `POST
…/channels` with `encrypted: true` (such a channel is private: its members are the people added to
it), or `POST …/dms` with `encrypted: true`, which opens the members' encrypted DM, a separate room
from their plain one (§2). Views carry `encrypted`. A DM's encryption is fixed; a channel's owner
(its creator) or an admin can change a channel's privacy and encryption later (§5.3).

- **Content is ciphertext.** In an encrypted room `post`, `reply` and `edit` events must carry
  `enc` (else `400 encryption_required`); a plain room refuses `enc` (`400 invalid_message`). The
  protected fields (README §5: text, title, content type, attachments, actions) are encrypted with
  the room key. Clients build the event themselves (it carries its own `id` and `time`, which the
  ciphertext is bound to) and send it as `envelope` to `POST …/messages` or `PATCH …/messages/{id}`.
- **Metadata stays in the clear**, so the relay can keep the room working: the `chat` header
  (threads, reply counts, edits, deletes, pins), `from` (authorship), and `chat.mentions` (so
  mentions still notify; they are only as honest as the sender's client). **Reactions** are not
  encrypted (`react`/`unreact` with `enc` are invalid), as in Matrix: the relay counts them.
- **History.** A stored encrypted message keeps the rest of its event as `sealed`; members decrypt
  `{ ...sealed, enc, message }`. Archive and export keep ciphertext.
- **Off in encrypted rooms**, because the relay would have to read content: server search (never
  indexed), feeds and incoming/outgoing webhooks (refused), commands, system commands included
  (`400 encryption_required`), link previews (clients don't ask the relay for them) and AI
  transforms. Notifications say "(encrypted message)". Files: a client encrypts a file itself
  before uploading it and carries its key inside the encrypted message; the reference web app sends
  text only to encrypted rooms.

### 5.1 Room keys

The room key is a 32-byte topic key (README §5) with a `kid`. The relay is its directory, not its
keeper:

1. **Devices.** A member registers each device (an Ed25519 key, README §1.3) with the workspace:
   `PUT /v1/chat/{ws}/me/devices/{device}` with `proof`, the device's signature (base64url) of
   `"subetha-chat-device-v1\n" + ws + "\n" + account id + "\n" + device id`. At most 10 per member.
2. **Sealing.** A member seals the key to members' devices (README §5.1) and stores the sealed copies
   with `PUT …/keys`; each must be for the room's topic and addressed to a device of a current
   member. The relay can't open them.
3. **Opening.** `GET …/keys` returns the copies sealed to the caller's devices (newest first) and
   every member's devices with the key ids each holds: whom to seal to.
4. **Who makes a key.** The first member to get the room ready makes the first key. A member's
   client that holds the current key seals it (and older ones it holds) to devices that lack them,
   so newcomers and new devices get it from whoever opens the room next.
5. **Rotation.** When someone leaves (or is removed from the workspace), or a member removes a device
   that held a key, the relay drops the copies sealed to those devices and sets `rotate_after`; the next client to get ready makes a new key
   for the devices that remain. A device no longer in the directory must not make or share one. Older messages stay readable with older keys. A room keeps its
   newest 50 key ids.

### 5.2 Bridges

A client that can't hold a device key (a remote-only MCP client) may use a **bridge**: a device of a
member, run by someone the member trusts, that encrypts and decrypts for the client. The relay
treats it as one more of the member's devices (§5.1) and never sees plaintext; the bridge and its
client do. A bridge is bound to a link (a verified AI-client connection acting as an existing
member, in one workspace) and is approved by that member:

1. **Request.** The linked connection sends `POST /v1/chat/{ws}/bridges` with `device` (an Ed25519
   device id), `endpoint` (an `https` URL, or `http` on localhost; absent for a local bridge),
   optional `name`, `hosting`, and `proof`: the device's signature (base64url) of
   `"subetha-chat-bridge-v2\n" + ws + "\n" + member handle + "\n" + device + "\n" + endpoint +
   "\n" + hosting` (`endpoint` is `""` when absent). `hosting` says where the bridge runs:
   `local` (a stdio process its AI client launched on the operator's device; no `endpoint`),
   `node` or `cloudflare` (the operator's own machine or Cloudflare account; `endpoint` required),
   or `other`. A request without `hosting` carries the v1 proof, of
   `"subetha-chat-bridge-v1\n" + ws + "\n" + member handle + "\n" + device + "\n" + endpoint`,
   and its hosting is unknown. The relay refuses devices that are already one of an account's
   devices or an active bridge, and connections that aren't linked in `ws`. The answer has a
   single-use `approval_url`, valid for 10 minutes, and a `plaintext` notice that names who sees
   plaintext for that hosting. The relay can't check the hosting; it shows the operator's signed
   claim.
2. **Verification code.** Both sides derive `code = base32(SHA-256("subetha-chat-bridge-code-v1\n"
   + device))[0..8]`, shown as `ABCD-EFGH`. The bridge shows it to its operator; the approval page
   does not show it, and approval requires the member to type it.
3. **Approval.** Only a session of the member's own account, outside an agent browser, approves,
   with `{confirm: true, plaintext: true, verification_code}`. The device joins the member's chat
   devices, so member clients seal room keys to it as to any device.
4. **Use.** The bridge signs requests with its device key (subetha-req-v2). The relay acts as the
   member, billing the link's sponsor under the connection's caps and the grant captured at
   pairing. It allows only the chat routes a bridge needs in `ws` and the member's inbox topic
   (else `403 bridge_chat_only`). On every request it checks the bridge, the link and the
   connection's revocation status, and channel membership applies as usual.
5. **Revocation.** The member, the sponsor, the connection or the bridge revokes it
   (`DELETE /v1/chat/bridges/{id}`, `DELETE /v1/chat/{ws}/bridge`); unlinking or revoking the
   connection does too. The device's chat-device entry and sealed keys are deleted and every
   encrypted room it held keys for gets `rotate_after`.

### 5.3 Changing privacy and encryption

`PATCH …/channels/{c}` with `private` and/or `encrypted`, by the channel's creator or an admin
(docs/chat-privacy.md explains each setting to members):

- **An encrypted channel is private.** `encrypted: true` on a public channel also makes it private;
  `private: false` on an encrypted channel is `400` (`code: encrypted_is_private`) unless the same
  request sets `encrypted: false`. #general's privacy and encryption don't change (`403`).
- **Privacy.** Private → public: every non-guest member of the workspace can read the whole
  history. Public → private: only the channel's members (`room_members`) can see it from then on.
- **Encryption on.** From then on the room takes content only as ciphertext (§5). The relay sets
  `rotate_after` to now, so the next member client makes a new key for the current members, and
  deletes sealed copies held by non-members. Earlier messages are unchanged (in the clear, in
  search and exports). The room's feeds are revoked and its webhooks disabled, and the answer
  counts them (`changed.feeds_revoked`, `changed.webhooks_disabled`).
- **Encryption off.** From then on the room takes content only in the clear: a client that missed
  the change and sends `enc` gets `400 invalid_message`, so it can't post in a form its user didn't
  expect. The sealed keys stay, and `GET …/keys` keeps serving them (with `encrypted: false`) so
  members can read the encrypted history. `rotate_after` is cleared, and no new key is made.
- **Announced.** Each privacy or encryption change is posted in the channel as a `system` event
  tagged `settings` (who, what it means, a link to the docs). Clients should refresh the channel
  on it. A client that saw a channel encrypted and finds it plain should tell its user and ask
  before the first plain post, because the relay (not only an owner) could flip the flag. Views
  carry `encryption_changed_at` and `encryption_changed_by`.

## 6. Mechanisms and layered policy

Each capability with abuse or cost potential is a **mechanism** in `chat-mechanisms.json`
(`id`, `title`, `description`, `risk`, `default`, `consent`). Four layers set each one:
**operator** → **workspace** → **channel** → **message**.

| State | Meaning |
|---|---|
| `forbid` | Off, and no lower layer can enable it. |
| `deny` | Off; a lower layer may enable it, with consent. |
| `allow` | On; a lower layer may turn it off. |
| `inherit` | Use the layer above (a missing entry means the same). The operator can't inherit; its missing entries use `default`. |

Evaluation, top-down from the operator's state:

- once `forbid`, lower settings are ignored (and reported as ignored);
- `forbid` or `deny` below replaces the state and clears any consent scope;
- `allow` below a `deny` enables it with **consent collected at that layer** (workspace or
  channel); `allow` below an `allow` changes nothing;
- a message can only narrow: its `allow` is ignored and validation reports it.

Consent rules (`consent`):

- `member`: the mechanism applies only to members who accepted it at the consent scope (e.g. only
  they get `@channel` SMS escalation or see adult content). Joining a channel or workspace whose
  policy has opt-ins means accepting them.
- `unanimous`: it applies to nobody until every current member of the scope has accepted.

Withdrawing consent takes effect at once. The operator can move any mechanism to `forbid`
globally as a kill switch. The relay enforces the effective state at publish and fan-out; clients
only reflect it.

### 6.1 Where the layers live

- **Operator**: set by the relay's operator (`PUT /v1/chat/operator/policy` with the
  `X-Operator-Token` header), audited, and public at `GET /v1/chat/mechanisms`. A change reaches
  every workspace within the relay's policy cache time (seconds). A relay that doesn't fetch link
  previews reports `link_unfurl` as `forbid` ("not set up on this relay").
- **Workspace** and **channel**: `GET`/`PUT /v1/chat/{ws}/policy` and
  `…/channels/{c}/policy`. Admins edit the workspace layer; a channel's creator or an admin edits
  the channel layer. A layer can't `allow` what a layer above forbids (`403`). Every change is
  announced in the channel as a `system` event (`#general` for workspace changes) and audited
  (`GET /v1/chat/{ws}/policy/audit`, admins).
- **Message**: `chat.deny` on a post, reply or edit, 1–16 distinct mechanism ids. It only narrows
  (e.g. `["link_unfurl"]`: no preview for this message).

### 6.2 Consent

Consent is per account, scope (workspace or channel) and mechanism, and is tied to the **version**
of the layer's setting: every change of that setting asks everyone again. Members accept with
`POST …/policy/consent {"mechanisms": [...]}` and withdraw with `DELETE
…/policy/consent/{mechanism}`. Whoever sets the `allow` that creates a consent need has accepted
it. `unanimous` counts every workspace member for the workspace scope and every joined member for
a channel. Joining a workspace, or joining a channel yourself, requires `accept` listing every
opt-in at that scope; without it the relay answers `409 consent_required` with `mechanisms` (id,
title, description, risk, consent). A member removed from the workspace loses their consents.

### 6.3 Enforcement

Every way into a chat topic — the chat API, `POST /`, ntfy-style publishes, MCP tools, ingest
webhooks, signed envelopes from edges, and scheduled posts when they fire — goes through one
check at publish time. A refusal is `403 mechanism_off` with `mechanism`, `decided_by`, `locked`
and, for an opt-in, `consent`. What is checked where:

| Mechanism | Checked |
|---|---|
| `mention_here`, `mention_channel` | Posts, replies and edits that mention `@here`, `@channel`/`@everyone`; fan-out notifies only members it applies to. |
| `paid_escalation` | Inbox fan-out: SMS, voice and WhatsApp subscriptions are skipped for members it doesn't apply to. |
| `link_unfurl` | Link previews (and per message, `chat.deny`). |
| `bots_post`, `agents_post` | Any publish by a member of kind `bot` or `agent`. |
| `video_upload`, `large_media` | Uploads and attachments: `video/*`, and files over 5 MB. |
| `custom_emoji_upload` | Adding workspace emoji. |
| `guests` | Inviting guests, making a member a guest, adding a guest to a channel. |
| `edit_after_reply`, `delete_others` | Editing a post that has replies; deleting someone else's message. |
| `scheduled_messages` | Scheduling, and again when the post fires. |
| `anonymous_post` | Always refused in v1. |
| `external_images`, `autoplay_media` | Clients (the relay doesn't serve them). |
| `user_commands`, `webhook_commands`, `mcp_commands` | Running a registered command, by its handler type, where it's run (§3.5). |
| `ai_transforms` | `/ask`. |
| Others | Reserved for features not yet built (shared channels, channel reminders, adult content). |

### 6.4 Rate limits

Alongside policy, a relay bounds how fast a member can act, per room for sending and per
workspace for the rest. A refusal is `429 rate_limited` with a `Retry-After` header and
`retry_after_s` in the body; a message with too many mentions is `400 invalid_message`. The
reference relay's defaults, which its operator can change:

| Limit | Default |
|---|---|
| Chat events (posts, replies, edits, deletes, reactions, pins) per member per room | 60 a minute, 20 at once; members of kind `bot` or `agent` 30 a minute, 10 at once |
| Members mentioned in one message | 50 |
| `@here`, `@channel`, `@everyone` per member per room | 10 an hour |
| New DMs a member opens | 100 a day |
| Invites a member makes | 50 a day; a workspace holds at most 200 open (`409 conflict` past it) |

Clients should wait `retry_after_s` before trying again and should not retry a `400`.

## 7. Permalinks

`https://<host>/chat/@<ws>/<channel>` links a channel, `…/<channel>/<ID>` a message, and
`…/<channel>/<ID>?reply=<ID>` a reply in its thread. IDs are upper-cased. In message text the same
targets are `#channel` and `#channel/ID` (§4.2), and `subetha:@ws/c_channel#ID` in native apps.

`<host>` is the relay's, or that of a chat app on an origin of its own. A relay may answer a permalink on
its host with a redirect to the same path and query on the app's.

## 8. Attention

Unreads, notifications, reminders and scheduled posts. The workspace keeps this state for each
member (one WorkspaceDO per workspace); channel and DM topics tell it about every stored post,
reply, system message and delete. REST paths are under `/v1/chat/{ws}` (OpenAPI tag `chat`).

### 8.1 Levels and unreads

Each member has a level per room: `follow` (the default), `mute` or `ignore`
(`PUT …/channels/{c}/level`, `…/dms/{dm}/level`, `{"level": …}`).

| Level | Unread count | Notified for |
|---|---|---|
| `follow` | yes | `@handle`, `@here`/`@channel`/`@everyone`, DMs, followed threads |
| `mute` | yes | `@handle` only |
| `ignore` | no | nothing |

`GET /me/unreads` returns the member's inbox topic and, for each channel they joined and each DM:
`unread` (main-list messages — posts, broadcast replies and system messages — after their read
cursor, not their own), `mentions` (unacknowledged `dm`, `mention` and `channel` notifications),
`threads` (unacknowledged `thread` notifications), `last_read`, `last_id` and `level`. A room
never read counts from when the member joined it. Deleted messages stop counting.

`PUT …/read` `{"id": ID}` moves the read cursor forward (never back) and acknowledges the
notifications about main-list messages up to `ID`; with `"thread": ROOT` it acknowledges that
thread's notifications up to `ID` instead and leaves the cursor. Posting in a room marks it read
up to the post; replying marks the thread read.

### 8.2 Notifications and thread follows

A post or reply notifies each member once, for the strongest reason: `dm` (every message in a DM
they're in), `mention` (`@handle`, if they can read the room), `channel` (`@here`, `@channel`,
`@everyone`: the room's joined members) and `thread` (a reply in a thread they follow). Never the
author; levels apply as in §8.1. Members follow a thread when they start it, reply in it or are
`@`-mentioned in a reply; `PUT|DELETE …/messages/{id}/follow` follows or unfollows the thread
`id` starts or belongs to (`GET` reads it).

A notification is a message the relay publishes to the member's **inbox topic**
`@ws/m-<handle>_inbox` (spec/protocol.md naming): only that member can read it, nobody can
publish to it, and `from` is `{"handle": "chat", "name": "SubEtha Chat", "kind": "gateway"}`.

```json
{ "topic": "@acme/m-bob_inbox", "title": "@alice mentioned you in #general",
  "message": "@bob can you look?", "content_type": "text/plain", "priority": 4,
  "tags": ["chat", "mention"], "click": "https://subetha.org/chat/@acme/general/01JD…",
  "chat": { "v": 1, "kind": "notify", "reason": "mention", "room": "c_general",
            "target": "01JD…", "by": "alice" } }
```

`title`s: `@x sent you a direct message`, `@x mentioned you in #c`, `@x notified #c`,
`@x replied to a thread in #c`, `Reminder`. `message` is the plain text (at most 500
characters; `(encrypted message)` for E2EE). `dm`, `mention` and `reminder` are priority 4;
`channel` and `thread` 3 (default). `chat.thread` is set for replies, and `click` is the
permalink (§7; DMs use `/chat/@ws/~<id>/…`). Reading the message (§8.1) acknowledges the inbox
message, which stops any escalation step not yet sent.

### 8.3 Routing

The member routes their inbox with ordinary subscriptions (`POST /v1/subscriptions` with their
own endpoint, `after_s`, `min_priority`), as for any topic: for example browser push at once and
SMS after five minutes unread for priority ≥ 4. Only the member may route their inbox — not even
the workspace owner, whose account owns the topic. The owner pays for publishing notifications
and for free transports; **SMS, voice and WhatsApp to the member's own endpoints are paid by the
member** (each reservation is made on their account), and need mechanism `paid_escalation`
(§6), which is off by default, plus the member's opt-in.

### 8.4 Reminders

`POST /me/reminders` with `text` and `at` (Unix seconds or RFC 3339) or `in_s`; with
`channel`/`dm` and `message_id` it is about a message the member can read, and `text` defaults to
that message's plain text. At `at` the relay publishes a `reason: "reminder"` notification
(`chat.reminder` is its id). `GET /me/reminders` lists pending ones (`?all=1` also fired ones),
`PATCH /me/reminders/{id}` changes the text or time (a new time on a fired reminder snoozes it),
`DELETE` removes it. Reminders are at most a year ahead, 200 pending per member; each is charged
`scheduled_publish` when created.

`GET /me/reminders.ics` is the pending reminders as an iCalendar feed (RFC 5545): one `VEVENT`
with a display alarm per reminder, `URL` set to the message's permalink. Calendar apps pass the
credential as `?auth=` (base64url of `Bearer <token>`).

### 8.5 Scheduled posts

A post with `send_at` (Unix seconds or RFC 3339) or `delay_s` is held instead of published:
`202` with `{id, room, at, message, state: "pending"}`. It is text only (no attachments), checked
by a dry run when scheduled, and charged `scheduled_publish` then; at `send_at` it is published
as the author, with the normal publish price. If that fails (the author left, the channel was
archived) the post is marked `failed` with the reason and the author gets a `reason: "scheduled"`
notification. `GET /me/scheduled` (`?all=1`) lists them; `DELETE /me/scheduled/{id}` cancels a
pending one. At most 100 pending per member.

## 9. Integrations

Feeds, webhooks and the lookup API let things that aren't chat apps read and write a workspace:
feed readers, scripts that already speak Slack, CI systems and editors. Each is gated by a
mechanism (§6): `feeds` (on, member consent), `incoming_webhooks` (on) and `outgoing_webhooks`
(off; a channel turning it on needs every member's consent, since it sends what they write to a
server the workspace doesn't run). A message with `chat.deny: ["feeds"]` stays out of feeds; one
with `["outgoing_webhooks"]` isn't sent to outgoing webhooks.

### 9.1 Feeds

A **feed** is RSS 2.0, Atom 1.0 or JSON Feed 1.1 of one room, one thread, the member's own inbox
(§8.2) or a saved search (§10.2). `POST /v1/chat/{ws}/feeds` with `{"channel"|"dm", "scope":
"room"|"thread"|"inbox"|"search", "thread"?, "query"?, "title"?}` answers `201` with the feed and, once only, its token and `urls`:

```
GET /v1/chat/{ws}/feeds/{token}/rss     application/rss+xml
GET /v1/chat/{ws}/feeds/{token}/atom    application/atom+xml
GET /v1/chat/{ws}/feeds/{token}/json    application/feed+json
```

The token (`sfeed_` + 32 base32 characters, stored hashed) is the only credential, because feed
readers can't sign in: it reads one room (or thread, or inbox), read-only, and is revoked with
`DELETE /v1/chat/{ws}/feeds/{id}`. A feed reads **as the member who made it**, like a history page
(§2.1): when they lose access to the room, leave or are removed, the feed stops (`404`). Reads are
charged like a history page or a search: to the workspace's owner. `GET /v1/chat/{ws}/feeds` lists your feeds (admins:
`?all=1`); a member has at most 50.

A feed holds the newest 50 posts and replies, newest first, each with its permalink (§7) as link
and id, the author's handle, the time, a title (the message's first line, at most 80 characters) and the message as HTML
(§4.3: mentions and channel references become links into the app, emoji become characters) and as
text. Deleted messages, system messages and messages that deny `feeds` are left out; encrypted
messages (§5) appear as "(encrypted message)". Responses carry an `ETag` (`If-None-Match` answers
`304`) and `Cache-Control: private, max-age=60`. A search feed holds the search's newest 50
results, read as its member (so only rooms they can still read), each with the snippet as HTML
(matches in `<mark>`); each fetch is a search (§10.2). Anonymous feeds of world-readable channels
are not offered yet.

#### 9.1.1 Feeds across workspaces

A **personal feed** covers every workspace its maker is in. `POST /v1/chat/me/feeds` with
`{"scope": "inbox"|"search", "query"?, "title"?}` makes one for their notifications (the default)
or for a search (§10.2.1, newest first); `GET /v1/chat/me/feeds` lists them and
`DELETE /v1/chat/me/feeds/{id}` revokes one. At most 50 per account. `me` is a reserved handle, so
it is never a workspace.

```
GET /v1/chat/me/feeds/{token}/{rss|atom|json}
```

The token (`pfeed_` + 32 base32 characters, stored hashed) is the only credential. It reads more
than a §9.1 token does, so treat it accordingly. The feed is read as its maker, at the time of the
read: it gains workspaces they join and loses those they leave. A workspace where the `feeds`
mechanism is off for them is left out, as are workspaces past the first 50; the feed's description
names each one left out and why. Each item's title starts with its workspace (`@acme: …`).

**The maker pays for every read**, in every workspace, under their own spending caps: one API
request for the feed, then per workspace either an inbox page (an API request and each message
delivered) or a search. No workspace's owner is charged. If the maker can't pay, the answer is
`402` (`403` past a spending cap), not an empty feed.

### 9.2 Webhooks

Webhooks belong to a channel, and post as a **bot** member (`bot`, a member's handle; default the
creator). The channel's creator or an admin adds them: `POST /v1/chat/{ws}/webhooks` with
`{"direction": "incoming"|"outgoing", "channel", "name"?, "bot"?, …}`. `GET …/webhooks`
(`?channel=`), `PATCH …/webhooks/{id}` (`name`, `bot`, `disabled`, `rotate`, and an outgoing
hook's settings) and `DELETE …/webhooks/{id}` manage them; a workspace has at most 100.

**Incoming.** The answer includes, once only, the hook's `url`,
`/v1/chat/{ws}/hooks/{token}` (`shook_` + 32 base32 characters; `rotate` issues a new one). It
takes what a Slack incoming webhook takes — JSON, or a form with a `payload` field — and posts it
unchanged in meaning:

- `text` in Slack mrkdwn becomes SubEtha Markdown: `*bold*` → `**bold**`, `_italic_`, `~strike~`
  → `~~strike~~`, `` `code` `` and code blocks, `<url|label>` → `[label](url)`, `<!here>`,
  `<!channel>`, `<!everyone>` → `@here` …, `<@U123|name>` → `@name`, `<#C123|name>` → `#name`, and
  `&amp;`/`&lt;`/`&gt;`. Characters that are Markdown in SubEtha but not in mrkdwn are escaped.
- `blocks` (section, header, context, divider, rich_text, image, actions and fields) replace
  `text`, as Slack shows them; legacy `attachments` (pretext, title, text, fields) follow.
- `thread_ts` set to a message id posts a reply in that thread.
- SubEtha's own `{"message", "content_type"}` is taken as is. `username`, `icon_*` and `channel`
  are ignored: the hook posts as its bot, in its channel.

It answers like Slack: `200 ok`, or `400 invalid_payload`, `400 no_text`, `404 no_service`
(unknown or deleted hook), `403 no_active_hooks` (disabled), `403 action_prohibited` (the bot
can't post, a mechanism refuses), `410 channel_is_archived`, `429 rate_limited`, as plain text.
The post is a publish by the bot, checked and charged like any other; an `Idempotency-Key`
header makes retries safe.

**Outgoing.** `{"url", "format": "subetha"|"slack", "kinds": ["post", "reply"], "triggers"?}`:
each post or reply in the channel whose
first word starts with one of the trigger words (case-insensitive; no triggers: every message)
is POSTed to `url` (https on a public host). Messages by members with role or kind `bot` never
trigger one, so answers can't loop. The `subetha` format is JSON:

```json
{"type": "chat.message", "webhook": "<id>", "workspace": "acme", "channel": "general",
 "id": "01J…", "kind": "post", "time": 1700000000, "user": {"account": "acct_…", "handle": "alice"},
 "message": "deploy prod", "content_type": "text/x-subetha-markdown",
 "permalink": "https://subetha.us/chat/@acme/general/01J…", "trigger_word": "deploy"}
```

The `slack` format is Slack's legacy outgoing-webhook form (`token`, `team_domain`,
`channel_name`, `user_name`, `text`, `trigger_word`, `timestamp`, `thread_ts`, …), where `token`
is the hook's secret. Every delivery carries `X-SubEtha-Webhook`, `X-SubEtha-Message-Id` and
`X-SubEtha-Signature` (HMAC-SHA256 of the body with the hook's `whsec_` secret, as for other
SubEtha webhooks), times out after 10 s and doesn't follow redirects. A JSON answer —
`{"text": …}`/`blocks` (converted as above) or `{"message", "content_type"}` — is posted as the
bot, in the thread for a reply. Failures (network, `5xx`, `408`, `429`) are retried after 10 s,
1 min, 5 min and 30 min; other `4xx` aren't. After 20 deliveries in a row fail, the hook is
disabled. Each delivery is `deliver_webhook`, charged to the hook's creator; `last_at`,
`last_status` and `failures` show how it's going.

### 9.3 Lookup and editors

`GET /v1/chat/{ws}/complete?q=#gen` completes what's being typed — `@member`, `#channel`
(`#@other/channel` in another workspace), `:emoji:`, `/command` or `/command` arguments
(`command_arg`, from a registered command's `args` schema or a built-in command's parameters) — for
the caller: channels they can see, members, system and custom emoji, the commands that work there.
With `?text=…&offset=N` it finds the token at a position in a draft (none inside code). It answers
`{kind, query, start, end, items: [{label, insert, detail?, description?, url?}]}`.

The reference editor support is `subetha-chat-lsp`, a language server for SubEtha Markdown
(completion from this API, including `/command` arguments; signature help for `/commands`; hover
for members, channels, emoji and commands; channel and message references as links to their
permalinks; warnings for unknown members, channels and emoji and for broad mentions), and a VS Code
extension with a TextMate grammar for `.subetha` and `*.subetha.md` files. `subetha chat post -e`
writes a message in `$VISUAL`/`$EDITOR`.

## 10. History, search and export

Chat history outlives a room's retention: past it, messages move to the room's **archive**
(§10.1), where history, threads, permalinks, search and export still find them. Two mechanisms
(§6) govern this, both on by default: `history_archive` (keep messages past retention) and
`search` (index messages for workspace search). Either can be turned off at any layer, and a
message can deny either (`chat.deny`).

### 10.1 Archive

- When a post, reply or system message passes the room's retention, the relay moves its current
  view — text, title, attachments, `from`, reactions, pin, reply count, edit time — into the
  room's archive: NDJSON segments in object storage (at most 500 messages or 512 KB each), with a
  small index kept in the room. Other events (edits, reactions, commands, responses) aren't
  archived; their effect is in the view. Where `history_archive` doesn't apply (or the message
  denies it), the message is dropped at retention, as without an archive.
- Reads merge both stores. `GET …/messages` pages across them in order (the same `before`,
  `after` and `thread` contract), `GET …/messages/{id}` finds either, and archived messages carry
  `"archived": true`.
- Archived messages are history: edits, reactions, unreactions, pins and unpins answer
  `409 conflict`. They can be deleted (by their author, or with `delete_others`): the tombstone
  shows at once, the segment is rewritten without the message within minutes, and its attachments
  are deleted. A thread whose root is archived still takes replies; its `reply_count` counts both.
- Attachments of archived messages no longer expire; their bytes count as archive storage.
- The workspace owner pays `chat_archive_mb_day` for the archive's segments and attachments, each
  day, and one `chat_history_page` for each read that reaches the archive. While the owner can't
  pay, reads that reach the archive answer `402 insufficient_balance` and nothing more is archived
  (messages stay in the room until it's paid).
- Deleting a room or workspace deletes its archive and its search entries.

### 10.2 Search

```
GET /v1/chat/{ws}/search?q=…&sort=recent|relevant|semantic&limit=20&cursor=…
→ {"results": [{"id", "channel"|"dm", "thread"?, "kind", "time", "from": {"account", "handle"?},
                "snippet", "marks": [[start, end], …], "permalink"}],
   "has_more", "cursor"?, "sort", "query"}
```

The query language (the SDK's `parseSearchQuery`):

| Write | Finds |
|---|---|
| `deploy failed` | messages with every word (case and accents ignored) |
| `"rolling back"` | the phrase |
| `deploy*` | words starting with `deploy` (two characters or more) |
| `-staging` | leaves out messages with the word |
| `in:#ops` | in that channel |
| `in:@acme`, `in:@acme/#ops` | in that workspace; in that channel of that workspace |
| `from:@ana`, `from:me` | by that member (repeat for any of several) |
| `with:@ana`, `with:me` | in DMs that include that member (repeat: DMs that include every one) |
| `mentions:@ana`, `mentions:me` | that mention that member (repeat for any of several); `mentions:here`, `mentions:channel`, `mentions:everyone` for the keywords |
| `to:me` | that mention you, or say `@here`/`@channel`/`@everyone` in a room you're in |
| `on:2026-03-01`, `during:2026-03`, `during:2026` | on that UTC day, month or year (`today`, `yesterday` too) |
| `before:2026-03-01`, `after:2026-03-01` | before that day; after it (from the next day) |
| `has:link`, `has:file` | with a link; with an attachment |
| `has:image`, `has:video`, `has:audio`, `has:pdf` | with an attachment of that kind (by its `type`; by its name's extension when `type` is missing or `application/octet-stream`) |
| `is:thread`, `is:root` | replies in threads; messages that aren't replies |
| `is:dm`, `is:channel` | in DMs; in channels |
| `is:system` | system messages (policy and settings changes) |

Repeated `in:` qualifiers, of any form, find messages in any of the places they name; so do
repeated `from:` and `mentions:`. Repeated `has:` values all apply. `is:thread` with `is:root`, or `is:dm` with `is:channel`, narrows nothing.
`with:` finds only DMs. Different qualifiers narrow together. Handles are those of the workspace
searched.

Other `key:value` words (URLs, times) are searched as text. A query that can't be read answers
`400 bad_request` saying what (`has:gif`, `to:` anyone but `me`, a bad date, an unknown `in:`
channel or `from:`/`with:`/`mentions:` member). In a workspace's search, `in:@` another workspace answers `400` unless another `in:`
names somewhere in this one; `in:@` this workspace searches all of it. `in:` a channel where search
is off answers `403 mechanism_off`. A query without words or filters finds nothing. A search
feed's query (§9.1) is checked the same way when the feed is made.

- **Scope.** A member searches the channels they can see (public ones whether or not they
  joined, private ones they're in) and DMs they're in, where `search` applies to the room. A token
  searches only the rooms its subscribe scopes cover.
- **What's indexed.** Posts, replies and system messages: their text as plain text (§4), title
  and attachment names; who it mentions (`chat.mentions`, §3.2); and its attachments' kinds. Not
  encrypted messages (§5), deleted ones, or ones that deny `search`. Edits replace a message's
  entry, mentions included, and deletes remove it; archived messages stay searchable. Rooms indexed
  before mentions and attachment kinds (index version 2) or `ai_transforms` denials (version 3) were re-send their messages, hot and
  archived, a batch a minute from the room's next activity; until a room finishes, `mentions:`, `to:` and the new `has:` kinds
  may miss its older messages.
  Indexing follows a post within about a second; messages posted while `search` was off aren't
  indexed later.
- **Order.** `recent` (the default) is newest first, paged with `cursor`; `relevant` ranks by
  BM25 and pages up to 1,000 results deep. Snippets are about 24 words around the matches, with
  `marks` as `[start, end)` character offsets.
- **Cost.** The workspace owner pays: `chat_search_index` per message new to the index (not for
  edits or re-indexing),
  `chat_search_mb_day` for the index each day, and `chat_search_query` per search (members pay
  only the API request). While the index's rent is unpaid, searches answer `402
  insufficient_balance`.

The same search is the `/search` command (its first ten results, for the caller), the
`chat_search` MCP tool, and a feed (§9.1).

#### 10.2.1 Across workspaces

```
GET /v1/chat/search?q=…&sort=recent|relevant&limit=20&cursor=…
→ {"results": [{"workspace", "id", "channel"|"dm", …}], "has_more", "cursor"?, "sort", "query",
   "searched": ["acme", "home"],
   "skipped": [{"workspace", "reason": "search_off"|"insufficient_balance"|"spend_cap_exceeded"|"too_many"|"unavailable"}]}
```

The same query, run in every workspace the caller is a member of (an AI client linked to existing
members, in those members' workspaces too), and merged. Each result names its `workspace`.

- **Which workspaces.** All of the caller's, narrowed by `in:@workspace` (and `in:@workspace/#channel`).
  A token searches only the workspaces its scopes cover; the others aren't searched or named.
  `in:@` a workspace the caller isn't in answers `400`. One search covers at most 50 workspaces,
  by name; the rest are `skipped` as `too_many`.
- **Rooms and qualifiers.** Each workspace decides which of its rooms the caller can search, as in
  §10.2. Handles are looked up in each workspace: `from:me` is the caller's handle in each. A name
  that exists only in some workspaces (`in:#ops`, `from:@ana`) narrows the search to those; one that
  names nothing in any searched workspace answers `400`, before anything is charged.
- **Skipped.** A workspace where search is off for every room the caller would search is
  `search_off`. One whose owner can't pay is `insufficient_balance` or `spend_cap_exceeded`.
  Any other failure is `unavailable`. `searched` lists the workspaces the search covers, matched or
  not. Both lists stay the same on every page of one search.
- **Order and paging.** `recent` merges the workspaces' results by message time, exactly.
  `relevant` merges each workspace's BM25 scores; because each workspace has its own index, the
  order across workspaces is approximate. Like §10.2, it pages up to 1,000 results deep. The cursor is
  tied to the query and order: with another query or order it answers `400`. Access is checked again
  on every page: a workspace the caller has left drops out.
- **Cost.** The caller pays one API request. Each workspace asked for a page charges its owner one
  `chat_search_query`, whether or not its part finds anything (the query costs the same either
  way). A workspace with no more results isn't asked again.

The `chat_search` MCP tool searches across workspaces when `workspace` is left out, and
`subetha chat search --all QUERY…` from the CLI.

#### 10.2.2 By meaning

`sort=semantic` finds the messages closest in meaning to the query's words, whatever words they
use: `GET /v1/chat/{ws}/search?q=server+outage&sort=semantic`.

- **Off by default.** Only the workspace's owner turns it on or off, with `PATCH /v1/chat/{ws}`
  `{"semantic_search": true}` (`403 forbidden` for anyone else, admins included). Every member sees
  the setting in the workspace's record. Where it's off, the search answers `403 mechanism_off`. A
  relay without a model answers `400 unsupported` to turning it on.
- **What the model sees.** The first 2,000 characters of each indexed message (§10.2) and of each
  query's words, sent to Cloudflare Workers AI (`@cf/baai/bge-m3`). Never: end-to-end encrypted
  rooms; rooms where `search` is off; rooms where `ai_transforms` is `forbid`; messages that deny
  `search` or `ai_transforms`. The `ai_transforms` mechanism's consent isn't asked for: the owner's
  setting is the decision.
- **The index.** The newest 20,000 messages that qualify. Turning it on queues the ones already
  there, newest first; new and edited messages follow within a few seconds, or an hour after the
  model fails or the owner can't pay. Deleting a message deletes its embedding. Turning it off
  deletes every embedding at once. A room that stops qualifying isn't searched from then on, and its
  embeddings are deleted within a day.
- **Query and results.** Filters and `-exclusions` apply as in §10.2; a query of only filters answers
  `400`. One page, up to `limit` (100), closest first, with no `cursor` and no `marks`. The closest
  messages are always returned, even when none is close. One workspace at a time: §10.2.1 refuses
  `semantic`.
- **Cost.** The owner pays `chat_semantic_index` per message embedded (an edit embeds again),
  `chat_semantic_query` per search instead of `chat_search_query`, and the embeddings' part of
  `chat_search_mb_day` (about 1 KB a message). Each is held before the model is called and
  returned if the call fails (`503 provider_unavailable` for a query).

### 10.3 Export

- `GET /v1/chat/{ws}/channels/{c}/export` (or `…/dms/{id}/export`) streams every post, reply and
  system message of the room as NDJSON (`application/x-ndjson`), oldest first, archived ones
  included: each line is the message's view, as history shows it, plus `seq` (its order in the
  room). `?format=json&limit=1000&cursor=…` pages the same list as `{messages, has_more,
  cursor?}`.
- `GET /v1/chat/{ws}/export` streams every room the member can read, one after another, each line
  naming its `channel` or `dm`. A room that can't be read (or whose archive is unpaid) is one line
  `{"channel"|"dm", "error", "message"}`, and the export goes on.
- Exports are charged like history reads (§2.1), the archive part like §10.1.
