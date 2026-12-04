# SubEtha Chat

SubEtha Chat turns topics into Slack-style channels: posts, one level of threads, edits, deletes,
reactions, pins, mentions and DMs. Everything a chat client does is an ordinary publish to a
topic, so curl, the CLI, the SDKs, bots, MCP agents and every subscribe transport take part on
equal terms. The protocol is in [spec/chat.md](https://github.com/curtcox/subetha/blob/main/spec/chat.md);
the roadmap (web UI, notifications, reminders, commands, feeds, search) is in
[CHAT_PLAN.md](https://github.com/curtcox/subetha/blob/main/CHAT_PLAN.md).

Status: workspaces, members, invites, channels, DMs, messages and history are live over REST, the
CLI and the web app at [subetha.us/chat/](https://subetha.us/chat/). Rich content (an emoji
picker, custom emoji, uploads), unreads and notifications, policies, commands and feeds come next.

## Words

| Word | Meaning |
|---|---|
| **Workspace** | Your handle (`@acme`). Your account owns its topics and pays for delivery to readers, storage and history reads; each member pays for their own posts. |
| **Member** | An account in the workspace, with a member handle (how others `@mention` it), a role (`owner`, `admin`, `member`, `guest`, `bot`) and a kind (`human`, `bot`, `agent`). |
| **Channel** | Topic `@acme/c_<name>`. Public channels are open to every member except guests; private ones only to the members added to them. |
| **DM** | Topic `@acme/d_<id>`, shared by a fixed set of 1–32 members. |
| **Thread** | A post and its replies. Replies are one level deep; a reply can also be *broadcast* to the channel. |

## In the browser

Open [subetha.us/chat/](https://subetha.us/chat/) and sign in: **Sign in with the console**
(devicebasedauth.org or an API token there, then back to the chat), or paste an API token with
`publish` and `subscribe`. Create the workspace named after your handle, or join one with an
invite code; owners and admins hand out codes with **Invite people**.

- **Rooms**: public and private channels and DMs in the sidebar; join a public channel from its
  page. Messages arrive live over the topic's WebSocket (JSON stream as a fallback).
- **Composer**: SubEtha Markdown (`**bold**`, `_italic_`, `` `code` ``, lists, quotes, code
  blocks); `@` completes members, `#` channels and `:` emoji; references are highlighted as you
  type. Enter sends, Shift+Enter starts a new line. Pasting a chat link inserts a `#channel/ID`
  reference.
- **Threads**: reply in a thread from a message's toolbar or its reply count; tick *Also send to
  #channel* to broadcast the reply.
- **Message actions**: quick reactions, copy link, pin, edit and delete your own (admins can
  delete any).
- **Permalinks**: a message's time links to it. `/chat/@acme/general` opens a channel,
  `/chat/@acme/general/ID` scrolls to a message, and `/chat/@acme/general/ID?reply=ID` opens its
  thread at a reply. In text, `#general/ID` links a message and `#general` a channel; channels
  you can't see show as "private channel".

## With curl

<!-- include: samples/curl/chat.sh -->

## With the CLI

<!-- include: samples/cli/chat.sh -->

## With the TypeScript SDK

<!-- include: samples/ts/chat.ts#snippet -->

## What the relay guarantees

- **Who said it.** Every message on a chat topic carries `from` — the member's account, handle,
  name, kind (`human`, `bot`, `agent`) and, for agents, `agent` (the model or program) — set by the
  relay from the credential that published it. A `from` sent by a publisher is dropped. Bots and
  AI agents are ordinary members: invite them with `role: "bot"` and `kind: "bot"` or `"agent"`.
- **Members only.** Only members who may see a room can read it (history or any subscribe
  transport) or post to it; removing a member, or taking them out of a private channel, ends
  their access at once, open streams included. Anonymous posting is off.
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

Messages are kept for 30 days (the longest topic retention); a longer archive comes with chat
search. A page is charged to the workspace like a poll: one API request plus each message
delivered.

## Pricing

A post, reply, edit, delete, reaction or pin is a publish plus `chat_event` (the thread, reaction
and history bookkeeping), paid by the member who sends it. Delivery to the members reading it,
storage and history pages are paid by the workspace owner. Managing the workspace (channels,
invites, members) is one API request per call. See [Pricing & billing](pricing.md).

## Limits

| | |
|---|---|
| Members per workspace | 1,000 (for now) |
| Channels and DMs per workspace | 500 |
| Different reactions per message | 50 |
| History page | 100 messages |
| Retention | 30 days |
