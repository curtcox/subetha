# MCP server enhancement plan

Status: proposal (2026-12-05). Covers both MCP servers:

- **Hosted `/mcp`**: `workers/api/src/mcp.ts`, `mcp-chat.ts`, OAuth through devicebasedauth.org (DBA)
  in `connector.ts`.
- **Chat bridge**: `sdk/js/src/chat/bridge.ts` (stdio, Node, and the `workers/chat-bridge` Worker),
  with its own small OAuth server.

The goals, in order:

1. **Stay connected.** Claude should renew its connection itself, the way it does for Slack or
   Google Calendar, instead of asking for a manual reconnect.
2. **Current spec.** Speak MCP 2026-07-28, and keep answering 2025-11-25, 2025-06-18, 2025-03-26 and
   2024-11-05 clients.
3. **The optional features that pay off here:** elicitation, tasks, prompts and completion, output
   schemas, icons, resource links, topics as resources, and pagination.

## Where things stand

| Area | Hosted `/mcp` | Chat bridge |
|---|---|---|
| Protocol versions | 2026-07-28, 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 (phase 2) | same |
| Transport | Streamable HTTP, JSON only; `GET` → 405 | same (HTTP); stdio for local |
| Capabilities | tools, resources (`listChanged: false`) | tools |
| Prompts / completion | 5 prompts, completion (phase 6) | 2 prompts, channel completion (phase 6) |
| Elicitation / tasks | elicitation via MRTR (phase 4); tasks for waits up to 1 h (phase 5) | none |
| `outputSchema` | every tool (phase 3) | every tool (phase 3) |
| Icons, resource links, pagination | icons, links, topic resources, `nextCursor` (phase 3) | icons (phase 3) |
| Auth | RFC 9728 metadata → DBA. Connector token 1 h, refresh token **rotates on every use; a reuse revokes the whole connection** | Own AS: DCR only (no CIMD), single-use rotating refresh, 30-day sliding |
| `serverInfo.version` | hard-coded `0.1.0` | hard-coded `0.1.0` |

## Phase 1: Stay connected (automatic reconnection)

**Status (2026-12-05):**

| Step | State |
|---|---|
| 1b | Built on DBA branch `connector-refresh-grace`, not merged. The window is 120 s and covers connector records and DBA's own MCP keys. |
| 1d | `oauth_disabled` no longer drops the connection. The `insufficient_scope` step-up is deferred: an HTTP 403 on `tools/call` could itself drop the connection in some clients. |
| 1e | Grace window, CIMD and the `iss` advertisement built. |
| 1a | Telemetry not added: DBA already records a reuse revocation's reason on the credential (shown under Credentials) and in the audit log. |
| 1c | Waiting on the pricing decision. |
| 1f | Waiting on deploys. |

### What is probably going wrong

Claude refreshes a connector's access token in the background. When the refresh fails, the
connector is marked disconnected and the person has to reconnect by hand. Claude lists SubEtha's
connector as installed but `connected: false`. From the code, several things can make a refresh
fail. Most likely first:

1. **Refresh-token reuse revokes everything.** DBA rotates Claude's refresh token on every use
   (`known-clients.js`: `claude` and `claude-code` are `refresh: 'rotate'`). Presenting an old one
   revokes the whole connector record, for every site (`spec/credential.md` §6d,
   `mcp-oauth.js` `refreshConnectorTokens`). Claude's backend serves claude.ai, Desktop, mobile and
   Cowork from one connection, so two refreshes can race. A retried refresh whose response got lost
   also presents the old token again. Either way the next refresh gets `invalid_grant` and the
   connection is gone. ChatGPT already has an exemption (`refresh: 'stable'`) for this reason.
2. **Refreshes cost money.** `connector-refresh` charges `price('token')` to the DBA balance. With
   an empty balance the refresh fails (`{ unavailable: true }`), and to Claude that looks like a
   dead connection rather than "top up".
3. **Resource mismatch.** A refresh whose `resource` isn't exactly `https://subetha.us/mcp` or
   `https://mcp.subetha.us/mcp` returns `null` (`invalid_grant`). Claude's connector list shows the
   URL as `https://subetha.us`. Check whether the connector was added with that URL; if so, either
   reject it clearly at connect time or map it.
4. **401s for things that aren't bad tokens.** Any `401` from `/mcp` makes Claude try a refresh, and
   repeated 401s make it give up. `oauth_disabled` is a `403` on every request, which reads as a
   broken connection, not as a message to the person.

### Work

**1a. Diagnose before fixing (half a day).**
- Get the exact wording of Claude Desktop's reconnect message (see the questions at the end).
- In DBA, look at the SubEtha connector record's audit trail: was it revoked for refresh reuse, did a
  refresh fail with 402, or with `invalid_grant` for a resource mismatch?
- Add structured telemetry on both sides. DBA: refresh outcomes by client id and reason. SubEtha
  (`telemetry.ts`): connector-token refusals on `/mcp` by `dba_code`. Then the next failure says
  which case it was.

**1b. DBA: a reuse grace window (the main fix; lands in `device-based-auth`).**
- For rotating clients, accept the immediately previous refresh token for a short window (say
  60 s), and only while its successor hasn't been used. Answer with the *same* successor pair, so
  racing refreshes converge. Reuse outside the window still revokes (OAuth 2.0 Security BCP
  §4.14.2 allows this).
- Store the predecessor's hash and the successor's response (or enough to re-mint it) on the
  connector record. `connector-refresh` in the accounts DO is the only writer.
- Alternative if the window is too much: mark `claude` and `claude-code` `refresh: 'stable'` like
  ChatGPT. That's simpler but gives up reuse detection, so I recommend the window.
- Tests: extend `src/connectors.test.js` with two concurrent refreshes, a retried refresh, and a
  reuse after the window. `test-utils/fakes/mcp-client.js` already does refresh rotation.

**1c. DBA: a refresh never fails on balance.** Let the refresh through (and record the charge as
owed, or don't charge for it) and enforce money where it's spent. SubEtha's tools already answer
402 with how much is missing. If refreshes must stay paid, return a tool-visible error at the next
`/mcp` call instead of failing the token endpoint.

**1d. SubEtha: 401 only for bad tokens.**
- Audit every path through `authenticateConnector` and the auth middleware on `POST /mcp`. Expired,
  revoked, wrong audience or bad signature → `401` with `error="invalid_token"`. A DBA outage →
  `503` (already done). Everything else → a JSON-RPC result.
- Handle `oauth_disabled` like `account_not_linked`: the client connects and lists tools, and each
  call returns `isError` with how to turn AI access back on (`PATCH /v1/account` or the console's
  Billing tab).
- Missing grant actions (say the token lacks `subetha:publish`) → `403` with
  `WWW-Authenticate: Bearer error="insufficient_scope", scope="subetha:publish"`. That's the MCP
  step-up flow, so Claude can ask for more scope without dropping the connection.
- Test: `workers/api/test/connector.test.ts` gets one case per refusal, checking status and
  challenge.

**1e. Chat bridge OAuth (`bridge.ts`).**
- The same reuse grace window on `POST /token`: keep `prev → successor` for 60 s in state, guarded by
  the existing `rev` compare-and-swap so concurrent stdio and Worker writers converge.
- Accept **Client ID Metadata Documents** (`client_id` is an https URL; fetch and validate it, and
  cache it with HTTP cache headers). DCR is deprecated in 2026-07-28, and Claude uses CIMD.
  Advertise `client_id_metadata_document_supported: true`. Keep `/register` for older clients.
- Return the RFC 9207 `iss` on the authorization response (2026-07-28, SEP-2468).

**1f. Verify for real.** On staging, connect Claude (web and Desktop) and Claude Code. Leave them
for over 2 hours with use from two surfaces at once. The connector must stay connected, and DBA
must log refreshes with zero revocations. Add a scheduled check to `nightly.yml` that runs the fake
client's double refresh against staging DBA.

## Phase 2: A shared protocol layer, and 2026-07-28 with compatibility

**Status (2026-12-05): done.** `@subetha/sdk/mcp` serves both servers. Not done: OpenTelemetry
`traceparent` passthrough, and the conformance suite in CI (none published for 2026-07-28 yet).

Both servers hand-roll JSON-RPC dispatch, and every feature below would otherwise be written twice.
Put the shared part in `sdk/js/src/mcp/server.ts` (the Worker already imports `@subetha/sdk`):
version negotiation, dispatch, result wrapping, errors, cache hints, and the elicitation and task
helpers. Each server supplies only its tools, resources and prompts.

**Version detection, per request:**
- `initialize` → legacy path (2024-11-05 to 2025-11-25). The negotiated version comes back as today,
  with `2025-11-25` added to the list.
- `_meta["io.modelcontextprotocol/protocolVersion"] = "2026-07-28"` → stateless path. Read
  `clientCapabilities` and `clientInfo` from `_meta` on every request. No handshake is needed or
  required.
- `server/discover` (MUST in 2026-07-28): supported versions, capabilities, `serverInfo` and
  `instructions`. This is also the stdio compatibility probe for the bridge.
- An unknown version → `UnsupportedProtocolVersion` (`-32022`), listing the versions we support.

**2026-07-28 rules, applied on the stateless path only:**
- Require the `Mcp-Method` and `Mcp-Name` headers and check them against the body. A mismatch →
  `HeaderMismatch` (`-32020`). The Worker can also route and rate-limit on them without parsing the
  body.
- `resultType: "complete"` on every result (`"input_required"` comes in phase 4).
- `ttlMs` and `cacheScope` on `server/discover`, the list methods and `resources/read`. `tools/list`
  is `private` (it includes the caller's registered commands), about 60 s.
  `resources/templates/list` and `server/discover` are `public`, an hour. Chat resources are
  `private`, about 5 s.
- Resource not found: `-32602` for 2026 clients, `-32002` for older ones.
- `ping` and `logging/setLevel` exist only on the legacy path. We never log over MCP.
- `serverInfo` in each result's `_meta`.
- OpenTelemetry `traceparent`/`tracestate` in `_meta` go to SubEtha's message traces, so a
  publish made through MCP can be followed end to end.
- `tools/list` in a deterministic order (static tools, then commands sorted by name).
- JSON Schema 2020-12 for `inputSchema` (add `$schema`; the existing schemas already comply).

**Also:** `serverInfo` gets `title`, `websiteUrl` and the real build version (from build info). The
`GET /mcp` hint lists the new versions. Update `spec/tools.json` and the `dba-tools/1` catalog
shape.

**Tests:** a version matrix in `workers/api/test/mcp-protocol.test.ts`, the same cases run against
the bridge in `sdk/js/test/chat-bridge.test.ts`, and the official MCP conformance suite (or
Inspector CLI) in CI, if one exists for 2026-07-28 by then.

## Phase 3: Tool output, icons, links, resources, pagination

**Status: done** (hosted `/mcp` and the bridge), with these differences from the plan below:
- Output schemas live in `workers/api/src/mcp-schemas.ts` (bridge: `CHAT_BRIDGE_OUTPUT_SCHEMAS`).
  They are open objects, and fields that may be absent or null are described but not typed. So
  `wait_for_message` uses one open object, not `oneOf`. Tests check every tool result they see
  against its schema (`expectConforms` in `test/helpers.ts`). The DBA catalog copy doesn't carry
  them yet (`toolCatalog()` is unchanged, so `spec/tools.json` needs no sync).
- Icons are two marks, SubEtha (topic tools, `serverInfo`) and SubEtha Chat (chat and command
  tools, the bridge), at `/static/icon{,-192.png}` and `/static/chat-icon{.svg,-192.png}`. Also
  `/favicon.ico`.
- Resource links: `publish`, `chat_post` and `chat_reply` (a reply links its thread's first
  message). `chat_history` doesn't link each thread.
- Topics: `subetha-topic://handle/name` (no `@`, so the URI has no userinfo part), Markdown only.
  `resources/list` lists owned topics when the token has `topics`; connector tokens list none.
- Annotations: `audience` and `priority` (channels you're in rank higher). No `lastModified`.
- Pagination: a plain offset cursor (`o100`) over lists that are capped per source (50
  workspaces, 1000 channels, 50 commands); a bad cursor is `-32602`.

- **`outputSchema` for every tool**, generated next to `inputSchema` in `TOOLS` and `CHAT_TOOLS`,
  with `structuredContent` checked against it in tests. `wait_for_message` uses `oneOf` (a message
  or `{timeout: true}`). Command tools (`cmd__…`) get a generic schema. Add `output_schema` to the
  DBA catalog copy and its drift check (`mcp-catalog.test.ts`).
- **Icons** (2025-11-25): `serverInfo.icons` and per-tool `icons` (publish, receive, chat, cost)
  served as SVG and PNG from `subetha.us/icons/mcp/…`. The bridge uses the chat icon.
- **Resource links**: `chat_post` and `chat_reply` return a `resource_link` to
  `subetha-chat://ws/channel/<id>`. `publish` returns one to the topic resource. `chat_history`
  links each thread.
- **Topics as resources**: `subetha-topic://@handle/name` (recent messages as Markdown, and JSON
  with `mimeType: application/json`), plus a template. `resources/list` returns owned topics for API
  tokens, and the topics in the grant for connector tokens.
- **Resource annotations**: `audience`, `priority`, and `lastModified` (latest message time).
- **Pagination**: `nextCursor` on `resources/list` and `tools/list`, replacing the 100 and 50 caps.
  The cursor is opaque (a signed offset or ULID).

## Phase 4: Elicitation

**Status: done** for hosted `/mcp`, for 2026-07-28 clients that declare `elicitation`:
- **Protocol layer:** `elicitationModes`, `inputRequired`, `inputResponse`, and
  `sealRequestState`/`openRequestState` (HMAC, bound to the method, its params minus `_meta` and
  the MRTR fields, and the caller; 10-minute expiry) in `sdk/js/src/mcp/server.ts`.
- **Key:** `MCP_STATE_SECRET`, else derived from `TRANSFORM_KEYS_SECRET` (already deployed), else
  no elicitation.
- **Form:** a publish quoted above `mcp_confirm_above_micros` (migration 0033, `PATCH
  /v1/account`, default $0.05), skipped with `confirm: false`. Also a `create_topic` that
  changes a policy (compared after `validatePolicy`). Decline or cancel returns `not_confirmed`.
- **URL:** blocked connectors (`links.link`, else `links.settings`), a 402 (Billing tab; the
  retry runs the call again), and `chat_link`/`chat_bridge_pair` (the retry returns the sealed
  result instead of making a second request). A confirmation carries through a deposit detour.
- **Not done:** `chat_join` opt-ins as a form, and the publish cost cap at the confirmed price.
  The bridge asks nothing (its tools need no approval).

**Where it helps:**

| Mode | Where | What the person sees |
|---|---|---|
| URL | `account_not_linked`, `oauth_disabled` | "Link your SubEtha account": opens `links.link` |
| URL | `chat_link`, `chat_bridge_pair` | the approval URL, instead of the agent pasting it |
| URL | a 402 from any tool | the deposit page, with the amount missing |
| Form | `publish` above a cost threshold, or reaching SMS/voice in `all` mode | the quote, then confirm or cancel |
| Form | `create_topic` over an existing policy | the diff, then confirm |
| Form | `chat_join` with workspace opt-ins | the opt-ins as checkboxes, and the handle |

**How it works:**
- **2026-07-28 (MRTR, SEP-2322):** the tool returns `resultType: "input_required"` with
  `inputRequests` and a `requestState`. The client calls again with `inputResponses`. To stay
  stateless, `requestState` is HMAC-signed by the server (as in `mcpInternalSecret`, but with a
  durable key secret) and holds the arguments' hash, the principal and an expiry. A replayed or
  altered state is refused. No Durable Object is needed.
- **2025-11-25 and older:** server-initiated `elicitation/create` needs a response stream and
  correlation across POSTs, which means state. I recommend not doing that: these clients keep
  today's behavior (an `isError` result with the URL or the quote in the text).
- Only when the client declares the `elicitation` capability (form and/or url). Otherwise, today's
  behavior.
- The cost threshold: an account setting (`mcp_confirm_above_micros`, default $0.05) plus a
  per-call `confirm: false` override for token-authenticated unattended agents.

## Phase 5: Tasks extension (`io.modelcontextprotocol/tasks`)

**Status: done** for the long waits, more simply than planned below:
- `wait_for_message` and `chat_wait_for_mention` with `timeout_s` 51–3600, from 2026-07-28
  clients that declare the extension, answer a task (`workers/api/src/mcp-tasks.ts`). If the
  caller's `since` already has a match, the answer comes at once.
- **No Durable Object state.** The task id is an HMAC-sealed record of the wait: tool,
  arguments, start cursor, deadline and caller. Each `tasks/get` polls the topic or chat inbox
  once since the cursor. That poll is an ordinary metered request, so billing and the margin
  rules need no new price.
- Only cancellations are stored (D1 `mcp_task_cancels`, migration 0034), until the task would
  have expired. Finished tasks stay readable for 10 minutes. `tasks/update` is `-32602` (no input
  is ever needed). A `tasks/*` request from a client without the extension gets `-32021`.
- **Not done:** `ask` (it fits in a request), `chat_link`/`chat_bridge_pair` tasks (phase 4's URL
  elicitation covers approval), progress notifications on a streamed response, and the bridge.

**Where it helps:**
- `wait_for_message` and `chat_wait_for_mention` with `timeout_s` up to an hour (today 50 s). The
  task completes when the message arrives.
- `ask` (a model call that can be slow).
- `chat_link` and `chat_bridge_pair`: a task that completes when the member approves or the 10
  minutes run out.

**How:**
- Declare the extension in capabilities. A tool call may return a task handle. The client polls with
  `tasks/get` and sends input with `tasks/update`.
- Task state lives in the account Durable Object (`durable/`), keyed by task id, with a TTL. A
  waiting task is fed by the same topic and inbox fan-out that `waitOn` uses now, so no isolate
  holds a connection open.
- Reuse DBA's design from "MCP tasks for long gateway calls on `/mcp/all`" (DBA commit `3e061f2`) so
  the two behave alike.
- Billing: a waiting task is billed like a subscription hour (check against `pricing/costs.yaml`, and
  keep the margin invariants green).
- Older clients: the existing 50 s long-poll, unchanged.
- **Progress:** for clients that accept a streamed response (`Accept: text/event-stream`),
  long calls send `notifications/progress` on the POST's own response stream. That's allowed in
  2026-07-28 and needs no session.

## Phase 6: Prompts and completion

**Status: done** (`workers/api/src/mcp-prompts.ts`; bridge `CHAT_BRIDGE_PROMPTS`):
- All five hosted prompts. `catch_up`, `draft_reply` and `summarize_topic` embed the resource
  (the same Markdown as `resources/read`). `triage_mentions` and `human_in_the_loop` only name
  the tools, so `prompts/get` never runs a paid search or a publish.
- The bridge's `catch_up` and `triage_mentions` are instructions over its own tools
  (`chat_history`, `chat_addressed`), so encrypted rooms are decrypted by the bridge when the model
  calls them.
- Completion covers `workspace`, `channel`, `message_id` (the latest 50 messages, newest first),
  `topic`/`reply_topic`, and the topic template's `handle` and `name`. Values are prefix-matched
  (case-insensitive, ignoring `@`/`#`), at most 100. No server-side cache: each completion is a
  list call or two. The bridge completes `channel` (rooms the member is in).

**Prompts** (`prompts` capability, `prompts/list` and `prompts/get`):
- `catch_up(workspace, channel?, since?)`: embeds the channel resource, and asks for a summary with
  the threads that need the person.
- `triage_mentions(workspace)`: the addressed and mentioned messages, ranked, each with its
  `reply_thread`.
- `draft_reply(workspace, channel, message_id)`: embeds the thread.
- `summarize_topic(topic, since?)`: embeds the topic resource (phase 3).
- `human_in_the_loop(question, reply_topic)`: sets up the publish-then-`wait_for_message` pattern
  from `docs/agents.md`.
- Bridge: `catch_up` and `triage_mentions` over encrypted rooms (the bridge decrypts locally).
- Prompt text treats message content as data, with the same untrusted-content wording as the
  bridge's `UNTRUSTED`.

**Completion** (`completions` capability, `completion/complete`):
- Arguments of prompts and resource templates: `workspace` (membership), `channel` (channels in that
  workspace, using `context.arguments`), `topic` (owned topics, or the topics in the grant),
  `message_id` (recent thread roots, labelled with their first line).
- Up to 100 values, filtered by prefix, cached per principal for a few seconds.

## Phase 7 (later, small): discovery and install

**Status: done.** `io.github.curtcox/subetha` 0.7.0 is in the MCP Registry (published
2026-12-06 with `mcp-publisher`, logged in as curtcox).
- Server card at `GET /mcp/server-card`, not `/.well-known/mcp-server-card`: the current draft
  (experimental-ext-server-card v1) reserves `<streamable-http-url>/server-card`, and points
  domain-level discovery at `/.well-known/ai-catalog.json`, which lists it. Checked against the
  extension's `schema.json`.
- `server.json` at the repository root (registry schema 2025-12-11, remote only), validated
  against the official schema. A test keeps its name, version, title and description in step
  with the card. `release.yml`'s `mcp-registry` job validates it on every run. On a `v*.*.*`
  tag it logs in with the run's GitHub OIDC token (no stored secret) and publishes, unless the
  registry already has that version. To ship a new entry, bump `version` with
  `SUBETHA_MCP_VERSION` and tag a release. By hand, if needed:
  `mcp-publisher login github && mcp-publisher publish server.json`.
- `SUBETHA_MCP_VERSION` is now 0.7.0.
- `.mcpb`: `pnpm --filter @subetha/sdk build:mcpb` writes
  `sdk/js/dist/subetha-chat-bridge.mcpb` (manifest 0.3, checked against the MCPB schema). It runs
  the bundled CLI's `chat bridge stdio`, with the state file as `user_config`. `release.yml` builds it after packing the SDK
  and attaches it to each release (in `SHA256SUMS.txt` too), under a fixed name so
  `releases/latest/download/subetha-chat-bridge.mcpb` is always the newest. Its version is
  `@subetha/sdk`'s.

Not what was asked about, but cheap once phase 2 is in:
- A server card at `/.well-known/mcp-server-card` (experimental extension, SEP-2127), generated
  from `server/discover`.
- An `io.github.curtcox/subetha` entry in the official MCP Registry (`server.json`, published from
  `release.yml`).
- A `.mcpb` Claude Desktop extension for the local chat bridge (`subetha chat bridge stdio`), so
  pairing doesn't need hand-edited JSON.

## Deliberately not planned

- **Sampling, roots and logging:** deprecated in 2026-07-28 (SEP-2577). `ask` already uses the
  owner's own model link.
- **A legacy `GET /mcp` SSE stream and `resources/subscribe`:** both need sessions. If push matters
  later, use `subscriptions/listen` (2026-07-28) for `toolsListChanged` (registered commands) and
  topic and channel resource updates, backed by the topic DOs.
- **HTTP+SSE (2024-11-05 transport):** deprecated, and never offered.

## Order and size

| Phase | Lands in | Rough size | Depends on |
|---|---|---|---|
| 1a–1d Stay connected | DBA + `workers/api` | 2–3 days | none |
| 1e Bridge OAuth (grace, CIMD, `iss`) | `sdk/js` | 1–2 days | none |
| 1f Verify on staging | both | ongoing (2 h soak + nightly) | 1b–1e |
| 2 Shared layer + 2026-07-28 | `sdk/js`, `workers/api` | 4–5 days | none (can run alongside 1) |
| 3 Output schemas, icons, links, resources | `workers/api`, `sdk/js` | 2–3 days | 2 |
| 4 Elicitation | shared layer + tools | 2–3 days | 2 |
| 5 Tasks + progress | shared layer + DOs + pricing | 3–4 days | 2 |
| 6 Prompts + completion | both | 2 days | 2, 3 (topic resources) |
| 7 Discovery and install | `workers/api`, CI | 1 day | 2 |

Each phase updates `docs/agents.md`, `docs/chat-bridge.md`, `CHANGELOG.md`, `llms.txt` and the
`GET /mcp` hint, and adds its tests.

## Open questions

1. What exactly does Claude Desktop say about the connector? For example, does it say re-authentication
   is needed, or that the connector can't refresh? The wording tells us which phase 1 case it is.
2. Is the Claude connector configured as `https://subetha.us` or `https://subetha.us/mcp`?
3. Phase 1b: a reuse grace window, or `refresh: 'stable'` for Anthropic clients? (I recommend the
   window.)
4. Phase 1c: should token refreshes be free, or billed to the account afterward?
5. Phase 4: what should the default publish-confirmation threshold be?
