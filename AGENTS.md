# subetha

## Work tracking

Work is tracked in [TASKS.md](TASKS.md), a
[Tasklines](https://github.com/curtcox/todo/blob/v0.1.0/docs/formats/tasklines.md) list:
the only record of what is done, in progress and left.
[PLAN.md](PLAN.md) and the `*_PLAN.md` files hold the design; their tasks link to them.
Run the command line as `npx tasklines` (below as `tl`).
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

- Never tick a task assigned to someone else, or tagged `#external`; add a note
  instead. Tasks needing secrets, dashboards, payment or legal decisions are
  `who:curt`: prepare what can be prepared in code, then say what is left.
- Never use `--force` to get past a refusal without saying why in a note.
- Steps within one session stay in the session's own todo list, not here.
- Never put secrets in the list. Name what is needed: `needs:"npm token"`.
- CI runs `tl check --strict`, so the list must stay free of warnings.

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

- **§3.1.1a** `GET /v1/export` (`workers/api/src/export.ts`) provides a standalone JSON export (plus
  links to per-workspace `/v1/chat/:ws/export`), but does not produce or reference a cross-service
  256t composition manifest. Plan: add 256t export-bundle support once the ecosystem schema in
  `PRINCIPLES.md §14` is finalized. Task: `^export-bundle`.
- **§3.3.3** `wrangler dev` runs locally with no Cloudflare login (verified by CI `e2e` via
  `e2e/serve.mjs`), but the documented local mode (`docs/self-hosting.md`,
  `docs/samples/curl/local-dev.sh`, `pnpm --filter @subetha/api dev`) points `TALLY_ORIGIN` at
  `http://localhost:8790` without a running tally instance or `TALLY_KEY`, so `POST /v1/dev/bootstrap`
  with `credit_usd` returns `503 provider_unavailable` and paid calls fail closed with
  `ledger_unavailable`. Plan: add a standalone local dev launcher with an in-repo mock tally and
  update `docs/self-hosting.md` and `docs/samples/curl/local-dev.sh`. Task: `^local-mode`.
- **§4.1.2** Control-plane, billing, export, and ack routes (`/v1/account`, `/v1/tokens`,
  `/v1/topics`, `/v1/endpoints`, `/v1/subscriptions`, `/v1/devices`, `/v1/traces/:id`, `/v1/ack`,
  `DELETE /v1/keys`, `/v1/push/credentials`, `/v1/ingest-sources`, `/v1/balance`, `/v1/ledger`,
  `/v1/usage`, `/v1/audit`, `/v1/payments`, `/v1/export`, and unauthenticated discovery routes) are
  unmetered without a documented cost comparison, and `pricing/costs.yaml` still mentions `token ops`
  in `api_request`. Plan: document the cost comparison (each call costs ~0.3–1.3 µ$ vs ~14 µ$ for
  `AccountDO.charge` metering) for folding low-volume control-plane calls into SKU `overhead` and
  fix the `api_request` description. Task: `^unmetered-control-plane`.
- **§4.3.2** Outside telephony, three paths can incur cost before checking balance or fail open:
  `thumbnail()` (`workers/api/src/chat/media.ts`) invokes Cloudflare Images before calling `charge()`;
  `planDeliveries()` (`workers/api/src/routing.ts`) treats a null SKU as `cost: 0` even for non-edge
  transports; and `doPublish()` (`workers/api/src/app.ts`) writes `storeAttachment()` to R2 before
  verifying publisher funding. Plan: reserve/charge before transforming, refuse unmapped non-edge
  transports, and pre-check funding before writing R2 attachments. Task: `^fail-closed-cost`.
- **§5.7, §10.5** Bearer or capability tokens appear in URLs for protocol compatibility: `?auth=`
  (`workers/api/src/auth.ts`, `sdk/js/src/client.ts` WebSocket URLs, `apps/chat/src/store.ts` iCal
  feed URL), `/v1/chat/:ws/feeds/:token/:format` (also in `<link rel="self">`) and
  `/v1/chat/:ws/hooks/:token` (`workers/api/src/chat/integrations.ts`), and Azure `?code=`
  (`workers/api/src/ingest-azure.ts`); in addition, `samples/web/index.html` stores an API token in
  `sessionStorage` on the sample app origin instead of using the DBA frame. Plan: owner to decide
  which compatibility URL-token surfaces stay as permanent deviations vs migrate to header/frame
  auth. Task: `^url-secrets`.
- **§10.2** Three revocation paths do not take effect immediately: `DELETE /v1/tokens/:id`
  (`workers/api/src/app.ts`) invalidates KV cache but leaves open WebSocket/SSE streams connected;
  `POST /v1/dba/events` (`workers/api/src/site-event-producer.ts`) updates only `siteAuth`'s
  verifier cache (`dba.ts`), not `connectorAuth` (`connector.ts`) or `transform-keys.ts`'s broker
  verifiers (cached up to `statusTtl`, default 300 s); and `DELETE /v1/dba/link` (`dba.ts`) does not
  close open DBA device streams or stop active transforms/endpoint credentials for the unlinked DBA
  account. Plan: close streams on token revoke and DBA unlink, and fan out `/v1/dba/events` to all
  verifier caches. Task: `^prompt-revocation`.
- **§4.2.1, §4.2.3** The generator measures margin as `(p − cost)/p` without `k`
  (`pricing/src/generate.ts`), so the CI floor passes prices that fail on kept revenue. With
  k = 0.92, 12 SKU-tier pairs fall under 15%: `site_event` is 9.1% at every tier, and US/international
  SMS, MMS, voice, WhatsApp and `guarded_voice_hosted_minute` fall to 10.9–13.7% at the volume tier.
  Live international prices (`livePriceMicros`) use the same check. Plan: apply `k` in both, and
  reprice the failing SKUs and tiers. Task: `^apply-k`.
- **§4.2.2** On kept revenue, 100 of 147 SKU-tier pairs are above 50% (for example `deliver_mcp` at
  about 87% and `publish` at about 73%). None is listed with a reason, and CI does not warn above the
  ceiling. Plan: add a CI warning and a list of SKUs over the ceiling with reasons, and lower markups
  or `floor_usd` additions. Task: `^sku-ceiling`.
- **§4.3.1, §4.3.3, §4.3.4, §4.3.5** There is no loss budget and no Cloudflare spending cap or
  billing alert; circuit breakers cover telephony only. There is also no reserve target, no
  published books and no review log. Plan: state the budget, document caps and alerts, and add a
  reserve model, books and a review log. Task: `^loss-budget`.
- **§4.1.7** Daily jobs check Twilio's prices and provider divergence, but meters are never
  reconciled against the Cloudflare or Twilio invoice. Plan: reconcile against provider invoices
  and feed any gaps into costs.yaml. Task: `^invoice-reconcile`.
- **§4.2.2a** Since the move to tally there is no top-up fee, and the $55.65 of monthly fixed costs
  (`pricing/fixed-costs.yaml`) are covered by SKU margins (`pricing/src/generate.ts`). Plan: recover
  them through tally's top-up fee once it exists, and take them out of the per-action margin. Task: `^fixed-costs`.
- **§11.4** Topic transforms (summarize, translate, classify) apply model output to every message
  once they are set up, and `classify` can raise priority, which can trigger paid escalation. Plan:
  owner to decide whether setup counts as the explicit action; if so, keep this entry as a
  permanent deviation. Task: `^transform-consent`.

All rules in `PRINCIPLES.md` have been audited as of 2026-12-14 (§11.2 and §11.3 verified
conforming: zero AI provider keys stored; DBA broker credentials sealed with AES-256-GCM; all model
calls set explicit `maxTokens` and charge SubEtha's SKU before invoking the broker).
