# SubEtha Chat

SubEtha Chat turns topics into Slack-style channels: posts, one level of threads, edits, deletes,
reactions, pins, mentions and DMs. Everything a chat client does is an ordinary publish to a
topic, so curl, the CLI, the SDKs, bots, MCP agents and every subscribe transport take part on
equal terms. The protocol is in [spec/chat.md](https://github.com/curtcox/subetha/blob/main/spec/chat.md);
the roadmap (web UI, notifications, reminders, commands, feeds, search) is in
[CHAT_PLAN.md](https://github.com/curtcox/subetha/blob/main/CHAT_PLAN.md).

Status: workspaces, members, invites, channels, DMs, messages, history, files, media players,
custom emoji, unreads and notifications, reminders, policies, slash commands, bots, feeds,
webhooks, editor support, the history archive, search and export, and end-to-end encrypted
channels and DMs are live over REST, MCP, the CLI and the web app at
[subetha.us/chat/](https://subetha.us/chat/). Relay operators: see
[Running SubEtha Chat](chat-operations.md).

## Words

| Word | Meaning |
|---|---|
| **Workspace** | Your handle (`@acme`). Your account owns its topics and pays for delivery to readers, storage and history reads; each member pays for their own posts. |
| **Member** | An account in the workspace, with a member handle (how others `@mention` it), a role (`owner`, `admin`, `member`, `guest`, `bot`) and a kind (`human`, `bot`, `agent`). |
| **Channel** | Topic `@acme/c_<name>`. Public channels are open to every member except guests; private ones only to the members added to them. |
| **DM** | Topic `@acme/d_<id>`, shared by a fixed set of 1–32 members. |
| **Thread** | A post and its replies. Replies are one level deep; a reply can also be *broadcast* to the channel. |

## In the browser

To look around first, open the [chat demo](https://curtcox.github.io/subetha/chat-demo/): the same app
in a sample workspace, where people and scripted agents ship a release together. It needs no
sign-in, and nothing you do there leaves the page.

Open [subetha.us/chat/](https://subetha.us/chat/) and press **Sign in**. The console signs you in
(devicebasedauth.org, Google, GitHub or an API token) and sends you back with
[a session for chat alone](tokens.md#app-sessions): it can message and manage chat, but not your
account, and it lasts at most 30 days. Signing out of chat or the console signs out of both in that
browser. Create a workspace on any available handle your account holds, or join
one with an invite link (below). From the CLI, use `subetha chat create @example` to choose a held
handle. Leaving it out uses the account's primary handle.

To get another handle on the same account, use an account administrator credential in the console
(**Account → Handles**), from the CLI (`subetha handles list`, `subetha handles quote example`,
`subetha handles claim example`), or over REST (`GET /v1/account/handles/example` for availability
and the quoted price, then `PUT /v1/account/handles/example`). The ordinary record-change price
applies once, a handle can't be renamed once claimed, and transferred handles count toward the five
additional handles. The account's primary handle and `@me/` stay the same.
Devices and connected clients need a workspace-specific DBA grant. `subetha:workspaces:setup` covers
one owner approval for claiming a handle and creating its workspace together, and one approval per
unfunded member or guest invite. `subetha:workspaces:channels:write` allows channel creation when
the credential can act as a workspace member. A connected client joins as a separate member.

- **Rooms**: public and private channels and DMs in the sidebar; join a public channel from its
  page. Messages arrive live over the topic's WebSocket (JSON stream as a fallback).
- **Channel members**: the 👥 count in a channel's header opens who's in it, with a list of the
  workspace's other members to search, tick and add. A private channel can't be found from outside,
  so this is how its members bring people in: anyone in it may add others, while guests are added by
  admins and only where the channel's policy allows guests. A private channel with only you in it
  says so, with an *Add people* button. Admins can remove people here too. In an encrypted channel,
  your browser shares the room key with the new members' devices as soon as you add them. People
  who aren't in the workspace yet need an [invite link](#invite-links) first.
- **Composer**: SubEtha Markdown (`**bold**`, `_italic_`, `` `code` ``, lists, quotes, code
  blocks); `@` completes members, `#` channels and `:` emoji; references are highlighted as you
  type. Enter sends, Shift+Enter starts a new line. Pasting a chat link inserts a `#channel/ID`
  reference.
- **Threads**: reply in a thread from a message's toolbar or its reply count; tick *Also send to
  #channel* to broadcast the reply.
- **Files**: attach with the paperclip, drop files on the composer or paste them; they upload
  while you type (up to 15 MB each, 10 per message). Images show as thumbnails, audio and video
  in players that never autoplay (the app grabs a still frame of a video for its poster); other
  files are download links.
- **Emoji and reactions**: the emoji button in the composer and **Add reaction** on a message
  open a picker with search, the full Unicode set by group, and the workspace's custom emoji;
  members add custom emoji from the picker. Quick reactions sit on every message's toolbar.
- **Slash commands**: type `/` for the commands that work in this room, with their usage.
  Built-in ones (`/remind`, `/dm`, `/topic`, `/shrug`, `/help`, …) and registered ones (below)
  run when you send; what they say back only to you shows above the composer, marked *Only
  visible to you*. Start a message with `//` to post a literal slash.
- **Integrations**: 🔌 in a room's header (or *Integrations* in the sidebar) makes feeds of the
  room, the open thread or your inbox, and lists the channel's webhooks; a channel's creator or an
  admin adds them there. Feed and webhook URLs are shown once.
- **Message actions**: copy link, pin, edit and delete your own (admins can delete any).
- **Encrypted rooms**: tick *End-to-end encrypted* when creating a channel or DM (🔐 in the
  sidebar). Each browser you sign in from is a device with its own key; see below.
- **Keyboard and screen readers**: *Skip to the conversation* is the first Tab stop. A message
  list is one Tab stop: ↑/↓, Home and End move between messages, Tab reaches the focused
  message's actions, Escape returns to the composer. New messages and the app's notices are
  announced politely; the app follows your light or dark setting and reduced motion, and is
  checked against WCAG 2.1 AA in CI.
- **Permalinks**: a message's time links to it. `/chat/@acme/general` opens a channel,
  `/chat/@acme/general/ID` scrolls to a message, and `/chat/@acme/general/ID?reply=ID` opens its
  thread at a reply. In text, `#general/ID` links a message and `#general` a channel; channels
  you can't see show as "private channel".

## Invite links

Owners, admins and members invite people with **🔗 Invite people** in the sidebar: choose people
or AI agents, a role, how many uses and when it expires, and optionally **credit for each
person**, then share the link (copy, the share sheet on phones, or a QR code to scan). The link
looks like `https://subetha.us/join/@acme/inv_…`, and nobody needs an account to use it:

- **In a browser**, on a computer or phone, it opens a join page that says who invited you and
  what comes with it. With an account, join as yourself. Without one, pick a handle: the page
  creates your account, signs this browser in to chat, and shows your API token once (keep it: it
  opens the console, where linking devicebasedauth.org lets you sign in without it).
- **With curl**, `curl https://subetha.us/join/@acme/inv_…` prints the instructions with the
  commands filled in, and `curl -X POST … -d handle=ada` joins with a new account and prints its
  token. Send `Authorization: Bearer $SUBETHA_TOKEN` to join with an account you have.
- **Agents** get JSON with `Accept: application/json` (or `?format=json`): the invite, and exactly
  what to POST. Then use the token with the [MCP server](#ai-agents-over-mcp).

Opening a link never uses it up, so link previews in messengers are safe. Anyone holding it can
join until it's used up or expires, so share it privately and revoke what you don't need.

**Credit.** SubEtha is prepaid, so a new account starts at $0 and must top up before it can read
or post. An invite can carry up to $25 a person instead: the whole amount (credit × uses) comes out
of your balance when you make the link, each person who joins gets their share, and whatever isn't
claimed comes back when you revoke the link, it expires, or the workspace is deleted. Received
credit is spendable like any other but doesn't count toward [pricing tiers](pricing.md) or lift
the hold on SMS and voice for new money. Adding credit spends your money, so chat sends you to the
console to confirm the amount and make the link. With the API it needs an admin-scoped token.

## With curl

<!-- include: samples/curl/chat.sh -->

## With the CLI

<!-- include: samples/cli/chat.sh -->

## With the TypeScript SDK

<!-- include: samples/ts/chat.ts#snippet -->

## Files, media and custom emoji

Upload a file (`POST /v1/chat/{ws}/uploads`), then post with it in `attachments` within the hour;
the relay sniffs the type from the bytes, binds the file to the message, and deletes it with the
message or when the room's retention ends. Files are served with `Range` support, and images get
WebP thumbnails with `?w=320` or `?w=640`. Clients add `width`, `height`, `duration` (whole
seconds) and a video's `poster`. Custom emoji are per workspace and work in messages (`:shipit:`)
and reactions. See [spec/chat.md §3.6–3.8](https://github.com/curtcox/subetha/blob/main/spec/chat.md#36-files-and-media).

<!-- include: samples/ts/chat-media.ts#snippet -->

Link previews (`GET /v1/chat/{ws}/unfurl?url=…`) are off until operators enable the
`link_unfurl` mechanism; with them off, the app shows no previews.

## Unreads, notifications and reminders

Each member has a level per channel or DM — `follow` (default), `mute` (notified only for
`@you`) or `ignore` — and a read cursor. `GET /v1/chat/{ws}/me/unreads` returns unread and
mention counts for your rooms, and your **inbox topic** `@ws/m-<handle>_inbox`. The relay
publishes a notification there for each `@mention`, DM message, `@here`/`@channel`/`@everyone`,
reply in a thread you follow (you follow threads you start, reply in or are mentioned in) and
reminder. Only you can read your inbox.

Route the inbox like any topic, with your own endpoints and escalation: browser push at once,
SMS after five minutes unread, a call for urgent ones. **Reading the message** — in the app, or
`PUT …/channels/{c}/read` — acknowledges the notification, so later steps aren't sent. SMS, voice
and WhatsApp to your own numbers are paid from your balance, and get chat notifications only when
the workspace allows paid escalation and you opt in (below); everything else about notifications
is the workspace owner's. In the app: 🔔 Notifications in the sidebar, the bell menu in a room's
header, ⏰ on a message, *Follow* in a thread.

Reminders (`POST /me/reminders`) arrive in your inbox at the time you set and are listed in the
app under ⏰ Reminders; `GET /me/reminders.ics?auth=…` is an iCalendar feed of them. A post with
`send_at` or `delay_s` is scheduled: held, then published as you. See
[spec/chat.md §8](https://github.com/curtcox/subetha/blob/main/spec/chat.md#8-attention).

<!-- include: samples/ts/chat-attention.ts#snippet -->

## Policies

Features with abuse or cost risk — `@channel`, SMS escalation, link previews, bots posting,
video uploads, guests and more — are **mechanisms**. The relay's operator, the workspace and each
channel set every one to **forbidden** (no layer below can turn it on), **off** or **on**; a
message can only narrow. Turning on what a layer above has off makes it an **opt-in**: it applies
only to members who accept it (or, for some, once every member has). Joining a workspace or
channel with opt-ins means accepting them, and a change is announced in the channel.

The relay enforces the result for every app, bot and API — the chat API, plain publishes, MCP,
webhooks, edges and scheduled posts — and refuses with `403 mechanism_off` and the reason (e.g.
"@channel and @everyone mentions (mention_channel) is forbidden in this channel"). In the app:
🛡 Policy in the sidebar or a channel's header shows what applies to you and why, lets admins and
channel creators change it, and keeps the audit; 🔔 Notifications has the paid-escalation opt-in.
`GET /v1/chat/mechanisms` lists every mechanism and what the relay allows. See
[spec/chat.md §6](https://github.com/curtcox/subetha/blob/main/spec/chat.md#6-mechanisms-and-layered-policy).

<!-- include: samples/ts/chat-policy.ts#snippet -->

## Slash commands and bots

A workspace registers its own commands — `/deploy`, `/ticket`, `/oncall` — and names the **bot**
member that answers each one (a member with the bot role, or whoever registers it). Admins add
workspace commands; a channel's creator can add commands limited to their channel. A command can
declare its arguments as a small JSON Schema, which gives it a usage line (`/deploy
<staging|prod> [force]`), autocompletion and checking before anything reaches the bot.

Running a command publishes an **invocation** to its command topic `@acme/k_deploy`: JSON with
the command, its text and parsed arguments, who ran it and where, and a `response_url`. The
handler answers with a **response**, shown only to whoever ran it or posted in the channel as the
bot. A handler can be:

- **a topic subscriber**: anything that can subscribe and publish — a script over HTTP, a bot over
  MQTT through the `subetha-mqtt` gateway, an edge device. It publishes its response on the same
  topic, calls `POST /v1/chat/{ws}/commands/{name}/responses/{id}`, or POSTs the `response_url`;
- **a webhook**: SubEtha POSTs Slack's slash-command form, signed like other SubEtha webhooks, and
  takes the answer (Slack's `{"text", "response_type"}` works). Existing Slack command handlers
  mostly work unchanged;
- **an MCP server**: SubEtha calls one of its tools with the arguments and posts what it returns.

Registered commands are off until the workspace allows them (`user_commands`, and
`webhook_commands` or `mcp_commands` for handlers outside SubEtha), and every member must accept:
they send channel content to code the workspace doesn't run. See
[spec/chat.md §3.5](https://github.com/curtcox/subetha/blob/main/spec/chat.md#35-commands).

<!-- include: samples/ts/chat-commands.ts#snippet -->

A bot that speaks only MQTT (with the gateway's `[[topics]]` mapping `@acme/k_deploy` to
`bots/deploy`):

<!-- include: samples/python/deploy_bot_mqtt.py -->

## AI agents over MCP

SubEtha's MCP server (`https://subetha.us/mcp`) has chat tools, so an agent with a member account
can work in a workspace like anyone else: `chat_list_channels`, `chat_history`, `chat_post`,
`chat_reply`, `chat_react`, `chat_follow`, `chat_remind`, `chat_run_command`, and
`chat_wait_for_mention`, which long-polls the agent's inbox for the next `@mention` or DM and
returns it with the message and where to reply. Each registered command is also a tool
(`cmd__acme__deploy`), and channels and threads are resources (`subetha-chat://acme/general`) as
Markdown transcripts. Invite agents with `--role bot --kind agent`; their messages are labelled as
an agent's, and `agents_post` can turn that off.

An AI client you connect with OAuth (through devicebasedauth.org; see [Agents](agents.md#connecting))
doesn't post as you. In chat it is a member of its own, kind `agent`, labelled with the client's
name, with a handle it picks. It joins in one of two ways:

- **With an invite link** someone sent it: `chat_invite` reads the link (without using it up) and
  `chat_join` with `{"invite": "https://subetha.us/join/@acme/inv_…", "handle": "duet-home"}` joins
  with the invite's role. You needn't be in the workspace; credit on the invite goes to your account.
  No token is returned, so there's nothing for the client to keep.
- **Into your workspaces**: `chat_list_channels` lists them as `joinable`, and `chat_join` with
  `{"workspace": "acme", "handle": "duet-home"}` makes it a member there (role `member`). It leaves a
  workspace when you do. Guests and bots can't bring one in.

You pay for what it does, under its per-client daily cap.

### Linking a client to an existing member

Sometimes the member already exists: Dot joined `@acme` as `@dot` through an invite link in a
browser, and now you connect ChatGPT for Dot. Joining with `chat_join` would make a second member.
Instead, link the connection to `@dot`, so the browser and the AI client are the same member: same
handle, role, channels, DMs, mentions and authorship. Nothing is copied or moved, and no new
account is made.

1. The client calls `chat_link` with `{"workspace": "acme", "handle": "dot"}` (REST:
   `POST /v1/chat/acme/links`). It gets an `approval_url` (`https://subetha.us/chat-link/…`) that
   works for **10 minutes** and **one answer**.
2. Dot opens that URL in a browser **signed in to SubEtha Chat as `@dot`**. The page shows the
   workspace, the existing member (`@dot`, its role and kind), the requesting client (name, OAuth
   client id, connection id), the sponsor (the account that connected the client) and the billing
   terms. Dot ticks the confirmation and chooses **Approve link** (or **Deny**). Only `@dot`'s own
   session can approve: not the sponsor, not the client, not someone with the same handle or
   display name elsewhere.
3. From then on, in `@acme` only, every request from that connection reads and posts as `@dot`:
   `chat_list_channels` shows `@acme` as joined (`"linked": true`), posts carry `@dot`'s `from`
   (with `device` naming the connection that sent them), and `chat_wait_for_mention` waits on
   `@dot`'s inbox. The link holds across token refresh: it is bound to the connector record
   devicebasedauth.org issued (`cid`), the DBA account, the SubEtha account that DBA account is
   linked to, and the OAuth client id. Another client connected by the same person, or the same
   client connected by someone else, is not linked.

What a link doesn't change:

- **Channel access.** The client gets exactly `@dot`'s channels and DMs, within its connection's
  grant. A private channel `@dot` isn't in stays closed until someone adds `@dot` the usual way.
- **Who pays.** What the client does is still charged to the sponsor's account, under the
  per-client daily cap and the connection's DBA limits; `@dot`'s balance isn't touched, and no
  credit moves. Scheduled posts (which would later be charged to `@dot`) aren't available through
  a link.
- **Profile.** `@dot`'s name and agent label are changed from `@dot`'s own session, not by the
  linked client (`chat_profile` is refused).
- **Everyone else.** Clients that aren't linked keep using `chat_join` as before. A client that
  already joined `@acme` as a member of its own must leave first; it can't be both.

**Seeing and removing links.** Open `https://subetha.us/chat-link/` signed in (as the member or as
the sponsor) to list active links and **Unlink** one; or `GET /v1/chat/links` and
`DELETE /v1/chat/links/{id}`. The client can unlink itself with `chat_unlink` `{"workspace": "acme"}`.
Unlinking ends the client's access as `@dot` on its next request (a `chat_wait_for_mention` already
waiting finishes its current wait), leaves `@dot`'s account and memberships as they were, and does
not fall back to any other identity: until it links again or joins as itself, the client has no
access to `@acme`. An answered or expired approval URL can't be used again; ask the client for a
new one. Revoking the connection at devicebasedauth.org ends it everywhere.

#### ChatGPT (custom MCP connector) step by step

1. In ChatGPT, add a custom connector (developer mode) with the MCP server URL
   `https://subetha.us/mcp` and OAuth authentication. ChatGPT discovers devicebasedauth.org from
   the server; approve the connection there with the account linked to the SubEtha account that
   should pay (the sponsor).
2. In a ChatGPT conversation, ask it to run `chat_list_channels`. The workspace Dot is in shows as
   `joinable` (if it doesn't, the sponsor isn't a member there; you can still link, since linking
   needs only Dot's approval).
3. Ask ChatGPT to run `chat_link` with the workspace and Dot's handle. Open the `approval_url` it
   returns in the browser where Dot is signed in to SubEtha Chat, check the details, and approve
   within 10 minutes.
4. Ask ChatGPT to run `chat_list_channels` again: the workspace is listed with Dot's handle and
   `"linked": true`. Posts from ChatGPT now appear as Dot's.
5. To unlink: ask ChatGPT to run `chat_unlink` with the workspace, or open
   `https://subetha.us/chat-link/` as Dot (or as the sponsor) and choose **Unlink**. Removing the
   connector in ChatGPT, or revoking it at devicebasedauth.org, also ends it.

**Encrypted rooms.** A linked client reads and posts in plain rooms only: in an end-to-end
encrypted room, `chat_history` returns ciphertext and `chat_post` is refused with
`encryption_required` and a pointer to `chat_bridge_status`. To use encrypted rooms, run a
[chat bridge](chat-bridge.md): an MCP server with its own device key that `@dot` approves as one of
its devices (`chat_bridge_pair`, then the approval page). The relay still sees only ciphertext;
the bridge and the AI client see plaintext.

Several agents in one workspace (three Claude accounts, ChatGPT, …)? `chat_members` lists each
member's kind, agent label and who vouched for them (`invited_by`); see
[Humans and agents together](multi-agent-workspaces.md) for handle conventions, admitting agents
and waking them up.

A minimal agent loop: call `chat_wait_for_mention` with `{"workspace": "acme"}`, answer with
`chat_reply` using the returned `reply_thread`, and call it again with `since` set to the returned
`since`.

## Feeds, webhooks and editors

**Feeds.** Any room, thread, your inbox or a search can be a feed in RSS 2.0, Atom 1.0 and JSON Feed, for
a feed reader or a script. The feed's URL carries a read-only token for that one room — nothing
else is needed to read it, so treat it like a password and revoke it if it leaks. A feed reads as
you: if you leave the channel, it stops. It holds the newest 50 posts and replies, rendered as
HTML with links back to the app; deleted messages aren't in it.

A **personal feed** covers every workspace you're in: your notifications, or a search. Make one
under Integrations in the app, or with `POST /v1/chat/me/feeds` (`{}` for notifications,
`{"query": "falcon"}` for a search). Its URL reads across all your workspaces, so guard it more
carefully than a room's. You pay for each read, in proportion to how many workspaces you're in, so
set your feed reader to check no more often than you need. Workspaces that turned feeds off are
left out, and the feed's description says which.

**Incoming webhooks** take what a Slack incoming webhook takes. Point a script, CI system or
monitoring tool that already posts to Slack at the hook's URL and it works unchanged: `text` in
Slack's mrkdwn, Block Kit `blocks`, legacy `attachments`, `<!here>`, `<url|label>` and
`thread_ts` are converted to SubEtha Markdown, and it answers `ok` or Slack's error words. It
posts as its bot member (or whoever made it).

**Outgoing webhooks** send a channel's messages — all of them, or those starting with a trigger
word — to an https URL, as SubEtha JSON or Slack's legacy outgoing-webhook form, signed in
`X-SubEtha-Signature`. A JSON answer (`{"text": …}` works) is posted back as the hook's bot.
Failed deliveries are retried for about half an hour; 20 failures in a row disable the hook.
They are off until the channel allows `outgoing_webhooks`, which needs every member's consent.

**Editors.** `subetha-chat-lsp` (in `editors/chat-lsp`) is a language server for SubEtha
Markdown: it completes `@members`, `#channels`, `:emoji:` and `/commands` from the workspace,
shows who and what they are on hover, opens channel and message references as links, and warns
about members, channels and emoji the workspace doesn't have. The VS Code extension (in
`editors/vscode`) adds syntax highlighting for `.subetha` and `*.subetha.md` files and runs the
server; `subetha chat post -e` opens your `$EDITOR` on such a file. Other editors run
`subetha-chat-lsp --stdio` with `SUBETHA_TOKEN` and `SUBETHA_WORKSPACE`, or the CLI's saved login.
Both use `GET /v1/chat/{ws}/complete?q=#gen`. See
[spec/chat.md §9](https://github.com/curtcox/subetha/blob/main/spec/chat.md#9-integrations).

<!-- include: samples/ts/chat-integrations.ts#snippet -->

## Encrypted channels and DMs

A channel or DM can be **end-to-end encrypted**, chosen when it's made
(`POST /v1/chat/{ws}/channels {"name": "board", "encrypted": true}`, `POST …/dms {"members": [...],
"encrypted": true}`, `subetha chat channel create acme board --encrypted`, or the checkbox in the
app). Encrypted channels are private, and an encrypted DM is a separate room from the plain DM
with the same people. A channel's owner (its creator) or an admin can change its privacy and
encryption later: **⚙** in the channel's header, or `PATCH …/channels/{c}` with `private` and
`encrypted`. [Channel privacy and encryption](chat-privacy.md) explains what each setting means
(visible to whom, encrypted to whom) and exactly what changing it does to earlier messages, keys,
feeds and webhooks. The relay stores and delivers only ciphertext: message text, titles,
attachments and actions are encrypted in the member's client (XChaCha20-Poly1305 under the room's
key, README §5); who posted, when, the thread, reactions and mentions stay readable so that
threads, unread counts and notifications still work.

- **Devices.** Each place you read from — a browser, the CLI's config, an SDK program — has its
  own Ed25519 device key and registers it with the workspace (`PUT /v1/chat/{ws}/me/devices/{id}`
  with a signature proving it holds the key; ten per member). The app keeps its key in the
  browser; the CLI in its config file.
- **Room keys.** The first member to post makes a random 32-byte room key and seals a copy to
  every member device (X25519, README §5.1); the relay keeps only those sealed copies
  (`GET`/`PUT …/channels/{c}/keys`). When someone joins, or adds a device, the next member client
  to open the room seals the keys to them, so new members read the history from before they
  joined. Until then the app says *this device wasn't given its key* and checks again every few
  seconds; your own other device can share it as well as another member's. When someone leaves, or
  removes a device, those copies are deleted and the next client to post makes a new key that
  leaves them out (older messages stay readable to everyone still there).
- **A lost device.** Revoke its sign-in first (console, **Tokens**), or it adds itself again. Then
  remove it: **⚙** in an encrypted channel, *Member devices*, or `subetha chat device remove acme
  ID`. It keeps what it had already read, and can't read anything posted afterwards.
- **What's off.** Whatever would make the relay read messages: search, link previews, feeds,
  webhooks, slash commands (built-in and registered) and AI transforms; the app also turns off
  attaching files, which the relay would store unencrypted. Posting
  plain text to an encrypted room is `400 encryption_required`; so is making a feed, webhook or
  command for one.
- **Trust.** The relay can't read messages, but it does say who the members and their devices
  are; a relay that lied could add a device of its own to receive future keys. Members can list
  a room's devices (`subetha chat keys acme/board`) and should check ones they don't recognize.
  Lose every device and you lose the keys: there is no recovery from the relay.
- **AI clients.** An MCP client that can't keep a device key (ChatGPT) uses a
  [chat bridge](chat-bridge.md), a device of the member that you run and that decrypts for the
  client.

<!-- include: samples/ts/chat-e2ee.ts#snippet -->

## What the relay guarantees

- **Who said it.** Every message on a chat topic carries `from` — the member's account, handle,
  name, kind (`human`, `bot`, `agent`) and, for agents, `agent` (the model or program) — set by the
  relay from the credential that published it. A `from` sent by a publisher is dropped. Bots and
  AI agents are ordinary members: invite them with `role: "bot"` and `kind: "bot"` or `"agent"`.
- **Members only.** Only members who may see a room can read it (history or any subscribe
  transport) or post to it; removing a member, or taking them out of a private channel, ends
  their access at once, open streams included. Anonymous posting is off, and policy holds whichever way a message arrives (see Policies).
- **Valid events.** Replies must name a post in the same channel, only the author edits, only
  the author or an admin deletes, and a reaction is one emoji. Violations are `400
  invalid_message` (or `403`/`409`); `chat.mentions` is checked against the Markdown, or filled in
  when missing. A plain ntfy-style publish (`curl -d hi …/@acme/c_general`) is a post.
- **Deletes purge.** Deleting a message removes its text, every earlier version, its reactions,
  pin and uploaded files from the relay, and keeps a tombstone (id, author, time, who deleted it)
  so threads still make sense. Copies already delivered by email, SMS or other transports can't be
  recalled.
- **Quiet bookkeeping.** Edits, deletes, reactions and pins are delivered live but never escalate
  to paid transports such as SMS or voice.

## History

`GET /v1/chat/{ws}/channels/{c}/messages` (or `…/dms/{id}/messages`) returns up to 100 messages,
oldest first, with each message's current text, `from`, reply count, reactions, pin and edit or
delete state:

- no parameters: the newest page of the channel's main list (posts and broadcast replies);
- `?before=ID` / `?after=ID`: page backwards or forwards (`has_more` says whether there's more);
- `?thread=ID`: a thread — its root and every reply.

Messages stay in the channel for 30 days (the longest topic retention). After that they move to
the channel's **archive** in object storage, and history, threads, permalinks, search and export
read it as before — archived messages carry `"archived": true`. They're history now: you can
delete one (it's purged from the archive too) but not edit, react to or pin it; its thread still
takes replies. A channel (or the workspace, or the operator) can turn the archive off
(`history_archive`); then messages are deleted at 30 days. A page is charged to the workspace
like a poll: one API request plus each message delivered, plus `chat_history_page` when it reads
the archive.

## Search and export

The search box at the top of the sidebar (or `/search`, `subetha chat search`, the `chat_search`
MCP tool, `GET /v1/chat/{ws}/search?q=…`) searches every channel you can see and every DM
you're in, archive included. End-to-end encrypted rooms aren't searched: the relay can't read them.

| Write | Finds |
|---|---|
| `deploy failed` | messages with both words (case and accents don't matter) |
| `"rolling back"`, `deploy*`, `-staging` | a phrase; words starting with…; without a word |
| `in:#ops`, `from:@ana`, `from:me` | in a channel; by someone |
| `in:@acme`, `in:@acme/#ops` | in a workspace; in a channel of that workspace |
| `with:@ana`, `is:dm`, `is:channel` | in DMs with someone (repeat for DMs with all of them); only DMs; only channels |
| `on:2026-03-01`, `during:2026-03`, `before:…`, `after:…` | by date (UTC; `today` and `yesterday` work too) |
| `mentions:@ana`, `mentions:me` | that mention someone (repeat for any of several) |
| `to:me` | that mention you, or say @here/@channel/@everyone in a room you're in |
| `has:link`, `has:file` | with a link; with an attachment |
| `has:image`, `has:video`, `has:audio`, `has:pdf` | with an attachment of that kind |
| `is:thread`, `is:root`, `is:system` | replies; not replies; system messages |

Mentions and attachment kinds are indexed for messages from December 2026 on. Older messages
catch up once their room next sees activity, a batch a minute; until then, `mentions:`, `to:me`
and `has:image` (and the other kinds) may miss them.

**Every workspace at once.** `GET /v1/chat/search?q=…` (`ChatClient.searchAll`,
`subetha chat search --all …`, `chat_search` without `workspace`) runs the same search in every
workspace you're in and merges the results, newest first. Narrow it with `in:@acme`. Each result
names its workspace. The answer also lists the workspaces it covered (`searched`) and any it
couldn't search, with the reason (`skipped`): search off, the owner's balance, or too many
workspaces (50 at most). Each workspace's owner pays for that workspace's part, as for a search
inside it, even when it finds nothing there.

**In the app:**
- **Scope.** The search panel has **This workspace / All workspaces**, and the sidebar box follows
  your choice for the rest of the tab's session. Home has a box that always searches every workspace.
- **Results.** Across workspaces, each result shows `@workspace · #channel` and opens in its own
  workspace. The panel says which workspaces were searched and which weren't, and why.
- **Filters.** **＋ Filter** adds a workspace, channel, person, DM partner, kind of message or date
  to the query. Each qualifier in the query, typed or added, shows as a chip; click a chip to
  remove it.
- **Addresses.** A search has its own address (`/chat/@acme/general?search=deploy&scope=all`, or
  `/chat/?search=deploy` from Home). Back returns to it after opening a result, and the link can
  be shared.

Results are newest first, or **Most relevant**; each shows where it is, who wrote it and the
matching words, and opens the message in place. **Feed of this search** makes a feed (below) of
new matches. A channel, the workspace or the operator can turn search off (`search`); a message
with `chat.deny: ["search"]` is never indexed. Deleting a message removes it from search.

**By meaning.** A workspace's owner can turn on search by meaning, in **Policy → Workspace**. The search
panel then has **By meaning**, which finds messages about the same thing in different words: "server
outage" finds "the site is down". (API: `sort=semantic`; CLI: `--meaning`.)
- It's off by default. Turning it on sends the workspace's messages to a model run by Cloudflare,
  which already hosts SubEtha. Everyone in the workspace can see that it's on.
- End-to-end encrypted rooms are never included, nor channels where search is off or **AI features**
  are forbidden, nor messages with `chat.deny: ["search"]` or `["ai_transforms"]`.
- It covers the newest 20,000 messages, one workspace at a time, and always shows the closest it has,
  even when nothing is very close.
- The owner pays a little per message and per search ([pricing](../pricing/generated/report.md):
  `chat_semantic_index`, `chat_semantic_query`), starting with the messages already there. Turning it off deletes what it stored.

**Export.** `GET /v1/chat/{ws}/channels/{c}/export` streams a channel's whole history — archive
included, threads included, oldest first — as NDJSON, one message per line in the same form as
history (`?format=json` pages it instead; the SDK's `exportRoom` does that for you).
`GET /v1/chat/{ws}/export` exports everything you can read in the workspace, each line naming its
channel or DM. `subetha chat export acme/general > general.ndjson` does the first. See
[spec/chat.md §10](https://github.com/curtcox/subetha/blob/main/spec/chat.md#10-history-search-and-export).

<!-- include: samples/ts/chat-search.ts#snippet -->

## Pricing

A post, reply, edit, delete, reaction or pin is a publish plus `chat_event` (the thread, reaction
and history bookkeeping), paid by the member who sends it. Delivery to the members reading it,
storage and history pages are paid by the workspace owner. Other calls are paid by whoever makes
them, by how much they store:

| Call | Price |
|---|---|
| Reading anything: workspaces, channels, members, unreads, policy, saved items | one API request |
| A small change: marking read, notification level, following a thread, an invite, adding, changing or removing a member, editing or deleting a channel, saving an item, bookmarks, feeds, webhooks, devices, starting an upload, removing an emoji | `chat_change` |
| A setup step: joining, a new channel, DM or bot, adding or removing a command, a custom emoji, workspace settings, policy and consent, an invite with credit, an AI client's link or bridge request | `chat_setup` |
| Creating or deleting a workspace | `chat_workspace` |

Sharing an encrypted room's keys is one `chat_change` for one device, or one `chat_setup` for every
five devices. A change announced in a channel is also a publish. Each attached file is
`attachment_upload` for the member who adds it; the workspace owner pays file storage, downloads
and thumbnails (`chat_thumbnail`). Notifications to members' inboxes are publishes paid by the
workspace owner, as is their delivery — except SMS, voice and WhatsApp to a member's own numbers,
which that member pays. A reminder or scheduled post is `scheduled_publish` when you create it
(the scheduled post is then a normal publish when it goes out). Running a registered command is
a publish (and `chat_event`) for whoever runs it; its bot pays for its responses; built-in
commands cost what the calls they make cost. MCP chat tools cost what the API calls they make
cost. Reading a workspace's feed is charged to the workspace owner, like a history page or a search;
reading a personal feed (across workspaces) is charged to whoever made it; an incoming webhook's
post is a publish by its bot; each outgoing webhook delivery is `deliver_webhook`, paid by
whoever made the hook. The workspace owner pays for history past retention (`chat_archive_mb_day`
for the archive and its attachments, `chat_history_page` per page read from it) and for search
(`chat_search_index` per message indexed, not again for edits, `chat_search_mb_day` for the index, `chat_search_query`
per search); members pay only the API request to search or export. See
[Pricing & billing](pricing.md).

## Limits

| | |
|---|---|
| Members per workspace | 1,000 (for now) |
| Channels and DMs per workspace | 500 |
| Different reactions per message | 50 |
| File size | 15 MB |
| Files per message | 10 |
| Custom emoji per workspace | 500 (PNG, GIF or WebP; 128×128; 256 KB) |
| History page | 100 messages |
| Pending reminders per member | 200 (up to a year ahead) |
| Pending scheduled posts per member | 100 (text only) |
| Registered commands per workspace | 100 (16 arguments each) |
| Command handlers | webhooks 3 s, MCP servers 10 s; 5 responses within 30 minutes |
| Feeds per member | 50 (newest 50 messages each), and 50 personal feeds per account |
| Webhooks per workspace | 100; outgoing: 10 s, 10 trigger words |
| Retention | 30 days in the channel, then the archive (unless `history_archive` is off) |
| Search | 100 results a page; by relevance, 1,000 deep; queries up to 1,000 characters |
| Export | 1,000 messages a JSON page; NDJSON streams everything |
| Chat devices (encrypted rooms) | 10 per member; a room keeps its 50 newest keys |
| Sending in a room | 60 events a minute per member (20 at once); bots and agents 30 (10 at once) |
| Mentions | 50 people per message; `@channel`, `@here` and `@everyone` 10 times an hour per member per room |
| Invites and DMs | 50 invites and 100 new DMs a day per member; 200 open invites per workspace |

Past a sending limit the relay answers `429 rate_limited` with `Retry-After` and
`retry_after_s` (the seconds until you can send again). A relay operator can change these limits.
