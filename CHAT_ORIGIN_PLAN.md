# SubEtha Chat on its own subdomain

> The chat web app moves from `subetha.us/chat/` to `chat.subetha.us`, with its own deploy. The
> code stays in this repository, and chat keeps using SubEtha through its public API.

Status: **planned**, not built. The owner chose this on 2027-01-01 over a separate repository and
over an unrelated domain. It replaces decision C9 in [CHAT_PLAN.md](CHAT_PLAN.md) §11 once built.
Tasks: `^chat-origin` in [TASKS.md](TASKS.md).

**The goal** (owner, 2027-01-01): "ensure SubEtha remains a general purpose messaging platform that
isn't too closely tied or tailored to supporting Slack like features." This move serves it by making
chat an ordinary app on the public API. It doesn't reach the goal by itself: most of chat is in the
relay (§9).

## 1. What moves and what stays

| Moves to `chat.subetha.us` | Stays on `subetha.us` |
|---|---|
| The web app (`apps/chat`) and its icons, manifest and service worker | The chat API (`/v1/chat/*`), live streams, files (`/file/*`) |
| | MCP tools, the CLI, the language server, the chat bridge |
| | The console, docs, and approval pages (`/chat-link`, `/chat-bridge`) |
| | Invite links (`/join/@ws/<code>`), which also answer agents and curl |

**Out of scope:** a separate repository, an unrelated domain, moving the chat API, and signing in
through the devicebasedauth.org frame.

## 2. Decisions

| # | Decision |
|---|---|
| O1 | Production is `https://chat.subetha.us`, staging is `https://chat-staging.subetha.us`. Both are in the zone the deploy token already covers. |
| O2 | Paths don't change: `https://chat.subetha.us/chat/@acme/general/<ID>`. The permalink grammar (spec/chat.md §7), SDK, CLI, language server and test vectors then work on any host. `/` redirects to `/chat/`. |
| O3 | The app takes the relay's address at build time; empty means "the origin I am on". A self-hosted relay can still serve everything from one origin, and that stays the default for `pnpm dev:local`. |
| O4 | The relay takes `CHAT_ORIGIN`; unset means `BASE_URL`. Every chat link the relay makes goes through one function that uses it. |
| O5 | Every way of signing in stays in the console. Chat gets its session by a one-time handoff (§3), so the chat origin never runs Clerk and never sees an admin credential. |
| O6 | Chat's session has less than admin rights (§3.2). The owner approved it on 2027-01-01 as a deviation from PRINCIPLES.md §8.3.3, recorded in [AGENTS.md](AGENTS.md). |
| O7 | The app is a Worker with static assets only. It has no code, bindings or secrets. |
| O8 | The old address keeps working beside the new one until the owner has moved over (§6). After that, `/chat/*` redirects permanently, keeping path and query. |
| O9 | What this move adds to the relay is for any app, not for chat: the handoff, its sessions and the new scope know nothing about chat, which is one entry in the relay's configuration. Code that does know chat goes only in `src/chat` and the workspace objects. |

## 3. Signing in

Today chat reads the console's saved token, which works only because both are on one origin. That
token is an admin token. Chat also runs Clerk itself.

### 3.1 The handoff

1. Chat makes a random `state` and a `verifier`, keeps both in `sessionStorage`, and opens
   `https://subetha.us/console/#app=chat&state=…&challenge=<SHA-256 of verifier>`.
2. The console signs the person in if needed, by any method, including the "are you new here?" step.
3. The console calls `POST /v1/app-sessions/code` with its own credential and the challenge. The
   relay stores the code's hash for 60 seconds, single use, and answers with the code.
4. The console goes to the app's own address with `#session=1&code=…&state=…`. The relay's
   configuration lists each app's id, address and scopes; a link can only name the id, so the
   console can't be used to send a code elsewhere.
5. Chat clears the fragment, checks `state`, and exchanges code and verifier at
   `POST /v1/app-sessions` for its session. It then returns to the page it started from.

A stolen code is useless without the verifier. A link carrying someone else's code fails the
`state` check, as in the console's own sign-in (`apps/site/public/console/signin.js`).

### 3.2 What the session may do

It is a row in `tokens`, listed under Tokens with the app's name, that lasts at most 30 days and
holds the scopes configured for the app. Chat's are `topics`, `publish`, `subscribe`, and a new one,
`notify:<topics>`, the API-token form of the `subetha:notify` grant that devicebasedauth.org devices
already have. It can't create tokens or
devices, spend on anything but messaging, or change the account.

| Chat feature | Route | Today | With the session |
|---|---|---|---|
| Rooms, messages, search, invites, feeds, webhooks, policy | `/v1/chat/*` | `topics` and topic scopes | the same |
| See and route notifications | `GET /v1/endpoints`, `/v1/subscriptions` | admin | `notify`: endpoints readable with masked addresses; subscriptions only on topics the scope covers |
| Push to this browser | `POST /v1/endpoints`, `DELETE` | admin | `notify`: only `webpush`, and only endpoints this session made |
| Invites that carry credit | `POST /v1/chat/:ws/invites` | admin | stays admin: chat links to the console |
| Joining as a new account | `POST /join/:ws/:code` | returns an admin token that chat stores | chat shows that token once and stores only a session made with it |

The owner approved chat notifications, not routing for every topic. Member inboxes are
`@<workspace>/m-<handle>_inbox`, which the scope grammar (spec §1.4) can't single out today. Phase 2
extends the grammar for it, or asks the owner before giving chat anything wider.

### 3.3 Ending it

- The session records the sign-in it came from. Signing out of the console or of chat ends both, as
  today, which matters on shared browsers (`^md-signout`).
- It copies `signin_dba_account` and `signin_dba_sid`, so revoking the device at
  devicebasedauth.org ends it too (`^md-dba-session`).
- A Google or GitHub sign-in is ended by the console: chat's Sign out goes there to finish.
- Chat keeps its token under its own storage key. On a one-origin relay, chat and the console would
  otherwise overwrite each other's.
- `CLERK_AUTHORIZED_PARTIES` must **not** gain the chat origin. Its absence is what stops a page
  there from using a Clerk session at the relay.

## 4. Changes by area

**App (`apps/chat`), SDK**
- One `relayOrigin` replaces `location.origin` wherever it means the relay: the clients, file and
  thumbnail URLs, the calendar URL. `location.origin` stays where it means the app's own links.
- Links to `/console/` and `/docs/` become absolute, built from the relay's address.
- A pasted or clicked chat link counts as internal on either origin, so old messages keep working.
- `sdk/js/src/browser-push.ts` and `reports/own-page.ts` assume the page is on the relay; both take
  the relay's address.
- Icons and `sw.js` are copied into the build. The Clerk code in `src/auth.ts` goes with phase 2;
  until then it runs only where the relay serves the app.

**Relay (`workers/api`)**
- `CHAT_ORIGIN`, and one `chatUrl()` for the links now built from `BASE_URL`: history, feeds,
  webhooks, reminders, calendar, command and inbox notifications, join answers (about 20 places).
  Feed item ids keep the old address, or feed readers would show every item again as new.
- `/join/@ws/<code>` keeps its JSON, text and link-preview tags. For a browser it serves its plain
  page (`standalonePage`, already the fallback) and moves on to the same path on `CHAT_ORIGIN`.
- A migration and routes for §3, in `spec/openapi.yaml`, with the `notify` scope in the spec and SDK.
- Cross-origin calls already work: the relay answers any origin, and no API sign-in uses cookies.

**Hosting**
- `apps/chat/wrangler.jsonc`: static assets, single-page fallback, two custom domains.
- Headers written at build time, since they name the relay. The policy allows scripts only from the
  app; connections to the relay (https and wss) and to R2 for direct uploads; images and media from
  the relay and the emoji CDN; no framing; no referrer.
- If direct uploads to R2 are on, the bucket's CORS rule must allow the chat origin.

**Deploy (`deploy.yml`)**
- A first job works out what changed. Relay and chat each go to staging, then production.
- Chat runs after the relay when both changed, so the app never calls a route that isn't there yet.
  A chat-only push skips the relay and its database migrations, and the reverse.
- `sdk/js` or lockfile changes count as both.
- Chat's smoke test loads the app and makes a cross-origin call to the relay.

**Tests**
- `e2e/serve.mjs` serves chat on a second port, which browsers treat as another origin. All chat
  browser tests run that way, and one short test covers the one-origin mode.
- New tests: a code used twice, late, or with the wrong verifier; a foreign `state`; every admin
  route refused to a chat session; both ends of signing out; redirects that keep path and query.

**Docs**
- docs/chat.md, chat-operations.md, self-hosting.md, api.md, legal/privacy.md,
  infra/cloudflare-zone.md, spec/chat.md §3.2 and §7, decision C9, and the deviation in AGENTS.md.

## 5. Phases

Each phase can ship by itself, and production looks the same to people until phase 4.

| Phase | Result | Waits for |
|---|---|---|
| 0. Approve (`^chat-origin-approve`) | Done 2027-01-01: the owner accepted O6 | — |
| 1. Separate the addresses (`^chat-origin-base`) | Done 2027-01-01: the app runs against a relay on another origin in browser tests, signing in with a pasted token | — |
| 2. Session handoff (`^chat-origin-signin`) | Chat signs in through the console with the limited session, still at `subetha.us/chat/` | 0, 1 |
| 3. Own deploy (`^chat-origin-deploy`) | `chat-staging.subetha.us`, then `chat.subetha.us`, live beside the old address | 2 |
| 4. Switch (`^chat-origin-switch`) | Links, invites and redirects point at the new address | 3, and the steps in §6 |

Phase 1 is most of the app work and is worth having even if the rest stops: it proves the app
depends only on the public API.

## 6. Moving over

Browsers keep storage per origin, so nothing in the old app's storage follows. Before phase 4, in
each browser that uses chat:

1. Send or discard unsent messages and drafts at the old address.
2. Turn off push at the old address, or notifications arrive twice.
3. Sign in at `chat.subetha.us`. It registers as a new device for encrypted rooms.
4. Open each encrypted room at the **old** address with the new one open, so that the old device
   seals the room keys to the new one. Check that old messages open at the new address.
5. Turn on push, and install the web app again if it was on a home screen.

Step 4 is the one that can lose something. If no other enrolled device (another browser, the CLI, a
chat bridge) holds a room's key when the old address goes, its encrypted history can't be read.

**Going back:** until phase 4, drop the new Worker. After it, unset `CHAT_ORIGIN`: the relay still
builds and serves the app itself for one release after the switch. The redirect is temporary (302)
for that time and permanent after, because browsers remember permanent ones.

## 7. Risks

| Risk | Answer |
|---|---|
| Every signed cross-origin request needs a browser check first (a CORS preflight), cached per URL for at most two hours in Chrome. Chat gets slower. | Measure on staging before phase 4: opening a workspace and switching rooms. If it shows, open the live stream first and combine the first loads. |
| A flaw in the chat page exposes its session. | It can read and post as the person, but not take the account. The page policy in §4 and a 30-day limit narrow it further. Today the same flaw exposes an admin token. |
| `notify` grows into admin. | It is checked by kind, owner and topic in the relay, with a test for every admin route. |
| Two ways to serve the app drift apart. | One build, one code path, and a one-origin browser test. |

## 8. Found on the way

Turning on signed posts in chat calls `POST /v1/devices`, which the relay retired (it answers 410),
so a browser without a saved key can't turn it on. It is a bug today and isn't part of this move:
`^chat-sign-posts-410`.

## 9. The larger question: chat inside the relay

This is separate from the move and waits for the owner: `^chat-core-boundary`.

Measured on 2027-01-01 in `workers/api/src`, without vendored code:

- Chat is about 9,500 of 32,500 lines: `src/chat` (4,900) and the workspace, search and topic-chat
  objects (4,600).
- About two dozen files outside those name it. Some only list chat among other things (the account
  export, the cron, closing or moving an account). The ones that matter are the core of messaging:
  every topic object creates chat tables and holds chat access and rate limits
  (`durable/topic.ts`, `topic/publish.ts`), and publishing any message may look up whether its topic
  belongs to a workspace (`publish-routes.ts`).
- The envelope has a `chat` header, which the spec defines as an optional profile (spec/README.md).

| Option | What it means | Cost |
|---|---|---|
| **A. A boundary in the relay** | Core code stops importing chat. Topics offer general hooks (check an event, who may read, keep a projection) and chat plugs into them. A check in `check:architecture` fails if the core imports chat again. | Moderate; no change for users |
| **B. Chat as its own service** | After A, the chat API, workspaces and search become a second Worker that uses SubEtha like anyone else. | Large: data to move, double metering, and missing general features such as group membership |
| **C. Leave it** | Chat stays a built-in profile. | None; the core keeps growing with chat |

Recommended: A. It serves the goal directly, B needs it first, and the hooks would be there for
other kinds of app too.
