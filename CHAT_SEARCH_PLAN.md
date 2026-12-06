# Chat search across workspaces — plan

> Let a person search every chat message they can read, in every workspace they belong to, for
> specific content, with qualifiers that narrow the search, from one API used by the chat app,
> the SDK, the CLI and the MCP tools. Messages in end-to-end encrypted rooms stay out of reach of
> the relay, so they stay out of search.

Status (2026-12-05): **Phases 1–5 implemented and tested** (§7.1–§7.5); §10's questions are
settled (S9–S11). Still open: a check that no existing account or workspace is named `search` in
staging and production. Decisions are marked **[S n]** and collected in §9.

## 1. What exists today

Phase 8 of [CHAT_PLAN.md](CHAT_PLAN.md) shipped search **within one workspace**
([spec/chat.md §10.2](spec/chat.md#102-search), [docs/chat.md](docs/chat.md#search-and-export)):

| Piece | Where |
|---|---|
| Query language: words, `"phrases"`, `-word`, `prefix*`, `in:#ch`, `from:@x`/`from:me`, `on:`/`before:`/`after:`/`during:`, `has:link`, `has:file`, `is:thread` | `sdk/js/src/chat/search.ts` (`parseSearchQuery`, `searchMatch`) |
| `GET /v1/chat/{ws}/search?q&sort&limit&cursor` | `workers/api/src/chat/history.ts` (`searchWorkspace`) |
| Who may search what: channels they can see, DMs they're in, where the `search` mechanism applies; a token's subscribe scopes | `WorkspaceDO.searchScope` (`durable/workspace.ts`), `tokenCanRead` |
| The index: one `SearchDO` per workspace, FTS5 over `docs(id, room, thread, kind, author, handle, time, flags, text)`; rowid = message ms × 1024, so rowids sort by time across workspaces | `durable/search.ts` |
| Feeding the index: an outbox in each room's TopicDO, a one-time backfill flag `search_backfilled` | `durable/topic-search.ts`, `durable/topic.ts` (`chatHousekeeping`) |
| Encrypted messages never indexed (`searchDocOf` returns null when `enc` is set) | `durable/topic-search.ts` |
| Clients: `ChatClient.search`, `subetha chat search WS …`, `/search`, `chat_search` (MCP), search feeds, the sidebar box and `SearchPanel` in the app | `sdk/js/src/chat/client.ts`, `chat-cli.ts`, `mcp-chat.ts`, `apps/chat/src/app.tsx`, `store.ts` |
| Tests | `workers/api/test/chat-search.test.ts`, `sdk/js/test/chat-search.test.ts`, `e2e/tests/chat-search.spec.ts`, `workers/api/test-scale/` |

What's missing: one search over **all** the workspaces a person is in, and the qualifiers
below. Per-workspace search stays, and the new qualifiers work in both modes **[S1]**.

## 2. Goals and constraints

- **Access is exactly what the person can read today.** No new path reads a room: each
  workspace still decides scope with `searchScope`, and each SearchDO only searches the rooms it's
  given. A token searches only workspaces and rooms its subscribe scopes cover; DBA grants are
  checked per workspace, as `requireReader` does now.
- **Encrypted rooms are never searched by the relay.** Nothing changes in what's indexed for
  them. The app says so where results are shown (§6). Searching encrypted rooms on the device
  (through a chat bridge or the browser's own keys) is out of scope (§8).
- **One query language everywhere.** Qualifiers live in `q`. The SDK gets a
  `formatSearchQuery()` so structured callers (MCP tool arguments, UI filter chips) build the same
  text the box takes, and the relay has a single parse path.
- **Billing stays per workspace [S3].** Each workspace's owner pays `chat_search_query` for
  their workspace's part, as now. A workspace whose index rent is unpaid, or where search is off
  for the caller, is skipped and named in the response rather than failing the whole search.
- **Bounded fan-out.** A search touches at most `MAX_SEARCH_WORKSPACES` (proposed 50)
  workspaces, at most 8 at a time.

## 3. The API

### 3.1 Search across workspaces

```
GET /v1/chat/search?q=…&sort=recent|relevant&limit=20&cursor=…
→ {"results": [{"workspace", "id", "channel"|"dm", "thread"?, "kind", "time",
                "from": {"account", "handle"?}, "snippet", "marks", "permalink"}],
   "has_more", "cursor"?, "sort", "query",
   "searched": ["acme", "home"],
   "skipped": [{"workspace", "reason": "search_off"|"insufficient_balance"|"unavailable"|"too_many"}]}
```

- Same result shape as §10.2 plus `workspace` on each result, and `searched`/`skipped` so the
  app can say "3 workspaces searched; @old skipped (search unpaid)".
- **Which workspaces:** the member's workspaces as `GET /v1/chat/workspaces` lists them
  (including an AI client's linked members), narrowed by `in:@ws` and by a token's scopes. Pull
  the list logic out of `chat/routes.ts` into one helper both routes use.
- **Path [S5]:** `/v1/chat/search` sits next to `/v1/chat/workspaces`, so `search` has to become
  a reserved handle (`RESERVED_HANDLES` in `accounts.ts`). Phase 1 checks D1 for an existing
  account or workspace named `search` first. If one exists, use `/v1/chat/workspaces/search`
  instead.
- Errors: a query that can't be read is `400` as now. A qualifier that names nothing in **any**
  searched workspace (`in:@nosuch`, `from:@nobody`) is `400`. One that matches only some
  workspaces just narrows the search to those (§4.2).

### 3.2 Merging results

- **`recent`** (default): an exact k-way merge on rowid, which is time-ordered and comparable
  across SearchDOs. Each queried workspace returns up to `limit` hits, the relay keeps the newest
  `limit`, and the next cursor holds, per workspace, the rowid of the last hit *taken* from it
  (or its previous position if none was taken), plus which workspaces are exhausted.
  Exhausted workspaces aren't queried again, so they aren't charged again.
- **`relevant`**: BM25 scores from separate FTS5 indexes aren't strictly comparable (each has its
  own term statistics). SearchDO returns `bm25(fts)` with each hit. The relay merges on the score,
  breaking ties by recency, and keeps a per-workspace offset in the cursor; it pages up to the
  same 1,000-result depth overall. Documented as "approximate across workspaces". Good enough
  for a chat search box; a global index is out of scope (§8).
- **Cursor:** base64url JSON `{v:1, h:<hash of q+sort>, ws:{acme:"r…", home:"o40"}, done:[…]}`.
  A cursor from a different query is `400`. Access is re-checked on every page, so a forged
  cursor can only move positions within rooms the caller may already read.

### 3.3 Per-workspace search

`GET /v1/chat/{ws}/search` stays as it is, picks up the new qualifiers (§4), and accepts
`in:@{ws}` (ignored when it names the workspace itself; `400` if it names another).

## 4. Qualifiers

### 4.1 New qualifiers [S2]

| Write | Finds | Index change |
|---|---|---|
| `in:@acme` | in that workspace (repeat for any of several) | none: picks workspaces |
| `in:@acme/#ops` | that channel in that workspace | none |
| `is:dm`, `is:channel` | only DMs; only channels | none: `searchScope` filters rooms by kind |
| `with:@ana` | DMs (1:1 and group) whose members include @ana; repeated, DMs that include every one **[S7]** | none: WorkspaceDO resolves the DM rooms |
| `mentions:@ana`, `mentions:me` | messages that mention that member by handle | **yes**: new `doc_mentions` table |
| `to:me` | messages that mention me, or `@here`/`@channel`/`@everyone` in rooms I'm in | **yes**: same table, keywords stored too |
| `has:image`, `has:video`, `has:audio`, `has:pdf` | with an attachment of that kind (from its `type`; from the name's extension when `type` is missing) | **yes**: new flag bits |
| `is:root` | top-level posts, not replies | none: `flags & REPLY = 0` |
| `is:system` | system messages | none: `kind` column |

Qualifiers of different kinds AND together. Repeats of one kind OR together, as `in:` and
`from:` do now, except `with:` **[S7]**. `in:#ops` without a workspace means "#ops in any searched workspace that has
one".

### 4.2 Handles are per workspace

`from:@ana`, `with:@ana` and `mentions:@ana` are resolved **in each workspace**: a different
person may hold @ana in another workspace, and the same person may use different handles.
`from:me` / `mentions:me` / `to:me` resolve to the caller's own handle in each workspace, which
is what people expect. The app's filter chips (§6) offer handles from the workspaces in scope.
Matching one person across workspaces by account id (`from:` someone's account) is possible, since
`docs.author` holds the account, but it's left out for now: it would reveal which handles share an
account **[S6]**.

### 4.3 Index changes

- `SearchDoc` gains `mentions?: string[]` (from `chat.mentions`, spec §3.2: handles and the
  three keywords) and new `flags` bits: `IMAGE = 8`, `VIDEO = 16`, `AUDIO = 32`, `PDF = 64`.
- `SearchDO` schema: `CREATE TABLE doc_mentions (rowid INTEGER NOT NULL, handle TEXT NOT NULL,
  PRIMARY KEY (handle, rowid)) WITHOUT ROWID`, maintained in the same transaction as `docs`
  (puts replace a doc's rows; deletes remove them). An index schema version lives in `kv`.
- **Backfill:** replace the boolean `search_backfilled` with `search_index_version`. Rooms
  below version 2 re-queue puts for their hot messages from the alarm, in batches. Archived
  messages are re-read from their NDJSON segments, a few segments per alarm. Until that
  finishes for a room, `mentions:`/`to:`/`has:image…` may miss its older messages; the app
  shows nothing different, and the docs say "messages from before <date> may take a day to
  become findable by these filters".
- Re-indexing a message that's already in the index isn't charged `chat_search_index` again.
  Only a new id is charged.

## 5. SDK, CLI, MCP, commands

- **SDK:** extend `ChatSearchQuery` (`workspaces`, `inQualified`, `rooms: "dm"|"channel"`,
  `with`, `mentions`, `to`, new `has`/`is` values), `parseSearchQuery`, and `searchIsEmpty`. Add
  `formatSearchQuery(q)`, its inverse, with a round-trip property test.
  `ChatClient.searchAll(q, o)` calls `/v1/chat/search`. Types: `ChatSearchResult.workspace?`,
  `ChatSearchPage.searched?/skipped?`.
- **CLI:** `subetha chat search QUERY…` with no workspace searches all of them;
  `subetha chat search WS QUERY…` keeps working. Results print `@ws #channel` first.
- **MCP:** `chat_search` makes `workspace` optional (omitted → all workspaces) and documents the
  new qualifiers in its description. The bridge's MCP server (`chat/bridge.ts`) isn't changed:
  it reads encrypted rooms and has no server search.
- **`/search` command:** stays per-workspace (it runs inside one) and picks up the new
  qualifiers. **Search feeds** stay per-workspace (§8).
- `spec/tools.json`, `llms.txt` and the generated vectors are updated with the tool change.

## 6. The chat app [S4]

- **Scope toggle.** `SearchPanel` gets a two-way toggle under the query, **This workspace** /
  **All workspaces**, remembered in `sessionStorage`. The sidebar box searches the current
  workspace by default, as now. The Home view (no workspace open) gets a search box that always
  searches all workspaces.
- **Results.** In all-workspaces mode each row shows `@workspace · #channel` (or the DM's
  people) before the author. Opening a result switches workspace and opens the message in place
  (permalinks already carry the workspace). A one-line note under the results lists
  `skipped` workspaces with their reason, and a muted line says "Encrypted rooms aren't
  searched" when the caller is in any encrypted room in scope.
- **Filter chips.** A row of chips above the results builds qualifiers without typing:
  Workspace, In (channel), From, With (DM), Mentions me, Has (link/file/image/pdf), Date. Each
  chip writes its qualifier into the query text via `formatSearchQuery`, so the box, the URL and
  the chips agree, and anything typed by hand shows up as chips. `SEARCH_HELP` lists the new
  qualifiers.
- **Routing.** Searches get a URL (`/search?q=…&scope=all`, and `/{ws}/search?q=…`) so Back
  works and searches can be shared. `route.ts` and `applyRoute` learn it.
- **Feed of this search** shows only in This-workspace mode.
- **Accessibility.** The toggle is a radio group like the sort toggle. Each result's
  `aria-label` names the workspace. The `skipped` note is a polite live region.

## 7. Phases

### 7.1 Phase 1 — Query language and per-workspace qualifiers that need no index change (done)

Done: `parseSearchQuery` reads `in:@ws`, `in:@ws/#ch`, `with:`, `is:root`, `is:system`, `is:dm`,
`is:channel` (`workspaces`, `places`, `with` on `ChatSearchQuery`). `formatSearchQuery` writes a
query back, and round-trip tests check it. `searchPlacesIn(query, ws)` says where a query looks in
one workspace; the relay and search-feed creation use it. `WorkspaceDO.searchScope` takes `{in,
from, with, kinds}`. SearchDO filters `is:root` and `is:system`. `search` is reserved in
`RESERVED_HANDLES`; **still to do:** confirm no account or workspace in staging or production
already has that handle. Phase 4 adds `mentions:`, `to:` and the `has:` file kinds to the parser,
so until then they're still `400`s.

Planned:
`parseSearchQuery`/`formatSearchQuery` for the qualifiers in §4.1 that need no index change. `searchScope` handles
`is:dm`, `is:channel`, `with:`, `in:@ws`, `in:@ws/#ch`. SearchDO handles `is:root`,
`is:system`. Spec §10.2 and docs tables. Check that no account or workspace is named `search`,
then reserve the handle.
*Done when:* SDK parser tests (including round trips) and `chat-search.test.ts` cases for each new
qualifier pass, including DMs the caller isn't in never showing up for `with:`.

### 7.2 Phase 2 — Cross-workspace API (done)

Done as planned, with these differences:
- A token's out-of-scope workspaces are neither searched nor named in `skipped`, so a token scoped
  to one workspace doesn't learn of the others **[S8]**.
- Skip reasons are `search_off`, `insufficient_balance`, `spend_cap_exceeded`, `too_many` and
  `unavailable`. The cursor also carries `skipped`, so both lists stay the same on every page.
- The CLI uses `subetha chat search --all QUERY…`, since `search WORD` alone can't tell a
  workspace from a query word.
- A qualifier unknown in every workspace is checked after asking each workspace for its rooms and
  before any SearchDO query, so a `400` costs the owners nothing.
- The route is registered before `/v1/chat/:ws` (`registerCrossSearchRoute`).

Planned:

Workspace-list helper; `searchAcross()` in `chat/history.ts` with bounded fan-out, `recent`
merge, `relevant` merge (SearchDO returns `score`), composite cursor, `skipped`. OpenAPI
(`spec/openapi.yaml`), errors, `ChatClient.searchAll`, CLI, MCP `chat_search`.
*Done when:* tests cover: two workspaces interleaving correctly by time across 3+ pages; a
workspace with search off, one with unpaid rent and one the token can't read are each skipped and
named, and the last never appears in `searched`; a cursor reused with another query is rejected;
exhausted workspaces aren't charged on later pages; a removed member stops seeing a workspace on
the next page; encrypted-room messages never appear.

### 7.3 Phase 3 — App (done)

Done as planned, with these differences:
- Search addresses ride on the page they're on: `?search=…&scope=all&sort=relevant` on any chat
  page, or `/chat/?search=…` from Home. Existing search feeds already link to
  `/chat/@ws?search=…`, so their links keep working.
- Chips come from the query text, and removing one takes out only its own words, so the rest of
  the query (mistakes included) stays as typed. Filters are added from one **＋ Filter** menu,
  grouped by kind. **Mentions me** comes with Phase 4.
- The encrypted-rooms note shows in all-workspaces mode, and in one workspace when it has
  encrypted rooms.

Planned:

Scope toggle, Home search box, result rows with workspace, skipped/encrypted notes, search
URLs, filter chips.
*Done when:* `e2e/tests/chat-search.spec.ts` has an all-workspaces case (two workspaces, open a
result in the other one, Back returns to the results) and a chips case (chip → query text →
results; typed qualifier → chip).

### 7.4 Phase 4 — Mentions and file kinds (done)

`SearchDoc.mentions`, flag bits, `doc_mentions`, schema version, hot and archive backfill,
no re-charge on re-index; `mentions:`, `to:`, `has:image|video|audio|pdf`.

Done as planned, with these details:
- `to:` takes only `me` (`ChatSearchQuery.toMe`); anything else is a `400`. It follows the
  reading in §10: mentions of you, plus `@here`/`@channel`/`@everyone` in rooms you're a member
  of (the WorkspaceDO passes those rooms; a public channel you haven't joined doesn't count).
- `mentions:here`, `mentions:channel` and `mentions:everyone` match the keywords themselves.
  Repeated `mentions:` OR together; `mentions:` and `to:me` AND, like other kinds.
- Repeated `has:` values all apply (AND), as `has:link has:file` already did.
- The index version lives in each room's kv (`search_index_version`), not in the SearchDO: the
  room is what has to re-send. The old `search_backfilled` reads as version 1. Re-sends use a new
  outbox op, `reput`, which the SearchDO applies only to ids it already has. A room never
  indexed puts its hot messages as before. The re-index runs a batch per alarm (2,000 hot
  messages, then 4 archive segments) and keeps the alarm at one minute until done; an idle room
  starts at its next publish. A segment that can't be read is skipped and logged.
- `SearchDO.index()` returns `added`, and rooms charge `chat_search_index` only for that, so
  edits are no longer charged either (an edit that brings back a message the index had dropped
  is a new id and is charged).
- `doc_mentions` has a second index on `rowid` so deletes and replacements don't scan it.
- The scale suite seeds 1% of messages with an @mention and times `mentions:me`
  (`search_mentions`, target 250 ms).
*Done when:* tests cover edits that add or remove a mention (and delete) updating `doc_mentions`;
backfill of a room with hot and archived messages; billing unchanged for re-puts. The
`test-scale` suite still meets the Phase 8 targets with `mentions:me` on the 1M-message channel.

### 7.5 Phase 5 — Close the open questions (done)

Settle §10: measure search across workspaces at 10 and 50 workspaces in `test-scale` and fix
`MAX_SEARCH_WORKSPACES` from it; record the answers on charging empty parts and on `to:me`.
*Done when:* `test-scale/chat-fanout.scale.ts` times newest-first and relevance searches across
10 and 50 workspaces against targets, checks the workspaces past the limit are skipped as
`too_many`, and §9/§10 and the docs say what was decided.

Done. Local workerd, 55 workspaces (5 past the limit), medians of 7 runs:

| Messages each | 10, newest | 10, relevance | 50, newest | 50, newest, page 2 | 50, relevance |
|---|---|---|---|---|---|
| 5,000 | 32 ms | 36 ms | 120 ms | 187 ms | 151 ms |
| 50,000 | 27 ms | 79 ms | 109 ms | 120 ms | 345 ms |

Targets are 250 / 500 / 1,000 / 1,000 / 1,500 ms. Time grows about linearly with the number of
workspaces (8 asked at once), and newest-first barely depends on index size. Relevance does: the
first, cold run over 50 workspaces of 50,000 took 4.9 s (later runs 0.3 s), since BM25 ranks
every match in each index. All of these Durable Objects share one thread locally, so production
should do better. 50 stays the limit (S11).

Phases 1 and 4 are independent of each other; 2 needs 1; 3 needs 2 (and shows Phase 4's
qualifiers once they land).

## 8. Out of scope

- **Encrypted rooms.** Searching them would need the device to index decrypted messages
  locally (in the browser or in a chat bridge). That's a separate design: where the local index
  lives, how it's protected, and how bridges expose it.
- **Cross-workspace feeds.** Feed tokens are scoped to one workspace and each fetch is charged to
  the feed's creator; a feed across workspaces needs its own token and billing design.
- **A global index or exact cross-workspace relevance.** Per-workspace SearchDOs keep data and
  billing within each workspace's boundary; merged BM25 is approximate by design.
- **Semantic search** (CHAT_PLAN C8, "later").
- **Searching by account across workspaces** (§4.2, **[S6]**).

## 9. Decisions

| # | Decision |
|---|---|
| S1 | Both: a new cross-workspace search, and new qualifiers that work in per-workspace and cross-workspace search alike. |
| S2 | New qualifiers: workspace (`in:@ws`, `in:@ws/#ch`), room type and DM partner (`is:dm`, `is:channel`, `with:`), mentions (`mentions:`, `to:me`), file and message kind (`has:image/video/audio/pdf`, `is:root`, `is:system`). Not pinned or reactions. |
| S3 | Each workspace's owner pays `chat_search_query` for their workspace's part; unpaid or off workspaces are skipped and named. |
| S4 | App: the sidebar box keeps searching the current workspace, with a This workspace / All workspaces toggle in the results panel; Home searches all workspaces. |
| S5 | `GET /v1/chat/search`, reserving `search` as a handle, unless an account or workspace already uses it (then `/v1/chat/workspaces/search`). |
| S6 | Handles resolve per workspace; no account-based matching across workspaces for now. |
| S7 | Repeated `with:` means DMs that include every one named, so a group DM can be found. A DM can include several people, unlike a message's one channel or author. |
| S8 | A token searches only the workspaces its scopes cover, and the others aren't listed in `skipped`. |
| S9 | Every workspace asked for a page is charged one `chat_search_query`, even if its part finds nothing: the query costs the same either way. |
| S10 | `to:me` is mentions of the caller plus `@here`/`@channel`/`@everyone` in rooms they're a member of. "DMs to me" is `is:dm`. |
| S11 | `MAX_SEARCH_WORKSPACES` stays 50, from Phase 5's measurements (§7.5). |

## 10. Open questions

None. Phase 5 settled the last three: `to:me` (S10), charging empty parts (S9) and
`MAX_SEARCH_WORKSPACES` (S11). Revisit S9 if owners of workspaces with many members notice the
charges for searches that find nothing there.
