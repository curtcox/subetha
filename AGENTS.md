# subetha

## Pushing

Every push to `main` deploys staging, then production (subetha.us) once staging's smoke test
passes (`.github/workflows/deploy.yml`). Work directly on `main`: commit and push without asking,
in small commits. There is one real user (the owner), and easy iteration matters more than keeping
the site up, so fix a broken deploy forward. Run `pnpm typecheck` and `pnpm test` before every
push. Use a branch or pull request only when the owner asks for one or a change needs their review
first. Release tags (`v*`) are not covered: ask before pushing one.

## Fix at the source

When a fact (a limit, price, SQL query, type, escaper) turns up in two places, move it to its
declared place and import it. Don't patch one copy.

## Keep the core general

SubEtha is a general-purpose messaging platform, and chat is one app on it. A feature goes in the
relay's core only if it is useful without a chat workspace. Chat's code is in `workers/api/src/chat`
and the workspace objects, and takes part in the core only through its profile
([CORE_BOUNDARY_PLAN.md](CORE_BOUNDARY_PLAN.md)). `pnpm check:architecture` refuses new uses of chat
in the core, and CI runs the tests on a relay without chat (`pnpm --filter @subetha/api test:core`):
mark a test that needs chat, in a file about something else, with `chatIt` or `hasChat`
(`workers/api/test/with-chat.ts`).

## Work tracking

Work is tracked in [TASKS.md](TASKS.md), a
[Tasklines](https://github.com/curtcox/todo/blob/main/docs/formats/tasklines.md) list:
the record of what is in progress and left. Finished tasks move to [TASKS-done.md](TASKS-done.md).
[PLAN.md](PLAN.md) and the `*_PLAN.md` files hold the design; their tasks link to them.
Run the installed command as `npx tasklines` (below as `tl`).
Use it instead of editing the list by hand when it can make the change: its edits are read back and refused if anything else would change.

1. At the start, `tl next --who claude` lists what you can do (a hook prints it).
   `tl show REF` explains a task.
2. Before working on a listed task, claim it: `tl start REF --who claude`. Commit
   the claim on its own.
3. Add a note for the next session only when there is something it needs:
   `tl note REF "…"`, one line.
4. Finish with evidence, in the commit with the work: `tl done REF --note "…"`.
   Or give it back with a reason: `tl release REF --who claude --note "…"`. Name
   the task's `^id` in the commit message.
5. New work found along the way: `tl add "Title" [fields]`, with `after:` or
   `needs:` if it waits on something. Don't start it unless asked.

- When the owner answers a decision task in a session, tick it and quote the answer. "Not now"
  is an answer too: `tl defer REF --until DATE`, or `--after NAME` for what it waits for.
- `[/]` means someone is working on it now. When work stops, release it and say what is left.
- Put notes in single quotes, or the shell replaces `$` and backquotes.
- Never tick a task assigned to someone else, or tagged `#external`; add a note
  instead. Tasks needing secrets, dashboards, payment or legal decisions are
  `who:curt`: prepare what can be prepared in code, then say what is left.
- Never use `--force` to get past a refusal without saying why in a note.
- Steps within one session stay in the session's own todo list, not here.
- Never put secrets in the list. Name what is needed: `needs:"npm token"`.
- Use `tl archive --all` to move eligible finished tasks. CI runs `tl check --strict`
  on the list and its archive, so both must stay free of warnings.

## Ecosystem principles

This repository is part of the 256t ecosystem and follows
[PRINCIPLES.md](https://github.com/curtcox/Tools-for-pages-with-state-in-URL-fragments/blob/main/PRINCIPLES.md).
Where these instructions and the principles disagree, the principles win unless a deviation below
says otherwise. Do not add an undeclared deviation: if a task needs one, ask the owner, and record
it here once approved (PRINCIPLES.md §13).

### Deviations

From the first audit against the default branch on 2026-12-09 and the follow-up audit of the
remaining rules on 2026-12-14. Each entry is backed by evidence in this repository. Remove an entry
when it is fixed.

- **§5.7, §10.5** (permanent, approved by the owner on 2026-12-15) Bearer or capability tokens appear
  in URLs where the other side can't send a header: `?auth=` (`workers/api/src/auth.ts`,
  `sdk/js/src/client-receive.ts` WebSocket URLs, `apps/chat/src/store/attention.ts` iCal feed URL),
  `/v1/chat/:ws/feeds/:token/:format` (also in `<link rel="self">`),
  `/v1/chat/me/feeds/:token/:format` (`workers/api/src/chat/personal-feeds.ts`; added with the
  owner's approval on 2026-12-15) and `/v1/chat/:ws/hooks/:token`
  (`workers/api/src/chat/integrations.ts`), and Azure `?code=` (`workers/api/src/ingest-azure.ts`).
  They serve ntfy clients, browser WebSockets, feed readers and webhook senders. Don't add others.
- **§8.3.3** (permanent, approved by the owner on 2027-01-01) SubEtha Chat on its own origin,
  `chat.subetha.us`, will hold a limited session of its own instead of going through the DBA frame
  ([CHAT_ORIGIN_PLAN.md](CHAT_ORIGIN_PLAN.md) §3). It lasts at most 30 days, ends with the sign-in it
  came from, and can message and manage chat but never create tokens or devices or change the
  account. It covers only that origin, and never an admin credential there.
- **§4.3.1, §4.3.3, §4.3.4, §4.3.5** The loss budget ($300 a year) and reserve target are set
  (`pricing/reserve.yaml`, [docs/books.md](docs/books.md)), and a daily spend cap trips the relay
  circuit, but no Cloudflare billing alert is confirmed and no month of books or review is published.
  Plan: the checklist in `infra/cloudflare-alerts.md` §4. Task: `^loss-budget`.
- **§4.1.7** Daily jobs check Twilio's prices and provider divergence, but meters are never
  reconciled against the Cloudflare or Twilio invoice. Plan: reconcile against provider invoices
  and feed any gaps into costs.yaml. Task: `^invoice-reconcile`.
- **§4.2.2** (permanent, approved by the owner on 2026-12-15) Global topic names (`topic_name*` in
  `pricing/costs.yaml`) are priced far above the 50% margin ceiling, and subetha.us keeps 25% of a
  resale, to discourage squatting ([NAMES_PLAN.md](NAMES_PLAN.md)). This covers no other SKU.
- **§11.4** (permanent, approved by the owner on 2026-12-15) Topic transforms (summarize, translate,
  classify) apply model output to every message once they are set up, and `classify` can raise
  priority, which can trigger paid escalation. Setting a transform up counts as the explicit action.

All rules in `PRINCIPLES.md` have been audited as of 2026-12-14 (§11.2 and §11.3 verified
conforming: zero AI provider keys stored; DBA broker credentials sealed with AES-256-GCM; all model
calls set explicit `maxTokens` and charge SubEtha's SKU before invoking the broker). Chat search by
meaning, added 2026-12-15, calls Workers AI through a binding (no key), caps the input at 2,000
characters a text, and reserves its SKU first.
