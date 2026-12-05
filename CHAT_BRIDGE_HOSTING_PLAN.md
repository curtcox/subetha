# Chat bridges everywhere — hosting plan

> Let every MCP client read and post in end-to-end encrypted SubEtha Chat rooms, using as few
> simple, generic features as possible, built where possible from SubEtha's sibling services
> (devicebasedauth.org, cronly.org, hashbin.org), without letting any service we operate read
> those rooms.

Status (2026-12-05): **Phases 1–3 implemented and tested locally**; the live checks of Phase 0
that need ChatGPT, Claude.ai, a fresh Cloudflare account or each local MCP client are still open
(§5.1). Phases 4–8 are not started. The bridge runs three ways from one codebase
([docs/chat-bridge.md](docs/chat-bridge.md#three-ways-to-run-it), `sdk/js/src/chat/bridge.ts`,
spec/chat.md §5.2): Node (`subetha chat bridge serve`), stdio (`… stdio`) and a Worker in the
user's own Cloudflare account (`workers/chat-bridge`). Decisions are marked **[B n]** and
collected in §10.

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
| **SubEtha** | The relay; bridges are already a kind of device (`workers/api/src/chat/bridges.ts`). Pairing requires an `https` endpoint, or `http` on localhost (`bridges.ts`, endpoint check). | Needs only a small change for local (stdio) bridges. |

### 2.4 The bridge today

- `ChatBridge.handle(Request): Promise<Response>` already uses only fetch-style Web APIs: MCP
  (Streamable HTTP, JSON responses), its own OAuth authorization server (RFC 9728, 8414, 7591,
  PKCE), and the connect-code approval page.
- State goes through a two-method interface, `ChatBridgeStore { load(); save(state) }`
  (`bridge.ts`). The Node CLI stores it in a 0600 file. Tests use `memoryBridgeStore`. State
  holds the device key's seed, hashes of the connect code and tokens, OAuth clients, and the
  `sent` idempotency records (ciphertext only).
- Crypto is WebCrypto: Ed25519 signing, X25519 key agreement, SHA-256 and SHA-512. XChaCha20 is
  done in code.
- Only the Node CLI (`sdk/js/src/chat-bridge-cli.ts`: `node:http`, `node:fs`) is packaged.

## 3. The approach [B3]

**One bridge codebase. One small storage interface. Three ways to run it. Every host is
controlled by the user.**

| Clients | Runs as | Who sees plaintext | New work |
|---|---|---|---|
| Local-MCP clients: Claude Desktop, Claude Code, Cursor, VS Code and others (verify, R3) | A **stdio** process on the user's device | The user's device and the AI provider | stdio transport; relay accepts a local bridge |
| Remote-only clients: ChatGPT, Claude.ai web and mobile | A **Cloudflare Worker plus Durable Object in the user's own account**, deployed in one step | The user's account, Cloudflare, and the AI provider | Worker adapter, deploy flow |
| Either, for people who prefer their own machine | **Node** (today), optionally behind a tunnel | The user's machine and the AI provider | None (exists) |

Deno Deploy and AWS Lambda adapters are only built if someone needs them (§6.6).

Generic features added, per service:

- **SubEtha:** local bridges in pairing and approval (§6.2). The approval page names how the
  bridge is hosted.
- **Bridge (SDK):** runtime adapters and a store that tolerates concurrent writers (§6.1).
- **hashbin:** probably nothing new; publishing bundles by 256t hash may already be enough
  (R6).
- **DBA:** nothing new.
- **cronly:** nothing new for plain rooms (§6.5). An opt-in hosted mode (§6.7) would need
  three new features, and it's deferred.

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

## 5. Research and validation to do first (Phase 0)

Each item records its answer in this file (or an acceptance note under `docs/`) before the phase
that depends on it starts. "Unknown" below means not checked yet; don't assume an answer.

| # | Question | How to answer | Blocks |
|---|---|---|---|
| **R1** | ChatGPT remote MCP: the tool-call timeout; whether a cold start of about a second is tolerated; the exact OAuth redirect hosts and DCR behavior; whether custom connectors work on mobile; whether ChatGPT's scheduled tasks or agent mode can call a custom connector | Live tests with a developer-mode connector against a deployed test bridge; OpenAI docs | §6.3, §6.5 |
| **R2** | Cloudflare: do SQLite Durable Objects, Worker secrets and the needed request volume fit the **free plan**? Can a "Deploy to Cloudflare" button create a DO migration and ask for a secret? Does workerd support WebCrypto **X25519** `deriveBits` and **Ed25519** the way `keywrap.ts` and `sign.ts` use them? | Run the existing bridge test suite under `@cloudflare/vitest-pool-workers`; deploy to a fresh free account; Cloudflare docs | §6.3 |
| **R3** | Which clients support stdio MCP servers, and how each launches them (command, arguments, environment, working directory); whether they keep one process per session; how they show tool errors | Configure the stdio bridge in Claude Desktop, Claude Code, Cursor, VS Code, Codex CLI and Gemini CLI | §6.2 |
| **R4** | Claude.ai remote connectors with the bridge's own OAuth: redirect hosts (`claude.ai`, `claude.com` are allowed by default), DCR, refresh | Live test against a deployed test bridge | §6.3 |
| **R5** | MCP Apps widgets (ChatGPT Apps SDK, the MCP Apps extension): can a widget keep a key in browser storage across sessions? Can it embed the DBA frame (host CSP for nested frames)? Can it pass text to the model? Is it usable on mobile? | A throwaway spike, no production code | §6.8 |
| **R6** | hashbin: can a release bundle be published under a 256t hash and fetched and verified by a deploy script? Retention and cost of keeping releases; who pays | Publish one test bundle; read hashbin's API docs and STATUS | §6.4 |
| **R7** | cronly: can an HTTP action call the bridge with a secret header, and can it redact or limit what it logs from the response? What does Dot's autonomous behavior need in encrypted rooms (see §6.5)? | Build one test job on cronly local; with R1, decide whether a user-side agent is needed | §6.5 |
| **R8** | Concurrency: can two Worker isolates serve one bridge at once and lose a `save`? | Design check plus a test with concurrent requests against the DO adapter | §6.1, §6.3 |
| **R9** | Latency budget: relay round trip plus key fetch plus decrypt for `chat_read` of 50 messages, on Node and in a Worker | Measure in tests and in the live deployment | §6.3 |

### 5.1 Answers so far

Checked here, with no live accounts. Each open part says what is left.

| # | Answer | Open |
|---|---|---|
| R1 | — | All of it: needs a deployed bridge and ChatGPT developer mode. |
| R2 | **WebCrypto: yes.** The bridge core (Ed25519 signing, X25519 key agreement, SHA-256/512, XChaCha20 in code) runs in workerd: the relay's bridge tests pair, decrypt and post through it there, and `workers/chat-bridge` runs without `nodejs_compat`. The Worker bundles to about 130 KiB (36 KiB gzipped), far under the free plan's size limit. It uses a SQLite Durable Object (`new_sqlite_classes`) and two Worker secrets. | Deploy to a fresh free account and confirm SQLite Durable Objects, secrets and request volume fit the free plan. A Deploy to Cloudflare button needs a self-contained bundle first (Phase 4), so it isn't offered yet. |
| R3 | Each client's documented setting for a stdio server is in docs/chat-bridge.md. The stdio transport is tested at the protocol level: newline-delimited JSON-RPC, concurrent requests, no output for notifications, diagnostics only on stderr. Several processes may share one state file (compare-and-swap behind a lock file), so a client that starts a process per session is safe. | Configure and use it in Claude Desktop, Claude Code, Cursor, VS Code, Codex CLI and Gemini CLI; note how each shows tool errors. |
| R4 | — | All of it: needs a deployed bridge and claude.ai. |
| R5–R7 | — | Not started (Phases 4, 5 and 8). |
| R8 | **No lost writes.** In a Durable Object, the one instance's requests share one in-memory state and each save writes it whole, so interleaved requests can't lose each other's changes: 30 concurrent registrations and 5 concurrent token grants in one object all persist (`workers/chat-bridge/test`). Runtimes with several writers use the store's `saveIf` (compare-and-swap) and the bridge retries a lost race: two bridges on one state file, 24 concurrent registrations, none lost (`sdk/js/test/chat-bridge.test.ts`). | — |
| R9 | `chat_history` of 50 encrypted messages through a bridge in workerd against the local relay: **27 ms** (no network; one run). | Measure Node and a deployed Worker against subetha.us. |

## 6. Phases

### 6.1 Phase 1 — Bridge core, runtime-neutral (done)

Done as planned. The core is exported as `@subetha/sdk/chat/bridge` (also still `chat-bridge`), and a
test checks that its imports reach nothing Node-specific. The runtime may supply secrets and fixed
settings (`ChatBridgeSecrets`, `ChatBridgeConfig`), which are never saved. `saveIf` is the optional
compare-and-swap. The Node file store implements it, so a running bridge also sees `rotate-code`
without a restart. `durableObjectBridgeStore` is the single-writer store. The relay suite's "where
they run" tests and the Worker's tests drive the core through each adapter. OAuth authorization
codes stay in memory for their 60 seconds: a Durable Object evicted in between means connecting
again.

- Move the Node-specific code out of `bridge.ts`'s imports (it's already mostly separate) and
  export the core from a subpath that is safe on every runtime (`@subetha/sdk/chat/bridge`).
- Split **secrets from state**: the device seed (and a connect-code hash) can come from a
  runtime secret (a Worker secret, or a 0600 file on Node), while the rest stays in the store.
  The seed then never sits in DO storage or in a backup of it.
- Make the store safe with concurrent writers: either (a) one writer by construction (one
  Durable Object per bridge), or (b) `save` with a version check (compare-and-swap) and
  retry. Pick (a) for Workers and keep (b) as an option on the interface for other runtimes
  (R8).
- Tests: the existing `workers/api/test/chat-bridge.test.ts` suite runs against the core
  through each adapter.

### 6.2 Phase 2 — stdio bridge for local MCP clients (done; R3 open)

Done as planned. The local form is a signed `hosting` field, not a special endpoint:
`subetha-chat-bridge-v2` proofs add a line for `local`, `node`, `cloudflare` or `other`, and
`local` means no endpoint (migration 0032). The command is `subetha chat bridge stdio --state …`
(the default state path stays `~/.config/subetha/chat-bridge.json`).

- A stdio transport for the MCP JSON-RPC handler, with no OAuth: the client launched the
  process, so the trust boundary is the user's device.
- `subetha chat bridge init --stdio` and a command a client can launch:
  `subetha chat bridge stdio --state ~/.subetha/bridge.json`.
- **Relay change:** pairing accepts a local bridge without a URL. Choose an endpoint form, such
  as `local:<name>`, or a `kind: "local"` field. The approval page says "runs on your own
  device; this device and your AI provider will see plaintext". The proof is signed over the
  same fields, so this is a version bump of the proof message, compatible with existing
  bridges.
- Validation (R3): set up and use an encrypted room from Claude Desktop and Claude Code;
  confirm that the relay sees only ciphertext (reuse the existing assertions); confirm that the
  stdio stream and the logs carry no key material.

### 6.3 Phase 3 — One-step Cloudflare deploy in the user's own account (for ChatGPT and Dot) (code done; live acceptance open)

Built as `workers/chat-bridge` (not `bridge-worker/`, to match the repository's layout). Deploying
takes two commands for now: `wrangler deploy` with `--var`s, then
`subetha chat bridge cloudflare-secrets | npx wrangler secret bulk`. The button waits for Phase 4's
self-contained bundle. To forget every connected client, change `BRIDGE_CLIENTS_EPOCH`. The
Worker's logs are off by default. Still to do: R1, R2's live part, R4, R9's live part, and the
acceptance below, in a test workspace.

- `bridge-worker/`: a Worker that routes every request to **one Durable Object per bridge**,
  which runs `ChatBridge.handle`. State lives in DO storage; the seed comes from a Worker secret.
  No other bindings. `globalOutbound` stays default, since the bridge must reach the relay.
- Setup flow, done from the user's machine or browser:
  1. `subetha chat bridge init --cloudflare` makes the key and prints the pairing values.
  2. Deploy (a Deploy to Cloudflare button, or `wrangler deploy`), set the seed as a secret,
     and note the `https://<name>.<account>.workers.dev/mcp` endpoint.
  3. Pair with `chat_bridge_pair` from Dot, and approve as `@dot` in a browser (unchanged).
  4. Add the endpoint to ChatGPT as a connector and enter the connect code.
- The approval page and docs name the host: "runs in your Cloudflare account; you, Cloudflare and
  OpenAI will see plaintext". **Caveat to document:** the relay also runs on Cloudflare, so
  Cloudflare as a company would hold both the ciphertext and the plaintext. Our operators still
  couldn't read the rooms. People who mind this use Node, or a Deno or Lambda adapter (§6.6).
- Validation: R1, R2, R4, R8 and R9. Then full acceptance: Dot reads and posts in an encrypted
  room through the Worker bridge; the browser shows the posts as `@dot` with the bridge as the
  device; revoking the device, the connection at DBA, or the connect code each cut it off; the
  relay stores only ciphertext. **Do this in a test workspace, not the live channel.**

### 6.4 Phase 4 — Release provenance through hashbin

- CI builds the bridge Worker bundle reproducibly and publishes it to hashbin under its 256t
  hash. The release notes and docs list the hash.
- The deploy path fetches by hash and verifies before uploading, so the code running in a
  user's account is exactly the published code. Anyone can check which code holds their keys.
- Validation (R6): rebuild from the tagged source and compare hashes; a tampered bundle is
  refused.

### 6.5 Phase 5 — cronly for Dot's scheduled work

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
- Build only when someone asks; the store interface already covers them (§6.1).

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

## 7. Dogfooding sequence

1. Phase 0 research (R1–R9), with results written here.
2. Phase 1 and Phase 2: the owner uses an encrypted test room from Claude Code or Claude Desktop with
   a stdio bridge.
3. Phase 3: Dot (ChatGPT) uses an encrypted test room through a bridge Worker in the owner's own
   Cloudflare account.
4. Phase 4: that Worker is redeployed from a hashbin-published, hash-verified release.
5. Phase 5: a cronly job handles Dot's scheduled work in plain rooms; the encrypted-room pattern
   is decided after R1 and R7.
6. Only then: ask before touching the live channel or live settings, as before.

## 8. Documentation to update as phases land

- [docs/chat-bridge.md](docs/chat-bridge.md): setup for each runtime; the capability matrix
  (which clients are verified, which compatible by design, which untested).
- [docs/chat-privacy.md](docs/chat-privacy.md), "AI clients and bridges": who sees plaintext for
  each hosting option, including the Cloudflare caveat.
- spec/chat.md §5.2 and spec/openapi.yaml: the local-bridge pairing form.
- CHANGELOG.md for each shipped phase.

## 9. Risks and open questions

- **Setup is still several steps** (key, deploy, pair, approve, connect). Measure how long it
  takes in the Phase 3 acceptance and simplify whatever is slowest.
- **A user's own cloud account is still a third party** (Cloudflare, Deno, AWS). The docs must
  say so plainly; Node on the user's machine and stdio are the options without one.
- **Lost seed means a lost device.** Document backup of the Worker secret or state file, and
  the recovery path (pair a new bridge; members reseal keys to it).
- **Unknown ChatGPT limits** (R1) could rule out cold starts or make some flows fail. If so,
  fall back to Node plus a tunnel for ChatGPT.
- **Concurrency bugs** in the store could lose `sent` records and cause duplicate posts. The
  one-object-per-bridge design (§6.1) is the guard; R8 checks it.

## 10. Decisions

| # | Decision |
|---|---|
| **B1** | No service we operate may read encrypted rooms by default. Anything else is an explicit, labeled opt-in. |
| **B2** | DBA authorizes and revokes; it never holds room keys or device seeds for others. |
| **B3** | One bridge codebase and one storage interface; runtimes are stdio, Node, and the user's own Cloudflare account first; Deno and Lambda on demand. |
| **B4** | cronly isn't extended to host bridges now. It's used for schedules and triggers; a hosted mode is deferred (§6.7). |
| **B5** | A trigger from any service we operate may only get content-free status back from a bridge, never message text. |
