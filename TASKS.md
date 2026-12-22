# SubEtha: work

The work list for this repository, in [Tasklines](https://github.com/curtcox/todo/blob/v0.1.0/docs/formats/tasklines.md):
the only record of what is done, in progress and left. [PLAN.md](PLAN.md) and the `*_PLAN.md` files
hold the design; their tasks link to them. Agents: see "Work tracking" in [AGENTS.md](AGENTS.md).

"Done" means implemented and tested in this repository (`pnpm -r test`, `cargo test`, `pytest`,
Playwright E2E in CI). Production (`subetha.us`) and staging are deployed; production has DBA and
Clerk sign-in, Stripe, and live, webhook, Discord, Web Push and MCP delivery. Provider transports
(FCM, APNs, email, Slack, Telegram, Matrix, Twilio, gateways) are not configured in production yet;
`GET /v1/status` shows what is live.

- @curt Owner can:decide,review,release,secrets,ops,legal
- @claude Coding agent can:ts,js,rust,python,swift,kotlin,tests,docs
- @dba devicebasedauth.org, in ../device-based-auth
- @hashbin hashbin.org, in ../hashbin.org
- @cronly cronly.org, in ../cronly

## Areas

One task per area of [PLAN.md §14](PLAN.md#14-status), with a part per piece left.

- [x] Core relay, ledger, console, TS SDK + CLI ^core
- [/] Control plane: DBA devices and sign-in, policies, traces, dry runs, escalation, webhooks, alerts ^control-plane
  [docs/alerts.md](docs/alerts.md).
  - [ ] Escalation E2E in staging
    - [x] Staging escalation E2E runner script and tests ^escalation-e2e-harness who:claude done:2026-12-14
      Added scripts/escalation-e2e.mjs exercising dry-run + X-Deadline pruning, idempotent early-ack cancellation, unacknowledged exhaustion + dead-lettering, and X-Expires cancellation via self-contained topic-forwarding endpoints with automatic cleanup. Verified: sdk/js/test/escalation-e2e.test.ts (4/4) and tsc.
    - [ ] Run escalation E2E script against staging and record results ^escalation-e2e-staging who:curt needs:ops after:escalation-e2e-harness,staging-money
      Reassigned with --force: Curt handed off this staging operations task in session and authorized using the configured staging token.
      This session has no SUBETHA_TOKEN, and the staging GitHub Environment has no SubEtha admin-token secret. The staging run still needs a funded admin token supplied through an approved secret location.
      Verified 2026-12-21: subetha-staging D1 has 0 accounts/dba_links and env.staging has no TALLY_ORIGIN or TALLY_KEY (paid work fails closed); needs staging tally (e.g. tally-preview) + funded admin SUBETHA_TOKEN, or running against production.
      Curt chose staging tally on 2026-12-21. nightly.yml now runs the script on staging once SAMPLES_TOKEN is set (^staging-money); then record the run here.
  - [ ] Turn on subetha's site events in production (DBA joined accounts J7) ^site-events-live who:curt needs:secrets,ops #external
    node workers/api/scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/subetha; set DBA_EVENTS_KEY (DBA key, scope events:issue, subetha.us audience); deploy with a v* tag; DBA operator sets the subetha.us audience revocation_webhook; check https://subetha.us/.well-known/jwks.json has a key, then one consented event end to end. workers/api/docs/site-events.md
  - [x] Publish DBA domain proofs for SubEtha-operated hostnames through REST ^dba-domain-proof needs:ts,docs,tests who:claude done:2026-12-18
    Provide operator-authorized REST operations to publish, inspect and remove a DBA proof at /.well-known/devicebasedauth.json on supported SubEtha origins. Route the public proof on the exact origin being verified, including the staging and self-hosted cases that the deployment supports. Check hostname authorization independently of topic and workspace access. Coordinate with curtcox/device-based-auth ^dba-domain-proof.
    Update spec/openapi.yaml, the API reference and DBA/deployment and self-hosting guides. If exposed through hosted MCP, update its catalog and setup examples and reuse REST authorization. Add an executable publish and verify example plus tests for wrong host, unauthorized writes, retry and cleanup.
    Operator PUT/GET/DELETE publisher + public well-known document; unit tests pass, and DBA's joined check verified REST and MCP publish/cleanup on the local Worker
  - [x] Set up alerts for a topic without the console: endpoints, subscriptions, tokens and traces for DBA devices and MCP clients ^device-control-plane done:2026-12-21
    An enrolled DBA device can create a topic and set its caps (`subetha:topics:setup`) and register its own Web Push. The rest of docs/alerts.md needs an `admin` token, and a first one comes only from a console sign-in. Owner decision 2026-12-20: grants limited to the topics they name, and the owner's approval at DBA for each token.
    - [x] DBA actions for the rest of the setup, limited to the topics a grant names ^device-alert-setup needs:ts,docs,tests who:claude done:2026-12-21
      Policy: `min_priority`, `dead_letter`, `dead_letter_on` and `quiet_hours`. Endpoints and subscriptions: list, add, change, delete and verify, for those the grant's topics use. Who may publish or read, other topics, billing, account settings and DBA links stay with an admin. Decide which actions need an online decision or a DBA gate: an endpoint sends the topic's messages somewhere new. This changes "devices never manage the account" (dba.ts, docs/tokens.md) on purpose; say so there. Add the actions to the catalog DBA holds.
      Expanded topics:setup (min_priority, dead_letter, dead_letter_on, quiet_hours), added routing:read and routing:write with online DBA decisions (dba_decision SKU, body_sha256 binding), updated audience setup, OpenAPI, docs, and DBA catalog; 746 API tests and all 13 workspaces green
    - [x] Create a token from a device, approved by the owner at DBA each time ^device-token-approval needs:ts,docs,tests after:device-alert-setup who:claude done:2026-12-21
      A new action whose catalog entry requires one of the owner's gates, with the token's scopes, caps and expiry in the request digest. Never `admin`, always a daily cap, and never wider than the grant. The secret is sealed to a public key the caller sends, so no MCP result, log or transcript holds it (DBA's `^api-keys-api` works this way). Revoking needs no approval.
      Added subetha:tokens:write (gated in DBA catalog with require+fail_open:false), RFC 7516 JWE secret sealing (sealed.ts), strict grant/cap/expiry/transport narrowing, offline list/revoke within grant, OpenAPI/docs, and tests; 749 API tests and all 13 workspaces green
    - [x] Read a message's trace with `subscribe` on its topic ^device-traces needs:ts,docs,tests who:claude done:2026-12-21
      `GET /v1/traces/{id}` needs `admin` today, so a caller that sent a test alert can't see whether it arrived or was acknowledged. Hide endpoint addresses from callers without admin.
      GET /v1/traces/:id now accepts owner credentials with subscribe on the topic (tokens, DBA devices, enrolled devices) in addition to admin; TopicDO.getTrace redacts endpoint addresses, detail.location/topic, chain forward targets, and HTTP error bodies for non-admin callers. Updated OpenAPI, docs/alerts.md, docs/pricing.md, and docs-index. Verified: pnpm typecheck, pnpm test (741 Worker tests), pnpm check:architecture.
    - [x] MCP tools for the same, for connected clients too ^mcp-alert-setup needs:ts,docs,tests after:device-alert-setup,device-token-approval,device-traces who:claude done:2026-12-21
      Endpoints, subscriptions, tokens and traces have no tool, and `list_topics` and `create_topic` refuse clients connected through DBA. Reuse the REST checks, and offer the tools only to a grant that holds the actions.
      Added 13 MCP alert-setup tools (get_trace, endpoints, subscriptions, sealed tokens), enabled list_topics/create_topic for DBA topics:setup grants, filtered tools/list by caller grants, forwarded outer /mcp auth to DBA authorize, updated connector scopes, spec/tools.json, docs/agents.md, and tests; 752 API tests and all 13 workspaces green
    - [x] `subetha` CLI commands that act as an enrolled DBA device for topic policy, endpoints, subscriptions, verification and tokens ^cli-alert-setup needs:ts,docs,tests after:device-alert-setup,device-token-approval who:claude done:2026-12-21
      The CLI sends a DBA proof only in `subetha login`, and a signed device key carries spend, not grants, so `topics:setup`, `routing:*` and `tokens:write` reach REST callers only. Add commands for each, using `dba headers` or a DBA profile. `subetha token create --sealed` makes a P-256 key, sends `seal_to`, waits through `gate_pending` while the owner approves at DBA, unseals, and writes only the secret to stdout, so it pipes into another tool's secret store and is never displayed. The SDK's `createToken` gains `seal_to` and an unseal helper.
      Moved JWE sealing to @subetha/sdk/protocol (sealed.ts), added seal_to to SubEtha.createToken plus whoami/endpoint/subscription options, added CLI --dba/--dba-profile and alert-setup commands (topics get/set, endpoints add/verify/update/delete, subscriptions add/update/delete, token create --sealed with gate_pending wait + stdout-only unsealed secret), docs/sdks.md, and tests; all 13 workspaces green
    - [x] Link a DBA account from a terminal, approved at DBA ^dba-link-terminal needs:ts,docs,tests who:claude done:2026-12-21
      `POST /v1/dba/link/start` needs an admin console session and ends in a browser redirect, so an owner who sets up from a terminal or an agent still opens the console once, and DBA's shared balances and events answer with the link address until then. Proposal: start the link from the CLI (device code or local callback) or from a DBA device credential holding a link action, with the owner approving at DBA. The decision above (the link decides whose devices act for the account) is then made in DBA's approval, not in the console. needs:decide because it revisits that decision.
      Curt approved both terminal OIDC and DBA device-action linking flows on 2026-12-21.
      Added terminal OIDC polling (POST /v1/dba/link/start mode:terminal -> standalone /auth/dba/callback -> polling /v1/dba/link/finish) and DBA device-credential linking (POST /v1/dba/link with gated subetha:account:link for both new accounts and one-time link_code mode:device), plus SDK/CLI subetha dba status|link|unlink, OpenAPI/docs/docs-index, DBA catalog v31 + connector authorize support (device-based-auth 0313c221), and Worker/CLI tests; all 13 workspaces (756 API tests, 180 SDK tests), check:architecture (0 clones, 0 knip) green
    - [x] Document setting up alerts from a terminal or an agent, and the steps that stay with a person and why ^alert-setup-docs needs:docs after:mcp-alert-setup,cli-alert-setup who:claude done:2026-12-21
      In docs/alerts.md, with an executed example. What stays: the first sign-in that links a DBA account (it decides whose devices act for the account); allowing Web Push (the browser asks the person, on that phone or laptop); reading the code sent to a phone or email (it proves who holds it; the code can then be posted by API); adding money (the cardholder pays); carrier and provider registration (`^a2p`, `^email-slack`: the account holder signs). An agent browser stays refused in the console (docs/agents.md); these routes are its way instead.
      Documented terminal/CLI, TypeScript SDK, and MCP alert setup in docs/alerts.md with executed CI sample (docs/samples/ts/alert-setup.ts) and CLI sample (docs/samples/cli/alert-setup.sh), plus the table of steps that stay with a person and why; rebuilt docs-index; all 13 workspaces (753 API tests) green
    All 7 subtasks complete (device-traces, device-alert-setup, device-token-approval, mcp-alert-setup, cli-alert-setup, dba-link-terminal, alert-setup-docs)
  - [x] Provision and rotate a topic-scoped service publisher from the terminal ^service-publisher-terminal needs:docs,decide who:claude done:2026-12-21
    A short-lived DBA setup device can create a sealed publish token, but POST /v1/tokens caps its expiry at the device credential. Document a supported path for an unattended service to keep publishing after setup ends, or propose the missing capability. Prefer a renewable runtime identity where available. Keep owner approval, topic and spend limits, revocation and audit, and send secrets directly to a secret store. Verify initial setup and rotation without the console. If a console step stays, explain the control it provides and the approved alternative.
    Curt approved documenting the existing renewable identity and owner-approved sealed bearer rotation options on 2026-12-21, keeping the current scope, expiry and spend limits.
    Documented the renewable DBA CLI profile, per-run GitHub workloads, and supervised sealed bearer rotation, with dry-run checks. Rebuilt docs search and verified all 13 workspaces with pnpm typecheck and pnpm test, including 758 Worker and 180 SDK tests.
- [/] Web Push, FCM, APNs (operator and BYO credentials) ^push
  Code done; Web Push keys live in staging and production. Steps: [PUSH_PLAN.md](PUSH_PLAN.md).
  - [ ] Web Push checks on real devices (PUSH_PLAN.md step 1, items 5–6) ^push-devices needs:ops who:curt
  - [ ] Apple and Firebase accounts (PUSH_PLAN.md step 2) ^push-accounts needs:ops,secrets who:curt #external
  - [ ] FCM and APNs keys, sample-app registration, SDK helpers (PUSH_PLAN.md steps 3–5) ^push-native after:push-accounts
  - [x] Push key-rotation runbook in infra/secrets.md (PUSH_PLAN.md step 5) ^push-rotation-runbook who:claude done:2026-12-14
    Added Push key rotation runbook to infra/secrets.md (zero-downtime APNs .p8 and FCM service-account rotation, APNS_RELAY_SECRET, trace diagnostics for revoked keys, and never-rotate VAPID warning) and updated PUSH_PLAN.md step 5. Verified: apps/site tests (35/35), tl check --strict.
- [/] Static web apps through DBA ^static-apps
  - [ ] Live check through DBA's frame needs:ops who:curt
- [/] Email, Slack ^email-slack
  - [ ] Provider setup in production needs:ops,secrets who:curt #external
- [/] MCP: hosted `/mcp` and the chat bridge ^mcp
  Done: MCP 2026-07-28, elicitation, tasks, prompts, MCP Registry entry. Details: [MCP_PLAN.md](MCP_PLAN.md), "Remaining work".
  - [x] Decide how refreshes with an empty DBA balance behave (MCP_PLAN.md item 1) ^mcp-refresh needs:decide who:curt,claude done:2026-12-15
    Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: a refresh with an empty DBA balance succeeds unpaid, and the next /mcp call fails with a visible 402 (device-based-auth and here).
    Both halves live: subetha 82192f0 (Deploy green), device-based-auth c82ad6f (CI and production deploy green; spec/credential.md §6d). --force: Curt decided in session on 2026-12-15 and handed the work to Claude.
  - [ ] Live check that Claude web, Desktop and Code stay connected for two hours (item 2) ^mcp-live needs:ops who:curt
  - [ ] Nightly double-refresh check against staging DBA (item 2) ^mcp-nightly
    - [x] Double-refresh check script, unit tests, and gated nightly.yml job ^mcp-nightly-script who:claude done:2026-12-14
      Added scripts/mcp-double-refresh.mjs (RFC 9728/8414 token endpoint discovery, /mcp resource guard, concurrent double refresh_token convergence check, POST /mcp tools/list verification, secret-free output) and gated mcp-double-refresh job in .github/workflows/nightly.yml. Verified: sdk/js/test/mcp-double-refresh.test.ts (3/3), tsc.
    - [ ] Provision staging DBA refresh secrets and verify nightly double-refresh job ^mcp-nightly-enable who:curt needs:ops,secrets after:mcp-live,mcp-nightly-script
  - [ ] `insufficient_scope` step-up, once a 403 on `tools/call` is known not to drop clients (item 3) ^mcp-step-up
    - [x] Feature-flagged insufficient_scope 403 step-up on /mcp tools/call (MCP_STEP_UP_ENABLED, off by default) and tests ^mcp-step-up-code who:claude done:2026-12-14
      Added MCP_STEP_UP_ENABLED feature gate (off by default), required_scope on requireDbaGrant 403s, and RFC 6750 WWW-Authenticate insufficient_scope 403 step-up on /mcp tools/call for DBA connector scopes (excluding non-connector scopes and API tokens). Verified: mcp-protocol.test.ts (13/13), connector.test.ts (7/7), mcp-catalog.test.ts (3/3), tsc.
    - [ ] Verify 403 insufficient_scope on tools/call does not drop live MCP clients and enable MCP_STEP_UP_ENABLED ^mcp-step-up-enable who:curt needs:ops,decide after:mcp-step-up-code
  - [ ] Smaller gaps: `traceparent` from `_meta`, the conformance suite, output schemas in DBA's catalog, `chat_join` elicitation, capping a confirmed publish, progress notifications (item 4) ^mcp-gaps
    - [x] In-repo MCP gaps: traceparent from _meta, chat_join elicitation, confirmed publish price cap, notifications/progress ^mcp-gaps-inrepo who:claude done:2026-12-13
      Added _meta traceparent/tracestate propagation to message traces, confirmed publish price capping via sealed maxCostMicros, chat_join workspace opt-in form elicitation, and SSE notifications/progress streaming; verified with sdk/js (7/7) and workers/api MCP tests (25/25).
    - [x] Official MCP 2026-07-28 conformance suite in CI (once published) ^mcp-conformance #external done:2026-12-19
      - [x] MCP 2026-07-28 conformance harness, protocol fixes, and CI job (@modelcontextprotocol/conformance) ^mcp-conformance-harness who:claude done:2026-12-14
        Fixed 2026-07-28 _meta/header-mismatch/removed-methods handling and added isLocalhostRequest in sdk/js/src/mcp/server.ts; added scripts/mcp-conformance.mjs (28 official 2026-07-28 server scenarios via @modelcontextprotocol/conformance@0.2.0-alpha.12), sdk/js/test/mcp-conformance.test.ts, and ci.yml mcp-conformance job. Verified: 28/28 conformance scenarios, mcp-server (8/8), mcp-conformance (3/3), chat-bridge (10/10), workers/api MCP (32/32), tsc.
      Pre-release @modelcontextprotocol/conformance@0.2.0-alpha.12 is wired in CI via ^mcp-conformance-harness (28/28 2026-07-28 scenarios passing); bump to stable 0.2.0 once GA and tick.
      2026-12-18 (claude): stable 0.2.0 is out, with the same server scenarios as alpha.12; CI now pins it and runs 33/33 (5 more required ones added). Left for the owner to tick (#external); the 6 required scenarios still failing are ^mcp-conformance-input-required.
      - [x] Pass the 6 remaining required 2026-07-28 server scenarios: input-required-result-basic-sampling, -basic-list-roots, -multiple-input-requests, -multi-round, -non-tool-request, -capability-check (mostly fixture tools missing from scripts/mcp-conformance.mjs, e.g. test_input_required_result_capabilities) ^mcp-conformance-input-required who:claude needs:ts,tests done:2026-12-18
        Fixture tools for sampling, roots/list, multiple inputs, three rounds with a sealed requestState that changes each round, and capability-gated asks, plus an input_required prompt, in scripts/mcp-conformance.mjs; no SDK change. 39/39 scenarios with conformance 0.2.0 (all 37 required server ones); sdk/js test/mcp-conformance.test.ts 4/4, test/mcp* 16/16.
      Stable 0.2.0 runs in CI (mcp-conformance job), 39/39 scenarios. --force: #external, and the owner said in session on 2026-12-19 to tick it.
    - [ ] Output schemas in DBA's copy of the tool catalog ^mcp-dba-schemas who:dba #external
- [/] SubEtha Chat ^chat
  Done: workspaces, threads, media, attention, policies, commands, feeds, search, encrypted rooms ([docs/chat.md](docs/chat.md)). Details: [CHAT_PLAN.md §9](CHAT_PLAN.md#9-status-and-remaining-work).
  - [ ] Launch checklist in docs/chat-operations.md, a chat section in the legal drafts, and no holder of the reserved handle `search` (S5) ^chat-launch needs:ops,legal who:curt
    - [x] Chat legal draft sections (terms, privacy, aup) and staging chat smoke-test runner with tests ^chat-launch-prep who:claude done:2026-12-14
      Drafted SubEtha Chat sections in docs/legal/{terms,privacy,aup}.md (user content, uploads, reporting/takedown, encrypted rooms), documented S5 D1 check in docs/chat-operations.md, and added scripts/chat-smoke.mjs staging smoke runner. Verified: sdk/js/test/chat-smoke.test.ts (3/3), tsc, apps/site tests (35/35).
  - [x] App features listed in CHAT_PLAN.md §9, "App" ^chat-app done:2026-12-14
    - [x] Virtualized message lists, new-messages line, and jump-to-date ^chat-app-list who:claude done:2026-12-14
      Added variable-height windowed virtualization + content-visibility: auto deferral for off-screen rows (apps/chat/src/list.ts, MessageList), New messages separator from initial last_read cursor, and Jump-to-date control with ULID timestamp floor history queries. Verified: apps/chat/test/app.test.ts (24/24), tsc, vite build.
    - [x] Formatting toolbar, drafts, and server-side Later list ^chat-app-compose who:claude done:2026-12-14
      Added Markdown formatting toolbar with keyboard shortcuts (Mod-b/i/e) and per-room/thread localStorage drafts with sidebar draft indicators (apps/chat/src/composer.tsx), plus server-side Later list (saved_later table, GET/POST/PATCH/DELETE /v1/chat/:ws/me/later, SDK client methods, LaterPanel + save-for-later button). Verified: chat-attention.test.ts (9/9), app.test.ts (25/25), tsc, vite build.
    - [x] Offline outbox and browser push toggle inside the app ^chat-app-offline-push who:claude done:2026-12-14
      Added persistent offline outbox (apps/chat/src/outbox.ts, auto-queuing when offline or on network error, FIFO flush on reconnect, Retry/Discard UI) and in-app Browser Push toggle inside NotificationsPanel (registers /sw.js, subscribes via VAPID key from /v1/config, creates webpush endpoint & inbox route). Verified: app.test.ts (27/27), tsc, vite build.
    - [x] String catalog for chat app UI copy ^chat-app-i18n who:claude done:2026-12-14
      Added typed string catalog with placeholder interpolation, BCP-47 locale fallback (region -> language -> en), runtime locale registration, and reactive locale signal (apps/chat/src/strings.ts), wired into apps/chat/src/app.tsx. Verified: app.test.ts (28/28), tsc, vite build.
    - [x] Clerk sign-in inside the app and signed posts as a DBA device ^chat-app-auth who:claude done:2026-12-14
      Added Clerk sign-in inside SubEtha Chat (apps/chat/src/auth.ts, dynamic JWT refresh via SubEtha token provider, embedded Clerk SignIn widget, signOut cleanup) and Ed25519 signed posts as a DBA/browser device (shared subetha.browserDeviceSeed, enrollment via POST /v1/devices, buildSignedChatEnvelope + postEnvelope toggle). Verified: app.test.ts (30/30), tsc, vite build.
    - [x] Bookmarks and channel files gallery ^chat-app-bookmarks-files who:claude done:2026-12-14
      Added channel bookmarks (bookmarks table in WorkspaceDO, GET/POST/DELETE /v1/chat/:ws/channels/:c/bookmarks with URL validation & auth, SDK methods, BookmarksBar strip) and channel files gallery (apps/chat/src/gallery.ts, FilesPanel with All/Images/Video/Audio/Documents filter tabs and E2EE attachment support). Verified: chat.test.ts (12/12), app.test.ts (32/32), tsc, vite build.
    - [x] Skin tones and image emoji set ^chat-app-emoji who:claude done:2026-12-14
      Added Fitzpatrick skin-tone modifiers (picker swatch bar, _tone1.._tone5 shortcode resolution, UTS #51 Emoji_Modifier_Base handling) and optional Twemoji SVG image emoji set with automatic native fallback (apps/chat/src/emoji.ts, picker.tsx, markdown.tsx). Verified: app.test.ts (33/33), tsc, vite build.
    All 7 app feature groups in CHAT_PLAN.md §9 completed and verified (screen-reader pass by a person tracked separately under ^chat-screen-reader).
  - [ ] A screen-reader pass by a person ^chat-screen-reader needs:review who:curt
  - [x] Server features listed in CHAT_PLAN.md §9, "Server" ^chat-server done:2026-12-13
    - [x] Notifications for edits (newly added mentions) and reactions (to target author) ^chat-server-notify-edit-react who:claude done:2026-12-13
      Added inbox notifications for newly added mentions on message edits (without double-notifying existing mentions) and reaction notifications to target message authors (respecting room mute/ignore levels and ignoring self-reactions); updated spec/tools.json and verified with chat-attention.test.ts (7/7) and mcp-catalog.test.ts (3/3).
    - [x] Natural-language reminder times and reminders to channels (reminders_to_channel) ^chat-server-reminders who:claude done:2026-12-13
      Added natural-language time parsing (sdk/js/src/chat/time.ts: compound durations, relative days, weekdays, clock times) wired into WorkspaceDO.when and /remind, plus channel reminders (target: channel) gated by reminders_to_channel at creation and fire time; verified with sdk/js chat-time (3/3), chat-attention (8/8), and chat-commands (6/6).
    - [x] World-readable channels (public_read) and anonymous feeds ^chat-server-public-read who:claude done:2026-12-13
      Added world-readable channels (public_read flag on rooms/ChatAccess/ChannelView, incompatible with private/encrypted and auto-cleared on privatization), anonymous reads in TopicDO.canRead + GET /v1/chat/:ws/channels/:c, anonymous RSS/Atom/JSON feeds at GET /v1/chat/:ws/channels/:c/feed/:format, and SDK support; verified with chat-integrations (9/9) and chat (11/11).
    - [x] Presigned direct uploads for large video (large_media) ^chat-server-large-media who:claude done:2026-12-13
      Added presigned direct uploads up to 100 MB (POST /v1/chat/:ws/uploads/presign with SigV4 R2 PUT URLs or signed streaming PUT /uploads/direct/:uid, POST /uploads/:uid/complete with magic-byte sniffing & mechanism re-check for large_media/video_upload, and SDK presignUpload/completeUpload); verified with chat-media.test.ts (13/13) and tsc.
    - [x] Per-bot rate limits and bots as DBA devices ^chat-server-bots who:claude done:2026-12-13
      Added per-member/bot rate_per_min and burst overrides (members table, PATCH /v1/chat/:ws/members/:handle, ChatAccess, TopicDO.chatLimit) and bots backed by DBA or enrolled devices (POST /v1/chat/:ws/bots, auth.ts attachDeviceBots + chatLinks, SDK createBot); verified with chat-limits.test.ts (6/6) and tsc.
    - [x] DBA-brokered grants for MCP command handlers ^chat-server-mcp-grants who:claude done:2026-12-13
      Added DBA-brokered grants for MCP command handlers (migration 0035_command_credentials.sql, POST/GET/DELETE /v1/chat/:ws/commands/:name/grant + /grant/finish, signedAudienceFetch with DPoP + audience binding, SDK grant methods); verified with chat-commands.test.ts (7/7) and tsc.
    All six actionable server items in CHAT_PLAN.md §9 completed and verified (external_shared_channel enforcement awaits shared channels).
  - [x] Encrypted rooms: encrypted uploads, a key verification UI, key transparency ^chat-e2ee who:claude done:2026-12-14
    Added client-side AES-256-GCM encrypted uploads/downloads (SDK + apps/chat), accessible safety-number key verification UI (apps/chat/src/privacy.tsx), and append-only hash-chained key transparency log (GET /v1/chat/:ws/e2ee/log + verifyKeyLog head pinning). Verified: chat-e2ee.test.ts (SDK 3/3, workers 4/4), chat-privacy.test.ts (5/5), app.test.ts (21/21), vite build, tsc.
  - [ ] Publish the VS Code extension and `subetha-chat-lsp` ^chat-editors-publish needs:release,secrets who:curt #external
  - [x] `/command` argument completion in the editors ^chat-editors who:claude done:2026-12-13
    command_arg completion in SDK, /v1/chat/:ws/complete, subetha-chat-lsp (+ signature help & hover), VS Code bundle, and apps/chat composer; vitest + tsc pass across all 5 packages
  - [x] Search: semantic search (C8), feeds across workspaces, restoring an export ^chat-search done:2026-12-15
    - [x] Restore a chat export into a workspace (POST /v1/chat/:ws/import, SDK helper, CLI) ^chat-export-restore who:claude done:2026-12-13
      Added POST /v1/chat/:ws/import (NDJSON or JSON, dry_run, channel creation, thread remapping, original author/time attribution without forging from, owner/admin auth), ChatClient.importExport(), and CLI subetha chat import; verified with chat-search.test.ts (14/14) and tsc.
    - [x] Semantic search (C8) ^chat-semantic-search needs:decide who:curt,claude done:2026-12-15
      Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: build it, opt-in per workspace by an owner, its own SKU, never encrypted rooms; short design first, including the embedding provider.
      sort=semantic, opt-in by the owner (spec/chat.md §10.2.2, CHAT_PLAN.md V1–V11), Workers AI bge-m3, own SKUs, never encrypted rooms; relay chat-semantic.test.ts. --force: Curt decided in session on 2026-12-15 and handed the work to Claude.
    - [x] Feeds across workspaces (token and billing design) ^chat-cross-feeds needs:decide who:curt,claude done:2026-12-15
      Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: build it, reader pays: a personal feed token over the workspaces its owner belongs to. Approves extending the URL-token deviation to this one feed URL.
      Built (CHAT_PLAN.md F1–F7, spec/chat.md §9.1.1): /v1/chat/me/feeds, the maker pays. Relay tests 676/676, personal-feeds.test.ts 5/5, chat-integrations e2e run in Chrome. --force: Curt decided in session on 2026-12-15 and handed the work to Claude.
    All three parts done: restoring an export, feeds across workspaces, search by meaning.
- [/] Chat bridges (stdio, Node, a Worker in the user's account) ^chat-bridges
  Phases 1–3 built and tested locally. Plan: [CHAT_BRIDGE_HOSTING_PLAN.md](CHAT_BRIDGE_HOSTING_PLAN.md).
  - [ ] Live acceptance with ChatGPT and Claude.ai, a fresh Cloudflare account and each local MCP client (§5) ^bridge-live needs:ops who:curt
  - [ ] Phases 4–8 of the hosting plan ^bridge-phases
    - [x] Reproducible bridge Worker bundle builder and hash verifier (Phase 4 in-repo prep) ^bridge-phase4-bundle who:claude done:2026-12-14
      Added reproducible single-file ESM bridge Worker builder and SHA-256/SRI content-hash verifier (scripts/bridge-bundle.mjs, workers/chat-bridge build/verify scripts). Verified: bridge-bundle.test.ts confirms byte-for-byte reproducibility, zero node: imports, and tamper rejection; tsc passes.
    - [ ] Publish bridge bundle to hashbin (R6) and Deploy-to-Cloudflare button (Phase 4 ops) ^bridge-phase4-publish who:curt needs:ops after:bridge-live
    - [ ] Phases 5–8: cronly schedules (after R1/R7), on-demand adapters, MCP Apps widget spike (R5) ^bridge-phases-5-8 who:curt needs:decide after:bridge-live
  - [ ] hashbin provenance; cronly ^bridge-siblings
    - [x] Hashbin provenance fetch-and-verify deploy helper in scripts/bridge-bundle.mjs and tests ^bridge-provenance-fetch who:claude done:2026-12-14
      Added resolveBundleUrl, fetchAndVerifyBundle, and CLI fetch subcommand to scripts/bridge-bundle.mjs (HTTPS enforcement, max-size guard, SHA-256/SRI verification before writing to disk) and updated CHAT_BRIDGE_HOSTING_PLAN.md §6.4. Verified: sdk/js/test/bridge-bundle.test.ts (2/2) and tsc.
    - [ ] Publish test bridge bundle to hashbin (R6) and test cronly scheduled HTTP action (R7/R1) ^bridge-siblings-ops who:curt needs:ops,decide #external after:bridge-provenance-fetch
- [/] Twilio SMS/voice ^twilio
  Code done.
  - [ ] A2P 10DLC approval ^a2p needs:ops,legal who:curt #external
  - [ ] Staging escalation test after:a2p
- [/] P2PMFA guarded-line voice bridge ^guarded-voice
  Code and adversarial tests done, feature-gated off by default ([docs/guarded-voice.md](docs/guarded-voice.md)).
  - [ ] Legal review of the [draft consent policy](docs/legal/guarded-voice-consent.md) needs:legal who:curt
  - [ ] Live consented staged-scam check needs:ops who:curt
- [/] Reticulum gateway ^reticulum
  - [ ] Hosted deployment needs:ops who:curt #external
  - [ ] Sideband round trip needs:ops who:curt
- [/] Discord, Telegram, Matrix, MQTT, Meshtastic/LoRa ^gateways
  Done: relay senders, Telegram inbound hook, MQTT and Meshtastic gateways.
  - [ ] Hosted gateway deployments and operator credentials in production needs:ops,secrets who:curt #external
- [/] Rust core + Swift, Kotlin, Flutter, React Native SDKs and samples ^native-sdks
  Done; CI builds them.
  - [ ] Scripted flow on physical devices needs:ops who:curt
- [/] Edge transports (BLE, audio, QR, LAN) ^edge
  Done: protocol, shims, sample apps.
  - [ ] Demos on physical phones needs:ops who:curt
  - [ ] Apple multicast entitlement for LAN needs:ops who:curt #external
- [x] Transforms, asking, moderation, ingest, posting as the owner ^transforms
- [x] Any-of tag filters, dead-letter topics, topic forwarding ^routing done:2026-12-15
  All four phases built: [ROUTING_PLAN.md](ROUTING_PLAN.md).
  - [x] Answer the open questions in ROUTING_PLAN.md §7 ^routing-questions needs:decide who:curt,claude done:2026-12-15
    Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: max_cost_usd_micros caps the whole forwarding chain; dry runs include the targets' fan-out; the suppressed count is sent at the end of the hour (cap stays 60). No copies in dead letters; mobile SDKs wait for general filters.
    ROUTING_PLAN.md R14-R18. Chain cap kept in the first topic's trace (chainLeft/chainClaim), dry-run forwards, hourly suppressed event. Verified: forwarding 12, dead-letter 14, full pnpm test (workers/api 670), typecheck.
  Every part built: filters, dead letters and forwarding (ROUTING_PLAN.md), and the §7 questions settled (^routing-questions).
- [/] Docs and tools ^docs-tools
  - [ ] `SAMPLES_TOKEN` for nightly samples against staging needs:secrets who:curt after:staging-money
  - [x] Document existing routes missing from OpenAPI ^openapi-existing-routes needs:docs who:claude done:2026-12-14
    Found while validating tally-funded-sharing: current main fails sixteen OpenAPI coverage checks for existing operator-metering and chat routes. The funded-sharing diff adds no routes. Await owner authorization before fixing this discovered work.
    Documented the sixteen existing metering and chat operations with request fields, access requirements, status codes and response schemas. All 459 specification tests pass; no runtime routes were changed.
    Extended the approved coverage repair after integrating concurrent main: also documented three bookmark operations; all 462 specification checks pass.
    Current main independently documents every operation repaired by this PR; integrated its canonical OpenAPI descriptions to avoid duplicate paths and preserve its new docs manifest. The approved runtime privacy and funding fixes remain.
  - [x] Declare the bridge bundler executable as a direct dependency ^bridge-build-dependency needs:js who:claude done:2026-12-14
    A newer main commit introduced scripts/bridge-bundle.mjs, which invokes root node_modules/.bin/esbuild, but the root package does not declare esbuild. Fresh frozen install and pnpm build reproduce ENOENT; fix approval pending.
    Declared exact esbuild 0.28.2 at workspace root, matching the workspace toolchain, so a fresh install provides the executable used by the reproducible bridge builder. Complete build and type checks pass; workspace tests include the integrated bookmark/OpenAPI coverage.
  - [x] Update stale chat browser checks for encrypted uploads and emoji controls ^chat-browser-checks needs:tests who:claude done:2026-12-14
    PR 5 CI passes TS, Rust, Python and 1M-message scale checks but both browser jobs fail existing assertions: encrypted-room attachment control expected absent after encrypted uploads were added, and custom-emoji menu label mismatch. Preserve ciphertext/privacy assertions; approval pending before changing these tests.
    Replaced stale attachment-absence assertion with an encrypted attachment round trip: relay bytes and history omit plaintext/name, recipient browser decrypts a local blob. Updated the custom-emoji selector. Both previously failing browser scenarios pass locally against workerd; original message, search and integration privacy checks remain.
  - [x] Investigate funded-account refusals during concurrent chat flood ^funded-flood-refusals needs:js who:claude done:2026-12-14
    PR 5 scale job and its isolated retry both rejected synthetic funded flood requests with 402 (required 19 microdollars), while duplicate scale, latency, delivery and million-message checks passed. Do not weaken prepaid enforcement or acceptance assertions. Owner approval is required before investigating/fixing this newly discovered blocker.
    Owner explicitly approved investigation, repair, deployment and verification on 2026-12-14; preserve prepaid enforcement and open production top-ups.
    Reproduced funding/refund race with a focused regression that failed before the repair. Serialize each account's funding, spending, credits, payer changes and alarm settlement across async gaps; prepaid limits and idempotency remain enforced. All 1,424 workspace tests, type checks, build and funded 100-member flood/delivery/latency check pass locally. Final CI and deployment verification follow in PR 5.
    Both pre-integration GitHub scale runs, browser suites and all mobile/language checks passed. Integrated current main on 2026-12-15, preserving its completed work and canonical OpenAPI/docs index; full build, type checks and 1,490 workspace tests pass on the merged checkout.
- [/] Launch hardening ^launch
  Done: rate limits, status page, nightly backups and restore script, security review, legal drafts.
  - [ ] Load tests ^load-tests
    - [x] Load-test runner SLO gates, WS/JSON transports, chat mode, and unit tests ^load-tests-harness who:claude done:2026-12-14
      Enhanced scripts/loadtest.mjs with WebSocket + NDJSON transports, chat channel mode, delivery_pct reporting, and SLO pass/fail gates (--max-p95-ms, --max-delivery-p95-ms, --min-rps, --max-errors, --min-delivery-pct). Verified: loadtest.test.ts (2/2), tsc.
    - [ ] Run load tests against staging and record baseline numbers ^load-tests-staging who:curt needs:ops after:staging-money
  - [ ] Abuse tuning ^abuse-tuning
    - [ ] Tune RL_AUTH/RL_ANON and CHAT_* abuse limits from staging/live telemetry ^abuse-tuning-ops who:curt needs:ops,decide
  - [ ] Legal review needs:legal who:curt
  - [ ] Restore drill in staging needs:ops who:curt
    - [x] Self-verifying SQLite restore drill (--verify) in scripts/restore-d1.mjs, unit tests, and staging drill runbook ^restore-drill-prep who:claude done:2026-12-14
      Added --verify (in-memory SQLite replay checking PRAGMA integrity_check, foreign_key_check, per-table row counts, and ledger_journal account count) and --json output to scripts/restore-d1.mjs, documented the quarterly staging drill in infra/README.md, and added unit + CLI tests in sdk/js/test/restore-d1.test.ts. Verified: restore-d1.test.ts (2/2), apps/site (35/35), tsc.
  - [x] Make the chat-scale latency test stable on CI runners: it failed on 2e10b05 (publish p50 564 ms vs 150 ms target, first attempt 41 ms) with no Worker change and passed on re-run ^chat-scale-flake needs:ts,tests who:claude done:2026-12-21
    Last 150 CI runs: ~1 in 6 first steady attempts stall (p95 1-3 s) and some runners stay slow ~40 s, which the 3 back-to-back attempts all landed in. Now an unmeasured 2 s warm-up, then up to 5 attempts, each retry after settle plus 10/20/30/40 s. Pinned to one core with 75 s of CPU hogs: the old test failed all 3 (p50 1825 ms), the new one passed on attempt 3; clean run passes first time
  - [x] Make the chat-limits bot-burst test independent of the clock: on f94c0ca's CI run posting the 10-message burst took over 2 s (30 a minute refills one), so the extra post got 200, not 429; it passed on re-run ^chat-limits-flake needs:ts,tests who:claude done:2026-12-21
    The burst runs with Date frozen (vi.useFakeTimers toFake Date; the DO shares the test isolate), so the bucket can't refill; with a 2.5 s pause added mid-burst it failed as on CI (200, not 429) without the freeze and passed with it
- [ ] Live acceptance in production: Google/GitHub sign-in, Clerk ↔ DBA linking, a real Stripe top-up ^live-acceptance needs:ops who:curt
- [x] Update vendored tally client to client-v0.1.1 ^tally-client-0-1-1 needs:js who:claude done:2026-12-13
  Synced all five exact client-v0.1.1 files; the normal test command verifies their hashes. Build, all workspace type checks, 1345 tests and 24 portable client vectors pass. Deployment tracked by tally client-0-1-1-rollout.
- [x] GitHub as_me deliveries: new issue, check run and repository_dispatch (DBA B12 GH6) ^github-as-me-deliveries done:2026-12-14
  as_me modes github_issue, github_check_run (head_sha from the message's github field; no surcharge without it), github_dispatch; docs/transports.md, openapi; workers/api tests 644/644
- [x] Document the 21 routes spec/openapi.yaml is missing (spec tests fail on main: operator metering/circuits, chat command grants, e2ee log, import, channel feeds) ^openapi-missing-routes who:claude done:2026-12-14
  Documented all 21 missing routes (operator metering/circuits, chat command DBA grants, E2EE key transparency log, chat import, public channel feeds, bot device registration, presigned/direct uploads, Later list, and channel bookmarks) and 5 component schemas in spec/openapi.yaml. Verified: spec tests (465/465), apps/site tests (35/35).
- [x] MCP Events on /mcp: events/subscribe for a topic's messages, Standard Webhooks deliveries (DBA B14 OA4) ^mcp-events done:2026-12-14
  mcp-events.ts: connector-owned mcp_events webhook endpoints, challenge/echo, refresh/unsubscribe, expiry and revocation sweeps; docs/agents.md Events; mcp-events tests 3/3, API 647/647, tsc clean (2026-12-14)
- [x] Google Pub/Sub push ingest: /v1/ingest/google/<id> verifies Google's OIDC token for the source's service account (DBA B16 GO4) ^google-ingest done:2026-12-14
  ingest-google.ts (RS256 against Google's JWKS, audience the source URL, email_verified service account), thin google.<eventType> events without data; auth middleware lets the push token through; ingest-google tests 2/2, API 649/649, tsc clean, openapi documented (2026-12-14)
- [x] Publish subetha's dba-docs/1 manifest and search index for DBA's federated docs (DBA B18 DX6): vendored docs kit, reference and concept pages, CORS ^docs-manifest who:claude done:2026-12-14
  Vendored docs kit v1.0.7 (apps/site/public/docs-kit); apps/site/docs-index.mjs builds the dba-docs/1 manifest (275 operations, 23 errors, 49 prices, 25 tools, 27 guides, 11 concepts) and a 6-shard search index, committed in apps/site/docs-index/ and written by build.mjs to public/docs/ with generated /docs/api/ and /docs/concepts/ pages; Worker serves them with ACAO *; operationIds for the 6 DBA routes; NAV gains books and review-log (build was failing). Verified: site tests 40/40, rate-limits 6/6, spec 465/465, site+api tsc, site build and --pages build
- [x] Vanity topic names: purchase from SubEtha, resale between users, reserved names, deliberate ceiling exception ^vanity-names who:claude done:2026-12-15
  Built (NAMES_PLAN.md N1–N12): /v1/names, names.ts, migration 0037, SKUs topic_name*, spec §1.2.1, SDKs, console card. names.test.ts 9/9, relay 685/685, console e2e 10/10 in Chrome; Python tests left to CI. Resale is off in production until ^names-resale.
- [ ] Give staging test money: register subetha with tally's preview and set TALLY_KEY and SAMPLES_TOKEN (infra/README.md, Staging money) ^staging-money who:curt needs:ops,secrets
  Staging already points at tally-preview.devicebasedauth.org; without TALLY_KEY it fails closed. Unblocks ^escalation-e2e-staging, nightly samples and load tests.

## Open questions

From PLAN.md §15, keeping their numbers.

- [x] GitHub Pages domain: `curtcox.github.io/subetha`, or a subdomain such as `dev.subetha.us`? ^q2 needs:decide who:curt done:2026-12-15
  Reassigned with --force: Curt decided in session on 2026-12-15: keep curtcox.github.io/subetha for the Pages copy; subetha.us/docs is the main one.
- [x] Refunds: is unused balance refundable (minus fees) or non-refundable credit? ^q3 needs:decide who:curt done:2026-12-15
  Until decided, balances are reported as non-refundable (Terms §2).
  Reassigned with --force: Curt decided in session on 2026-12-15: tally's terms govern refunds of added money; balances from before the move to tally stay non-refundable. Terms draft §7 says so.
- [x] Code sharing with hashbin: reuse hashbin.org's billing ledger, Clerk integration or docs tooling? ^q4 needs:decide who:curt done:2026-12-15
  Reassigned with --force: Curt decided in session on 2026-12-15: no further sharing. tally covers billing, the docs kit covers docs, and each site keeps its own Clerk adapter.
- [ ] Entity and accounts: a business entity for A2P 10DLC; Apple Developer, Google Cloud and Twilio accounts ^q5 needs:decide,ops who:curt
  PUSH_PLAN.md step 2 covers creating the Apple and Firebase ones.
  Owner 2026-12-16 (asked in session): form the LLC first, then open the accounts in its name
- [x] Topic namespace: global ntfy-style names (`subetha.us/anything`) besides `@handle/…` and `t_<random>`? ^q6 needs:decide who:curt,claude done:2026-12-15
  Friendlier, but invites squatting.
  Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: yes, as vanity names that users buy and can sell to each other; buying one is priced to be highly profitable to SubEtha, out of line with the margin policy on purpose, to discourage squatting.
  Built under ^vanity-names.

## Ecosystem principles

One task per declared deviation's plan (AGENTS.md, "Deviations"). When a task is done, remove
its deviation from AGENTS.md in the same commit.

- [x] Apply `k` in the price generator and live international prices; reprice the SKUs and tiers under 15% ^apply-k needs:decide who:curt,claude done:2026-12-15
  §4.2.1, §4.2.3. `pricing/src/generate.ts` measures `(p − cost)/p` without `k`; with k = 0.92, 12 SKU-tier pairs fall under 15%.
  - [x] Apply `k` in `generate.ts` and `livePriceMicros` who:claude done:2026-12-13
    Plumbed policy.kept_factor (k) through generatePrices, PriceTable, and livePriceMicros, enforcing (k*p - cost)/(k*p) >= min_margin; defaults to 1 until pricing/costs.yaml sets kept_factor: 0.92 and reprices the 12 failing SKU-tier pairs (^apply-k). Verified with pricing/test/pricing.test.ts (20/20).
  Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: kept_factor 0.92, raise only the failing prices, just to the 15% floor.
  kept_factor 0.92 in costs.yaml; volume discounts stop at the floor (generated and live prices); site_event 53 µ$; exactly the 12 failing pairs changed. Deviation removed. Pricing tests 29/29, full pnpm test, e2e 50/50.
- [x] Warn in CI above the 50% ceiling; list the SKUs over it with reasons, or lower them ^sku-ceiling needs:decide who:curt,claude done:2026-12-15
  §4.2.2. 100 of 147 SKU-tier pairs are above 50% on kept revenue.
  - [x] CI warning above the ceiling who:claude done:2026-12-13
    ceilingWarnings() in pricing/src/generate.ts + GitHub Actions ::warning:: annotation in pricing/src/cli.ts (run by CI pnpm pricing), supporting per-SKU ceiling_reason in costs.yaml
  Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: keep prices, list a reason and a plan for each SKU over the ceiling.
  ceiling_reason with a plan on all 37 SKUs over 50%, listed in pricing/generated/report.md; no warnings left, and a test requires a reason. Deviation removed.
- [x] Reserve device and endpoint rent in advance, or bill it from usage inside a hold ^rent-ahead who:claude done:2026-12-13
  §4.1.3. Rent is billed weekly in arrears (`workers/api/src/cron.ts` `meterRent`).
  per-period advance rent holds via Ledger.ensureReservation + AccountDO.{ensureRentHold,settleRentHold,releaseRentHold} in cron.ts and dba-rent.ts; settles exact days and releases unused holds, freezes unfunded accounts immediately; 59/59 rent/freeze tests pass; §4.1.3 deviation removed
- [x] Self-serve `GET /v1/export` for the whole account; fix the privacy draft's export and retention text ^account-export who:claude done:2026-12-13
  §3.1.1, §10.4.
  free self-serve GET /v1/export (redacting secrets) + TopicDO.exportMessages + console Export my data button + SDK exportAccount() + OpenAPI + fixed docs/legal/privacy.md; §3.1.1, §10.4 deviation removed
- [ ] Loss budget, Cloudflare caps and billing alerts, reserve model, books and review log ^loss-budget needs:decide,ops who:curt
  §4.3.1, §4.3.3, §4.3.4, §4.3.5. Circuit breakers cover telephony only.
  - [x] Reserve/loss-budget model, books/review-log CLI & templates, Cloudflare alerts runbook, and relay-wide circuit breaker with tests ^loss-budget-prep who:claude done:2026-12-14
    Added reserve/loss-budget model (pricing/reserve.yaml, pricing/src/books.ts, books-cli.ts), draft docs/books.md, docs/review-log.md, infra/cloudflare-alerts.md, and relay-wide circuit breaker (circuit:relay, GET/PUT /v1/operator/circuits, checkRelayDailyCap, /v1/status relay_circuit, publish & delivery consumer enforcement). Fixed stale rent phrasing in docs/pricing.md. Verified: pricing tests (27/27), workers/api relay-circuit (3/3), operator-metering (2/2), telemetry-circuits (5/5), relay (22/22), apps/site (35/35), tsc.
  Owner 2026-12-16 (asked in session): $300 a year, and DBA's reserve model in place of the $327.94 draft. The draft's $50 a month allows $600 a year, so it must drop to $25
  - [x] Apply the owner's 2026-12-16 loss budget ($300 a year, $25 a month) and DBA's reserve model to reserve.yaml, the books tool and docs ^loss-budget-apply needs:ts,docs,tests who:claude done:2026-12-19
    reserve.yaml at $25 a month and $300 a year; DBA's reserve model (12 months fixed + prepaid work + $300 incidents = $455.88 before revenue) in books.ts, the books CLI (--trailing-revenue) and docs/books.md; alert thresholds $12.50 and $20. pricing 33/33, pnpm typecheck and pnpm test pass.
  Left for the owner: infra/cloudflare-alerts.md §4 (Cloudflare notifications, RELAY_DAILY_COST_CAP_MICROS, a circuit trip and clear in staging) and the first month of books and review.
- [ ] Reconcile meters against the Cloudflare and Twilio invoices; feed gaps into costs.yaml ^invoice-reconcile
  §4.1.7.
  - [x] Operator metering export (GET /v1/operator/metering) and invoice reconciliation CLI (pricing/src/reconcile.ts) ^invoice-reconcile-tool who:claude done:2026-12-13
    Added GET /v1/operator/metering (X-Operator-Token) aggregating ledger_journal net revenue/events per SKU, pricing/src/reconcile.ts + reconcile-cli.ts for Cloudflare/Twilio CSV & JSON invoices with suggested costs.yaml updates, and docs/pricing.md runbook; verified with pricing tests (23/23) and operator-metering tests (2/2).
  - [ ] Run monthly reconciliation against live Cloudflare and Twilio invoices and feed gaps into costs.yaml ^invoice-reconcile-live needs:ops,secrets who:curt after:invoice-reconcile-tool
- [x] Recover fixed costs through tally's top-up fee, and take them out of the per-action margin (tally task topup-fee) ^fixed-costs needs:decide who:curt,claude done:2026-12-16
  §4.2.2a. $55.65 a month (`pricing/fixed-costs.yaml`).
  Held 2026-12-16: the owner approved cutting the 32 fixed-cost floors (tally's 5% top-up fee is live), but the cost model they rest on leaves out ledger writes, so most would fall further below cost. Waits for ledger-write-costs. Real own bills are $155.90 a year (domain, Apple, Twilio numbers; tally docs/FIXED_COSTS.md), not the $55.65 a month in fixed-costs.yaml.
  ledger-write-costs is done 2026-12-16 and cut the fixed-cost floor from its ten SKUs; the rest wait for their ledger writes to be counted.
  Reassigned with --force: Curt decided in session on 2026-12-16 and handed the work to Claude. Decision: now that ledger writes are counted and small rent charges batched, cut the remaining *fixed floors, update fixed-costs.yaml to the real $155.90/yr bills, and close ^fixed-costs (removing the §4.2.2a deviation from AGENTS.md).
  Cut all remaining *fixed floors in pricing/costs.yaml (deliver_live 1 µ$, deliver_mcp 2, chat_event 10, chat_history_page 2, chat_search_index 26, device_day 0.949 µ$/d, endpoint_day 3.969 µ$/d, retention/attachment/archive/search-index rent at cost+margin with amortized batch writes), updated pricing/fixed-costs.yaml to $155.90/yr ($12.99/mo) and docs/books.md, regenerated prices/report/docs-index, and removed the §4.2.2a deviation from AGENTS.md. Verified: full pnpm build, pnpm typecheck, pnpm test (pricing 31/31, site 48/48, workers/api 725/725, all 13 workspace packages green). --force: Curt decided in session on 2026-12-16 and handed the work to Claude.
- [x] Operator and platform labels on `GET /v1/prices`; say in docs/self-hosting.md to regenerate prices from the instance's costs ^price-labels who:claude done:2026-12-13
  §4.1.6.
  operator/platform labels in costs.yaml, generated/prices.json, GET /v1/prices (env-overridable), OpenAPI, and docs/self-hosting.md; §4.1.6 deviation removed
- [x] Publish the browser SDK at immutable `/sdk/vX.Y.Z/sdk.js` paths with integrity hashes ^sdk-versions who:claude done:2026-12-13
  §8.3.2. Today it is the mutable `https://subetha.us/sdk.js`, without SRI.
  immutable /sdk/vX.Y.Z/{sdk,edge}.js + /sdk/manifest.json with SHA-384 SRI, immutable/CORS Worker headers, console embed & docs; §8.3.2 deviation removed
- [x] Put Clerk behind a sign-in-provider adapter ^clerk-adapter who:claude done:2026-12-13
  §3.3.2. `clerk.ts`, `clerk-link.ts`.
  pluggable SignInProvider adapter (signin-provider.ts) with Clerk registered by default; auth, clerk-link, oauth, and webhooks use it; §3.3.2 deviation removed
- [x] Decide whether setting up a topic transform counts as the explicit action ^transform-consent needs:decide who:curt,claude done:2026-12-15
  §11.4. If so, keep the deviation as permanent.
  Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: setup counts as the explicit action; permanent deviation, no behaviour change.
  Setup counts as the explicit action; recorded in AGENTS.md as a permanent deviation.
- [x] Clear cached volume totals when tally revokes top-up sharing ^tally-funded-sharing needs:ts who:claude done:2026-12-14
  Owner-approved recipient cache revocation implemented: successful omitted total clears cached volume and topic tier; outages retain prior tier and refunding restores sharing. Updated fake tally and pricing/privacy disclosures. Full workspace tests, including 630 API and 459 spec checks, and all type checks pass.
- [x] Fail closed on cost outside telephony: reserve before thumbnails, refuse unmapped non-edge transports, and check balance before R2 attachment writes ^fail-closed-cost who:claude done:2026-12-14
  Reserved chat_thumbnail before calling Cloudflare Images (settle on cache, release on failure) in chat/media.ts + app.ts, dropped unmapped non-edge transports in routing.ts, and pre-checked payer balance before R2 storeAttachment() in app.ts; removed §4.3.2 deviation from AGENTS.md. Verified: fail-closed-cost (3/3), attachments (2/2), chat-media (13/13), ntfy (16/16), mms (6/6), destinations (5/5), relay (22/22), tsc.
- [x] Prompt revocation across live streams and verifier caches: close streams on token revoke and DBA unlink; fan out /v1/dba/events to connector and transform verifiers ^prompt-revocation who:claude done:2026-12-14
  Tracked tokenId on TopicDO streams/WebSockets with closeToken and closeDbaDevices RPCs; closed live streams on DELETE /v1/tokens/:id and DELETE/replace /v1/dba/link (also retiring old DBA transforms and as-me endpoint credentials); fanned out POST /v1/dba/events credentials.revoked to connectorAuth and transform-keys pushedRevocations; removed §10.2 deviation from AGENTS.md. Verified: prompt-revocation (3/3), connector (7/7), devicebasedauth (14/14), site-event-producer (3/3), transforms (5/5), as-me (5/5), guarded-voice (9/9), tsc.
- [x] Runnable standalone local mode without third-party accounts or a separate tally checkout ^local-mode who:claude done:2026-12-14
  Added standalone scripts/dev-local.mjs (pnpm dev:local) launching local D1 migrations, in-repo mock tally (e2e/mock-tally.mjs), and wrangler dev --local with zero Cloudflare login or external accounts; updated docs/self-hosting.md and fixed reserved handle 'me' -> 'dev' in docs/samples/curl/local-dev.sh; removed §3.3.3 deviation from AGENTS.md. Verified: dev-local.test.ts (4/4), live E2E smoke test with empty HOME (bootstrap 201, publish 200, poll 200), apps/site tests (35/35), tsc.
- [x] Document §4.1.2 cost comparison for unmetered control-plane routes folded into SKU overhead and fix api_request description ^unmetered-control-plane who:claude done:2026-12-14
  Documented the §4.1.2 cost comparison (~0.3-1.3 µ$ marginal Worker/D1 cost vs ~14 µ$ AccountDO.charge metering) for low-volume control-plane, billing, export, ack, and discovery routes folded into SKU overhead in docs/pricing.md and pricing/costs.yaml; updated api_request description and regenerated pricing/generated/{prices.json,report.md}; removed §4.1.2 deviation from AGENTS.md. Verified: pnpm pricing, pricing tests (27/27), apps/site tests (35/35).
- [ ] Cross-service 256t export composition manifest once the PRINCIPLES.md §14 schema is finalized ^export-bundle who:curt needs:decide
- [x] Decide which URL-token protocols (?auth=, /feeds/:token, /hooks/:token, Azure ?code=) and samples/web token storage stay as compatibility deviations vs migrate ^url-secrets who:curt,claude needs:decide done:2026-12-15
  Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: keep the URL tokens as permanent deviations; the sample web app stops storing its token.
  URL tokens recorded in AGENTS.md as a permanent deviation; samples/web/index.html no longer stores the API token.
- [x] Docs second pass: kit v1.0.8, docs_search, llms docs, reference links, Pages search, cross-site links (DBA ^sibling-docs-second) ^docs-second who:claude done:2026-12-15
  Kit v1.0.8 vendored; docs_search on /mcp (workers/api/src/mcp-docs.ts, read via ASSETS, cached per isolate, free, also before linking; example prompts wired, none yet); llms-docs.txt from node/llms.mjs, linked from llms.txt; docs/api.md and guarded-voice.md route tables replaced by ID links into /docs/api/operations.html; Pages search via <body data-docs-base> + public/docs-base.js; sibling manifests in apps/site/site-manifests/, dba:/hashbin:/cronly: ID links resolve and unknown ones fail the build. Tests: apps/site 46, workers/api 654 (test/mcp-docs.test.ts, test/docs-links.test.ts)
  Kit v1.0.10; docs/examples/ published (entries, pages, bundles in docs-index/examples/, search, llms-docs, MCP prompts): first example whoami-and-topic
- [x] Fix scripts/generate-tool-catalog.mjs: importing workers/api/src/mcp.ts under Node fails (pricing/generated/prices.json is imported without a JSON import attribute) ^tool-catalog-generator who:claude done:2026-12-15
  Bundles mcp.ts with esbuild before importing it; regenerates spec/tools.json with no diff (mcp-catalog.test.ts).
- [x] Publish dry-run quote equals the charge: today it adds retention rounded up to whole µ$ (and, for another account's publish, the owner's deliveries) while x-cost-micros reports only the caller's whole-µ$ charge (found by the DBA docs harness; quote 7, charged 6) ^publish-quote-charge who:claude done:2026-12-15
  Quote and X-Cost-Micros share one calculation; retention is quoted apart as retention_usd_nanos and the owner's transform now counts in both. publish-quote.test.ts, transforms.test.ts, mcp-protocol.test.ts; pnpm test passes.
- [x] Clear the open Dependabot alerts: aedes < 1.1.1 (high) and uuid < 11.1.1 (medium), both dev-only through e2e ^dependabot-aedes who:claude done:2026-12-15
  aedes 1.3.0 in e2e; uuid is gone from the lockfile; pnpm audit reports no known vulnerabilities; all 50 e2e tests pass, the MQTT bot test included.
- [x] Open selling global names between accounts: settle the terms and whether sale credit may leave tally, then set NAME_RESALE on in production (NAMES_PLAN.md) ^names-resale who:curt done:2026-12-19
  Owner 2026-12-16 (asked in session): on, with sale proceeds kept as tally credit that cannot be withdrawn. NAME_RESALE goes on after the owner approves the terms (^names-resale-terms)
  - [x] Draft the resale clause for the terms: proceeds are credit only ^names-resale-terms needs:docs who:claude done:2026-12-18
    docs/legal/terms.md §2.1 "Selling a name": listing US$1–100,000, 25% fee rounded up to the µ$, proceeds as Service credit in the subetha allowance that neither subetha.us nor tally pays out, final sale with the topic emptied, misuse (credit withheld or taken back), taxes, counsel notes on stored value and tax; docs/concepts.md links it. For the owner to approve: the misuse clause and stopping resale for new listings.
  - [x] Confirm tally keeps name-sale credit (a service credit into the subetha allowance, names.ts settle) from being moved out and refunded or withdrawn, as terms §2.1 promises ^names-resale-tally who:curt after:names-resale-terms done:2026-12-19
    2026-12-19 (claude), read from tally dabfe99: the promise does not hold yet. serviceCredit pays the subetha allowance, but the user can withdraw any allowance to their balance (runWithdrawals in src/ledger/allowances.js), then transfer it, allocate it to another service, or have it refunded up to their unrefunded top-ups (refundable in src/ledger/payments.js), even when those top-ups were already spent. tally needs to mark this credit as not withdrawable before NAME_RESALE goes on.
    It did not hold, so tally now enforces it: subetha pays sales with spend_only credit (AccountDO.creditSale), which tally (T30, 537ff68, live) spends first and never lets be withdrawn, moved or refunded. Tests in both repositories; pnpm typecheck and pnpm test pass. --force: Curt chose this fix in session on 2026-12-19 and handed the work to Claude.
  Left for the owner: approve terms §2.1, then set NAME_RESALE on in production.
  NAME_RESALE is on in production. --force: Curt approved terms §2.1 and said to turn it on in session on 2026-12-19. Counsel's notes in §2.1 stay open with the legal review.
- [x] Count ledger writes in the cost model: publish costs about 34 µ$ and is priced at 6 ^ledger-write-costs who:curt needs:decide done:2026-12-16
  §4.2.1. Measured 2026-12-16 in workerd (cursor.rowsWritten, local test account): an owner's publish writes 25 AccountDO rows (chargeCaller charges every message) and 9 TopicDO rows. A delivery's reserve and settle write 21, a once-only charge (inbound email or Telegram, as-me, chat search) 23. At $1 per million rows that is 34, 21 and 23 µ$; costs.yaml counts none of it, so publish, queued deliveries, api_request and the per-call charges sell below cost.
  Choose: batch caller charges in the topic's lease, as live delivery already does, then re-measure (recommended, keeps prices low); or raise prices to the real cost (publish about 44 µ$). Cloudflare's included rows hide this on the invoice for now.
  Batching done 2026-12-16 (owner chose it): an owner publish in a run now writes 11 rows (2 AccountDO, 9 TopicDO), was 35; a lone message still writes 35, as a lease (31) costs more than one charge (26). A quiet topic with stored messages no longer wakes every minute (was 4 rows a minute). Publishes by non-owners (chat members) are still charged one by one. Still below cost at 6 µ$. Left to decide: write one ledger entry per charge instead of three (recommended), then price what remains.
  One entry per charge done 2026-12-16 (owner chose it). Rows now: direct charge 6 (was 24 without a token), once-only charge 8 (was 23), queued delivery reserve and settle 15 (was 21), lone publish 17 (was 35), publish in a long run 11. A lease now opens after 4 messages in a row. Left to decide: prices for what remains.
  Proposed prices at the 15% floor, counting rows measured plus 2 D1 rows per journaled entry (estimated from its schema): publish 6 to 28 µ$, webhook, Slack, Discord, Telegram and Matrix deliveries 10 to 28, push 6 to 27, topic forward 11 to 28, MCP 7 to 26, api_request 3 to 12, inbound Telegram 10 to 16. Email and telephony already cover it.
  Owner decided in session 2026-12-16: batch, then one entry per charge, then raise prices. Ten prices now cover their measured rows: publish 28, webhook, Slack, Discord, Telegram, Matrix and topic forward 28, push 27, api_request 12, inbound Telegram 16 µ$. deliver_mcp stays at 7: it is paid from a lease inside a poll and writes no rows of its own.
- [x] Stop live connections costing more than they bill (4 rows a minute per topic against 3 micro-dollars an hour) ^stop-live-connections who:curt needs:decide done:2026-12-16
  Measured 2026-12-16 in workerd: about 240 µ$ an hour for a topic with any connection open. Choose: bill connections less often (hourly is about 4 rows an hour, but an unpaid topic keeps its connections up to an hour longer), or raise connection_hour.
  HTTP streams were the larger cost: held in TopicDO with a timer, they kept it running at about 5,760 µ$ an hour. The Worker now holds them over hibernating sockets (stream.ts), and rent is billed 30 µ$ at a time (11 rows per ten connection-hours, measured in workerd). connection_hour stays 3 µ$.
- [x] Price the other per-call charges above their ledger writes ^price-other-per-call who:curt needs:decide done:2026-12-16
  Each makes its own charge (8 to 10 rows, 19 for a queued delivery) that costs.yaml leaves out. Estimated from the 2026-12-16 measurements, not measured one by one: ask 13 to 18 µ$, transform 12 to 17, transform_setup 20 to 23, as_me_send 14 to 19, scheduled_publish 12 to 16, chat_search_query 12 to 16, attachment_upload 17 to 19, guarded_voice_screen 18 to 22, deliver_mqtt 27 to 35.
  Measured each on its own route in workerd 2026-12-16. Raised ask 18, transform 17, transform_setup 34, as_me_send 19, scheduled_publish 25, chat_search_query 16, guarded_voice_screen 28, deliver_mqtt 35 µ$; attachment_upload was already right at 17. Not deployed: the MQTT gateway's container time is still an estimate.
- [x] Price the rows that chat management calls write themselves ^price-rows-that-chat who:curt needs:decide done:2026-12-16
  Seen in the 2026-12-16 measurements: adding a custom emoji costs about 25 µ$ and keeps 15.6 of its 17; creating a workspace writes about 25 rows besides its charge and keeps 11 of 12. Other chat management calls also write member, room, topic and audit rows; measure them. Check site_event too: its charge writes 10 rows and costs.yaml counts 4.
  Measured about 60 chat routes in workerd 2026-12-16: every call that changes something wrote 1 to 31 rows besides its charge. New prices: chat_change 20, chat_setup 35 (custom emoji too), chat_workspace 52, site_event 61 (was 53) µ$. Reads stay one api_request. Deleting a workspace or channel still costs more the more it holds.
- [x] Charge a lone poll directly instead of opening a lease for it ^charge-lone-poll who:curt needs:decide done:2026-12-16
  Measured 2026-12-16: a poll that comes alone opens and returns a lease, about 35 rows, and keeps 11 of its 12 µ$. Charged directly, as opening a stream now is (spendOwner direct), it would write 12. A run of polls should keep its lease.
  Measured in workerd 2026-12-16: a lone poll writes 8 topic and account rows, was 34 (plus 2 D1 rows per ledger entry, now 1 entry, was 3); opening a stream 7, was 9; a run of 20 about 6 each with D1, as before. A lone poll costs about 10 µ$ and keeps 11, a margin near 9%: api_request would have to be 13 to keep 15%.
- [x] Price the rows that PUT /v1/keys and name changes write themselves ^price-rows-keys-names who:curt needs:decide done:2026-12-16
  Measured 2026-12-16: PUT /v1/keys with one key costs about 26 µ$ and PATCH /v1/names about 16, and each keeps 11 of its 12. Keys are 3 D1 rows each, up to 100 per call. Also decide api_request 12 to 13 µ$: a plain read costs about 10, a margin near 9%.
  record_change 20 µ$ for a key upload or a name's sale price, and key_upload 4 µ$ for each key after the first. api_request stays 12: 13 would not have kept 15% (a token's call wrote 8 rows, 11 µ$ in all), so the spend counters were merged and it writes 6, about 9 µ$, a margin near 18% (measured in workerd 2026-12-16).
- [x] Cut the rows a device-signed request writes before its charge ^device-signed-rows who:curt needs:decide done:2026-12-16
  Measured 2026-12-16: a request signed by a device writes 2 nonce rows, and some update the device row, so GET /v1/keys from a device costs about 12 µ$ and keeps 11. A nonces table WITHOUT ROWID would write 1.
  Measured in workerd 2026-12-16: GET /v1/keys signed by a device key or a DBA credential writes 6 rows (a token's writes 5) and 2 in D1, about 9 µ$ of the 11 it keeps. Replay keys share rows (replay.ts), entries lost its time index, last_seen_at is hourly.
- [x] Cover the audit row each account summary read writes ^summary-audit-row who:curt needs:decide done:2026-12-16
  Read from the code and the 2026-12-16 row counts: GET /v1/dba/summary writes a 3-row audit entry per read, so it costs about 12 µ$ and keeps 11. Choose: audit a reader's first read each hour or day, or charge record_change.
  account_summary, 16 µ$: every read stays in the audit log. Logging only the first read of an hour would not have helped, since most reads come alone.
- [x] Charge for what deleting a large chat workspace or channel writes ^price-chat-deletes who:curt needs:decide done:2026-12-16
  Deleting writes rows for everything held, at a fixed 52 µ$ (workspace) or 20 µ$ (channel). Measured only on small ones: 22 to 34 rows for a workspace with one to three members. Measure a large one first.
  Measured in workerd 2026-12-16: deleting a 200-message channel writes 1,434 rows, about 7 a message. No new price: the rows would go at expiry anyway, and a message's price covers its whole life (in a run, about 37 rows against 67 µ$ kept; alone in a room with search off, estimated near the 15% floor). chat-delete-cost.test.ts checks the first.
- [x] Count ledger writes for semantic search, email, link previews and thumbnails ^semantic-email-ledger-writes who:curt,claude needs:decide done:2026-12-16
  Read from the code (2026-12-16): chat_semantic_index and chat_semantic_query (search.ts) reserve and settle (~19 rows) per batch/query without counting them in costs.yaml, putting a 1-message index batch below 15% at standard and below cost at volume, and semantic queries below 15% at volume; deliver_email (~19), inbound_email (~10), chat_link_preview (~8) and chat_thumbnail (~19) also omit their ledger writes (hidden today by *fixed floors or image cost). Measure in workerd and price before cutting *fixed floors (^fixed-costs).
  Reassigned with --force: Curt decided in session on 2026-12-16 and handed the work to Claude. Decision: measure all six in workerd, add their ledger writes to pricing/costs.yaml, and reprice any SKU under 15% margin.
  Measured all six in workerd (ledger-rows-remaining.test.ts) and added do_rows_written/d1_rows_written to pricing/costs.yaml: chat_semantic_index 59 µ$ (20 rows), chat_semantic_query 96 µ$ (16), deliver_email 281 µ$ (19, *fixed floor cut), inbound_email 26 µ$ (10, *fixed floor cut), chat_link_preview 26 µ$ (8, *fixed floor cut), chat_thumbnail 1,093 µ$ (16). Verified: pricing (31/31), site (48/48), API (37/37), typecheck. --force: Curt decided in session on 2026-12-16 and handed the work to Claude.
- [x] Stop small daily and weekly rent charges writing more rows than they bill ^rent-billing-ledger-writes who:curt,claude needs:decide done:2026-12-16
  Read from the code (2026-12-16): SearchDO.chargeRent (search.ts) charges chat_search_mb_day daily even for 1 µ$ (~8+ rows to collect 1 µ$); cron.ts/dba-rent.ts hold and settle device_day/endpoint_day weekly even for 1 device (cutting their *fixed floors would drop weekly rent below its write cost); topic.ts writes archive_rent_at hourly for tiny chat_archive_mb_day rent. Choose: batch rent to a minimum charge (like connection_hour's 30 µ$ threshold) before charging, then cut the remaining *fixed floors (^fixed-costs).
  Reassigned with --force: Curt decided in session on 2026-12-16 and handed the work to Claude. Decision: batch small rent charges to a minimum threshold (like connection_hour's 30 µ$) before charging/writing.
  Batched small rent charges to minimum thresholds: device/endpoint rent extends past 7 days so each hold/settle cycle bills >= 100 µ$ (effectiveRentPeriodDays, capped at 365 d; 19 DO rows per settle, 0 on intervening days); SearchDO batches chat_search_mb_day to 50 µ$ (SEARCH_RENT_BATCH_MICROS); TopicDO skips idle archive_rent_at writes and batches chat_archive_mb_day to 50 µ$ direct spend (ARCHIVE_RENT_BATCH_NANOS). Verified: rent-batching (3/3), 11 rent/chat/security API suites (90/90), site (48/48), api typecheck. --force: Curt decided in session on 2026-12-16 and handed the work to Claude.
- [ ] Set the DBA_DOMAIN_PROOF_KEY deploy secret (random base64url, 32-128 chars, one per environment) ^domain-proof-secret who:curt needs:secrets,ops after:dba-domain-proof
- [x] Publish the DBA audience setup file for one-click registration ^audience-setup needs:js,docs,tests who:claude done:2026-12-18
  GET /.well-known/dba-audience.json (workers/api/src/audience-setup.ts); DBA_AUDIENCE_ACCOUNTS names the owner; docs/self-hosting.md; all suites pass

## Architecture

From the review of 2026-12-20: facts kept in more than one place, and the checks that would have caught them.

- [x] Keep each fact in one declared place ^arch-dry done:2026-12-21
  - [x] Declare ledger ref kinds once, each with its SKU; derive usage.ts skuOf and app.ts inferSku from it ^ledger-ref-kinds who:claude needs:ts,tests done:2026-12-20
    usage.ts:44 and app.ts:482 (/v1/operator/metering) disagree and name SKUs missing from costs.yaml (deliver_other, verify_endpoint, test_delivery, device_rent_day, endpoint_rent_day); cron.ts:184 writes sku=rent; dlv: refs fall to unattributed. Refs are built as strings in topic.ts, email-inbound.ts, cron.ts, dba-rent.ts.
    Shared typed ref registry and SKU lookup for account usage and operator metering. Existing tagged delivery reserves and historical rent refs are covered. Mixed rent and untagged variable-transport refs use the report fallback. pnpm typecheck and pnpm test passed.
  - [x] Truncate email and Twilio message bodies by bytes with MAX_MESSAGE_BYTES, not .slice(0, 4096) ^message-limit-const who:claude needs:ts,tests done:2026-12-20
    email-inbound.ts:142 and control.ts:675 cut at 4096 UTF-16 units, so non-ASCII text can exceed MAX_MESSAGE_BYTES (sdk/js/src/protocol/envelope.ts:60).
    Email and Twilio use MAX_MESSAGE_BYTES and preserve complete UTF-8 code points. Push shares the truncation helper and still adds its ellipsis. Inbound email and SMS regressions verify the exact published body. pnpm typecheck and pnpm test passed, including 732 Worker tests.
  - [x] One typed price-table module in the Worker instead of 21 prices.json imports and casts ^price-table-accessor who:claude needs:ts done:2026-12-20
    Worker code imports prices.json once, through price-table.ts. The module exposes one PriceTable and SKU keys derived from the generated data. All 22 Worker consumers use it. pnpm typecheck and pnpm test passed.
  - [x] Give the accounts and endpoints D1 tables one owning module each for their queries ^table-owners who:claude needs:ts,tests done:2026-12-20
    On 2026-12-20, 50 Worker files called DB.prepare; accounts is queried in 16 files, endpoints in 14.
    Accounts and endpoint SQL now live in accounts.ts and endpoint-queries.ts. Call sites retain the same parameter bindings, result shapes and batches. All 92 distinct statements match the originals after whitespace normalization. Removed the D1 ownership baseline. Architecture gate, pnpm typecheck and pnpm test passed.
  - [x] Split workspace.ts and topic.ts along their existing workspace-*.ts and topic-*.ts parts ^split-big-durables who:claude needs:ts,tests done:2026-12-20
    Moved TopicDO search outbox and reindex code into topic-search.ts. Moved WorkspaceDO policy presentation and consent checks into workspace-policy.ts, and reminder scheduling and row views into workspace-attention.ts. RPC methods and storage formats are preserved. Reduced TopicDO by 55 lines and WorkspaceDO by 84 and lowered both caps. Architecture gate, pnpm typecheck and pnpm test passed, including 732 Worker tests.
  - [x] Add a fix-at-the-source rule to AGENTS.md: move a duplicated fact to its declared place instead of patching one copy ^agents-dry-rule who:curt needs:review done:2026-12-21
    Curt approved the wording in session on 2026-12-21, so this is ticked with --force. AGENTS.md, Fix at the source
  - [x] Apply the UTF-8 message byte limit to inbound Slack and Telegram ^chat-hook-byte-limit who:claude needs:ts,tests after:message-limit-const done:2026-12-20
    Slack and Telegram use truncateUtf8 with MAX_MESSAGE_BYTES. Both inbound regression cases verify the exact published prefix at a multibyte boundary. Removed both exceptions from the protocol literal check. pnpm typecheck, pnpm test (733 Worker tests), and pnpm check:architecture passed.
  - [x] Share attachment deletion across topic, message, and account cleanup ^attachment-cleanup-owner who:claude needs:ts,tests done:2026-12-20
    One deletion path removes R2 objects before D1 rows for topic, account, message and expiry cleanup. A Worker test exercises a second deletion page and preserves another topic’s file. Attachment and chat-media tests passed (16 tests), along with the architecture gate.
  - [x] Share SQLite JSON key-value storage code across TopicDO and SearchDO ^durable-json-kv who:claude needs:ts,tests done:2026-12-20
    TopicDO, SearchDO and WorkspaceDO now share the same SQLite schema and synchronous JSON reads and writes. The existing on-disk keys and values are preserved. Architecture gate, pnpm typecheck and pnpm test passed (734 Worker tests).
  - [x] Share DBA OIDC callback validation and error mapping across sign-in and account linking ^dba-oidc-callback who:claude needs:ts,tests done:2026-12-20
    Sign-in and account linking share OIDC start, callback parsing, verification error mapping and claim selection. Each route still consumes its own single-use state with its own authorization checks. Both Worker suites passed (18 tests), along with Worker typecheck.
  - [x] Share guarded voice session ownership checks across account routes ^guarded-voice-session-owner who:claude needs:ts,tests done:2026-12-20
    Six account routes share the session-owner check. Screening and joining also share the active-session guard. A Worker regression verifies that another account receives 404 on all six routes. Architecture gate reports zero Worker clones. pnpm typecheck and pnpm test passed (735 Worker tests).
  - [x] Clear the Knip suppressions for unused Worker exports: un-export or delete each, so scripts/worker-export-suppressions.json shrinks to empty ^worker-export-suppressions needs:ts who:claude done:2026-12-20
    Un-exported all 161 suppressed Worker symbols and dropped three re-exports; the suppression file is empty. --noUnusedLocals then exposed dead code, now deleted: apnsProviderToken, assertSafeRedirectUrl, INTEGRATION_TABLES, isMcpEvents, isTopicName and eight unused imports. app.ts cap lowered to 1149. Knip with no suppressions, architecture gate, pnpm typecheck and pnpm test passed.
  - [x] Move SubEtha Chat's notification routing out of store.ts and app.tsx ^chat-notifications-split needs:ts who:claude done:2026-12-20
    Notification routing actions are in notifications.ts. NotificationsPanel and PaidEscalation are in notifications-panel.tsx. store.ts shrank by 92 lines and app.tsx by 120, and their caps went down. Feeds and webhooks stay in store.ts: workspace and room switching reset them, so moving them would make an import cycle. The two chat E2E tests that use the panel, pnpm typecheck, pnpm test and the architecture gate passed.
  - [x] Split WorkspaceDO's sections into workspace-*.ts modules; the class keeps thin RPC wrappers with the same signatures and storage ^split-workspace-do needs:ts,tests who:claude done:2026-12-20
    WorkspaceDO's sections are functions in durable/workspace/{profile,members,rooms,e2ee,commands,integrations,policy,attention,reminders}.ts, each taking the DO first; shared records and limits are in workspace/model.ts. The class went from 2498 to 355 lines: storage, shared helpers and one-line RPC wrappers with unchanged signatures and SQL. Its line cap is removed. Helpers lost TypeScript-only private; WorkspaceRpc still limits what stubs see. Every original string literal is present. pnpm typecheck, pnpm test (740 Worker tests), the architecture gate and five chat E2E tests passed.
  - [x] Split TopicDO's sections into durable/topic/*.ts modules; the class keeps thin RPC wrappers with the same signatures and storage ^split-topic-do needs:ts,tests who:claude done:2026-12-20
    TopicDO's sections are functions in durable/topic/{config,money,publish,limits,traces,deadletters,subscribe,housekeeping,rent}.ts, each taking the DO first. Top-level records and helpers are in topic/model.ts and topicStub is in topic/stub.ts, re-exported from topic.ts. The class went from 1857 to 195 lines with unchanged RPC, fetch, WebSocket and alarm signatures, and its line cap is removed. Two tests that cast into the private topicSpend now call the function. pnpm typecheck, pnpm test (740 Worker tests), the architecture gate and the full E2E suite (51 passed, 1 skipped) passed.
  - [x] Split SubEtha Chat's store.ts into store/*.ts section modules behind a store.ts barrel ^split-chat-store needs:ts,tests who:claude done:2026-12-20
    store.ts is now a barrel over store/state.ts (signals, the clients behind setClients, shared helpers; it imports no action module) and 16 action modules: e2ee, privacy, session, navigation, workspaces, uploads, invites, members, rooms, live, messages, attention, bookmarks, policy, integrations, search, plus notifications (moved from src/). Components still import * as S from store.ts. openPanel moved to navigation. Every original string literal is present. The store.ts line cap is removed. pnpm typecheck, pnpm test, the architecture gate, vite build and all chat E2E specs (18 passed, 1 skipped) passed.
  - [x] Split SubEtha Chat's app.tsx into one file per screen or panel ^split-chat-app needs:ts,tests who:claude done:2026-12-20
    app.tsx (83 lines) keeps App, SignIn and Shell; the rest moved unchanged, line for line, to sidebar, home, room, message-list, thread, reminders-panel, policy-panel, integrations-panel and search-panel .tsx files (largest 332 lines). Every original code line and string is present. The app.tsx line cap is removed. pnpm typecheck, pnpm test, the architecture gate, vite build and all chat E2E specs (18 passed, 1 skipped) passed.
  - [x] Split the Worker's app.ts routes into account, billing, token, topic and publish route modules registered in the same order ^split-worker-app needs:ts,tests who:claude done:2026-12-21
    app.ts (286 lines) keeps the middleware, error handler, status routes and the registration order. Routes moved into account-, billing-, token-, topic- and publish-routes.ts, each a register function called where its block was, so route order is unchanged and the catch-all is still last. principal and the route types are in http.ts; the asset-path helpers are in site-paths.ts. Every original line is present apart from the moved type and principal declarations. The app.ts cap is removed. pnpm typecheck, pnpm test (740 Worker tests), the architecture gate and the full E2E suite (51 passed, 1 skipped) passed.
  - [x] Declare the Worker's route types (Vars, C, PrincipalFn) once, in http.ts: about eight register modules (control, keys, devices, payments, transforms, dba-signin, chat/routes, names) each declare their own ^route-types-once needs:ts who:claude done:2026-12-21
    http.ts now declares Vars, App, C and PrincipalFn; the 17 local copies (and inline Hono/Context forms in connector, mcp-inprocess, idempotency) are gone, and transforms, chat/route-helpers, endpoint-model and mcp-inprocess no longer re-export them; 44 files; tsc, arch (no dependency violations) and all tests pass
  - [x] Split guarded-voice.ts (1119 lines) into session model, lifecycle, account routes and Twilio webhook modules ^split-guarded-voice who:claude done:2026-12-21
    guarded-voice.ts 1119 -> 364 (account routes) + guarded-voice-sessions.ts 299, -lifecycle.ts 331, -hooks.ts 170; non-import lines identical, route order kept; 740 Worker tests pass
  - [x] Split sdk/js/src/chat/bridge.ts (1062 lines) into state, tools, OAuth, room and HTTP-helper modules, keeping its public exports ^split-chat-bridge who:claude done:2026-12-21
    bridge.ts 1062 -> 359 (ChatBridge core, stdio) + bridge-state 209, -tools 115, -oauth 200, -room 202, -http 24; public exports and d.ts kept (private members now @internal, stripped); 176 SDK tests pass
  - [x] Split workers/api/src/chat/routes.ts (929 lines) into route modules by area, with the shared helpers in chat/route-helpers.ts ^split-chat-routes who:claude done:2026-12-21
    chat/routes.ts 929 -> 20 + route-helpers 139, workspace 115, directory 243, media 164, attention 178, message 148; registration order kept; 740 Worker tests and chat e2e (18 passed, 1 skipped) pass
  - [x] Split workers/api/src/control.ts (877 lines) into endpoint model, endpoint, subscription, Twilio-hook and Slack/Telegram route modules ^split-control who:claude done:2026-12-21
    control.ts 877 -> 20 + endpoint-model 260, endpoint-routes 215, subscription-routes 112, twilio-hooks 137, slack-routes 204; route order kept; 740 Worker tests, spec route check and 16 e2e (telephony, devices, console, inspector) pass
  - [x] Split workers/api/src/mcp.ts (799 lines) into tool, in-process call, server-info and elicitation modules ^split-mcp who:claude done:2026-12-21
    mcp.ts 799 -> 302 (registerMcp, mcpDefinition) + mcp-tools 232, mcp-inprocess 79, mcp-server-info 81, mcp-elicit 134; spec/tools.json regenerates unchanged; 740 Worker, 480 spec and 48 sample tests pass
  - [x] Split sdk/python/src/subetha/client.py (792 lines) into auth, wire-helper and Client mixin modules (publish, receive, topic keys, control plane) ^split-python-client who:claude done:2026-12-21
    client.py 792 -> 106 (Client: init, lifecycle, _json) + _auth 44, _wire 77, _publish 220, _receive 169, _topic_keys 64, _control 188 as mixins; method bodies unchanged; 191 Python SDK and gateway tests pass
  - [x] Split sdk/js/src/client.ts (724 lines): SubEtha becomes a chain of classes by area (base, publish, receive, control plane) with the same public API ^split-js-client who:claude done:2026-12-21
    client.ts 724 -> 40 + client-base 247, client-publish 115, client-receive 165, client-control 194 as a class chain; SubEtha's public members and the index exports are unchanged (compared in the declarations); SDK build, 176 SDK tests and the full e2e suite (51 passed, 1 skipped) pass
  - [x] Split sdk/js/src/chat-cli.ts (712 lines): a shared context plus command-group modules (workspace, messages, attention, slash commands, admin) ^split-chat-cli who:claude done:2026-12-21
    chat-cli.ts 712 -> 105 (help, chatCommand) + chat-cli-shared 127, -workspace 104, -messages 142, -attention 79, -slash 60, -admin 188; case bodies unchanged; 176 SDK and 740 Worker tests (both chat-cli suites) pass
  - [x] Split workers/api/src/durable/account.ts (663 lines) into durable/account/ modules (tally, charges, rent, history, model), keeping AccountDO's RPC surface ^split-account-do who:claude done:2026-12-21
    account.ts 663 -> 164 lines plus durable/account/{model,tally,charges,rent,history}.ts; RPC surface unchanged; draw stays a method as the test seam; arch, typecheck, tests green
  - [x] Split scripts/mcp-conformance.mjs (700 lines): fixture catalog, input helpers, tool handlers, resources and prompts, and the definition move to scripts/mcp-conformance/, leaving the CLI, server and runner ^split-mcp-conformance who:claude needs:ts,tests done:2026-12-21
    mcp-conformance.mjs 700 -> 226 (CLI, HTTP server, runner) + mcp-conformance/{catalog 149, inputs 40, content-tools 62, input-tools 141, resources-prompts 71, definition 48}; tools/call switch became handler maps with bodies unchanged; conformance 0.2.0 39/39, mcp-conformance.test 4/4, full tests pass; no source-line caps remain
  - [x] Give the dba_links D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-dba-links needs:ts,tests who:claude done:2026-12-21
    Consolidated all 11 Worker dba_links callers into workers/api/src/dba-links.ts and enforced dba_links ownership in scripts/check-d1-owners.mjs. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (741 Worker tests).
  - [x] Give the devices D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-devices needs:ts,tests who:claude done:2026-12-21
    Consolidated all Worker devices queries into workers/api/src/device-queries.ts and enforced devices ownership in scripts/check-d1-owners.mjs. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (741 Worker tests).
  - [x] Give the subscriptions D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-subscriptions needs:ts,tests who:claude done:2026-12-21
    Consolidated all remaining Worker subscriptions queries into workers/api/src/endpoint-queries.ts and enforced subscriptions ownership in scripts/check-d1-owners.mjs. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (741 Worker tests).
  - [x] Give the topics D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-topics needs:ts,tests who:claude done:2026-12-21
    Consolidated all Worker topics queries into workers/api/src/topic-queries.ts and enforced topics ownership in scripts/check-d1-owners.mjs. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (741 Worker tests).
  - [x] Give the tokens D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-tokens needs:ts,tests who:claude done:2026-12-21
    Consolidated all Worker tokens queries into workers/api/src/token-queries.ts and enforced tokens ownership in scripts/check-d1-owners.mjs. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (741 Worker tests).
  - [x] Deduplicate the two non-Worker TS clones and extend check:clones (jscpd) across all TS/TSX workspaces ^clones-all-workspaces needs:ts,tests who:claude done:2026-12-21
    Shared tokenizeSearchQuery from @subetha/sdk/chat with apps/chat/src/search-filters.ts, extracted pricing/src/invoice-io.ts for books-cli and reconcile-cli, and extended scripts/check-source-clones.mjs to scan all 10 TS/TSX workspace src/ trees (313 files, 0 clones). Verified: pnpm check:architecture, pnpm typecheck, pnpm test.
  - [x] Clear unused exports across the remaining TS workspaces and extend check:exports (Knip) beyond @subetha/api ^knip-all-workspaces needs:ts who:claude done:2026-12-21
    Un-exported 28 module-internal symbols, removed two dead functions (apps/chat reactionCode and removeCustomEmoji), and extended knip.json and check:exports across all 10 TS workspaces with zero issues and zero suppressions. Verified: pnpm check:architecture, pnpm typecheck, pnpm test.
  - [x] Give the topic_transforms D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-topic-transforms needs:ts,tests who:claude done:2026-12-21
    All 18 topic_transforms statements (6 files) moved verbatim into workers/api/src/transform-queries.ts; callers keep their binds; check-d1-owners.mjs enforces it (probe rejected). Verified: pnpm check:architecture, pnpm typecheck, pnpm test (756 Worker tests).
  - [x] Give the files D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-files needs:ts,tests who:claude done:2026-12-21
    All 21 files statements (6 files, incl. durable/topic-archive) moved into workers/api/src/file-queries.ts; the four IN (...) lists take a count and build the same placeholders; check-d1-owners.mjs enforces it. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (756 Worker tests).
  - [x] Give the chat_members D1 table one owning module for its queries and enforce it in check-d1-owners.mjs ^d1-owner-chat-members needs:ts,tests who:claude done:2026-12-21
    All 7 chat_members statements (6 files, incl. WorkspaceDO) moved verbatim into workers/api/src/chat-member-queries.ts; check-d1-owners.mjs enforces it. Verified: pnpm check:architecture, pnpm typecheck, pnpm test (756 Worker tests).
  - [x] Declare an owning module for every D1 table and make check-d1-owners.mjs reject a migration table without one ^d1-owner-every-table needs:ts,tests who:claude done:2026-12-21
    check-d1-owners.mjs now maps all 40 migration tables to an owner and rejects an unowned or dropped table, a stale entry, and prepare() without literal SQL. Moved 50 stray statements into their owners (new ledger-queries.ts; chat-member-queries.ts became chat-directory-queries.ts). Verified: rule probes, pnpm check:architecture, pnpm typecheck, pnpm test (756 Worker tests).
  - [x] Decide whether to drop the unused stripe_events table (created in 0001_init.sql, never queried) with a D1 migration ^drop-stripe-events who:curt,claude needs:decide done:2026-12-21
    device_codes (0003_metering.sql) is also never written; only cron.ts deletes expired rows. Drop it in the same migration and remove that cron line.
    Forced: assigned to curt for the decision; the owner said in session on 2026-12-21 to drop both tables.
    Migration 0039_drop_unused_tables.sql drops stripe_events and device_codes; removed the device_codes cron cleanup and both owner entries (the owner check flagged them stale). Verified: pnpm check:architecture, pnpm typecheck, pnpm test (756 Worker tests apply all migrations).
  - [x] Escape HTML and XML through one Worker helper (11 copies in 10 files) and reject new copies in the architecture gate ^markup-escape-once needs:ts,tests who:claude done:2026-12-21
    11 Worker escapers plus the SDK bridge's and apps/site's now use escapeHtml from @subetha/sdk/chat; workers/api/src/markup.ts adds escapeXml (also drops XML 1.0-forbidden characters, now for TwiML too, not only feeds). scripts/check-markup-escape.mjs in the architecture gate rejects entity replacements in any TS src/ tree. Verified: guard probe, markup.test.ts, pnpm check:architecture, pnpm typecheck, pnpm test (758 Worker tests).
  - [x] Find why the funded-invite test once saw a doubled hold under full-suite load (possible double charge) ^invite-hold-flake needs:ts,tests who:claude done:2026-12-21
    2026-12-21: chat-invite-links.test.ts:159 held 30,000,035 µ$ instead of ~15,000,000 in one full pnpm test run; the file passed 5/5 alone, with and without ^markup-escape-once. createInvite charges ledgerRef('invfund', row.id) with a fresh ULID, so a second run of it would charge again; no retry wrapper was found on the WorkspaceDO stub.
    Not a double charge: tally is debited once. client-v0.1.1's flush() sends settlements without the account lock, so a refresh() during one applies tally's reduced hold and still subtracts inflight; the allowance reads 15M low until the result is applied. Reproduced in workers/api/test/tally-meter-inflight.test.ts (it.fails, 20M vs 35M). Fix goes in tally's client: ^tally-client-inflight-sync.
  - [x] Sync the tally client once it stops double-counting in-flight settlements, and make tally-meter-inflight.test.ts a plain test ^tally-client-inflight-sync needs:ts,tests after:invite-hold-flake who:claude done:2026-12-21
    Waits on a tally client release (curtcox/tally packages/client) whose flush() keeps refresh() from applying a view while a settlement is in flight; then npm run client:sync and update the README hashes.
    Synced tally client-v0.1.2 (only meter.js changed); check-tally-client.mjs pins its hash; tally-meter-inflight.test.ts is a plain test that passes on 0.1.2 and fails on 0.1.1 (20M vs 35M). pnpm typecheck, check:architecture, pnpm test (759 Worker tests) pass.
  - [x] Split the console's console.js (1508 lines) into ES modules by area, and cover apps/site/public with the architecture gate ^split-console needs:js,tests who:claude done:2026-12-21
    console.js 1508 -> 129 lines (sign-in, refresh, deep links) plus 18 modules by tab (largest 228); shared state in state.js, one escaper (was 5 copies) in html.js. Console now covered by line, clone, escaper, unused-export and new no-cycles gates and by tsc against the SDK's types (tsconfig.console.json), each probed with a violation. New e2e/tests/console-tabs.spec.ts opens all nine tabs. pnpm check:architecture, typecheck, test (759 Worker tests) and 31 console E2E tests pass
  Every part is done; pnpm check:architecture guards them
- [x] Add checks to build and release that flag duplicated facts and boundary breaches ^arch-checks who:claude done:2026-12-20
  - [x] Survey tools that would have caught the 2026-12-20 findings, and choose which to add ^arch-tools-survey who:claude needs:ts,docs done:2026-12-20
    Candidates: jscpd, dependency-cruiser, eslint-plugin-boundaries, knip, semgrep custom rules. The repo has no JS/TS linter yet; file-size-check.yml checks bytes, not lines. Record the choice and why in the task's note.
    Use dependency-cruiser for the chat-to-Durable Object import graph. It has path rules and runs without bootstrapping ESLint. Check SQL table ownership and protocol literals with the existing TypeScript compiler API so rules can read the repository's declarations. Use jscpd's clone baseline with CI rejecting additions and a Node line-budget check alongside the byte limits. Use Knip for unused and duplicate exports with the pnpm workspaces and Worker/CLI entry points declared. [Dependency-cruiser rules](https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md) [ESLint Boundaries rules](https://www.jsboundaries.dev/docs/rules/) [jscpd](https://github.com/kucherenko/jscpd) [Knip issue types](https://knip.dev/reference/issue-types) [Semgrep rules](https://docs.semgrep.dev/writing-rules/rule-syntax)
  - [x] Test that every SKU named in Worker code (refs, sku= meta, sku fields) exists in pricing/costs.yaml ^sku-name-check who:claude needs:ts,tests done:2026-12-20
    A TypeScript AST test checks Worker SKU literals in ref definitions, metadata, price-table lookups, billing calls and SKU fields against costs.yaml. It caught invite_credit, now recorded as a transfer kind. pnpm typecheck and pnpm test passed, including 34 pricing tests.
  - [x] Enforce module boundaries in CI (dependency-cruiser or eslint-plugin-boundaries): chat/ to durable/, D1 table owners ^boundary-lint who:claude needs:ts after:arch-tools-survey done:2026-12-20
    Chat routes import their explicit Durable Object surface through chat/durable.ts. dependency-cruiser rejects direct imports. The TypeScript D1 scanner rejects new static accounts/endpoints queries outside owning modules and requires shrinking existing per-file counts. Verified each rule with a failing fixture and the repo passes. pnpm typecheck and pnpm test passed.
  - [x] Detect copied code in CI (jscpd or similar) with a baseline that may only shrink ^duplication-scan who:claude needs:ts after:arch-tools-survey done:2026-12-20
    Pinned jscpd exact-clone scan covers Worker TypeScript. Baseline records four legacy fingerprints. Verified no new clones, a fixture clone fails, and a Git base comparison rejects an increased baseline. pnpm typecheck and pnpm test passed. Workflow integration is tracked under ^arch-checks-wiring.
  - [x] Flag literals that repeat a declared protocol or pricing constant (4096 and others) ^magic-literal-check who:claude needs:ts,tests after:arch-tools-survey done:2026-12-20
    AST tests flag repeated message/attachment limits and kept-revenue/margin defaults in their Worker contexts. Topic transforms now import MAX_MESSAGE_BYTES. The two existing Slack/Telegram expressions are explicitly tracked by ^chat-hook-byte-limit. pnpm typecheck and pnpm test passed, including positive and negative rule fixtures.
  - [x] Line-count budget for source files, ratcheting down from today's sizes ^source-size-budget who:claude needs:ts after:arch-tools-survey done:2026-12-20
    Added a 600-line source budget and an exact per-file baseline for the 15 existing larger sources. The checker requires shrinking stale caps and can compare against a Git base to reject increases. Verified current sources and fixture cases for growth, a raised cap, and removing a retired cap. CI wiring is tracked under ^arch-checks-wiring.
  - [x] Find unused and duplicate exports in CI (knip or similar) ^unused-exports who:claude needs:ts after:arch-tools-survey done:2026-12-20
    Pinned Knip checks unused and duplicate Worker exports. Wrangler supplies the Worker entry and the config names the unit, scale, and script entry points. Existing findings have a symbol-level suppression file with stale entries rejected. Verified the repo passes and a new unused export fails. pnpm typecheck and pnpm test passed. Workflow integration is tracked under ^arch-checks-wiring.
  - [x] Run the chosen checks in ci.yml, deploy.yml and release.yml ^arch-checks-wiring who:claude needs:ts after:arch-tools-survey done:2026-12-20
    CI, Deploy and Release verify jobs run pnpm check:architecture after frozen install and pnpm test for the SKU/literal guards. The push or PR base is available to enforce shrinking baselines. Verified gate placement by parsing all three workflows and ran the architecture gate locally against origin/main. pnpm typecheck and pnpm test passed.
  All eight parts are complete. Local architecture, test and typecheck checks passed, and the deployment workflow's architecture step passed on GitHub Actions run 50651187519.
  - [x] Turn on noUnusedLocals in tsconfig.base.json and clear the unused locals it finds ^no-unused-locals needs:ts who:claude done:2026-12-20
    Enabled noUnusedLocals for every package on the shared base. Only the Worker had findings: ten unused test locals and imports, and accountCircuitKey, which is no longer exported. sdk/react-native-core and samples/react-native do not extend the base. pnpm typecheck, pnpm test (740 Worker tests) and the architecture gate passed.
- [x] Run strict Tasklines validation in CI ^tasklines-ci who:claude done:2026-12-21
  AGENTS.md says CI runs tasklines check --strict. The TS workflow installs the pinned CLI but never invokes it. Add the check after the frozen install.
  Strict validation already ran in the standalone Tasks workflow. It now uses the workspace lockfile instead of a separate CLI version pin. Verified a clean frozen install, a passing strict check on TASKS.md, a failing strict check on a warning-only fixture, and actionlint.
