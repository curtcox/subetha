# Guided session: the live checks that need the owner

One sitting for every open task in [TASKS.md](../TASKS.md) that needs the owner's sign-ins, approvals
or devices. Everything they need is built. An agent runs this on the owner's computer, from a
checkout of this repository, with the owner's signed-in Chrome.

**Rules** (owner, 2026-12-31). The owner starts the session, signs in, approves, accepts any terms and
makes any key. The agent never types a password, adds money, shows or saves a key, or trips the
emergency brake. At most $25 in all across the repositories, from credit already there: note what each
step cost. Where the agent can't click, it reads the steps out.

**Before:** `node --version` (22 or later), `pnpm install`, `gh auth status` (an account that can set this
repository's secrets), `dba --version` (0.3.0 or later), Chrome with Claude connected.

Work down the list: part 1 starts a two-hour clock that the rest fills. After each step, tick its task
with what was seen, or note what is left. Stop a step at the first surprise and go on with the next.

## 1. Start the two-hour check (`^mcp-live`)

1. Connect Claude on the web, Claude Desktop and Claude Code to `https://subetha.us/mcp` (not the bare
   domain). The owner approves each at devicebasedauth.org.
2. In each, ask for the list of topics. Write down the time.
3. Ask again after one hour and after two. **Passes** when all three still answer without a new
   sign-in, and devicebasedauth.org's Activity shows refreshes and no revocation.

## 2. Production keys and settings

| Task | Agent runs | Owner | Passes when |
|---|---|---|---|
| `^site-events-live` | `node scripts/dba-key.mjs DBA_EVENTS_KEY`, which stores the key and deploys | approves the key | the script says it is live |
| same | | at devicebasedauth.org, **Audiences**, enters `subetha.us`, reads the differences (the webhook `https://subetha.us/v1/dba/events`, and the wording of one action) and applies them; then sends the webhook's test event | the test says delivered |
| same | makes a topic for account events | consents to one event type for that topic | that event arrives |
| `^md-dba-session` (built) | | signs in to the console in a second browser, then revokes that device at devicebasedauth.org | the second browser is signed out |
| `^diag-owner-topics` | `subetha reports init @HANDLE/reports --dba` (one topic for every app, told apart by name); then `gh variable set PROBLEM_REPORTS --env production` with the line it prints, and a deploy | approves it; copies the key file to a second safe place | **Report a problem** in the console sends one, and `subetha reports list` opens it |
| `^chat-launch` | (a stored secret can't be read back, so the owner makes this one and keeps it) | makes a token in their password manager, and pastes it into `gh secret set CHAT_OPERATOR_TOKEN --env production`, then another for `staging` | `GET /v1/operator/circuits` answers with it |
| same | the one-line D1 check for the handle `search` in [chat-operations.md](../docs/chat-operations.md#launch-checklist) | signs wrangler in | 0 rows |
| `^loss-budget` | makes a private topic for urgent alerts and sends one test | approves the topic and token; confirms the phone rang | the owner saw it |

Tripping the relay's circuit in staging (`^loss-budget`) stays undone while the rule against testing the
brake stands.

## 3. Staging money (`^staging-money`)

Follow [Staging money](README.md#staging-money): the owner runs step 1, signs in for step 3 and uses
Stripe's test card for step 4, which spends nothing real. Then the agent:

1. Runs the workflow **Nightly** and records the samples and the escalation test
   (`^samples-token`, `^escalation-e2e-staging`).
2. Runs `scripts/loadtest.mjs` against staging as in [Load testing](README.md#load-testing), and records
   the numbers (`^load-tests-staging`).
3. Runs `scripts/chat-smoke.mjs` against staging, for the launch checklist (`^chat-launch`).

## 4. Chrome

| Task | Do | Passes when |
|---|---|---|
| `^static-apps-live` | open an app that uses SubEtha through DBA's frame, connect it, send and receive one message, close it and send another | the first arrives live, the second as a notification |
| `^live-acceptance` | sign in with Google, then GitHub; link a devicebasedauth.org account; move an allowance to subetha.us in tally | each sign-in opens the same account, and the allowance shows in the console |
| `^more-workspaces-live` | the owner picks a handle and grants a connected client `subetha:workspaces:setup` and `subetha:workspaces:channels:write` for it; then follow [agents.md](../docs/agents.md#creating-a-workspace-with-a-connected-client), quoting the price first | the workspace and an invite exist, and the first workspace is unchanged |
| `^mcp-step-up-enable` | set `MCP_STEP_UP_ENABLED` to `"true"` in production's `vars` in `workers/api/wrangler.jsonc` and deploy; in each client of part 1, with a narrow grant, ask for a tool outside it | every client asks for the missing permission and stays connected. If one drops, set it back and name the client |

## 5. Chat bridges (`^bridge-live`, `^bridge-siblings-ops`)

In a test workspace, never the live channel. Answer R1, R2, R4, R6, R7 and R9 in
[CHAT_BRIDGE_HOSTING_PLAN.md §5](../CHAT_BRIDGE_HOSTING_PLAN.md#5-research-still-open) while going.

1. Local clients: the stdio setup in [chat-bridge.md](../docs/chat-bridge.md) with each client the owner has.
2. Worker: the owner makes a fresh Cloudflare account; deploy the bridge there.
3. Claude.ai, then ChatGPT, connect to that bridge, and each reads and posts in an encrypted room.
4. Revoke the device, then the connection, then the connect code: each must cut it off.
5. `node scripts/bridge-bundle.mjs` builds the bundle; publish it to hashbin and fetch it back with its
   `fetch` command, which checks the hash. One cronly job calls the bridge with a secret header.

## 6. After two hours

1. Finish part 1's last check and tick `^mcp-live`.
2. `^abuse-tuning-ops`: read the week's requests, `429`s and `CHAT_*` refusals in Cloudflare, and propose
   limits. The owner approves any that get looser.
3. Revoke what was made only for the tests, write down the total spent, and run
   `npx tasklines check --strict TASKS.md TASKS-done.md`.
