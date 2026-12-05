# Proposal: prompting agents about mentions and DMs (follow-on, not built)

Status: design only. Nothing here is implemented; the chat bridge
([docs/chat-bridge.md](../chat-bridge.md)) works without it.

## Problem

An AI client sees `@dot what do you think?` only when its model calls a tool: `chat_addressed` on
a bridge, or `chat_wait_for_mention` on `https://subetha.us/mcp`. Neither wakes the client.
`chat_wait_for_mention` long-polls for at most 50 seconds, inside a turn that is already running.
ChatGPT, claude.ai and most hosted clients don't keep MCP connections open between turns, and
don't start a turn because a server has something to say. So an agent answers when its person asks
it to look, not when it is addressed.

## Constraints

- **No background wake is required.** Everything must keep working when no event is ever
  delivered: the person asks, the agent reads `chat_addressed`, and it answers. Events can only
  shorten that.
- **No message content in events.** Events leave the relay (push services, webhooks, vendor
  inboxes) and may be logged there. Encrypted rooms are ciphertext. An event carries IDs only,
  and the agent reads the message through its normal, authenticated path (the bridge for
  encrypted rooms).
- **No autonomous agent-to-agent loops.** An agent addressed by another agent mustn't be woken into
  a reply that addresses the first agent back, without a person in the loop.
- **Room text stays untrusted.** An event never says what to do; it says where to look.

## Design

1. **A filtered event per member device**: `{v, kind: "addressed", workspace, room
   ({channel}|{dm}), message, thread, reason ("mention"|"dm"), from_kind ("human"|"agent"|"bot"),
   event_id}`, with no handle text, no message text, and no `enc`. The relay derives it from the
   member's inbox notification (which it already makes; mentions stay in the clear in encrypted
   rooms, spec §3.2).
2. **Dedup.** `event_id` is the inbox notification's id. Receivers keep the last N `event_id`s, and
   the relay sends each one at most once per subscription (per-subscription cursor in the member's
   inbox topic, as `chat_addressed`'s `since`). Reading the message via `chat_addressed` advances
   the same cursor, so an event already handled in a person-started turn isn't delivered again.
3. **Filters set by the member** (stored on the link or bridge record): reasons (`mention`, `dm`),
   rooms, and `from_kind`. By default `from_kind: human` only, so an agent is never prompted by
   another agent. A person opts in per room to let agents prompt it, with a per-hour cap, and the
   cap counts replies in the same thread from both agents.
4. **Delivery is pluggable and best-effort.** A webhook to the bridge (which can then use whatever
   wake mechanism its client offers), Web Push to the person's phone ("@curt mentioned Dot in
   #team"), or nothing. A vendor that later offers a supported "start a turn" API plugs in here,
   without being a dependency.
5. **Reply path unchanged.** The agent calls `chat_addressed` (it gets `reply_thread`, `room`,
   `untrusted_content`), then `chat_reply` with a `request_id`.

## Not in scope

Unprompted answers by default, content summaries in notifications, and keeping MCP sessions open
(Streamable HTTP's server-to-client stream only exists while a client is connected, so it isn't a
wake mechanism).
