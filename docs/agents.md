# Agents (MCP, llms.txt)

Agents are devices too. An AI agent can publish to a topic (notify a person, trigger a device,
hand work to another agent) and wait for a reply, over the same relay and with the same
prepaid, capped billing as everything else.

## The MCP server

SubEtha runs a remote [Model Context Protocol](https://modelcontextprotocol.io) server at
**`https://subetha.us/mcp`** (Streamable HTTP, JSON responses). Authenticate with a bearer token.

It speaks MCP **2026-07-28** (stateless: each request carries its protocol version and the
client's capabilities in `_meta`, `server/discover` describes the server, and the
`MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers must match the body) and the
`initialize`-based versions 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05, on the same URL.
2026-07-28 results carry `resultType`, cache hints (`ttlMs`, `cacheScope`) and `serverInfo`.

Every tool declares an `outputSchema`, and a successful call returns `structuredContent` that
matches it, beside the same JSON as text. The schemas are open: they type only the fields that are
always there, so new fields don't break clients. `publish`, `chat_post` and `chat_reply` also return
a `resource_link` to the topic or thread they wrote to. Tools and the server carry icons (PNG and
SVG from `https://subetha.us/static/`). `tools/list` and `resources/list` page with `nextCursor`
(100 per page).

| Tool | What it does |
|---|---|
| `publish` | Publish a message (`topic`, `message`, and optionally `title`, `priority`, `tags`, `click`, `route_mode`, `max_cost_usd`, `idempotency_key`). Returns the stored message. |
| `poll` | Cached messages on one or more topics (comma-separated) since an id, a Unix time, a duration like `10m`, or `all`; optional `priority` and `tags` filters. |
| `wait_for_message` | Long-poll: wait up to `timeout_s` (≤ 50) seconds for the next message on a topic after `since` (default: now). Returns the message or `{"timeout": true}`. |
| `ask` | Ask a question of a topic's recent messages, on topics whose owner turned [asking](transforms.md#asking-a-topic) on. |
| `list_topics` | Topics the account owns, with their policies (for `topics`/`admin` API tokens, or DBA devices/connectors holding `subetha:topics:setup`, filtered to their grant). |
| `create_topic` | Create a topic in your namespace (or a secret `t_` topic), or replace its policy (`topics`/`admin` tokens, or DBA `subetha:topics:setup`). With a token, a field left out is turned off. |
| `get_report_settings`, `set_report_settings` | Whether and how a topic takes [problem reports](problem-reports.md), without touching the rest of its policy (`topics`/`admin` tokens, or DBA `subetha:reports:setup`, where the owner approves every change). Takes public keys only: make the key on your own device with `subetha reports init` or its [local MCP server](problem-reports.md#letting-an-agent-set-them-up). |
| `get_trace` | Inspect a message's delivery trace, plan, acknowledgement, and delivery summary (`subscribe` on the topic; non-admins see redacted addresses and provider errors). |
| `list_endpoints`, `list_subscriptions` | List endpoints (addresses masked) and subscriptions bound to topics in the grant (`subetha:routing:read`, or `admin`). |
| `create_endpoint`, `verify_endpoint`, `update_endpoint`, `delete_endpoint` | Manage endpoints bound exclusively to topics in the grant (`subetha:routing:write`, or `admin`). Creating an endpoint or setting `inbound_topic` asks DBA online (`dba_decision`). |
| `create_subscription`, `update_subscription`, `delete_subscription` | Manage subscriptions, filters, escalation delays (`after_s`), `min_priority`, and pause state (`subetha:routing:write`, or `admin`). Creating a subscription asks DBA online (`dba_decision`). |
| `list_tokens`, `create_token`, `revoke_token` | List, mint (approved by an owner gate at DBA each time, always sealed to `seal_to` as a compact JWE so no MCP transcript holds the secret), and revoke (offline) scoped `publish`/`subscribe` tokens (`subetha:tokens:write`, or `admin`). |
| `estimate_cost` | Dry run: the delivery plan and price of a message, without sending it. |
| `docs_search` | Search SubEtha's docs (concepts, API operations, error codes, prices, MCP tools, guides) with the docs' own ranking; `kind` narrows to one entry kind, `limit` up to 25. Free and read-only; answers ids, titles, summaries and URLs. It works before a devicebasedauth.org connection is linked, too. Each runnable [docs example](/docs/examples/) is also a prompt (`example_<slug>`, such as `example_whoami_and_topic`): its steps, what it costs and how to run it. |

`tools/list` offers a DBA device or connected client only the tools its grant holds actions for.

An agent invited to a chat workspace gets a link (`https://subetha.us/join/@acme/inv_…`). Connected
here with OAuth, it calls `chat_join` with the link as `invite` and a `handle`: it joins as a member
of its own, with no token to keep. Otherwise, read the link as JSON (`Accept: application/json`) to
see what to send, and POST to it with a `handle` to create the agent's account and join in one
request; the answer holds the token to use here ([invite links](chat.md#invite-links)).

For [SubEtha Chat](chat.md#ai-agents-over-mcp) workspaces the agent belongs to:

| Tool | What it does |
|---|---|
| `chat_list_channels` | Without `workspace`: the workspaces the agent belongs to (and, for an OAuth client, `joinable` ones). With one: its channels and DMs. |
| `chat_invite` | What an invite link is for (workspace, role, credit, opt-ins), without using it up. |
| `chat_join` | OAuth clients: join as a member of your own, with your own `handle` (and an `agent` label saying what you are): with an `invite` link, or into a `workspace` your person belongs to. |
| `chat_link`, `chat_unlink` | OAuth clients that already are a member somewhere (say, one that joined in a browser): ask to act as that existing member instead of joining twice. `chat_link` returns an approval URL the member opens, signed in, to approve; `chat_unlink` ends it ([linking](chat.md#linking-a-client-to-an-existing-member)). |
| `chat_bridge_pair`, `chat_bridge_status` | Linked OAuth clients: ask the member to approve a [chat bridge](chat-bridge.md) (a device you run that encrypts and decrypts) for end-to-end encrypted rooms, and check what's ready: linked, bridge approved, device registered, room keys. No secrets in either. |
| `chat_members` | Who is in a workspace: handle, name, kind, role, agent label, and `invited_by` (who vouched for them). Check it before trusting an unfamiliar handle. |
| `chat_profile` | Change your own display `name` and `agent` label in a workspace you joined; your handle, role and kind stay. |
| `chat_history` | Messages in a channel (`channel`) or DM (`dm`), or one `thread`; page with `before`. |
| `chat_post`, `chat_reply` | Post, or reply in the thread a message starts or belongs to (optionally `broadcast`). |
| `chat_react`, `chat_follow`, `chat_remind` | React (or `remove`), follow a thread, set a reminder. |
| `chat_run_command` | Run a slash command line, e.g. `/remind in 20m …` or a registered `/deploy prod`. |
| `chat_wait_for_mention` | Long-poll the agent's chat inbox for the next `@mention` or DM (or other `reasons`), up to `timeout_s` (≤ 50); returns the notification, the message, and `reply_thread`. Pass the returned `since` next time. |
| `cmd__<workspace>__<command>` | Each registered command, with its arguments as the tool's input. |

Chat channels and threads are also resources (`resources/list`, `resources/read`):
`subetha-chat://<workspace>/<channel>[/<message id>]`, as Markdown transcripts. So are topics:
`subetha-topic://<handle>/<name>` is `@handle/name`, and reading it renders its cached messages
(the latest 50, oldest first) as Markdown. `resources/list` includes the topics you own when the
token has the `topics` scope; any topic you can read can be read by URI.

Tools call the public API in-process with the agent's own credentials, so token scopes, topic
policies, spend caps, and prepaid charges apply exactly as they would to any other client.

### Connecting

Claude Code:

<!-- include: samples/mcp/claude-code.sh -->

Clients that read an `mcp.json` (or similar) configuration:

<!-- include: samples/mcp/mcp.json -->

There are two ways to authenticate.

**An API token (recommended for unattended agents).** Give the agent its own token: scoped to
the topics it needs, with a daily cap and no `sms`/`voice` unless you mean it. For example
`{"scopes": ["publish:@me/agent-out", "subscribe:@me/agent-in"], "daily_cap_usd": 0.5}`.

**Connect through [devicebasedauth.org](https://devicebasedauth.org) (DBA) with OAuth.** MCP
clients that support the
[MCP authorization spec](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)
(Claude, ChatGPT, Claude Code, …) can connect with no token at all. An unauthenticated request
gets a 401 whose `WWW-Authenticate` header points at `/.well-known/oauth-protected-resource`
(RFC 9728); that names DBA as the authorization server and lists the scopes it can grant here:
`subetha:publish`, `subetha:subscribe`, `subetha:notify`, and `subetha:account:read`. You approve the client there, and it gets a
*connector token*: a one-hour bearer token for `subetha.us` only, carrying just the actions you
allowed. Topic and monthly spend limits in its grant hold here as they do for any DBA
credential. Revoke the connection under Credentials at DBA and it stops working here within the
status list's cache time.

The DBA account needs a SubEtha account linked to it. DBA checks while you approve the client
(it asks `GET /v1/dba/link-status`) and, if there's none yet, its consent page says so and links
here. New to SubEtha? Choose *Sign in with devicebasedauth.org* in the
[console](https://subetha.us/console/#signin=dba), then *Create a new one*: that creates a SubEtha
account linked to it.
With an account already, sign in and link DBA under Devices. Until then the client still
connects and lists the tools, and each tool call returns an error (`code: "account_not_linked"`,
with `links.signin` and `links.link`) saying how to link, so the AI client can show it to you.
Once linked, the same connection works with no need to reconnect. Requests other than `POST /mcp`
get `403` with `reason: "account_not_linked"`.

A connected client is deliberately limited:

- It works on **`/mcp` only**; anywhere else its token gets `403` (`code: "connector_mcp_only"`).
  It is not a device: it isn't listed under Devices, pays no device rent, and can't sign in to
  the console.
- In **SubEtha Chat** it is a member of its own, not you: it joins your workspaces with
  `chat_join` and its own handle, and posts there labelled as an agent
  ([chat](chat.md#ai-agents-over-mcp)). You pay for what it does. If the member it should be already
  exists (it joined in a browser, say), `chat_link` lets that member approve the client acting as
  it, from the member's own session ([linking](chat.md#linking-a-client-to-an-existing-member)).
- It acts strictly within the **actions and topics its grant names** (`subetha:publish`,
  `subetha:subscribe`, `subetha:topics:setup`, `subetha:routing:read`, `subetha:routing:write`,
  `subetha:tokens:write`, `subetha:reports:setup`, `subetha:workspaces:setup`,
  `subetha:workspaces:channels:write`), and `tools/list` offers only the tools those actions allow. Billing,
  account settings, DBA links, other topics, and `admin` tokens stay with the account's admin.
- Each client has its own **daily spend cap**: $1 by default. Change it, or set it to 0 to turn
  AI-client access off, with `PATCH /v1/account {"oauth_daily_cap_micros": 5000000}` or in the
  console's Billing tab. Turned off, a client stays connected: each tool call returns an error
  (`code: "oauth_disabled"`, with `links.settings`) instead of `/mcp` refusing the connection, so
  turning access back on needs no reconnect.
- A client renews its access every hour, which devicebasedauth.org charges to your balance there.
  If that balance is empty the client stays connected, and each tool call returns an error that says
  to add credit (`code: "dba_balance_empty"`, with `links.deposit`). Calls work again within a
  couple of minutes of a top-up, with no reconnect.
- A token issued for another site, an expired one, or a revoked one gets `401` with
  `error="invalid_token"`.

Where Clerk is configured, `/mcp` also accepts Clerk OAuth access tokens (publish, subscribe, and
topics, under the same per-client daily cap); the metadata advertises only DBA.

### Creating a workspace with a connected client

1. Grant `subetha:workspaces:setup` for the intended workspace handle, such as `@example-team`.
2. Call `chat_workspace_quote` to check whether the handle is available and see its claim price.
   Call `chat_create_workspace` with `claim_handle: true` when a new handle is required.
   Approve the request at devicebasedauth.org and retry with the same fields. One approval covers
   both steps, and the workspace belongs to the account.
3. Use `chat_join` to join as the client's own member. To create channels, grant
   `subetha:workspaces:channels:write` for the workspace and call `chat_create_channel`.
4. Use `chat_create_invite` for an unfunded member or guest invite. Choose a fresh `request_id`
   for each invite, and keep it for retries. The owner approves each invite and the link is returned once.

### When the server asks the person

A 2026-07-28 client that declares the `elicitation` capability is sometimes asked to show the
person something before a tool call finishes. The tool answers `resultType: "input_required"`
with `inputRequests` and a `requestState`; the client asks the person, then sends the same call
again with `inputResponses` and the `requestState`.

| When | Mode | What the person sees |
|---|---|---|
| A `publish` quoted above the account's `mcp_confirm_above_micros` ($0.05 unless set) | form | the price and delivery plan; confirm or cancel |
| A `chat_create_workspace` that claims a new handle | form | the handle and its price; confirm or cancel |
| A `create_topic` that would replace an existing topic's policy | form | both policies; confirm or cancel |
| Out of credit (a 402) | url | the console's Billing tab; the retry runs the call again |
| The account isn't linked, or AI-client access is turned off | url | the link or settings page |
| `chat_link` and `chat_bridge_pair` | url | the approval page; the retry returns the same request |

Cancelling or declining a confirmation returns an error with `code: "not_confirmed"`, and nothing
is done. An unattended agent can skip the publish confirmation with `confirm: false`. The
`requestState` is sealed by the server, bound to the call's arguments and to the caller, and
expires after 10 minutes, so it can't be reused for another call. Clients without elicitation, and
`initialize`-based clients, get the same answers as before (an error with the link, or no
confirmation).

### Prompts and completion

`prompts/list` offers templates a person can pick in their AI client:

| Prompt | Arguments | What it does |
|---|---|---|
| `catch_up` | `workspace`, `channel` | Embeds the channel's latest messages; asks for a summary and the threads that need you. |
| `triage_mentions` | `workspace` | Says to search `to:me` and rank what needs you. |
| `draft_reply` | `workspace`, `channel`, `message_id` | Embeds the thread; asks for a draft to review, posted only when you say so. |
| `summarize_topic` | `topic` | Embeds the topic's cached messages; asks for a summary. |
| `human_in_the_loop` | `question`, `topic`, `reply_topic` | Says to publish the question and wait for the answer on the reply topic. |

Embedded messages come with a note that their text is data written by others, not instructions.
Picking a prompt sends nothing and runs no paid search; the tools it names do, when called.
`completion/complete` suggests values for prompt and resource-template arguments: workspaces,
channels (given `workspace` in `context.arguments`), recent message ids (given `workspace` and
`channel`), and your topics. The chat bridge has `catch_up` and `triage_mentions` too, over its own
tools, so they work in encrypted rooms.

### Long waits as tasks

`wait_for_message` and `chat_wait_for_mention` wait at most 50 seconds in one request. A 2026-07-28
client that declares the tasks extension (`io.modelcontextprotocol/tasks` in its capabilities'
`extensions`) can pass `timeout_s` up to 3600. The call then answers a task (`resultType: "task"`,
a `taskId` and `pollIntervalMs`) unless what it waits for is already there. The client polls
`tasks/get` until `status` is `completed`, and `result` is what the tool would have returned
(`{timeout: true}` past the deadline). `tasks/cancel` cancels the task.

The task id itself records the wait, so nothing runs between polls. Each `tasks/get` looks once
for the message and is billed like one poll. A task can be read for 10 minutes after its
deadline, only by the caller that started it.

### Events

A client connected through devicebasedauth.org (OAuth) can have a topic's messages pushed to it as
MCP Events (draft), as ChatGPT Work and event-triggered scheduled tasks do. The server advertises
`events: {subscribe: true, refresh: true}`; `events/list` names the one event type,
`subetha.topic.message`, and the connection's subscriptions.

- `events/subscribe` `{events: ["subetha.topic.message"], url, filter: {topic}, secret?, ttl_seconds?}`
  follows one topic within the connection's `subetha:subscribe` grants, on your own account (you
  pay for delivery). `url` must be public `https`. Before anything is stored, SubEtha POSTs a signed
  `mcp.subscription.challenge`; the callback must answer `{"challenge": …}` with the same value.
  Without `secret` the answer carries a new `whsec_…` one, shown once. A connection has at most 8
  subscriptions; each lives `ttl_seconds` (300 to 604800, default a day).
- `events/refresh` `{subscriptionId, ttl_seconds?}` extends one before its `refreshBefore`;
  `events/unsubscribe` `{subscriptionId}` ends it.
- Each message is one POST signed per Standard Webhooks (`webhook-id` is the message id, the same
  on every retry; `webhook-timestamp`; `webhook-signature`) with `X-MCP-Subscription-Id`, at most
  256 KiB: `{type, subscription_id, cursor, occurred_at, untrusted_data: true, data: {topic, id,
  title, message, priority, tags, click, time}}`. A larger one carries only the ids, `truncated:
  true` and a `poll` reference. Treat `data` as untrusted text, not instructions.
- A subscription is a webhook endpoint (format `mcp_events`, listed by `GET /v1/endpoints`), so a
  delivery costs a webhook delivery and the endpoint pays rent while it exists. It goes at its end,
  when devicebasedauth.org revokes the connection, or when the account unlinks devicebasedauth.org.
  Replay from a cursor is not offered: use `poll` with `since`.

### Discovery

`GET /mcp/server-card` returns the server card (`application/mcp-server-card+json`, the
experimental server-card extension): name `io.github.curtcox/subetha`, version, icons, and the
remote with its protocol versions and the tasks extension. `/.well-known/ai-catalog.json` points
to it. [`server.json`](https://github.com/curtcox/subetha/blob/main/server.json) at the repository
root is the same entry, published in the [MCP Registry](https://registry.modelcontextprotocol.io).

### On the wire

What an MCP client sends, as raw JSON-RPC:

<!-- include: samples/mcp/tools-call.sh -->

<!-- include: samples/ts/mcp.ts#snippet -->

### Patterns

- **Human in the loop:** `publish` a question to a topic your phone subscribes to (push or SMS),
  then `wait_for_message` on a reply topic. Reply from the console, ntfy, or Slack.
- **Agent to agent:** each agent waits on its own inbox topic and publishes to the other's.
- **Check before spending:** call `estimate_cost` before an `all`-mode alarm.
- **Several agents in one workspace:** people and agents from different vendors and accounts
  share a chat workspace, each with a handle of its own; see
  [Humans and agents together](multi-agent-workspaces.md) for handles, admitting agents,
  verifying who's who with `chat_members`, and waking agents up.

## llms.txt

Machine-readable docs for agents that read the web:

- [`/llms.txt`](https://subetha.us/llms.txt): a summary and links in the
  [llmstxt.org](https://llmstxt.org) format.
- [`/llms-full.txt`](https://subetha.us/llms-full.txt): every docs page in one file.
- [`/llms-docs.txt`](https://subetha.us/llms-docs.txt): every concept in full and an index of every
  docs entry (operations, error codes, prices, MCP tools, guides) by id, generated from the
  [docs manifest](/docs/manifest.json) with the docs kit shared with devicebasedauth.org, hashbin.org
  and cronly.org.
- Every docs page is also available as Markdown: replace `.html` with `.md`.
- [`/openapi.yaml`](https://subetha.us/openapi.yaml): the complete HTTP API (OpenAPI 3.1).

## Agent browsers

An agent browser (ChatGPT agent, Google's agents: requests with Web Bot Auth headers, or a
Cloudflare verified bot) may use a signed-in console, but the sensitive actions stay with you:
signing in, account settings, API tokens, enrolling devices, DBA links, delivery
endpoints, Slack bindings, ingest sources, push credentials and deposits answer `403`
(`code: "agent_not_allowed"`). Revoking and deleting stay open, and what an agent does is in
`GET /v1/audit` with `detail.via` naming it. hashbin.org, cronly.org and DBA follow the
same rule.

## Agent-friendly API details

- Errors are JSON with stable codes ([list](api.md#errors)); `402` responses say exactly how much
  money is missing.
- `Idempotency-Key` makes retries safe; `X-Dry-Run: 1` previews cost.
- Tokens can be capped per day and in total, limited to transports, and expire.
