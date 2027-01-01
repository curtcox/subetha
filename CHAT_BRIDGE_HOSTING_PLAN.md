# Chat bridges everywhere — hosting plan

> Let every MCP client read and post in end-to-end encrypted SubEtha Chat rooms, using as few
> simple, generic features as possible, built where possible from SubEtha's sibling services
> (devicebasedauth.org, cronly.org, hashbin.org), without letting any service we operate read
> those rooms.

Status: tracked as `^chat-bridges` in [TASKS.md](TASKS.md). **Phases 1–3 are built and tested locally.** The live checks that need ChatGPT, Claude.ai,
a fresh Cloudflare account or each local MCP client are still open (§5). Phases 4–8 are not
started. The bridge runs three ways from one codebase
([docs/chat-bridge.md](docs/chat-bridge.md#three-ways-to-run-it), `sdk/js/src/chat/bridge.ts`,
spec/chat.md §5.2): Node (`subetha chat bridge serve`), stdio (`… stdio`) and a Worker in the
user's own Cloudflare account (`workers/chat-bridge`). Decisions are marked **[B n]** and
collected in §9.

## 1. Goal and constraints

Goal: dogfood SubEtha, DBA, cronly and hashbin by making encrypted chat work from as many AI
clients as possible, starting with Dot (ChatGPT, linked to `@dot`), using the fewest simple,
generic features.

These constraints from the bridge work still hold. None of them is relaxed by this plan:

- The relay (subetha.us) sees only ciphertext for encrypted rooms.
- No room keys go into OAuth grants, tool arguments or results, logs or chat transcripts.
- No browser keys are copied and no browser credentials replayed. There's no plaintext fallback,
  and encryption is never disabled to make a client work.
- The bridge is a device of the member it acts for (`@dot`): same member id, permissions and
  attribution. It gets no broad account token.
- Approval makes clear who will see plaintext: the bridge's host and the AI client.

Added by this plan: **no service we operate can read encrypted rooms by default [B1].**
"We" means the operator of subetha.us, devicebasedauth.org, cronly.org and hashbin.org,
which are run by the same people. An option that lets one of them read must be a separate,
explicit opt-in that says so (§6.7).

## 2. What we established

### 2.1 Key exchange is not the barrier

The bridge already gets room keys over an untrusted channel. A member's device seals the room
key to the bridge's own X25519 key (`sdk/js/src/protocol/keywrap.ts`; messages use XChaCha20,
`protocol/xchacha.ts`), and the relay stores the sealed copy without being able to open it.
The barrier is **where the decrypting party runs**: whatever holds the private key can read
the room.

### 2.2 The endpoint the AI client calls sees plaintext

A remote MCP client (ChatGPT, Claude.ai) sends tool calls to an HTTPS endpoint and gets
plaintext tool results back. **Whatever terminates that TLS connection sees those results.**
Even if a user's device did the decrypting and a server we run only forwarded the answer, that
server would see it in the clear. So:

- For remote-only clients, the MCP endpoint must be run by someone allowed to read the rooms:
  the user, on infrastructure they control.
- For clients that can run a local MCP server (stdio), the endpoint can be a process on the
  user's own device, and nothing remote except the AI provider sees plaintext.

### 2.3 What each sibling service is, from its repository

| Service | What it does (source) | Bearing on this plan |
|---|---|---|
| **DBA** (`curtcox/device-based-auth`) | Device credentials and OAuth for AI clients. "The key is made on the device and never leaves it" (`docs/devices.md` here). The browser frame keeps keys per app origin, in the user's browser, never on DBA's servers. | Approves and revokes the bridge's ChatGPT connection already. Must not become a key holder [B2]. |
| **cronly** (`curtcox/cronly`) | Named HTTP and JavaScript actions, variables, encrypted secrets, cron, manual and webhook triggers, prepaid ledger (README). JavaScript runs in a Cloudflare Dynamic Worker Loader isolate with no bindings, behind an outbound gateway (`todo/master_plan.md` §3.4). Runs go through a Queue: hooks start a run and don't return its result (§3, §3.1). Secrets are AES-256-GCM under a per-account key **derived from cronly's `SECRETS_MASTER_KEY`** (§3.3). | Same isolate technology as a user's own Worker, but cronly's operator can decrypt its secrets, so a cronly-hosted bridge breaks [B1]. Also lacks synchronous responses, per-action state and per-action routing. |
| **hashbin** (`curtcox/hashbin.org`) | Content distribution with 256t hash addressing, a verified browser SDK, scoped API keys, DBA credentials; first-party app origins and a hosted sandbox (`docs/owned-app-hosting.md`, `docs/hosted-run-origin.md`). | Can publish bridge releases under content hashes, so a deployment can prove which code holds the keys. |
| **SubEtha** | The relay; bridges are a kind of member device (`workers/api/src/chat/bridges.ts`). Pairing takes an `https` endpoint, `http` on localhost, or none for a local (stdio) bridge. | Done: the approval page names how the bridge is hosted. |

## 3. The approach [B3]

**One bridge codebase. One small storage interface. Three ways to run it. Every host is
controlled by the user.**

| Clients | Runs as | Who sees plaintext | State |
|---|---|---|---|
| Local-MCP clients: Claude Desktop, Claude Code, Cursor, VS Code and others (verify, R3) | A **stdio** process on the user's device | The user's device and the AI provider | built |
| Remote-only clients: ChatGPT, Claude.ai web and mobile | A **Cloudflare Worker plus Durable Object in the user's own account** | The user's account, Cloudflare, and the AI provider | built; one-step deploy waits on Phase 4 |
| Either, for people who prefer their own machine | **Node**, optionally behind a tunnel | The user's machine and the AI provider | built |

Deno Deploy and AWS Lambda adapters are only built if someone needs them (§6.6).

What each service needs: **hashbin** probably nothing new (publishing bundles by 256t hash may
be enough, R6); **DBA** nothing; **cronly** nothing for plain rooms (§6.5), and three new features
for an opt-in hosted mode, which is deferred (§6.7).

## 4. Why not enhance cronly to host bridges [B4]

1. **Trust.** cronly encrypts secrets under a key derived from its own master key, so its
   operator can recover the bridge's device seed and read every encrypted room the bridge is
   in. That's the same operator as the relay, which is exactly what end-to-end encryption
   excludes. A user's own Worker runs on the same technology; the difference is that the user
   owns the account.
2. **Fit.** cronly's runs are deliberately queued and asynchronous, so that no Durable Object
   waits on outbound work. A bridge needs (a) synchronous request and response, within the AI
   client's tool-call timeout, (b) per-action durable state, and (c) per-action routing for
   `/.well-known/*`, `/register`, `/authorize`, `/token` and `/mcp`. That's three features,
   and they turn cronly into a general hosting platform.
3. **Coverage.** A cronly-hosted bridge serves only remote clients. A stdio bridge covers local
   clients with no hosting at all.

cronly stays in the plan for what it's built for: schedules and triggers (§6.5).

## 5. Research still open

R2's WebCrypto question and R8 (concurrent writers) are answered: the bridge core runs in workerd
without `nodejs_compat` (about 36 KiB gzipped), and neither a Durable Object nor two Node
processes sharing a state file (`saveIf` compare-and-swap) lose writes under concurrent requests.
Record each remaining answer here, or in an acceptance note under `docs/`, before the phase that
depends on it.

| # | Question | How to answer | Blocks |
|---|---|---|---|
| **R1** | ChatGPT remote MCP: the tool-call timeout; whether a cold start of about a second is tolerated; the exact OAuth redirect hosts and DCR behavior; whether custom connectors work on mobile; whether ChatGPT's scheduled tasks or agent mode can call a custom connector | Live tests with a developer-mode connector against a deployed test bridge; OpenAI docs | §6.3 acceptance, §6.5 |
| **R2** | Do SQLite Durable Objects, Worker secrets and the needed request volume fit Cloudflare's **free plan**? Can a "Deploy to Cloudflare" button create a DO migration and ask for a secret? | Deploy to a fresh free account | §6.3 acceptance, §6.4 |
| **R3** | How each local client launches a stdio server and shows tool errors. Each documented setting is already in docs/chat-bridge.md. | Use it from Claude Desktop, Claude Code, Cursor, VS Code, Codex CLI and Gemini CLI | verified-client list |
| **R4** | Claude.ai remote connectors with the bridge's own OAuth: redirect hosts, DCR, refresh | Live test against a deployed test bridge | §6.3 acceptance |
| **R5** | MCP Apps widgets: can a widget keep a key in browser storage across sessions, embed the DBA frame, pass text to the model, work on mobile? | A throwaway spike | §6.8 |
| **R6** | hashbin: can a release bundle be published under a 256t hash and fetched and verified by a deploy script? Retention, cost, who pays | Publish one test bundle | §6.4 |
| **R7** | cronly: can an HTTP action call the bridge with a secret header and limit what it logs from the response? What does Dot's autonomous behavior need in encrypted rooms? | One test job on cronly local; decide with R1 | §6.5 |
| **R9** | Latency of `chat_history` for 50 encrypted messages on Node and a deployed Worker against subetha.us (27 ms in local workerd, no network) | Measure in the live deployment | §6.3 acceptance |

## 6. Phases

### 6.1–6.3 Phases 1–3 (built)

- **Core:** `@subetha/sdk/chat/bridge` reaches nothing Node-specific. Secrets and fixed settings
  (`ChatBridgeSecrets`, `ChatBridgeConfig`) come from the runtime and are never saved. The store
  is `ChatBridgeStore { load, save, saveIf? }`: the Node file store does compare-and-swap, and
  `durableObjectBridgeStore` is single-writer. OAuth authorization codes stay in memory for
  their 60 seconds.
- **stdio:** `subetha chat bridge stdio --state …`, with no OAuth. Pairing proofs
  (`subetha-chat-bridge-v2`) sign a `hosting` field (`local`, `node`, `cloudflare`, `other`), and
  `local` has no endpoint (migration 0032). The approval page names the host.
- **Worker:** `workers/chat-bridge` routes every request to one Durable Object per bridge, which
  runs `ChatBridge.handle`. The seed is a Worker secret. Deploying takes `wrangler deploy` with
  `--var`s, then `subetha chat bridge cloudflare-secrets | npx wrangler secret bulk`.
  `BRIDGE_CLIENTS_EPOCH` forgets every connected client. Logs are off by default.
- **Still open for Phase 3: live acceptance, in a test workspace, not the live channel.** R1, R2,
  R4 and R9 come first. Then Dot reads and posts in an encrypted room through the Worker bridge,
  and the browser shows the posts as `@dot` with the bridge as the device. Revoking the device,
  the connection at DBA, or the connect code each cut it off. The relay stores only ciphertext.
  Measure how long setup takes, and simplify the slowest step.
- **Documented caveat:** the relay also runs on Cloudflare, so Cloudflare as a company could hold
  both ciphertext and plaintext for a Worker-hosted bridge. Our operators still can't read the
  rooms. People who mind this use Node or stdio.

### 6.4 Phase 4 — Release provenance through hashbin

This also unblocks the "Deploy to Cloudflare" button, which needs a self-contained bundle.

- *(In-repo prep done: `scripts/bridge-bundle.mjs` builds `workers/chat-bridge` reproducibly into a deterministic single-file ESM bundle with SHA-256 + SRI manifest, verifies bundles against expected hashes, and provides `fetch` / `fetchAndVerifyBundle` to fetch by hashbin content hash or HTTPS URL and verify integrity before writing to disk; verified by `sdk/js/test/bridge-bundle.test.ts`.)*
- CI builds the bridge Worker bundle reproducibly and publishes it to hashbin under its 256t
  hash. The release notes and docs list the hash.
- The deploy path fetches by hash and verifies before uploading, so the code running in a
  user's account is exactly the published code. Anyone can check which code holds their keys.
- Validation (R6): rebuild from the tagged source and compare hashes; a tampered bundle is
  refused.

### 6.5 Phase 5 — cronly for Dot's scheduled work

On 2026-12-31 Curt approved planning one scheduled reminder in a plain test room after the
bridge is verified (`^bridge-reminder-plan`). Encrypted-room schedules, additional hosting
adapters, and MCP Apps widgets each require a separate decision.

- **Plain rooms (works today, no new features):** a cronly HTTP action calls SubEtha's API or
  MCP with a token scoped to the job (or a DBA credential). For example: a daily digest, or a
  reminder posted as a bot. The relay already reads plain rooms, so nothing new is exposed.
- **Encrypted rooms: a correction to an earlier sketch,** which had a cronly job call the
  user's bridge on a schedule. Two problems:
  1. If the job calls a bridge tool like `chat_read`, the plaintext comes back to cronly, which
     breaks [B1]. A trigger may only return content-free status (counts, ok or error). That
     needs a separate, minimal trigger endpoint on the bridge, not MCP tool calls.
  2. The bridge isn't an agent. Something must decide what to do with the messages. cronly
     can't do that without seeing plaintext, and whether ChatGPT can be started from outside or
     run scheduled tasks against a custom connector is unknown (R1).
- So, for encrypted rooms, autonomous behavior needs one of:
  - (a) ChatGPT's own scheduling calling the connector, if R1 shows it can;
  - (b) a user-side agent loop on the bridge's host that calls a model API with the user's own
    key; that's a new feature and out of scope until (a) is ruled out;
  - (c) interactive use only.
  Decide after R1 and R7.

### 6.6 Phase 6 — Deno Deploy and AWS Lambda adapters (on demand)

- Deno: Deno KV store with versionstamp compare-and-swap; the seed from an environment secret.
- Lambda: a Function URL, DynamoDB conditional writes, the seed from Secrets Manager.
- Build only when someone asks; the store interface already covers them (§6.1–6.3).

### 6.7 Phase 7 — Opt-in hosted bridges on cronly (deferred; maybe never)

Only after §6.3 exists, so that convenience never quietly replaces end-to-end encryption. It
needs, in cronly: synchronous HTTP actions with a time limit, per-action durable state, and
per-action routing (or a per-bridge host name). It needs, in SubEtha, an approval page that
says in plain words: **"cronly.org, run by the same operator as subetha.us, can read this
room."** The docs ([docs/chat-privacy.md](docs/chat-privacy.md)) would have to say the same,
and an encrypted room's device list would mark such bridges. Decide only if real users ask for
it.

### 6.8 Phase 8 — MCP Apps widget decryption (research spike only)

The idea: the relay's MCP server returns ciphertext plus a widget. The widget, running in the
user's browser with its own device key (perhaps through the DBA frame), decrypts locally. No
server sees plaintext; only the AI provider does, if the widget passes text to the model. This
only works while the user has the chat open, so it can't give Dot autonomy. Build nothing until
R5 answers the storage, framing and model-access questions.

## 7. Order

1. The open research (§5), then Phase 3's live acceptance: Dot uses an encrypted test room
   through a bridge Worker in the owner's own Cloudflare account, and the owner uses one from
   Claude Code or Claude Desktop over stdio.
2. Phase 4: that Worker is redeployed from a hashbin-published, hash-verified release.
3. Phase 5 plans one cronly reminder in a plain test room. Revisit encrypted-room scheduling
   separately after R1 and R7.
4. Only then, and only after asking, touch the live channel or live settings.

As each phase lands, update docs/chat-bridge.md (setup and which clients are verified),
docs/chat-privacy.md (who sees plaintext for each host), spec/chat.md §5.2 and the OpenAPI.

## 8. Risks and open questions

- **Setup is still several steps** (key, deploy, pair, approve, connect).
- **A user's own cloud account is still a third party** (Cloudflare, Deno, AWS). The docs must
  say so plainly; Node on the user's machine and stdio are the options without one.
- **Lost seed means a lost device.** Document backup of the Worker secret or state file, and
  the recovery path (pair a new bridge; members reseal keys to it).
- **Unknown ChatGPT limits** (R1) could rule out cold starts or make some flows fail. If so,
  fall back to Node plus a tunnel for ChatGPT.
- **Concurrency bugs** in the store could lose `sent` records and cause duplicate posts. The
  one-object-per-bridge design and `saveIf` are the guards, with tests.

## 9. Decisions

| # | Decision |
|---|---|
| **B1** | No service we operate may read encrypted rooms by default. Anything else is an explicit, labeled opt-in. |
| **B2** | DBA authorizes and revokes; it never holds room keys or device seeds for others. |
| **B3** | One bridge codebase and one storage interface; runtimes are stdio, Node, and the user's own Cloudflare account first; Deno and Lambda on demand. |
| **B4** | cronly isn't extended to host bridges now. It's used for schedules and triggers; a hosted mode is deferred (§6.7). |
| **B5** | A trigger from any service we operate may only get content-free status back from a bridge, never message text. |
