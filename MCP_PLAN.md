# MCP servers: state and remaining work

This plan covers both MCP servers:
- **Hosted `/mcp`:** `workers/api/src/mcp*.ts`, with OAuth through devicebasedauth.org (DBA) in
  `connector.ts`.
- **Chat bridge:** `sdk/js/src/chat/bridge.ts`, which runs over stdio, on Node and as the
  `workers/chat-bridge` Worker, with its own small OAuth server.

Both share the protocol layer in `sdk/js/src/mcp/server.ts`. The user docs are
[docs/agents.md](docs/agents.md) and [docs/chat-bridge.md](docs/chat-bridge.md).

## What's built

| Phase | Hosted `/mcp` | Chat bridge |
|---|---|---|
| 1. Stay connected | AI-client access turned off answers each tool call with how to turn it back on, instead of a `403` on every request. DBA accepts the previous refresh token for 120 s while its successor is unused, so racing refreshes converge (DBA `c93e514`). | The same 120 s refresh grace; Client ID Metadata Documents; RFC 9207 `iss` |
| 2. Protocol | MCP 2026-07-28 (stateless, `server/discover`, `Mcp-Method`/`Mcp-Name` checks, cache hints) beside 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05 | same |
| 3. Output and resources | `outputSchema` on every tool (`mcp-schemas.ts`), icons, resource links, topics as `subetha-topic://` resources, cursor pagination | output schemas, icons |
| 4. Elicitation | For 2026-07-28 clients that declare it: forms confirm a costly publish (above `mcp_confirm_above_micros`, default $0.05) or a policy change. URLs handle linking, deposits and chat approvals. The request state is HMAC-sealed with `MCP_STATE_SECRET`. | none (its tools need no approval) |
| 5. Tasks | `wait_for_message` and `chat_wait_for_mention` up to an hour, as sealed tasks with no stored state except cancellations (`mcp-tasks.ts`) | none |
| 6. Prompts and completion | 5 prompts, completion of workspaces, channels, messages and topics (`mcp-prompts.ts`) | `catch_up`, `triage_mentions`, channel completion |
| 7. Discovery and install | `/mcp/server-card`, `/.well-known/ai-catalog.json`, `server.json` in the MCP Registry as `io.github.curtcox/subetha` (published by `release.yml` on a `v*.*.*` tag when `SUBETHA_MCP_VERSION` is new) | `subetha-chat-bridge.mcpb` attached to each release |

## Remaining work

Tracked as parts of `^mcp` in [TASKS.md](TASKS.md); the items below are the detail.

1. **Refreshes with an empty DBA balance** (decided by the owner, 2026-12-15). DBA charges
   `price('token')` for a connector refresh. With no balance, a refresh for subetha.us still
   succeeds: DBA signs a two-minute token marked `unpaid: true` and charges nothing. `/mcp` keeps
   the client connected and answers each tool call with `dba_balance_empty` and DBA's deposit link
   (`workers/api/src/connector.ts`). The next refresh after a top-up is paid and works.
2. **Live check that clients stay connected.** Connect Claude (web and Desktop) and Claude Code
   to `https://subetha.us/mcp` (not the bare domain: a refresh whose `resource` isn't the `/mcp`
   URL fails). Use it from two surfaces for over two hours, and confirm DBA logs refreshes with
   no revocations. The nightly double refresh that was to follow can't work as built (`^mcp-nightly-enable`):
   DBA issues connector tokens for `subetha.us` only, not for staging, and a stored refresh token is
   spent by its first run. DBA's own tests cover racing refreshes.
3. **`insufficient_scope` step-up.** Implemented behind `MCP_STEP_UP_ENABLED=true` (off by default):
   when enabled, a DBA connector token missing a connector grant action gets HTTP `403` with
   `WWW-Authenticate: Bearer resource_metadata=…, error="insufficient_scope", scope=…`, so clients
   ask for more scope (while non-connector scopes like `topics:setup` and API tokens stay HTTP 200
   `isError`). Enabling it in staging/production is deferred until live checks confirm a 403 on
   `tools/call` doesn't make clients drop the connection.
4. **Smaller gaps:**
   - The official conformance suite in CI, once the stable 2026-07-28 release is published.
     *(Wired in CI: `scripts/mcp-conformance.mjs` runs all 37 server scenarios that
     `@modelcontextprotocol/conformance@0.2.0` (stable) requires for 2026-07-28, plus
     `http-header-validation` and `json-schema-2020-12`, against `@subetha/sdk/mcp` in
     `.github/workflows/ci.yml`. The sampling and roots input requests some of them need are
     built by the fixture itself: SubEtha only ever asks a client to elicit.)*
   - *(Done: output schemas in DBA's copy of the tool catalog, which its gateway serves.)*
   - *(Done: OpenTelemetry `traceparent`/`tracestate` from `_meta` into message traces; `chat_join` opt-ins as an elicitation form; capping a confirmed publish at the confirmed price; `notifications/progress` on streamed SSE responses.)*

## Deliberately not planned

- **Sampling, roots and logging** are deprecated in 2026-07-28. `ask` uses the owner's own model
  link.
- **A `GET /mcp` SSE stream and `resources/subscribe`** both need sessions. If clients need push,
  use `subscriptions/listen` (2026-07-28), backed by the topic Durable Objects.
- **HTTP+SSE (the 2024-11-05 transport)** is deprecated and was never offered.
- **Server-initiated `elicitation/create` for clients before 2026-07-28** needs a response stream
  and state. Those clients get an `isError` result with the URL or the quote instead.
- **Tasks and elicitation in the bridge:** its tools are quick and need no approval.
