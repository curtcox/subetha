# subetha

## Ecosystem principles

This repository is part of the 256t ecosystem and follows
[PRINCIPLES.md](https://github.com/curtcox/Tools-for-pages-with-state-in-URL-fragments/blob/main/PRINCIPLES.md).
Where these instructions and the principles disagree, the principles win unless a deviation below
says otherwise. Do not add an undeclared deviation: if a task needs one, ask the owner, and record
it here once approved (PRINCIPLES.md §13).

### Deviations

From the first audit against the default branch on 2026-12-09. Each entry is backed by evidence in
this repository; rules not yet checked are listed separately. Remove an entry when it is fixed.

- **§4.2.1, §4.2.3** The generator measures margin as `(p − cost)/p` without `k`
  (`pricing/src/generate.ts`), so the CI floor passes prices that fail on kept revenue. With
  k = 0.92, 12 SKU-tier pairs fall under 15%: `site_event` is 9.1% at every tier, and US/international
  SMS, MMS, voice, WhatsApp and `guarded_voice_hosted_minute` fall to 10.9–13.7% at the volume tier.
  Live international prices (`livePriceMicros`) use the same check. Plan: apply `k` in both, and
  reprice the failing SKUs and tiers.
- **§4.2.2** On kept revenue, 100 of 147 SKU-tier pairs are above 50% (for example `deliver_mcp` at
  about 87% and `publish` at about 73%). None is listed with a reason, and CI does not warn above the
  ceiling. Plan: add a CI warning and a list of SKUs over the ceiling with reasons, and lower markups
  or `floor_usd` additions.
- **§4.1.3** Device and endpoint rent is "billed weekly in arrears", with no reservation
  (`workers/api/src/cron.ts` `meterRent`). Plan: reserve rent per period in advance, or bill it
  from usage inside a hold (§4.1.7).
- **§3.1.1, §10.4** No documented export covers the whole account; only chat has export routes.
  docs/legal/privacy.md promises export "from the console", but the console has none, and its
  retention values are still placeholders. Plan: add a self-serve `GET /v1/export` and fix the
  privacy draft.
- **§4.3.1, §4.3.3, §4.3.4, §4.3.5** There is no loss budget and no Cloudflare spending cap or
  billing alert; circuit breakers cover telephony only. There is also no reserve target, no
  published books and no review log. Plan: state the budget, document caps and alerts, and add a
  reserve model, books and a review log.
- **§4.1.7** Daily jobs check Twilio's prices and provider divergence, but meters are never
  reconciled against the Cloudflare or Twilio invoice. Plan: reconcile against provider invoices
  and feed any gaps into costs.yaml.
- **§4.2.2a** Since the move to tally there is no top-up fee, and the $55.65 of monthly fixed costs
  (`pricing/fixed-costs.yaml`) are covered by SKU margins (`pricing/src/generate.ts`). Plan: recover
  them through tally's top-up fee once it exists, and take them out of the per-action margin.
- **§4.1.6** `GET /v1/prices` has no operator or platform label, and docs/self-hosting.md does not
  say to regenerate prices from the instance's own costs. Plan: add the labels and that step.
- **§8.3.2** The browser SDK is served at the mutable, unversioned `https://subetha.us/sdk.js`
  without SRI. Plan: publish immutable `/sdk/vX.Y.Z/sdk.js` paths with integrity hashes.
- **§3.3.2** Clerk (`clerk.ts`, `clerk-link.ts`) is not behind an adapter, although delivery
  senders are pluggable. Plan: add a sign-in-provider adapter.
- **§11.4** Topic transforms (summarize, translate, classify) apply model output to every message
  once they are set up, and `classify` can raise priority, which can trigger paid escalation. Plan:
  owner to decide whether setup counts as the explicit action; if so, keep this entry as a
  permanent deviation.

Not yet audited: §3.1.1a, §3.3.3 (local mode without a Cloudflare login), §4.1.2, §4.3.2 outside
telephony, §5.7, §10.2, §10.5, §11.2, §11.3.
