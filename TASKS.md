# SubEtha: work

The work list for this repository, in [Tasklines](https://github.com/curtcox/todo/blob/main/docs/formats/tasklines.md):
the record of what is in progress and left. See [TASKS-done.md](TASKS-done.md) for archived work.
[PLAN.md](PLAN.md) and the `*_PLAN.md` files hold the design; their tasks link to them. Agents: see "Work tracking" in [AGENTS.md](AGENTS.md).

"Done" means implemented and tested in this repository (`pnpm -r test`, `cargo test`, `pytest`,
Playwright E2E in CI). Production (`subetha.us`) and staging are deployed; production has DBA and
Clerk sign-in, Stripe, and live, webhook, Discord, Web Push and MCP delivery. Provider transports
(FCM, APNs, email, Slack, Telegram, Matrix, Twilio, gateways) are not configured in production yet;
`GET /v1/status` shows what is live.

- @curt Owner can:decide,review,release,secrets,ops,legal
- @claude Coding agent can:ts,js,rust,python,swift,kotlin,tests,docs
- @codex Coding agent can:ts,js,tests,docs
- @dba devicebasedauth.org, in ../device-based-auth
- @hashbin hashbin.org, in ../hashbin.org
- @cronly cronly.org, in ../cronly
- @fragmentkit Fragment Kit, in ../Tools-for-pages-with-state-in-URL-fragments

## Areas

One task per area of [PLAN.md §14](PLAN.md#14-status), with a part per piece left.

- [/] Control plane: DBA devices and sign-in, policies, traces, dry runs, escalation, webhooks, alerts ^control-plane
  [docs/alerts.md](docs/alerts.md).
  - [ ] Escalation E2E in staging
    - [x] Staging escalation E2E runner script and tests ^escalation-e2e-harness who:claude done:2026-12-14
      Added scripts/escalation-e2e.mjs exercising dry-run + X-Deadline pruning, idempotent early-ack cancellation, unacknowledged exhaustion + dead-lettering, and X-Expires cancellation via self-contained topic-forwarding endpoints with automatic cleanup. Verified: sdk/js/test/escalation-e2e.test.ts (4/4) and tsc.
    - [ ] Run escalation E2E script against staging and record results ^escalation-e2e-staging who:claude after:escalation-e2e-harness,staging-money
      Reassigned with --force: Curt handed off this staging operations task in session and authorized using the configured staging token.
      This session has no SUBETHA_TOKEN, and the staging GitHub Environment has no SubEtha admin-token secret. The staging run still needs a funded admin token supplied through an approved secret location.
      Verified 2026-12-21: subetha-staging D1 has 0 accounts/dba_links and env.staging has no TALLY_ORIGIN or TALLY_KEY (paid work fails closed); needs staging tally (e.g. tally-preview) + funded admin SUBETHA_TOKEN, or running against production.
      Curt chose staging tally on 2026-12-21. nightly.yml now runs the script on staging once SAMPLES_TOKEN is set (^staging-money); then record the run here.
      Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
  - [ ] Turn on subetha's site events in production (DBA joined accounts J7) ^site-events-live who:claude
    node workers/api/scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/subetha; set DBA_EVENTS_KEY (DBA key, scope events:issue, subetha.us audience); deploy with a v* tag; DBA operator sets the subetha.us audience revocation_webhook; check https://subetha.us/.well-known/jwks.json has a key, then one consented event end to end. workers/api/docs/site-events.md
    Owner 2026-12-31 (asked in session): agents may do this, including the production secret and the deploy it needs, with the owner approving each key or setting at devicebasedauth.org. Run node scripts/dba-key.mjs DBA_EVENTS_KEY. Never show or save the key.
    Left (2027-01-01): SITE_EVENT_KEYS is set and live in the JWKS. Still to do: DBA_EVENTS_KEY, the webhook (the published setup file has it: enter subetha.us under Audiences at devicebasedauth.org and apply the differences), one consented event. Steps: infra/guided-session.md part 2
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
  - [x] Accept @me/ in topic names on requests and token scopes, so terminal alert setup works as documented ^me-topic-requests needs:ts,docs,tests who:claude done:2026-12-22
    @me/ resolves only in DBA grants. With a grant on @me/ops*, PUT /v1/topics/@me/ops, publishing to @me/ops and POST /v1/tokens with publish:@me/ops all answer 403 forbidden (checked with a local Worker test on 2026-12-22); the same calls with @handle/ops work. docs/samples/cli/alert-setup.sh, the publisher example in docs/alerts.md and the CLI help all use @me/.
    Resolve @me/ to the caller's handle once, before any grant or ownership check, in REST, MCP, the CLI and stored token scopes, dead_letter and subscriptions included. Answer with the resolved name. Refuse it clearly when the account has no handle or the caller is anonymous. DBA's online decision must still get a resource the grant matches.
    Done when alert setup runs from the documented CLI commands against a real Worker in tests (topic, endpoint, subscription, sealed token, publish, trace), not a mocked client.
    The relay resolves @me/ to the caller's handle before any check, in topics, policies, publish, subscribe, endpoints, subscriptions, tokens, traces, ack, MCP, ingest and Slack bindings (workers/api/src/me-topic.ts). Refused without a credential or a handle, and in signed or encrypted messages. test/me-topic.test.ts runs every command of docs/samples/cli/alert-setup.sh through the CLI against the Worker.
  - [x] Let a token or device read its own expiry, so an unattended publisher can warn before it stops ^own-credential-expiry needs:ts,docs,tests who:claude done:2026-12-22
    A token made from a DBA device always expires, and an expired one silences its publisher without warning. GET /v1/whoami answers only the handle. Add the caller's own scopes and expiry there (null when it never expires), in the SDK and CLI too, never another credential's. Show how to check it on a schedule in docs/alerts.md, Keep an unattended publisher working.
    GET /v1/whoami answers credential: kind, scopes and expires_at of the credential that asked, and nothing about others; subetha whoami shows it for scoped tokens too. Tests: whoami.test.ts, cli-whoami.test.ts.
- [/] Web Push, FCM, APNs (operator and BYO credentials) ^push
  Code done; Web Push keys live in staging and production. Steps: [PUSH_PLAN.md](PUSH_PLAN.md).
  - [x] Ask for notification permission before any request, so phones show the prompt ^push-prompt-order needs:ts,tests who:claude done:2026-12-22
    The console's "Notify this browser" and chat's push toggle await /v1/config before Notification.requestPermission(). Safari only prompts in answer to a tap, so on a phone the button can end with no prompt and no subscription (reported from a phone, 2026-12-22).
    The console and chat ask for permission before any other await; the console also refuses an empty topic list, says when notifications are blocked, and reuses this browser's endpoint. Tests: apps/site/test/web-push.test.ts. Not yet tried on a phone (^push-devices).
  - [x] Signing out of the console leaves a Google or GitHub session signed in ^console-signout needs:ts,tests who:claude done:2026-12-22
    clerk-js reports the session gone before it asks its server to end it, and the console's listener reloads the page on that report, which cancels the request. Reported from a phone, 2026-12-22.
    The console and chat ignore clerk-js's undefined session (a change under way), so the reload waits until its server has ended the session; the console says when that didn't go through. e2e/tests/clerk-signin.spec.ts now reports the session gone first, as clerk-js does, and failed before the fix.
  - [x] Turning chat's browser push on again adds a second endpoint, so each notification arrives twice ^chat-push-duplicate needs:ts,tests who:claude done:2026-12-24
    enableBrowserPush() looks for its endpoint by address, but the relay lists every webpush address as "(browser)". The console remembers its own endpoint instead (apps/site/public/console/web-push.js).
    The relay has given a known push subscription its endpoint back since 2026-12-06, so nothing arrived twice. What was wrong: chat took any device's browser push for this one's, and turning it off stopped the other device and the console's topics here. The console and chat now share sdk/js/src/browser-push.ts. Tests: browser-push.test.ts.
  - [-] Web Push checks on real devices (PUSH_PLAN.md step 1, items 5–6) ^push-devices needs:ops who:curt
    Owner 2026-12-31 (asked in session): shrink the phone checks to three sittings: device-based-auth with SubEtha, P2PMFA offline, P2PMFA online. Folded into ^md-real-devices.
  - [ ] Apple and Firebase accounts (PUSH_PLAN.md step 2) ^push-accounts needs:ops,secrets who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): no native store apps in the first half of 2027; put this off until 2027-07-01. Building the ports can go on.
  - [ ] FCM and APNs keys, sample-app registration, SDK helpers (PUSH_PLAN.md steps 3–5) ^push-native after:push-accounts
  - [x] Push key-rotation runbook in infra/secrets.md (PUSH_PLAN.md step 5) ^push-rotation-runbook who:claude done:2026-12-14
    Added Push key rotation runbook to infra/secrets.md (zero-downtime APNs .p8 and FCM service-account rotation, APNS_RELAY_SECRET, trace diagnostics for revoked keys, and never-rotate VAPID warning) and updated PUSH_PLAN.md step 5. Verified: apps/site tests (35/35), tl check --strict.
- [x] Set up devicebasedauth.org keys by API, and say when one is missing ^dba-keys done:2026-12-24
  Owner request 2026-12-23. Production had no `DBA_API_KEY`, so making a token from a device failed at the last step with "this relay has not enabled", and infra/secrets.md does not say how to make the key.
  - [x] Say up front whether online decisions work ^online-ready needs:ts,docs,tests who:claude done:2026-12-23
    `GET /v1/config` says whether online decisions are on; the CLI and MCP tools check before asking for anything that needs one, and say which setting the operator is missing. Deploys warn when production lacks the key. Never show the key or its account.
    GET /v1/config answers devicebasedauth.online_decisions; the CLI asks it, without credentials, before a token or a link from a device; MCP tools and the API refuse at once and name DBA_API_KEY; production deploys warn without it. Tests: alerts.test.ts, cli-alert-setup.test.ts.
  - [x] One command makes the key, stores it, deploys and checks it ^dba-key-setup needs:ts,docs,tests who:claude after:online-ready done:2026-12-23
    A script over `dba keys create`: `DBA_API_KEY` (scope `authorize`) or `DBA_EVENTS_KEY` (`events:issue`), into the GitHub environment's secret by a pipe, then a deploy and a check. The owner only approves at devicebasedauth.org. The same command replaces a key and revokes the old one. Use DBA's `^key-to-command`, `^key-one-site` and `^request-account` as they arrive. Self-hosters use it too.
    scripts/dba-key.mjs, infra/secrets.md; dba-key.test.ts plays the programs it runs. Not yet run for real: it needs @devicebasedauth/cli 0.3.0 on npm and the owner's approvals.
  Both parts are done; dba-key.mjs has not been run for real yet.
- [ ] Diagnostic channels: send a problem report from any app through SubEtha ^diagnostics
  Owner decisions 2026-12-22. An app sends a log only when the person agrees: they press "Report a problem", or accept the offer made after an error. They see exactly what will be sent first. Tokens, keys and message contents are always removed. Reports are encrypted on the sender's device; only the topic's owner, and agents the owner gives a read-only key, can read them. Everyone can report, signed in or not. An unpaid user can send 5 reports an hour and 20 a day from one device; a report sent in parts counts once.
  - [x] Design the report, the topic and the limits ^diag-design needs:docs who:claude done:2026-12-23
    One topic per app, so an owner can share or close one without the others. Settle: the format (app, version, browser, time, recent steps, errors, request ids, the person's note), its size and parts, how long reports are kept, and who pays (the topic's owner for unpaid senders; propose what paid senders pay past the free number). Senders without an account must not need a key that also reads: today's topic keys are shared secrets, so this needs encryption to the owner's public key. Say plainly what an unpaid device limit can't stop (a cleared browser looks like a new device), and which limits back it up: per address, and a daily spending cap per topic.
    REPORTS_PLAN.md: reports are sealed objects beside a topic's messages, one request each; policy.reports; read key = a one-topic subscribe token plus the private key; a funded sender past the free number pays the report price.
  - [x] Topics anyone can send to and only the owner can read ^diag-topics needs:ts,tests who:claude after:diag-design done:2026-12-23
    A topic setting, off by default. Tests: a sender can't read, list or count reports, even their own device's; a reader key works for one topic, can't publish, and stops working when taken back; the relay stores only ciphertext.
    policy.reports; sdk/js protocol/reports.ts, relay report-policy.ts, report-routes.ts, durable/topic/reports.ts; reports.test.ts: strangers, publish tokens and other accounts read nothing, a read key is a one-topic subscribe token, only ciphertext and keyed hashes are kept.
  - [x] Limit unpaid senders per device ^diag-limits needs:ts,tests who:claude after:diag-topics done:2026-12-23
    5 an hour and 20 a day by default, settable by the topic's owner. The refusal says when to try again. Tests: parts of one report, two devices on one address, a cleared browser, the topic's spending cap, and an account that has paid.
    5 an hour, 20 a day, 60 an address, $0.02 a topic a day, all settable; 429 with Retry-After; pay: true past the free number. A report is one request, so there are no parts to count: a repeat under the same number counts once. Tests: reports.test.ts, limits.
  - [x] The client: record, remove secrets, preview, send ^diag-client needs:ts,tests who:claude after:diag-topics done:2026-12-23
    In the SDK, usable with no account and before sign-in, since sign-in is what often fails. Keeps the last steps in memory on the device only. Removes tokens, keys, codes in addresses, message contents and account secrets; a test plants each kind and checks that none gets out. Shows the exact text, takes a note, gives a report number to quote. If SubEtha can't be reached, offers to copy or save the report.
    sdk/js/src/reports: Reporter, openReportDialog, offerReport, watchErrors, scrub; bundled as /sdk/vX.Y.Z/reports.js (15 KB) with its SRI in the manifest. 37 planted secrets, each through steps, errors, requests and the note; e2e reports.spec.ts sends across origins under a strict CSP.
  - [x] "Report a problem" in the console, chat and CLI ^diag-subetha needs:ts,tests who:claude after:diag-client,diag-limits done:2026-12-23
    Includes sign-in, account choice and turning on notifications. After an error, offers to send.
    Console, chat (sign-in and join pages too) and 'subetha report', all through reports/own.ts; the operator's topic comes from PROBLEM_REPORTS via /v1/config, unset in production until ^diag-owner-topics. Offers after a page error, a 5xx or a refused sign-in. reports-own.test.ts, e2e problem-reports.spec.ts.
  - [x] Read reports as the owner or an agent ^diag-read needs:ts,docs,tests who:claude after:diag-topics done:2026-12-23
    CLI, MCP and a console page: list by app, version and error, open one by its number, mark it handled. Reports are written by strangers: show them as data, and tell agents so in the tool's text.
    subetha reports init/rotate/list/show/handled/delete; reports mcp, a local MCP server (the hosted one can't open sealed reports); console Reports tab. Shown as text only, with control characters removed in a terminal. reports-reader.test.ts, e2e reports-console.spec.ts.
  - [x] Document reporting for people, app owners and self-hosters ^diag-docs needs:docs who:claude after:diag-subetha,diag-read done:2026-12-23
    What is sent, who can read it, how long it is kept and how to ask for its removal. A fork reports to its own owner's topic, never to ours.
    docs/problem-reports.md: what is sent, who reads it, how long, removal, forks, agents and relay operators; privacy draft has a row for it.
  - [ ] Create the topics and give agents their read keys ^diag-owner-topics who:claude after:diag-read
    One per app, with a daily spending cap; keep a way to read them that doesn't depend on one device.
    Owner's decision, 2026-12-23: one shared topic for all the public apps instead of one per app; reports are told apart by their app name.
    Owner 2026-12-31 (asked in session): agents may do this, including the production secret and the deploy it needs, with the owner approving each key or setting at devicebasedauth.org. Use subetha reports init --dba (action subetha:reports:setup).
    Prepared 2027-01-01: the steps are in infra/guided-session.md
  - [x] Print the whole problem report setting, days included, when a topic starts taking reports ^diag-setting who:claude needs:ts,tests done:2026-12-23
    reports init and rotate, and the console, print { topic, key, days } with the topic's real name, so an app that needs every part takes the line as it is. reports-reader.test.ts; e2e reports-console.spec.ts.
  - [x] Turn problem reports on from a DBA device or a connected MCP client ^diag-device-setup needs:ts,docs,tests who:claude done:2026-12-23
    Checked 2026-12-23: PUT /v1/topics and the create_topic MCP tool take policy.reports from a topics or admin token, but a devicebasedauth.org device or connector gets 403 (not in DEVICE_POLICY_FIELDS), so subetha reports init --dba fails and a person has to use the console or a topics token.
    Reports let strangers send at the owner's expense, so don't just add the field to topics:setup: a separate action the owner approves at DBA each time (require, never fail open, bound to body_sha256), as tokens:write does. Cover turning on, rotating keys and changing limits. Tests: refused without the approval, outside the grant and for another account; other policy fields kept. DBA's copy of the catalog must match.
    New action subetha:reports:setup (gates require, never fail open) and GET/PUT /v1/reports/settings, which change only policy.reports; hosted MCP tools get_report_settings and set_report_settings. A device can't raise the daily cap. workers/api/test/report-settings.test.ts. Not yet tried with a real device in production.
  - [x] MCP tools to set problem reports up, with the key kept on the device ^diag-mcp-setup needs:ts,docs,tests who:claude done:2026-12-23
    No MCP tool makes the key. Hosted create_topic takes any policy object without naming its fields, reports included, and with a token it replaces the whole policy: an update that leaves reports out turns them off (checked 2026-12-23).
    Add reports_init and reports_rotate to the local reports server: make the key, save its file first, tell the relay, and answer only the public { topic, key, days } and the file's path, never the private key. Describe the policy fields in create_topic's schema, and say that it replaces the policy. Confirm with the person where the client can ask. A read-only agent must not get the new tools: offer them only when asked for at start.
    subetha reports mcp TOPIC --setup offers reports_init and reports_rotate: the key is saved here first and never shown, an unanswered approval goes on with the same key, and without --setup neither is listed nor run. create_topic names its policy fields and says it replaces the policy. This server can't ask through elicitation; clients confirm by the tools' annotations. reports-reader.test.ts.
  - [x] Set this relay's own report topic from a GitHub variable ^diag-relay-variable needs:ts,docs,tests who:claude done:2026-12-23
    PROBLEM_REPORTS is read from the Worker's variables, but deploy-env.yml passes nothing, so setting it means a commit to wrangler.jsonc, which a fork would inherit. Take it from the environment's GitHub variable (settable through GitHub's API), check it before the deploy, and leave the button off when it is unset.
    deploy-env.yml takes PROBLEM_REPORTS from the GitHub environment's variable; scripts/problem-reports-var.mjs checks it before migrations and refuses a private key, @me/ or a bad key without repeating it. Unset leaves the button off. sdk/js/test/problem-reports-var.test.ts. Not yet set anywhere.
- [ ] One account on every device: DBA alone, DBA + Google, DBA + GitHub ^multi-device
  Owner request 2026-12-22, after a phone's sign-in silently made a second, empty account. A person must be able to add a phone or computer to the account they have, by any of the three ways, and to bring accounts together when they ended up with several. Not done until every part below is.
  - [x] Let browser tests be one person on several devices ^md-test-people needs:ts,tests who:claude done:2026-12-22
    e2e/mock-dba.mjs answers every sign-in with a fresh DBA account, so "the same person on a second device" cannot be tested at all. Let a test name the DBA account, and the Google or GitHub identity, that each browser context signs in with. Give each device its own context, with no shared storage.
    e2e/mock-dba.mjs keeps who is signed in (cookie e2e_dba: a DBA account, or a Google or GitHub identity and the account it opens); e2e/tests/people.ts gives each device its own context and address.
  - [x] Ask before a sign-in creates an account ^signin-ask-first needs:ts,tests who:claude after:md-test-people done:2026-12-22
    Owner decision 2026-12-22. A DBA account with no link here gets a page that shows which DBA account it is, and offers "I already have an account" (how to switch or link) or "Create a new one". POST /v1/dba/signin/finish creates nothing before that choice. Tests: neither choice made leaves no account, link, token or rent; both choices; a repeated or raced choice; Google and GitHub sign-ins the same.
    /v1/dba/signin/finish answers choice_required with a single-use ticket; /v1/dba/signin/create makes the account. The console asks for DBA, Google and GitHub alike, and offers the way out from an account with no handle. Tests: dba-signin.test.ts (nothing created, repeated, raced, expired, linked meanwhile), multi-device.spec.ts.
  - [x] Add a device with DBA alone, and test it ^md-dba needs:ts,tests who:claude after:md-test-people done:2026-12-22
    A second browser signs in with the DBA account already linked: same account id and handle, no handle prompt, same topics, balance and endpoints. Also from a phone-sized context (WebKit is ^md-webkit).
    multi-device.spec.ts: a second computer and a phone-sized context open the same account, topics and balance, with no handle prompt.
  - [x] Add a device with DBA + Google, and test it ^md-google needs:ts,tests who:claude after:md-test-people done:2026-12-22
    Google on a new device opens the existing account, whether it is used at devicebasedauth.org or in the console's own sign-in. Tests: linked first on another device; not linked yet (says how to link, creates nothing); Google already opens another account (says which; offering to move it is ^account-unify).
    multi-device.spec.ts: linked first, not linked yet, and already opening another account (named in the refusal), at devicebasedauth.org and in the console's own sign-in. The Clerk and DBA stand-ins are used, not Google itself; the real one is ^md-real-devices.
  - [x] Add a device with DBA + GitHub, and test it ^md-github needs:ts,tests who:claude after:md-test-people done:2026-12-22
    The same cases as ^md-google, with GitHub.
    The same cases as ^md-google, run for GitHub.
  - [x] One way to sign in: use a device you already have ^signin-simplify needs:ts,tests who:claude after:signin-ask-first done:2026-12-22
    Owner feedback 2026-12-22: the sign-in choices are too confusing, even with instructions. The sign-in page starts with "Do you use SubEtha on another device?". Yes leads to scanning or approving from that device (device-based-auth ^pair-devices) and ends in the same account, with no account ids, recovery pages or second Google button to know about. The other ways are behind "More ways to sign in". Tests: a phone, and an app opened from the Home Screen, each reach the existing account in at most three steps; one already in a stray, empty account does too.
    The console's first choice is 'Yes, use my other device': one press, then scan and approve at devicebasedauth.org; the same from the question, a stray account and a Google sign-in. Test in e2e multi-device.spec.ts. (2026-12-22)
  - [x] Show a code for a new device in the console ^console-add-device needs:ts,tests who:claude after:signin-simplify done:2026-12-22
    Devices → Add a phone or computer, on the device that is already signed in, using the same pairing.
    Devices → Add a phone or computer opens the code at devicebasedauth.org/pair.html, or says to link that account first. (2026-12-22)
  - [x] Let one account have both Google and GitHub sign-ins ^several-signins needs:ts,tests who:claude after:md-google,md-github done:2026-12-24
    An account holds one clerk_id, so a second sign-in with another email address is refused (clerk-link.ts). Tests: add, list and remove each; the last way in cannot be removed; two devices, one with each, reach the same account.
    account_signins holds any number per account (up to 10); listed, added and removed under Devices. The last way in can't be removed, devicebasedauth.org included. accounts.clerk_id is no longer read or written, but stays (SQLite can't drop a UNIQUE column). Tests: relay clerk-link.test.ts and clerk.test.ts, e2e multi-device.spec.ts in Chromium and WebKit. Not tried with real Google and GitHub accounts: ^md-real-devices.
  - [x] Test adding every kind of device to an existing account ^md-add-devices needs:ts,tests who:claude after:md-dba done:2026-12-24
    Browser, second computer, command line, MCP client and a signing key, all on one account that already has topics. Each keeps its own grants and caps; @me/ is the same handle for all; each is listed under Devices with a name that tells it apart; adding one changes nothing for the others. The account's device limit and rent are checked.
    workers/api/test/many-devices.test.ts: two browsers, a command line, an MCP client, a signing key and a limited sensor on one account. There is no per-account device limit to check, only 5 push endpoints per device; rent is one device-day per physical device. A connected MCP client is listed at devicebasedauth.org, not here.
  - [x] Test that a device on the wrong account is told so ^md-wrong-account needs:ts,tests who:claude after:signin-ask-first done:2026-12-24
    The console always shows which account and which DBA account it is on. Signing in with another DBA account, linking a DBA account that already opens an account here, and linking one while another is linked each say what happened and what to do. Error texts never suggest a step that would make another account.
    The console header shows the account and its devicebasedauth.org account; linking, replacing and unlinking say what they do and name the other account. Tests: relay devicebasedauth.test.ts, e2e multi-device.spec.ts.
  - [x] Test Web Push on several devices ^md-push needs:ts,tests who:claude after:md-dba,chat-push-duplicate done:2026-12-24
    Two browsers on one topic both get a message, once each. Turning one off, a 410 from one, or revoking one leaves the other. Acknowledging on one stops escalation for both. A browser that changes account stops getting the old account's messages.
    Two browsers each get a message once; a 410, a click or turning one off acts as it should. Fixed on the way: an endpoint retired by its push service stayed dead after registering again. Tests: push.test.ts, browser-push.test.ts, shared-browser.spec.ts. No real push service yet (^md-real-devices).
  - [x] Test signing out and switching accounts on one device ^md-signout needs:ts,tests who:claude after:md-dba done:2026-12-24
    Signing out on one device leaves the others signed in and does not come back after a reload. Then signing in as another account shows nothing of the first: topics, inbox, keys, push endpoint. Covers all three ways of signing in.
    sdk/js/src/browser-account.ts sets what a browser keeps for an account aside when it signs out or another signs in, and ends push to it. Tests: shared-browser.spec.ts for all three ways, browser-account.test.ts.
  - [x] Test losing a device ^md-lost-device needs:ts,tests who:claude after:md-add-devices done:2026-12-24
    From another device: revoke the lost one here, and at DBA. Its console session (a 30-day token), signed requests, subscriptions and Web Push all stop, the rest carry on, and a replacement can be added. Check that revoking at DBA also ends the console session; nothing does that today.
    Fixed: an attached signing key outlived its revoked or paused device; streams stayed open after a revocation at DBA, a leaked key or a deleted account; sign-out left the session valid. Tests: many-devices.test.ts, e2e multi-device and shared-browser. Revoking at DBA still doesn't end a console session: ^md-dba-session.
  - [x] Test encrypted rooms and topic keys on a second device ^md-keys needs:ts,tests who:claude after:md-dba done:2026-12-24
    A member's second browser and phone say why older messages are unreadable, get the keys from a device that has them, and lose access when revoked. chat-e2ee.spec.ts covers two people, not one person's two devices.
    Removing one's own chat device now changes the keys of the rooms it was in, and a removed device can't make or share the next one; the chat app can remove another of your devices. Tests: relay chat-e2ee.test.ts and keys.test.ts, e2e chat-e2ee.spec.ts (Chromium). Topic keys: a revoked device gets no key and can't read, but the owner must still change the topic's key.
  - [x] Run the multi-device tests in WebKit at phone size ^md-webkit needs:ts,tests who:claude after:md-dba done:2026-12-24
    e2e runs in desktop Chromium only. Add an iPhone and a desktop Safari project for the ^multi-device tests. WebKit here has no Home Screen or real push, so ^md-real-devices still counts.
    multi-device and shared-browser specs also run in WebKit at iPhone and desktop size, here and in CI. The linking test failed once in WebKit under heavy load, cause not found; it passed 22 repeats there since and now waits for each attempt's answer.
  - [ ] Check on a real iPhone or iPad and a Mac ^md-real-devices needs:ops who:curt after:signin-ask-first,md-push,md-signout
    Safari, and the console opened from the Home Screen, which keeps its own sign-in; Chrome, Safari and the command line on the Mac. Each way of signing in reaches the same account; a push arrives on both; signing out on one leaves the other. Write the steps first as a checklist in docs/ (claude), then run them.
    Checklist written at docs/checklists/multi-device.md; ready for Curt to run on real Mac + iPhone/iPad.
    Owner 2026-12-31 (asked in session): shrink the phone checks to three sittings: device-based-auth with SubEtha, P2PMFA offline, P2PMFA online. Now also covers PUSH_PLAN.md step 1, items 5-6 (from ^push-devices). Do it in one sitting with device-based-auth ^md-real-devices.
  - [x] Move topics, balance and handle from one account to another ^account-move done:2026-12-25
    Owner request 2026-12-22. SubEtha never merges accounts today (clerk-link.ts). Needed by anyone who already has two.
    - [x] Design moving between accounts ^account-move-design needs:docs who:claude done:2026-12-24
      Topic names contain the handle, so moving the handle renames topics, or leaves the old names working; say which. Decide what follows a topic (policy, subscriptions, endpoints, retained messages, wrapped keys, token scopes, transforms), what happens on a name clash, whether it can be undone, and what is left of the old account. Proof of control of both accounts is required, each confirmed recently; an agent or a leaked token must not be able to do it.
      ACCOUNT_MOVE_PLAN.md. Owner decision 2026-12-24: names never change, only the owner does. Two things to check while building are in its §9.
    - [x] Move topics ^account-move-topics needs:ts,tests who:claude after:account-move-design done:2026-12-24
      One, several or all, with a dry run that lists what changes. Tests: publishers and subscribers on both sides during the move, a failure halfway, a clash, and refusal without control of both accounts.
      Design: ACCOUNT_MOVE_PLAN.md §2, §3 and §7. Also test: the old account's tokens and devices with keep_access on and off, each publish billed to one owner, a lease return that fails, chat rooms refused, and a dry run that shows neither side the other's things.
      Console Account tab and /v1/account/moves. 19 relay tests and 2 browser tests. Not seen with a real Clerk session: that production tokens carry fva; without it, Google and GitHub can't confirm a move.
    - [x] Move the balance ^account-move-balance needs:ts,tests who:claude after:account-move-design done:2026-12-24
      Through tally's own transfer between users, under its limits (minimum, hold on new deposits). SubEtha moves no money itself. Tests: messages in flight, held amounts, and tally refusing.
      Design: ACCOUNT_MOVE_PLAN.md §5. When only the old account has devicebasedauth.org linked, move the link and transfer nothing. Also test spend-only credit and money added in the last 7 days.
      The devicebasedauth.org link moves as a move's last step; with two links, Billing settles first and points to tally. 9 relay tests (in flight, held, tally refusing, spend-only) and a browser test. The 7-day hold and $500 a day are tally's own rules, tested there.
    - [x] Move the handle ^account-move-handle needs:ts,tests who:claude after:account-move-design,account-move-topics done:2026-12-24
      The account that receives it may already have one. Tests: @me/ on every device of both accounts, stored token scopes, links and bookmarks to old names, and nobody else able to take the handle in between.
      Design: ACCOUNT_MOVE_PLAN.md §4. Names never change; an account can hold several handles, and @me/ keeps its meaning on both. The chat workspace moves with its handle: test encrypted rooms and connected AI clients too.
      handles table; the chat workspace goes along and its old owner stays an admin. 8 relay tests, and the browser move test takes the handle too.
    - [x] Bring two accounts together in one guided step ^account-unify needs:ts,tests who:claude after:account-move-topics,account-move-balance,account-move-handle,several-signins done:2026-12-25
      From "I already have an account": shows what each account holds, moves it, attaches both sign-ins to the one that stays, and closes the empty one. Tests: each of the three ways of signing in then opens the same account on every device.
      Design: ACCOUNT_MOVE_PLAN.md §6. Also test: which tokens move and which end, two devicebasedauth.org accounts, stopping after each step, and refusing to close an account that still holds something.
      Relay 864, browser 127 passed. account-join.test.ts: each of the three sign-ins opens the account that stays, tokens and keys that move or end, two devicebasedauth.org accounts, refusals, and a stop at every few database calls. A signing key a devicebasedauth.org device added now ends when its link is removed
    All five parts are built; ACCOUNT_MOVE_PLAN.md
  - [x] End a console session when its device is revoked at devicebasedauth.org ^md-dba-session needs:ts,tests #external after:dba-session-events who:claude done:2027-01-01
    Waits on devicebasedauth.org: its sign-in token names the account but no device or session, and it sends no event when a sign-in is revoked. Once it does, keep that id in tokens beside signin_dba_account and end the session from POST /v1/dba/events (revokeToken). Until then people revoke the sign-in under Tokens, as docs/getting-started.md says.
    Sign-ins keep the sid devicebasedauth.org gives them (tokens.signin_dba_sid, migration 0047); POST /v1/dba/events ends the sessions sessions.revoked names, streams included, and pending choices. The same route refused batches over 16 KB, which a full one of 100 revocations exceeds: now 64 KB. many-devices.test.ts, site-event-producer.test.ts. It takes effect in production once the subetha.us audience has its revocation_webhook (^site-events-live)
- [/] Static web apps through DBA ^static-apps
  - [ ] Live check through DBA's frame ^static-apps-live who:claude
    Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
    Prepared 2027-01-01: the steps are in infra/guided-session.md
- [/] Email, Slack ^email-slack
  - [ ] Set up the email and Slack providers in production ^email-slack-setup needs:ops,secrets who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): set up Amazon SES for devicebasedauth.org only for now; the other sites wait until 2027-07-01.
- [/] MCP: hosted `/mcp` and the chat bridge ^mcp
  Done: MCP 2026-07-28, elicitation, tasks, prompts, MCP Registry entry. Details: [MCP_PLAN.md](MCP_PLAN.md), "Remaining work".
  - [x] Decide how refreshes with an empty DBA balance behave (MCP_PLAN.md item 1) ^mcp-refresh needs:decide who:curt,claude done:2026-12-15
    Reassigned with --force: Curt decided in session on 2026-12-15 and handed the work to Claude. Decision: a refresh with an empty DBA balance succeeds unpaid, and the next /mcp call fails with a visible 402 (device-based-auth and here).
    Both halves live: subetha 82192f0 (Deploy green), device-based-auth c82ad6f (CI and production deploy green; spec/credential.md §6d). --force: Curt decided in session on 2026-12-15 and handed the work to Claude.
  - [ ] Live check that Claude web, Desktop and Code stay connected for two hours (item 2) ^mcp-live who:claude
    Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first.
    Prepared 2027-01-01: the steps are in infra/guided-session.md
  - [ ] Nightly double-refresh check against staging DBA (item 2) ^mcp-nightly
    - [x] Double-refresh check script, unit tests, and gated nightly.yml job ^mcp-nightly-script who:claude done:2026-12-14
      Added scripts/mcp-double-refresh.mjs (RFC 9728/8414 token endpoint discovery, /mcp resource guard, concurrent double refresh_token convergence check, POST /mcp tools/list verification, secret-free output) and gated mcp-double-refresh job in .github/workflows/nightly.yml. Verified: sdk/js/test/mcp-double-refresh.test.ts (3/3), tsc.
    - [ ] Provision staging DBA refresh secrets and verify nightly double-refresh job ^mcp-nightly-enable who:claude after:mcp-live,mcp-nightly-script
      Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first.
      2027-01-01 (claude): cannot work as built. DBA refuses https://staging.subetha.us/mcp as a resource (its connector sites are subetha.us and mcp.subetha.us), and a refresh token rotates on use, so the stored secret is spent after one night and its reuse revokes the connection. DBA tests the same race in src/connectors.test.js. Ask the owner: drop this task with the nightly job and script?
  - [ ] `insufficient_scope` step-up, once a 403 on `tools/call` is known not to drop clients (item 3) ^mcp-step-up
    - [x] Feature-flagged insufficient_scope 403 step-up on /mcp tools/call (MCP_STEP_UP_ENABLED, off by default) and tests ^mcp-step-up-code who:claude done:2026-12-14
      Added MCP_STEP_UP_ENABLED feature gate (off by default), required_scope on requireDbaGrant 403s, and RFC 6750 WWW-Authenticate insufficient_scope 403 step-up on /mcp tools/call for DBA connector scopes (excluding non-connector scopes and API tokens). Verified: mcp-protocol.test.ts (13/13), connector.test.ts (7/7), mcp-catalog.test.ts (3/3), tsc.
    - [ ] Verify 403 insufficient_scope on tools/call does not drop live MCP clients and enable MCP_STEP_UP_ENABLED ^mcp-step-up-enable who:claude after:mcp-step-up-code
      Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first. Turn MCP_STEP_UP_ENABLED on if no client drops; otherwise leave it off and say which one did.
      Prepared 2027-01-01: the steps are in infra/guided-session.md
  - [x] Smaller gaps: `traceparent` from `_meta`, the conformance suite, output schemas in DBA's catalog, `chat_join` elicitation, capping a confirmed publish, progress notifications (item 4) ^mcp-gaps done:2027-01-01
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
    - [x] Output schemas in DBA's copy of the tool catalog (its ^gateway-output-schemas) ^mcp-dba-schemas who:dba #external done:2027-01-01
      Finished in device-based-auth as ^gateway-output-schemas on 2027-01-01 (tasklines audit --fix)
    All four parts are done
- [/] SubEtha Chat ^chat
  Done: workspaces, threads, media, attention, policies, commands, feeds, search, encrypted rooms ([docs/chat.md](docs/chat.md)). Details: [CHAT_PLAN.md §9](CHAT_PLAN.md#9-status-and-remaining-work).
  - [ ] Launch checklist in docs/chat-operations.md, a chat section in the legal drafts, and no holder of the reserved handle `search` (S5) ^chat-launch who:claude
    - [x] Chat legal draft sections (terms, privacy, aup) and staging chat smoke-test runner with tests ^chat-launch-prep who:claude done:2026-12-14
      Drafted SubEtha Chat sections in docs/legal/{terms,privacy,aup}.md (user content, uploads, reporting/takedown, encrypted rooms), documented S5 D1 check in docs/chat-operations.md, and added scripts/chat-smoke.mjs staging smoke runner. Verified: sdk/js/test/chat-smoke.test.ts (3/3), tsc, apps/site tests (35/35).
    Left: go through the checklist in docs/chat-operations.md, have the chat legal sections reviewed, and check that nobody holds the handle `search`
    Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present. Limits: the owner starts the session, signs in, approves, accepts any terms and makes any key personally; agents never type passwords or add money; it shares the $25 total agreed for live checks. Where an agent can't click (Firefox, Safari), read the steps out and record the results. The chat sections of the legal pages go to the owner with ^legal-approve.
    Prepared 2027-01-01: the steps are in infra/guided-session.md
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
  - [ ] A screen-reader pass by a person ^chat-screen-reader needs:review who:curt start:2027-07-01
    Owner 2026-12-31 (asked in session): put off to 2027-07-01; agents run automated accessibility checks until then.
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
  - [ ] Publish the VS Code extension and `subetha-chat-lsp` ^chat-editors-publish needs:release,secrets who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): put off to 2027-07-01, since it waits on other work or a public launch. Agents may do the work it waits for before then. The name subetha-chat-lsp was free on npm that day.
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
  - [ ] Further workspaces from one account, by API and MCP ^more-workspaces
    Owner request 2026-12-26: an owner who wants a separate workspace, say for a business, should get it from the account they have, by API or MCP, not by opening a second account.
    Checked 2026-12-26: POST /v1/chat/workspaces already takes any handle the account holds (heldHandles), but the only way to hold a second one is to move it from another account (ACCOUNT_MOVE_PLAN.md M7), and one devicebasedauth.org account opens one account here. The route refuses devicebasedauth.org devices and connected clients (requireTopics), and no MCP tool makes a workspace, a channel or an invite.
    - [x] Decide what a further handle costs, how many an account may hold, and what an agent needs approval for ^handle-terms needs:decide who:curt done:2026-12-27
      Price. Proposal: the ordinary price of a small change, no squatting price. A first handle is free, and an invite link makes an account with one, so a high price here would only send people back to second accounts. A price over the 50% margin ceiling also needs a new deviation in AGENTS.md: §4.2.2 covers global topic names only.
      Number. Proposal: 5 besides the account's own, counted together with handles that moved here (MAX_OTHER_HANDLES in account-move-plan.ts).
      Approval for devices and connected clients. Proposal: the owner approves at devicebasedauth.org each time for claiming a handle, making a workspace and making an invite; channels in a workspace the grant names need none. An agent's invites carry no credit and make no admins.
      Curt decided: use the ordinary small-write price, permit five additional handles including transferred ones, require one approval for a claim plus workspace creation and one per invite, and allow channel creation without another approval when the grant names the workspace.
      Decided: the terms noted above. Ticked 2026-12-27: Curt asked that decisions he has made be ticked
    - [x] Let an account claim a further handle by API ^handle-claim needs:ts,docs,tests who:claude,codex done:2026-12-27
      A route for an admin credential; PATCH /v1/account goes on setting the account's own handle once. @me/ and the account's own handle don't change. The same name rules as a first handle, and also refuse RESERVED_NAMES and a global name somebody else bought, so a handle can't pass for them. Kept like the first one: no renewal, no renaming, movable to another account.
      A repeated claim of a handle the account already holds answers the same and charges nothing. Offer a dry run that says whether the name is free and what it costs. Audit it. Tests: two accounts racing for one name, the limit with moved handles counted, an account whose own handle moved away, no funds.
      Joining two accounts is refused while the old one holds more than one handle (account-join.ts). Further handles make that common, so let a join take them all, or say in the refusal how to move them. Update ACCOUNT_MOVE_PLAN.md M7, the OpenAPI spec, docs and the SDK.
      Curt handed off the workspace API work and confirmed the pricing, additional-handle limit, and approval policy.
      REST and SDK support quote and claim at the record-change price. A durable billing reference makes retries idempotent. Worker tests passed for the five-handle limit, concurrent claims, reserved and purchased names, and insufficient funds. A newly held handle can immediately back a workspace.
    - [x] Make a workspace on any handle the account holds from the CLI and the chat app too, and document it ^workspace-any-handle needs:ts,docs,tests who:claude,codex done:2026-12-27
      Useful now for handles that moved here. The API does it, but spec/openapi.yaml says the workspace must be your account handle, the refusal says the same, subetha chat create takes no handle, and the chat app's form offers only the account's own. An account whose own handle moved away is refused even for another handle it holds. Test one account with two workspaces: separate members, channels, invites, search, export and deletion, one payer.
      Curt handed off the workspace API work, including the held-handle prerequisite, in this session.
      Account admins can create on held handles in REST, the CLI and chat, including when their primary handle has moved away. Typecheck and the Worker and CLI suites passed. Worker coverage checks tenancy, invite isolation, billing ownership, and deletion.
    - [x] Claim a handle in the CLI and the console ^handle-claim-ui needs:ts,docs,tests who:claude after:handle-claim done:2026-12-30
      The console's account page lists the handles held; claiming one shows its price first and says it can't be renamed.
      Added subetha handles list|quote|claim [--dry-run] [--yes] (sdk/js/src/handles-cli.ts) and the console Account tab Handles card (lists held handles, quotes price and warns handles cannot be renamed before claiming). Updated docs/chat.md, docs/sdks.md, and apps/site/docs-index/. Verified: sdk/js cli-handles.test.ts (5/5), Playwright account-move.spec.ts (all passing), pnpm typecheck, pnpm test (all 13 workspaces), pnpm check:architecture.
    - [x] Let a devicebasedauth.org device or connected client set up a workspace, with the owner's approval ^workspace-device-setup needs:ts,docs,tests who:claude,codex after:handle-claim,workspace-any-handle done:2026-12-27
      A new action (say subetha:workspaces:setup) whose resource names the handle, for claiming it and for making the workspace, its channels and its invites, gated as ^handle-terms decides: require, never fail open, bound to body_sha256, as reports:setup does. One approval should cover a claim and its workspace. DBA's copy of the catalog must match.
      The account owns the workspace and its person is the owner there; the client stays a member of its own and joins with chat_join. Tests: refused without the approval, outside the grant and for another account; a retry after an approval or a lost answer makes nothing twice.
      Curt handed off workspace API work and approved combined workspace creation and invite gates, with scoped channel creation.
      REST supports one body-bound online approval for claim and workspace creation together, one for each unfunded invite, and scoped offline channel creation. Worker tests pass for pending approvals, out-of-scope requests, replay, and billing. Live use requires the matching DBA catalog.
    - [x] MCP tools to claim a handle and make a workspace, a channel and an invite ^mcp-workspace-setup needs:ts,docs,tests who:claude,codex after:workspace-device-setup done:2026-12-28
      Reuse the REST checks, and offer them only to a grant or token that may use them. Show the name and price before a claim, and confirm where the client can ask. chat_list_channels should then list the new workspace as joinable, and the result say how to join. Update spec/tools.json, output schemas, docs/agents.md, docs/multi-agent-workspaces.md and DBA's copy of the tool catalog.
      Curt approved the connected-client workspace API work, including MCP over the same REST checks.
      chat_workspace_quote, chat_create_workspace, chat_create_invite and chat_create_channel, over the REST checks. A client that can ask shows the handle and price before a claim; the result says how to join. Started by Codex 2026-12-27, finished by Claude 2026-12-28. 875 API tests pass
    - [ ] Make a second workspace from a connected AI client in production ^more-workspaces-live who:claude after:mcp-workspace-setup
      From one account: claim the handle, approve it once, make the workspace and an invite, and check that the first workspace is unchanged.
      Grant the client subetha:workspaces:setup and subetha:workspaces:channels:write for the new @handle; steps are in docs/agents.md, Creating a workspace with a connected client
      Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first.
      Prepared 2027-01-01: the steps are in infra/guided-session.md
  - [ ] SubEtha Chat on its own subdomain, chat.subetha.us, with its own deploy ^chat-origin
    Plan: [CHAT_ORIGIN_PLAN.md](CHAT_ORIGIN_PLAN.md). The owner chose the subdomain in session on 2027-01-01; the code stays in this repository.
    - [x] Approve a limited chat sign-in on chat.subetha.us as a deviation from PRINCIPLES.md §8.3.3 ^chat-origin-approve needs:decide who:curt done:2027-01-01
      CHAT_ORIGIN_PLAN.md §3.2 (O6). Once approved, add it to Deviations in AGENTS.md. The alternative is signing in through the devicebasedauth.org frame, which needs new chat permissions in both repositories.
      Owner 2027-01-01 (in session): "Approve limited sign-in. Record the deviation in AGENTS.md, then start phase 1". Recorded under Deviations in AGENTS.md. --force: the task was the owner's, who answered it here.
    - [x] Run the chat app against a relay on another origin, in browser tests (phase 1) ^chat-origin-base needs:ts,tests who:claude done:2027-01-01
      Chat runs on its own port (another origin) in the browser tests, signing in with a pasted token: e2e/serve.mjs, apps/chat/src/relay.ts, built with VITE_RELAY_URL. Full e2e run: 130 passed, 1 skipped (the Python bot, which CI runs), and 1 failed that also fails about 1 in 12 without this change (^chat-composer-lost-typing).
    - [x] Sign in to an app by a one-time handoff from the console, with a limited session, and use it for chat (phase 2) ^chat-origin-signin needs:ts,tests who:claude after:chat-origin-approve,chat-origin-base done:2027-01-01
      Chat signs in through the console with its own limited session, at subetha.us/chat/ and on its own origin. workers/api/test/app-sessions.test.ts: one-time code, 52 admin calls refused, what ends a session; e2e/tests/app-signin.spec.ts: DBA, Clerk and pasted tokens on both origins. Organization accounts are refused for now (CHAT_ORIGIN_PLAN.md 3.2).
    - [x] Deploy chat as its own static Worker, staging then production, beside the old address (phase 3) ^chat-origin-deploy needs:ts,tests after:chat-origin-signin done:2027-01-01
      Built and pushed in 8c1e091. The staging token may not deploy subetha-chat-staging, so neither site exists yet. Left: ^chat-origin-first-deploy, rerun Deploy, then look at both sites.
      Waits for the owner: ^chat-origin-first-deploy.
      Live at chat-staging.subetha.us and chat.subetha.us, static files only, deployed after the relay by deploy-chat.yml (8c1e091). Deploy run 53193346638 passed with its smoke test in both environments; sdk/js/test/chat-site.test.ts, 138 browser tests under the page policy.
    - [x] Move each browser over, then point chat links, invites and redirects at chat.subetha.us (phase 4) ^chat-origin-switch needs:ts,docs,tests after:chat-origin-deploy who:claude done:2027-01-01
      Ask the owner first: they move each browser over before the switch, or encrypted history can be lost (CHAT_ORIGIN_PLAN.md §6).
      Built: CHAT_MOVED=1 moves links, /chat/ and invite pages to CHAT_ORIGIN (workers/api/src/chat/site.ts). On at staging, off in production until the owner has done CHAT_ORIGIN_PLAN.md §6 in each browser. Left: set it in production, update docs/chat.md, and later make the redirect permanent and drop the relay-built app.
      Waits for the owner to move each browser (CHAT_ORIGIN_PLAN.md §6). Then: CHAT_MOVED=1 in production.
      Owner 2027-01-01 (in session): "Yes, switch production". CHAT_MOVED=1 in production (c932742): subetha.us/chat/ leads to chat.subetha.us with path and query, checked live; Deploy run 53254155990 and CI passed. Tests: workers/api/test/chat-moved.test.ts.
    - [x] Have Clerk tell the relay when a session ends (Clerk dashboard, webhook events) ^clerk-session-events needs:ops who:curt done:2027-01-01
      Subscribe the existing webhook (/v1/hooks/clerk) to session.ended, session.removed and session.revoked. Without it a Google or GitHub session that ends at Clerk itself leaves the chat session open until it expires (30 days at most); signing out in the console or chat already ends both.
      Subscribed in Clerk production at the owner’s request, 2027-01-01: session.ended, session.removed and session.revoked, beside the three account events. Left: one delivery that succeeds. Clerk shows none so far, so it is unproven that CLERK_WEBHOOK_SECRET matches (the relay has one: an unsigned request gets 401). Clerk → the webhook → Testing can send an example.
      Proven 2027-01-01, at the owner’s request ("Send the test"): an example session.ended sent from Clerk’s Testing tab got 200 {"received":true} from subetha.us, so CLERK_WEBHOOK_SECRET matches.
    - [x] Create the two chat Workers once, and let the deploy tokens of staging and production deploy them ^chat-origin-first-deploy needs:ops who:curt done:2027-01-01
      Commands in infra/README.md, “A Worker's first deployment”. Until then the Deploy run fails at chat-staging; the relay still deploys.
      Done 2027-01-01 with the owner’s go-ahead: both Workers and their domains exist and pass the smoke test. Left, in Cloudflare: give the token of staging the role Editor on subetha-chat-staging, and that of production on subetha-chat-production, then run Deploy again.
      All done 2027-01-01, at the owner’s request in session: both tokens have Editor on their chat Worker, and Deploy run 53193346638 passed. Ready for the owner to tick.
      Ticked at the owner’s request in session, 2027-01-01: "tick ^chat-origin-first-deploy for me".
    - [ ] Make the redirect from subetha.us/chat/ permanent, and stop building the app into the relay ^chat-origin-permanent needs:ts,tests who:claude after:chat-origin-switch
      One release after the switch of 2027-01-01, and only when the owner says there is no going back (CHAT_ORIGIN_PLAN.md §6): browsers remember a permanent redirect. Self-hosted relays still serve the app themselves.
  - [x] Keep the relay's core from depending on chat ^core-boundary done:2027-01-01
    Plan: [CORE_BOUNDARY_PLAN.md](CORE_BOUNDARY_PLAN.md). Owner 2027-01-01 (in session): "The main goal is to ensure SubEtha remains a general purpose messaging platform that isn't too closely tied or tailored to supporting Slack like features." Then, offered it as the next step: "Plan the boundary. Design how the relay's core stops depending on chat; no code yet".
    - [x] Approve the plan, and how far to take it (phases 1-2, or all seven) ^chat-core-boundary needs:decide who:curt done:2027-01-01
      Owner 2027-01-01 (in session): "All seven phases. Do the whole plan in order, pushing each phase once its tests pass". --force: the task was the owner's, who answered it here.
    - [x] Check that core code doesn't gain uses of chat, and move shared helpers out of it (phase 1) ^boundary-check needs:ts,tests who:claude after:chat-core-boundary done:2027-01-01
      scripts/check-core-boundary.mjs runs in pnpm check:architecture: 38 core files use chat in 185 places, and the list may only shrink. escapeHtml, file serving and deletion, and token buckets moved to neutral files. All unit tests pass.
    - [x] Make chat and problem reports profiles of the topic object (phase 2) ^boundary-topic needs:ts,tests who:claude after:boundary-check done:2027-01-01
      Chat and problem reports are profiles (workers/api/src/profiles.ts); nothing under durable/topic names chat, and uses of chat in the core went from 185 to 103. A topic whose profile is missing refuses everyone. 888 relay tests pass, 10 of them new (test/topic-profiles.test.ts). Browser tests: the only repeatable failure is the known ^chat-composer-lost-typing.
    - [x] Create a profile's tables only in the topics it applies to (phase 3) ^boundary-tables needs:ts,tests who:claude after:boundary-topic done:2027-01-01
      A topic gets a profile's tables when its policy gets the profile's field; ordinary topics have none of chat's. Reports keep theirs after the setting goes. Tested in test/topic-profiles.test.ts; 889 relay tests pass.
    - [x] Ask profiles about names and callers, and only for their own topics (phase 4) ^boundary-identity needs:ts,tests who:claude after:boundary-topic done:2027-01-01
      Removes a chat lookup from every signed device request. Don't run beside ^chat-origin-signin: both change auth.ts.
      Profiles answer for names, callers and keys through workers/api/src/relay-profile.ts, and bring their routes. The D1 lookup of chat memberships on each device request is gone except on chat's own names (tested in test/topic-profiles.test.ts). Uses of chat in the core: 103 to 76.
    - [x] Chat brings its own routes and MCP tools (phase 5) ^boundary-surface needs:ts,tests who:claude after:boundary-check done:2027-01-01
      Chat brings its routes (chat/profile.ts) and its MCP tools, prompts, resources and waits (chat/mcp/). Tool lists, prompts, completions, resources and the server card compared before and after: identical. spec/tools.json is unchanged.
    - [x] Chat takes its own part in moving, joining, closing and exporting accounts (phase 6) ^boundary-accounts needs:ts,tests who:claude after:boundary-identity done:2027-01-01
      Moving, joining, closing, unlinking, exporting and the nightly job ask each profile (src/account-profile.ts); chat answers in src/chat/account.ts. The check finds no chat outside chat but for the two bindings in types.ts.
    - [x] Run the tests that aren't about chat on a relay without it (phase 7) ^boundary-proof needs:ts,tests,docs who:claude after:boundary-tables,boundary-surface,boundary-accounts done:2027-01-01
      pnpm --filter @subetha/api test:core (in CI) runs 708 tests on a relay without the chat profiles and topic class: all pass. It has no chat routes, tools or tables, and a stored room refuses everyone, also in the export of its owner. The check lists only the two bindings in types.ts.
    All seven phases done; kept by pnpm check:architecture and test:core in CI.
  - [ ] Text typed in chat just after sending a message joins the sent text and isn't sent ^chat-composer-lost-typing needs:ts,tests who:claude
    composer.tsx keeps the sent text until the relay answers, ignores Enter meanwhile, and then clears only if nothing was typed. Clear it on sending and put it back if sending fails. Found by reading; it fits e2e/tests/chat-e2ee.spec.ts:8 failing 2 of 24 runs at "Commands are off in encrypted rooms". Affects encrypted rooms most, which take longer to send.
  - [ ] Turning on signed posts in chat fails: it calls POST /v1/devices, which answers 410 ^chat-sign-posts-410 needs:ts,tests who:claude
    enrollBrowserSigningDevice in apps/chat/src/auth.ts. The relay retired that route; devices attach a key with POST /v1/devices/dba. Found 2027-01-01 by reading the code, not reproduced in a browser.
  - [x] A workspace owner's account export includes its members' inboxes ^export-member-inbox needs:decide who:curt done:2027-01-01
    GET /v1/export gives the paying owner the retained messages of every topic it owns, member inboxes too (@ws/m-NAME_inbox): what each member was notified of. Reading an inbox directly answers the owner 403. Older than the profiles work; found by a test on 2027-01-01. Proposed: exportMessages (durable/topic/subscribe.ts) asks canRead first, which leaves rooms in and inboxes out.
    Owner 2027-01-01 (in session): "Leave them out". exportMessages asks canRead, so the export has only what the owner can read: rooms and the own inbox stay. Tested in test/export.test.ts.
  - [x] Publish a demo of the chat app with sample data and scripted agents on GitHub Pages ^chat-demo needs:ts,tests,docs who:claude done:2027-01-01
    Live at https://curtcox.github.io/subetha/chat-demo/ from 2efdf95 (Pages run 53198474185). Driven there in Chromium: release approval, draft, invite join, search, encrypted channel and the guided tour, with no outside requests. 20 tests in apps/chat-demo.
  - [x] A mention of yourself in chat breaks onto its own line: the sidebar row rule .me also matches .mention.me ^chat-mention-me-style needs:ts,tests who:claude done:2027-01-02
    The sidebar row is now .signed-in, so nothing but .mention.me styles a mention of yourself. e2e/tests/chat.spec.ts checks it stays inline; the demo no longer overrides it.
  - [x] The new-channel form skips its check of the name: its pattern has an unescaped "-", which browsers refuse, so they ignore it ^chat-channel-pattern needs:ts,tests who:claude done:2027-01-02
    The form checks the name with CHANNEL_NAME_RE, the rule the relay uses, and says what is wrong. Tests: apps/chat/test/app.test.ts and e2e/tests/chat-channel-members.spec.ts.
- [/] Chat bridges (stdio, Node, a Worker in the user's account) ^chat-bridges
  Phases 1–3 built and tested locally. Plan: [CHAT_BRIDGE_HOSTING_PLAN.md](CHAT_BRIDGE_HOSTING_PLAN.md).
  - [ ] Live acceptance with ChatGPT and Claude.ai, a fresh Cloudflare account and each local MCP client (§5) ^bridge-live who:claude
    Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first.
    Prepared 2027-01-01: the steps are in infra/guided-session.md
  - [ ] Phases 4–8 of the hosting plan ^bridge-phases
    - [x] Reproducible bridge Worker bundle builder and hash verifier (Phase 4 in-repo prep) ^bridge-phase4-bundle who:claude done:2026-12-14
      Added reproducible single-file ESM bridge Worker builder and SHA-256/SRI content-hash verifier (scripts/bridge-bundle.mjs, workers/chat-bridge build/verify scripts). Verified: bridge-bundle.test.ts confirms byte-for-byte reproducibility, zero node: imports, and tamper rejection; tsc passes.
    - [ ] Publish bridge bundle to hashbin (R6) and Deploy-to-Cloudflare button (Phase 4 ops) ^bridge-phase4-publish who:claude after:bridge-live
      Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first.
    - [x] Decide what to plan after verifying the chat bridge ^bridge-phases-5-8 who:curt needs:decide done:2026-12-31
      Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
      Owner 2026-12-31 (asked in session): “Plan one scheduled reminder in a plain test room after the bridge is verified. Leave encrypted-room scheduling, extra hosting adapters, and widgets for separate decisions.”
    - [ ] Plan one cronly reminder in a plain SubEtha test room ^bridge-reminder-plan who:claude needs:docs after:bridge-phases-5-8,bridge-phase4-publish
      After live bridge acceptance and bundle verification, prepare the room, reminder schedule, job permissions and expected result for one test. Bring the plan to Curt for approval before scheduling or posting.
  - [ ] hashbin provenance; cronly ^bridge-siblings
    - [x] Hashbin provenance fetch-and-verify deploy helper in scripts/bridge-bundle.mjs and tests ^bridge-provenance-fetch who:claude done:2026-12-14
      Added resolveBundleUrl, fetchAndVerifyBundle, and CLI fetch subcommand to scripts/bridge-bundle.mjs (HTTPS enforcement, max-size guard, SHA-256/SRI verification before writing to disk) and updated CHAT_BRIDGE_HOSTING_PLAN.md §6.4. Verified: sdk/js/test/bridge-bundle.test.ts (2/2) and tsc.
    - [ ] Publish test bridge bundle to hashbin (R6) and test cronly scheduled HTTP action (R7/R1) ^bridge-siblings-ops who:claude after:bridge-provenance-fetch
      Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first.
      Prepared 2027-01-01: the steps are in infra/guided-session.md
- [/] Twilio SMS/voice ^twilio
  Code done.
  - [ ] A2P 10DLC approval ^a2p needs:ops,legal who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
  - [ ] Staging escalation test ^escalation-staging after:a2p
- [/] P2PMFA guarded-line voice bridge ^guarded-voice
  Code and adversarial tests done, feature-gated off by default ([docs/guarded-voice.md](docs/guarded-voice.md)).
  - [ ] Legal review of the [draft consent policy](docs/legal/guarded-voice-consent.md) ^voice-consent-legal needs:legal who:curt start:2027-07-01
    Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
  - [ ] Live consented staged-scam check ^staged-scam-check needs:ops who:curt start:2027-07-01
    Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
- [/] Reticulum gateway ^reticulum
  - [ ] Deploy the hosted Reticulum gateway ^reticulum-deploy needs:ops who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
  - [ ] Sideband round trip through the Reticulum gateway ^reticulum-sideband needs:ops who:curt start:2027-07-01
    Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
- [/] Discord, Telegram, Matrix, MQTT, Meshtastic/LoRa ^gateways
  Done: relay senders, Telegram inbound hook, MQTT and Meshtastic gateways.
  - [ ] Hosted gateway deployments and operator credentials in production ^gateways-deploy needs:ops,secrets who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off.
- [/] Rust core + Swift, Kotlin, Flutter, React Native SDKs and samples ^native-sdks
  Done; CI builds them.
  - [ ] Run the native samples' scripted flow on physical devices ^native-device-flow needs:ops who:curt start:2027-07-01
    Owner 2026-12-31 (asked in session): no native store apps in the first half of 2027; put this off until 2027-07-01. Building the ports can go on.
- [/] Edge transports (BLE, audio, QR, LAN) ^edge
  Done: protocol, shims, sample apps.
  - [ ] Edge transport demos on physical phones ^edge-phone-demos needs:ops who:curt start:2027-07-01
    Owner 2026-12-31 (asked in session): no native store apps in the first half of 2027; put this off until 2027-07-01. Building the ports can go on.
  - [ ] Apple multicast entitlement for LAN ^lan-multicast needs:ops who:curt #external start:2027-07-01
    Owner 2026-12-31 (asked in session): no native store apps in the first half of 2027; put this off until 2027-07-01. Building the ports can go on.
- [/] Docs and tools ^docs-tools
  - [ ] `SAMPLES_TOKEN` for nightly samples against staging ^samples-token who:claude after:staging-money
    Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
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
    - [ ] Run load tests against staging and record baseline numbers ^load-tests-staging who:claude after:staging-money
      Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
  - [ ] Abuse tuning ^abuse-tuning
    - [ ] Tune RL_AUTH/RL_ANON and CHAT_* abuse limits from staging/live telemetry ^abuse-tuning-ops who:claude
      Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present. Limits: the owner starts the session, signs in, approves, accepts any terms and makes any key personally; agents never type passwords or add money; it shares the $25 total agreed for live checks. Where an agent can't click (Firefox, Safari), read the steps out and record the results. Propose limits from the telemetry; the owner approves any that get looser.
      Prepared 2027-01-01: the steps are in infra/guided-session.md
  - [x] Legal review before launch ^launch-legal needs:docs who:claude done:2026-12-31
    Owner 2026-12-31 (asked in session): use the terms approved for devicebasedauth.org on 2026-12-30 (its frontend/terms.html and privacy.html) for the entity, address, contact, age, venue, liability cap and refunds; where a draft leaves a choice open, say what the code does today; no lawyer. Do not publish: the owner reads each page first (^legal-approve). docs/legal/guarded-voice-consent.md is not included: ^voice-consent-legal.
    Terms, privacy and acceptable use are live since 2026-12-31. The guarded voice consent page stays a draft (^voice-consent-legal).
  - [x] Restore drill in staging ^staging-restore-drill who:claude done:2027-01-01
    - [x] Self-verifying SQLite restore drill (--verify) in scripts/restore-d1.mjs, unit tests, and staging drill runbook ^restore-drill-prep who:claude done:2026-12-14
      Added --verify (in-memory SQLite replay checking PRAGMA integrity_check, foreign_key_check, per-table row counts, and ledger_journal account count) and --json output to scripts/restore-d1.mjs, documented the quarterly staging drill in infra/README.md, and added unit + CLI tests in sdk/js/test/restore-d1.test.ts. Verified: restore-d1.test.ts (2/2), apps/site (35/35), tsc.
    Left: run the drill in staging, as infra/README.md says
    Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
    Ran on 2027-01-01 from the new workflow Restore drill (https://github.com/curtcox/subetha/actions/runs/53100679203): staging's backup of that day restored into a new D1 database, 46 tables and 48 rows, every count as in the manifest, in 63 s; the database was deleted
  - [x] Migrate D1 apart from deploying, behind an approval, so the token that deploys can't change a database ^split-migrations needs:ops,tests,docs who:claude done:2027-01-01
    deploy.yml compares the migrations with the commit last deployed to production (scripts/migrations-due.mjs); the job migrate runs in the environment database. Off until the variable MIGRATIONS_NEED_APPROVAL is true (infra/README.md, Approving migrations). The Cloudflare token reaches only the steps that call Cloudflare.
  - [ ] Store narrow Cloudflare tokens in database, restore-drill, staging and production, and turn on MIGRATIONS_NEED_APPROVAL ^approve-migrations needs:secrets,ops who:curt after:split-migrations
  - [x] Make the chat-scale latency test stable on CI runners: it failed on 2e10b05 (publish p50 564 ms vs 150 ms target, first attempt 41 ms) with no Worker change and passed on re-run ^chat-scale-flake needs:ts,tests who:claude done:2026-12-21
    Last 150 CI runs: ~1 in 6 first steady attempts stall (p95 1-3 s) and some runners stay slow ~40 s, which the 3 back-to-back attempts all landed in. Now an unmeasured 2 s warm-up, then up to 5 attempts, each retry after settle plus 10/20/30/40 s. Pinned to one core with 75 s of CPU hogs: the old test failed all 3 (p50 1825 ms), the new one passed on attempt 3; clean run passes first time
  - [x] Make the chat-limits bot-burst test independent of the clock: on f94c0ca's CI run posting the 10-message burst took over 2 s (30 a minute refills one), so the extra post got 200, not 429; it passed on re-run ^chat-limits-flake needs:ts,tests who:claude done:2026-12-21
    The burst runs with Date frozen (vi.useFakeTimers toFake Date; the DO shares the test isolate), so the bucket can't refill; with a 2.5 s pause added mid-burst it failed as on CI (200, not 429) without the freeze and passed with it
  - [x] Read the finished legal pages and approve publishing them ^legal-approve needs:legal who:curt after:launch-legal done:2026-12-31
    Owner 2026-12-31 (asked in session): "Approved, publish", after a reading copy of all eight pages.
  - [x] Show the SMS consent text when someone verifies a phone number ^sms-consent-shown who:claude needs:js,tests done:2027-01-01
    The acceptable use policy has the consent wording for US numbers, but no page or tool shows it when a number is verified. Hosted SMS is off today.
    An SMS or voice endpoint carries consent (the acceptable use policy's words) until its code is entered: POST and GET /v1/endpoints, MCP create_endpoint, the CLI, and the console under the code box. transports.test.ts compares it with docs/legal/aup.md; e2e telephony.spec.ts. Hosted SMS stays off
  - [x] Say what to do when a saved console token has expired ^console-expired-token who:claude needs:js,tests done:2026-12-31
    With an expired saved token and no Google or GitHub session, the console says "Your session was not accepted. Sign out and sign in again", but its Sign out button is hidden, so there is nothing to press. Point to "More ways to sign in" instead (apps/site/public/console/console.js). Seen by the owner 2026-12-31.
    Done 2026-12-31: it says the saved sign-in has ended and opens "More ways to sign in"; e2e/tests/clerk-signin.spec.ts covers it.
  - [x] Keep waiting for an approval when the connection drops ^cli-gate-wait-retry who:claude needs:js,tests done:2026-12-31
    withGateWait (sdk/js/src/alert-cli.ts) polls every 2 s and gives up on the first "fetch failed", while the approval request itself stays open for its 10 minutes. Seen 2026-12-31.
    Done 2026-12-31: a dropped connection no longer ends the wait; ten in a row do.
- [ ] Live acceptance in production: Google/GitHub sign-in, Clerk ↔ DBA linking, a real Stripe top-up ^live-acceptance who:claude
  Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present, using the owner's signed-in Chrome. Limits: the owner starts the session, signs in and approves; agents never type passwords or add money; it shares the $25 total agreed for live checks. Prepare everything first. Money is in tally now: check that an allowance arrives instead of a Stripe top-up.
  Prepared 2027-01-01: the steps are in infra/guided-session.md
- [ ] Give staging test money: register subetha with tally's preview and set TALLY_KEY and SAMPLES_TOKEN (infra/README.md, Staging money) ^staging-money who:claude
  Staging already points at tally-preview.devicebasedauth.org; without TALLY_KEY it fails closed. Unblocks ^escalation-e2e-staging, nightly samples and load tests.
  Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
  Prepared 2027-01-01: the steps are in infra/guided-session.md
- [x] Stop telling people to run npx subetha: that npm name is somebody else's package ^npx-name needs:docs,tests who:claude done:2026-12-23
  Checked 2026-12-23: npm's subetha is an unrelated package (0.0.2-alpha, last changed 2022), and @subetha/sdk isn't published, so npx subetha outside a project with our SDK downloads and may run a stranger's code. It is in docs/samples (chat, cli), samples/cli and the docs site. Install from a GitHub release by its checksum, or a checkout, as chat-bridge.md does; add a check that refuses npx subetha. Publishing @subetha/sdk to npm is the owner's decision.
  Docs, samples and the site use an installed subetha command; docs/sdks.md has Install the CLI (checkout, or a release by its checksum, both tried) and warns about the npm name. check-architecture.mjs runs scripts/check-npm-names.mjs, which refuses fetching subetha or @subetha/* from npm.
- [x] devicebasedauth.org names the session in sign-in tokens and reports revoked sign-ins (its ^session-events) ^dba-session-events who:dba #external done:2027-01-01
  Finished in device-based-auth as ^session-events on 2026-12-30 (tasklines audit --fix)

## Open questions

From PLAN.md §15, keeping their numbers.

- [x] Entity and accounts: a business entity for A2P 10DLC; Apple Developer, Google Cloud and Twilio accounts ^q5 needs:decide,ops who:curt after:llc-formed done:2026-12-31
  PUSH_PLAN.md step 2 covers creating the Apple and Firebase ones.
  Owner 2026-12-16 (asked in session): form the LLC first, then open the accounts in its name
  Left: open the accounts in the LLC's name
  Owner 2026-12-31 (asked in session): phone calls, text messages, radio gateways and meeting plug-ins wait until 2027-07-01. They stay built and switched off. The LLC exists (CONCURRENT VIRTUAL ENTERPRISES LLC). Opening accounts in its name is tracked by ^push-accounts and ^a2p.
- [ ] hashbin.org forms the LLC (its ^L21) ^llc-formed who:hashbin #external

## Ecosystem principles

One task per declared deviation's plan (AGENTS.md, "Deviations"). When a task is done, remove
its deviation from AGENTS.md in the same commit.

- [ ] Loss budget, Cloudflare caps and billing alerts, reserve model, books and review log ^loss-budget who:claude
  §4.3.1, §4.3.3, §4.3.4, §4.3.5. Circuit breakers cover telephony only.
  - [x] Reserve/loss-budget model, books/review-log CLI & templates, Cloudflare alerts runbook, and relay-wide circuit breaker with tests ^loss-budget-prep who:claude done:2026-12-14
    Added reserve/loss-budget model (pricing/reserve.yaml, pricing/src/books.ts, books-cli.ts), draft docs/books.md, docs/review-log.md, infra/cloudflare-alerts.md, and relay-wide circuit breaker (circuit:relay, GET/PUT /v1/operator/circuits, checkRelayDailyCap, /v1/status relay_circuit, publish & delivery consumer enforcement). Fixed stale rent phrasing in docs/pricing.md. Verified: pricing tests (27/27), workers/api relay-circuit (3/3), operator-metering (2/2), telemetry-circuits (5/5), relay (22/22), apps/site (35/35), tsc.
  Owner 2026-12-16 (asked in session): $300 a year, and DBA's reserve model in place of the $327.94 draft. The draft's $50 a month allows $600 a year, so it must drop to $25
  - [x] Apply the owner's 2026-12-16 loss budget ($300 a year, $25 a month) and DBA's reserve model to reserve.yaml, the books tool and docs ^loss-budget-apply needs:ts,docs,tests who:claude done:2026-12-19
    reserve.yaml at $25 a month and $300 a year; DBA's reserve model (12 months fixed + prepaid work + $300 incidents = $455.88 before revenue) in books.ts, the books CLI (--trailing-revenue) and docs/books.md; alert thresholds $12.50 and $20. pricing 33/33, pnpm typecheck and pnpm test pass.
  Left for the owner: infra/cloudflare-alerts.md §4 (Cloudflare notifications, RELAY_DAILY_COST_CAP_MICROS, a circuit trip and clear in staging) and the first month of books and review.
  Owner 2026-12-31 (asked in session): send urgent service alerts to one private SubEtha topic that notifies the owner's phone. Agents may set it up, with the owner approving the topic and token at devicebasedauth.org and confirming one test alert on the owner's phone. infra/cloudflare-alerts.md section 4: the account-wide alert covers its first open item; left are the circuit trip and clear in staging, and the first month of books.
  Prepared 2027-01-01: the steps are in infra/guided-session.md
- [ ] Reconcile meters against the Cloudflare and Twilio invoices; feed gaps into costs.yaml ^invoice-reconcile
  §4.1.7.
  - [x] Operator metering export (GET /v1/operator/metering) and invoice reconciliation CLI (pricing/src/reconcile.ts) ^invoice-reconcile-tool who:claude done:2026-12-13
    Added GET /v1/operator/metering (X-Operator-Token) aggregating ledger_journal net revenue/events per SKU, pricing/src/reconcile.ts + reconcile-cli.ts for Cloudflare/Twilio CSV & JSON invoices with suggested costs.yaml updates, and docs/pricing.md runbook; verified with pricing tests (23/23) and operator-metering tests (2/2).
  - [ ] Run monthly reconciliation against live Cloudflare and Twilio invoices and feed gaps into costs.yaml ^invoice-reconcile-live who:claude after:invoice-reconcile-tool start:2027-01-25
    Owner 2026-12-31 (asked in session): agents do the monthly bookkeeping from one bill the owner downloads (tally ^monthly-bills, from 2027-01-25). Ask the owner before any price changes. Never commit the bill itself.
- [x] Set the DBA_DOMAIN_PROOF_KEY deploy secret (random base64url, 32-128 chars, one per environment) ^domain-proof-secret who:curt needs:secrets,ops after:dba-domain-proof done:2026-12-31
  Owner 2026-12-31 (asked in session): tick it. DBA_DOMAIN_PROOF_KEY has been in the production GitHub secrets since 2026-12-18.

## Architecture

From the review of 2026-12-20: facts kept in more than one place, and the checks that would have caught them.

- [x] Keep pricing invariant and Worker SKU checks within the test timeout under workspace load ^pricing-test-timeouts who:claude needs:ts,tests done:2026-12-21
  During the Tasklines update, the 200-case pricing property test and the Worker SKU scan each exceeded Vitest's 5 s limit in separate full-workspace runs. Both passed when workspace concurrency was reduced. Preserve the property cases, margin assertions and full source scan while removing avoidable work.
  Preserved all 200 pricing cases and every SKU-tier margin check while building diagnostics only on failure. Reused each parsed Worker source file for the SKU and constant scans and added a fixture for invalid SKU detection. All 36 pricing tests passed at normal workspace concurrency. Typecheck and the full workspace suite passed with bounded concurrency.
- [x] Clear the tech debt found on 2026-12-25: wrong registry names, copied gateway, test and script code, untyped scripts ^debt-1225 who:claude done:2026-12-30
  - [x] Stop pointing people at other people's packages on PyPI, crates.io and pub.dev ^pypi-name who:claude needs:docs,tests done:2026-12-25
    PyPI's subetha (0.2.0) and crates.io's subetha-core are strangers' packages; @subetha/* on npm and pub.dev's subetha don't exist. docs/samples/python/publish.py says pip install subetha, two gateways' errors name unregistered packages, and the site's build page links all five. Extend check-npm-names.mjs to pip, uv, pipx, cargo and pub, and to registry links.
    publish.py, the gateways' errors and the build page name no registry package of ours; docs/sdks.md warns about pip. scripts/check-package-names.mjs (was check-npm-names.mjs) refuses npm, pip, uv, cargo and pub fetches of our names and links to them: 8 probes refused, 3 path installs allowed. The gateway wheels' own dependency is ^pypi-dist-name.
  - [x] Choose the name our Python SDK is distributed under ^pypi-dist-name who:curt needs:decide after:pypi-name done:2026-12-29
    The gateway wheels in our GitHub releases depend on subetha>=0.1, so pip installing one fetches the stranger's subetha from PyPI. subetha-sdk is free on PyPI (2026-12-25). Decide: rename (import stays subetha) and register it, or keep the name and have the wheels name our release's URL.
    Curt: “Choose subetha-sdk for PyPI if available and keep import subetha.”
  - [x] Give the Python gateways one copy of their relay client, health server, stores and config parsing, and scan Python for clones ^py-gateway-shared who:claude needs:python,tests done:2026-12-25
    relay_http.py, health.py (with verify_signature), store.py, RelayPort and parts of config.py and cli.py are copied between gateways/mqtt, meshtastic and reticulum: 20 clones of 70 tokens. check:clones covers no Python.
    subetha.gateway in sdk/python holds the relay port and client, /health and /deliver server, stores, echo suppression, config and command, with FakeRelay for tests; the three gateways keep only their network's side (state files unchanged). check:clones now scans the whole repository in nine languages, less tests and scripts (^clones-tests): 0 clones, 20 before in Python. 202 Python tests, and the browser test that runs the MQTT gateway against a broker.
  - [x] Declare the chat API's response types once, in the SDK ^chat-wire-types who:claude needs:ts,tests done:2026-12-25
    The Worker's ChatMessageView, SearchResultView, SearchPageView, SearchSkipReason, MechanismView, PolicyView and OptIn repeat ChatMessage, ChatSearchResult, ChatSearchPage, ChatSearchSkipReason, ChatMechanismView and ChatPolicy in sdk/js/src/chat/client.ts.
    the Worker imports every chat response type from @subetha/sdk/chat (28 declarations gone, with the role, member-kind and level lists); fields the relay always sends are required in the SDK. typecheck, 864 Worker tests, app tests
  - [x] Share the enrollment columns and public view of the four delegated devicebasedauth.org credential tables ^cred-view-once who:claude needs:ts,tests done:2026-12-25
    endpoint_credentials, command_credentials, guarded_voice_credentials and topic_transforms each write out the same approval_url, credential and last_error view and row type. Also constantEq in sdk/js/src/chat/bridge-state.ts repeats timingSafeEqual.
    workers/api/src/delegated-credentials.ts holds the shared columns, view, enrolment, renewal and revocation of all four; one timingSafeEqual, in the SDK. 865 Worker tests, clone and architecture gates
  - [x] Share the helpers copied between tests, scripts and e2e specs, and scan them for clones ^clones-tests who:claude needs:ts,js,tests done:2026-12-25
    19 clones of 80 tokens in workers/api/test, test-scale, e2e, docs/samples and scripts, none of them scanned: parseArgs in four scripts, chatAs in seven specs, call in twenty Worker tests.
    Tests share test/helpers.ts, test/chat.ts, test/dba.ts and test-scale/scale.ts, scripts share scripts/lib/cli.mjs, browser specs share people.ts, docs samples share ts/_checks.ts; the clone scan covers everything with 0 clones
  - [x] Type-check scripts/ and drop the @ts-expect-error on their imports ^typed-scripts who:claude needs:js,ts,tests done:2026-12-26
    18 test imports of our own plain JS hide its types; the console is already checked by tsconfig.console.json.
    scripts/tsconfig.json checks scripts/ strictly (pnpm typecheck runs it first), and sdk/js, e2e and the editors check their own .mjs. All 21 @ts-expect-error on our JS are gone; the scripts' leftover flag parsers, isMain checks and relay client use lib/cli.mjs. backup-restore.ts holds what restore-d1 shares with the Worker. 867 Worker and 982 other tests, 0 clones
  - [x] Renew chat command handlers' devicebasedauth.org credentials, and revoke them on unlink, close and workspace deletion ^cred-commands-life who:claude needs:ts,tests done:2026-12-25
    command_credentials has no renewal (a command stops after 30 days at most), and dba-unlink.ts, account-close.ts and workspace deletion leave its credentials valid at devicebasedauth.org; the account export omits them and guarded_voice_credentials.
    chat/command-grants.ts; the daily renewal loop is one renewDue for all four kinds, and one row's failure no longer stops the rest. Tests: renew, expiry, unlink, workspace deletion, export
  - [x] Prepare subetha-sdk and correct the Python gateway wheel dependencies ^pypi-gateway-wheels who:claude needs:python,tests after:pypi-dist-name done:2026-12-30
    Check the name before preparing the release. Keep the import name subetha. Verify installation of the MQTT, Meshtastic and Reticulum gateway wheels in fresh environments. Leave publishing for the owner.
    PyPI project and simple endpoints returned 404 for subetha-sdk before preparation. SDK and all three gateways built and each gateway installed with subetha-sdk offline in a fresh Python 3.12 environment. Import subetha, gateway CLI entry points, pip check, 202 Python tests, workspace typecheck and tests passed. CI and the release workflow verify built wheels. Publishing remains the owner step.
  All nine 2026-12-25 tech-debt parts are complete.
- [x] Clear the tech debt found on 2026-12-26: copies the clone scan misses, loosely checked console and build JavaScript, old dependencies ^debt-1226 who:claude done:2026-12-30
  - [x] Check spend caps in one place in ledger.ts, and scan for clones of 5 dense lines, not 12 ^clones-dense who:claude needs:ts,tests done:2026-12-26
    Spend caps are checked in Ledger.overCap alone. The other 33 copies have one home each, docs-kit/ is ignored as vendored, and the scan runs at --min-lines 5 with an empty baseline. Worker 867, other packages' suites and the 10 chat browser tests that ran pass (chat-commands.spec needs Python packages, so it runs in CI)
  - [x] Type-check the console strictly ^console-strict who:claude needs:js,tests done:2026-12-30
    Removed strict:false and noImplicitAny:false from apps/site/tsconfig.console.json; typed all 26 console JS modules with JSDoc, a non-null client() helper, and typed transports/errors. Verified: pnpm typecheck, pnpm test (all 13 workspaces, 875 Worker and 48 site tests), pnpm check:architecture (0 clones, 0 knip).
  - [x] Type-check the site's build scripts ^site-build-typed who:claude needs:js,tests done:2026-12-30
    Added apps/site/tsconfig.build.json (strict, checkJs) wired into @subetha/site typecheck, typed build.mjs, docs-index.mjs and docs-lib.mjs with JSDoc, added typed docs-kit.mjs/docs-kit.d.mts boundary for vendored docs-kit, and removed duplicate docs-index.d.mts. Verified: pnpm typecheck, pnpm test (all 13 workspaces, 875 Worker and 48 site tests), site build, pnpm check:architecture.
  - [x] Take the minor and patch updates of our dependencies ^deps-minor who:claude needs:tests done:2026-12-30
    Updated all minor and patch dependencies (pnpm update -r, exact pins jscpd 5.5.0, knip 6.59.0, @axe-core/playwright 4.14.1, @playwright/test 1.66.1, vscode-languageserver-textdocument 1.0.16, vscode-textmate 9.4.1, aligned esbuild ^0.28.2, updated ws override to 8.23.2; kept @types/vscode 1.85.0 matching engines.vscode). Updated me-topic.test.ts EMAIL mock to read EmailMessage.raw stream under workerd 1.20261217.1. Verified: pnpm audit (0 vulnerabilities), pnpm typecheck, pnpm build, pnpm check:architecture, pnpm test (all 13 workspaces, 875 Worker tests).
  - [x] Move to TypeScript 7, hono 5 and preact 11 ^deps-major who:claude needs:ts,tests done:2026-12-30
    All three are major versions: hono 4 to 5 (the relay's router), preact 10 to 11 (SubEtha Chat), TypeScript 5.9 to 7.1 (every typecheck). None is needed for security (pnpm audit: none found).
    Curt chose “Approve staged, independently verified upgrades in both repos.” Use small compatible groups, with runtime and tooling changes separate. Verify current vendor requirements and run the existing checks for every group.
    Completed all three major upgrades in separate verified commits: hono 5.0.7 (4797779), preact 11.3.0 (b890aca), and typescript 7.1.2 across the 14 workspace packages (explicit Node types in apps/site/tsconfig.json; migrated scripts/check-d1-owners.mjs and pricing/test/worker-literals.test.ts to typescript/sync + typescript/ast). Verified with pnpm typecheck, pnpm build, pnpm check:architecture, and pnpm test.
  All five 2026-12-26 tech-debt subtasks (clones-dense, console-strict, site-build-typed, deps-minor, deps-major) are complete.
- [x] Refuse unused imports, locals and parameters in the TypeScript packages ^refuse-unused-imports who:claude needs:ts,tests done:2026-12-30
  Added noUnusedParameters: true alongside noUnusedLocals: true in tsconfig.base.json and removed unused parameters across scripts/mcp-conformance/, workers/api/, and e2e/tests/. Verified: pnpm typecheck (scripts + all 13 workspaces), pnpm check:architecture (0 clones, 0 knip), pnpm test (all 13 workspaces).
- [x] Update ws past its two high advisories (test runtime only) ^ws-advisories who:claude done:2027-01-01
  ws override 8.23.2 to 8.23.4 (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525); only miniflare, in tests, uses it. pnpm audit: 0
