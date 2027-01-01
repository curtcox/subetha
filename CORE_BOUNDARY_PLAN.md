# Keeping the relay general: a boundary around chat

Status: **done** 2027-01-01, all seven phases, as the owner approved that day. Kept by `pnpm check:architecture` and
`pnpm --filter @subetha/api test:core` in CI. Sections 1 and 2 describe the relay as it was before.

**The goal** (owner, 2027-01-01): "ensure SubEtha remains a general purpose messaging platform that
isn't too closely tied or tailored to supporting Slack like features."

**The proposal:** the relay's core stops knowing that chat exists. It offers *profiles*, a small set
of named places where a feature can take part in what a topic, a sign-in or an account does. Chat
becomes one profile. Everything stays in one Worker, and nothing changes for users, in the API or in
what is stored. A check in CI keeps it that way.

## 1. How chat and the core are tied today

Measured in `workers/api/src` at `96e3982`, leaving out vendored code. Chat's own code is 55 files
and 10,500 of the 32,600 lines, counting its MCP tools. Of the other 170 files, **37 import chat, 79
times**:

| Where | Imports | What the core does for chat |
|---|---|---|
| Topic object (`durable/topic.ts`, `durable/topic/*`) | 27 | Creates 7 chat tables in every topic, holds the member list and rate limits, and checks, stores, archives and indexes chat events inside the code that publishes any message |
| Routes and MCP (`app.ts`, `mcp*.ts`) | 16 | Registers chat's routes one by one; treats `chat_link`, `chat_bridge_pair` and `chat_join` specially in the MCP server |
| Accounts (`account-*.ts`, `export.ts`, `cron.ts`, `dba-unlink.ts`) | 14 | Moves, joins, closes and exports workspaces step by step |
| Sign-in and names (`auth.ts`, `devices.ts`, `connector.ts`, `*-routes.ts`) | 12 | Works out which chat member a caller is; refuses topic names that belong to a workspace |
| Shared helpers in the wrong place | 6 | `escapeHtml` for email and Telegram comes from the chat SDK; deleting any attachment uses chat's media code |
| `index.ts`, `types.ts` | 4 | Exports chat's objects and lists their bindings |

Imports aren't all of it: 45 files name chat in code without always importing it, such as
`policy.chat` and `env.WORKSPACE`. A few only use the word, such as Google Chat delivery.

**What it costs beyond tidiness:**
- Every signed device request looks up chat memberships in D1 (`attachDeviceBots` in `auth.ts`), even
  a door sensor's.
- A change to publishing can break chat and the reverse: `publish.ts` tests whether it is in chat in
  more than twenty places.
- A new kind of app would have to be added to the core the way chat was.

## 2. Decisions

| | Decision |
|---|---|
| B1 | One Worker, one repository. This is a code boundary, not a service boundary (§6). |
| B2 | Features take part through **profiles**, the word the spec already uses for chat. `src/profiles.ts` is the list, and the only file that names them all. |
| B3 | Hooks are named for what a topic or account does ("accept", "store", "who may read"), never for chat. One is added only when something uses it. |
| B4 | Problem reports are the second profile. They already have their own policy field, tables and expiry in the topic object, so they show whether the hooks are general. |
| B5 | Stored data, topic names, the envelope's `chat` header, API routes, error codes, SKU names and ledger references don't change. |
| B6 | **Closed by default.** A topic managed by a profile that the relay doesn't have refuses publishing, reading and changes. Without this rule, a missing profile would turn private rooms into ordinary topics. |
| B7 | Profiles are the relay's own code. This is not a plug-in system for other people's code; apps outside use the public API. |
| B8 | Chat's own methods on the topic object (history, export, members) live in a subclass that is exported under today's name, `TopicDO`. Tried in a local Worker on 2027-01-01: inherited and added methods both answer, with no migration. |

## 3. The hooks

### 3.1 In a topic

A profile says which topics it applies to, from their policy. It may also *manage* a topic (at most
one can), as chat does its rooms: then it decides who may publish and read.

| Hook | When | Chat uses it for |
|---|---|---|
| `schema` | When the profile first applies to a topic | Its 7 tables, so that other topics no longer get them |
| `begin` (may wait) | Before anything is checked | The operator's policy |
| `authorize` | Before looking for duplicates | Members only; inboxes take only the relay's messages |
| `accept` | After duplicates, before paying | Checking the event, attesting `from`, the member's rate limit |
| `terms` | While planning delivery | Live only for reactions and edits; no paid transports; the `chat_event` price |
| `store` | In the transaction that stores the message | Threads, reactions, edits, deletes and the search queue; returns deleted ids |
| `stored` | After delivery to live readers | Telling the workspace; flushing search; passing on command answers |
| `canRead`, `identity` | On every read and connection | The member list; which member a connection is |
| `housekeep`, `nextDue` | On the topic's alarm | The archive and its rent; re-indexing. Reports: expiry |
| `destroy` | When a topic is deleted | Archive files and the search index |

Two rules keep this safe:
- **Only `begin`, `stored`, `housekeep` and `destroy` may wait.** While a publish waits, another can
  run in the same topic. Publishing already waits at a few chosen points, mainly to pay, and the
  hooks must not add any: the types make the others synchronous.
- **The core keeps the money.** A profile says what to charge and never touches leases or caps.

The internal publish fields `chatSystem`, `chatCommand`, `noPaidTransports` and `scheduled` became
one `relay` field that only the managing profile reads. No route copies it from a request, and a test
holds that. `chatWorkspace` became `mustExist`: don't create this topic, and say why.

A profile is found by its field in the topic's policy. Only known fields can be stored there, so a
field that neither the core nor a profile knows means a missing profile, and closes the topic (B6).

The types are in `src/durable/topic/profile.ts`; chat's side is in `src/durable/topic-chat/`.

### 3.2 Around a topic

| Hook | Replaces |
|---|---|
| `claim(topic)`: this name is mine; don't create it, and change it through my API | `isWorkspace` and `refuseChatTopic` in the routes |
| `managedBy(policy)` (in the core) | `policy.chat` tests in forwards, dead letters, and moving or joining accounts |
| `identify(principal, topic)`: who this caller is there (`actsAs`) | `chatLinks`, `botWorkspaces` and `chatMember` in `auth.ts`. Asked only for names a profile claims, which removes the lookup from other device requests |
| `signIn(request, deviceId)`: a key the core doesn't know | The chat bridge case in `devices.ts` |
| `handleGrant`: the grant that lets a device ask about a handle | `requireWorkspaceGrant` in `handle-claims.ts` |

These are in `src/relay-profile.ts`. Code that acts on a topic for a caller gets the caller from
`callerFor(env, principal, topic)`, which asks the profiles; `callerOf` is for charges and audits.

### 3.3 Accounts, routes and MCP

- **Accounts** (`src/account-profile.ts`): `withHandle`, `moveHandle` and `finishHandle` for a handle
  that moves; `joinItems`, `join` and `holdings` for two accounts becoming one; `close`, `unlinked`,
  `exported` and `daily`. The core calls each profile in turn. Chat's are in `src/chat/account.ts`.
- **Routes:** one `routes(app)` per profile (done in phase 4). The order among chat's own routes stays inside chat.
- **MCP:** a profile brings its tools, output schemas, resources, prompts and waits
  (`src/mcp-profile.ts`). It also says what to ask the person before or after a tool, which replaces
  the special cases in `mcp.ts`.

## 4. How we'll know it worked

1. **The check.** `scripts/check-core-boundary.mjs`, run by `pnpm check:architecture`, lists core
   files that import chat or use `policy.chat`, `env.WORKSPACE`, `env.SEARCH` or a `chat_` table. Its
   list, `scripts/core-boundary.json`, started from 185 uses and may only shrink. Names in the price
   list and the ledger don't count (B5). What is left are the two bindings in
   `types.ts`; `profiles.ts` and `index.ts` name every part of the relay, so the check skips them. Imports alone wouldn't be enough: `topic/money.ts` calls a workspace
   through `env` without importing it.
2. **A relay without chat.** CI runs the tests that aren't about chat on a relay without its profiles
   or its topic class (`pnpm --filter @subetha/api test:core`, 708 tests). They pass, new topics have
   no chat tables, and a stored chat room refuses everyone (B6, `test-core/without-chat.core.ts`).
3. **Chat unchanged.** The existing chat tests, browser tests, and `scripts/chat-smoke.mjs` run by hand
   on staging, pass without edits to what they expect. The MCP tool list is the same before and after.

## 5. Phases

Each ships by itself and leaves everything working. The numbers are the imports each removes.

| Phase | Work | Removes |
|---|---|---|
| 1. Check and helpers (`^boundary-check`) | Done 2027-01-01. The check with today's list. Move `escapeHtml`, file deletion and the token bucket to neutral files. Put in AGENTS.md: a feature goes in the core only if it is useful without a workspace | 7 |
| 2. Topic object (`^boundary-topic`) | Done 2027-01-01. §3.1, with chat and reports as profiles; the subclass (B8); closed by default (B6) | 26 |
| 3. Tables (`^boundary-tables`) | Done 2027-01-01. Create a profile's tables only where it applies. Existing empty tables stay; dropping them gains nothing | — |
| 4. Names and sign-in (`^boundary-identity`) | Done 2027-01-01. §3.2, and `routes(app)` from §3.3 | 12 |
| 5. MCP (`^boundary-surface`) | Done 2027-01-01. Chat's MCP files move to `src/chat/mcp/`; the special cases go | 16 |
| 6. Accounts (`^boundary-accounts`) | Done 2027-01-01. §3.3 | 14 |
| 7. Proof (`^boundary-proof`) | Done 2027-01-01. Tests on a relay without chat; the list down to three files; docs | — |

The last 4 imports are in `index.ts` and `types.ts`, which stay, since one Worker has one set of
bindings.

Phases 1 and 2 give most of the benefit: after them, chat is out of the code that handles every
message. Stopping there is reasonable. Phase 6 is the one to question: it only tidies code that
runs rarely.

**Beside the move to chat.subetha.us** ([CHAT_ORIGIN_PLAN.md](CHAT_ORIGIN_PLAN.md)): the two are
independent, except that its phase 2 and phase 4 here both change `auth.ts`, so do them one after
the other.

## 6. What this doesn't do

- **It doesn't make chat a separate service.** That would need the workspaces' data moved, and general
  features that the public API lacks, such as letting a group read a topic. It would also pay twice
  for each message. The boundary is the first step if it is ever wanted.
- **It doesn't turn chat's features into general ones.** Some would suit any topic: history beyond
  retention, search, scheduled sending, groups of readers. Each is a decision of its own, and worth
  making when a second use turns up.
- **It doesn't shrink the relay.** The amount of code stays about the same, plus the hooks.

## 7. Risks

| Risk | Answer |
|---|---|
| Phase 2 rearranges the code that handles money and every message. | Move code without changing it, one hook per commit. `chat-prices`, `chat-delete-cost` and the publish tests pin what is charged. |
| A room becomes readable by mistake. | B6, with tests for each kind of room: member, outsider, the paying owner, an AI client, a device bot, and no profile. |
| A hook that waits lets another publish in between. | Synchronous types (§3.1), and a test of two publishes at once. |
| During a deploy, old and new code talk briefly, and renamed internal fields fail. | The failure is a refused publish, never an open one. Accepted by the "fix forward" rule in AGENTS.md. |
| The hooks only fit chat. | Reports use them too (B4). If another app needs a different hook, change them then; they are internal. |

**Going back:** every phase is a refactor with nothing stored differently, so reverting its commits
is enough. Topics created after phase 3 lack chat's tables, which older code creates when it next
opens them.
