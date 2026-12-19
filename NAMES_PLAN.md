# Global topic names

> Names like `subetha.us/doorbell`, bought from subetha.us and sold between accounts.

Status: **built**. Selling between accounts is switched off in production (`NAME_RESALE`) until its
payment terms are settled (TASKS.md `^names-resale`). The owner decided on 2026-12-15 (`^q6`): users
may buy vanity topic names and sell them to each other, and buying one is priced to be highly
profitable to SubEtha, out of line with the other policies, to discourage squatting.

The grammar is in [spec/README.md](spec/README.md) §1.2.1, the API in
[spec/openapi.yaml](spec/openapi.yaml) (`/v1/names`), the code in `workers/api/src/names.ts`.

## Decisions

| # | Decision |
|---|---|
| N1 | A global name is 3 to 64 characters of `a-z 0-9 - _`, starting and ending with a letter or digit, and never starting with `t_` (secret topics). Lower case only, so no two names differ by case. |
| N2 | Nobody can use a name until someone buys it. The buyer gets a private topic like any other; its policy can open it. Deleting the topic keeps the name. |
| N3 | A name is bought once and kept, with no renewal. A renewal fee would deter squatters better, but a lapsed name takes its owner's integrations with it, and people were told they buy a name. |
| N4 | First sale: about $50 for 6 or more characters, $200 for 5, $500 for 4, $1,000 for 3 (`topic_name*` in `pricing/costs.yaml`). Volume tiers don't discount it noticeably: the price is nearly all floor. |
| N5 | This is far over the 50% margin ceiling on purpose. The exception is recorded in each SKU's `ceiling_reason` and as a deviation in AGENTS.md (§4.2.2). |
| N6 | Resale: the owner sets a price from $1 to $100,000; subetha.us keeps 25%. With N4, flipping a $50 name breaks even only above about $67. |
| N7 | The seller is paid in subetha.us credit, through their tally allowance, never in cash by subetha.us. |
| N8 | A sold name arrives empty. The seller's messages, subscriptions, keys, transform and attachments are deleted before the buyer gets the topic. |
| N9 | Reserved: the site's paths, mail roles, words that pass for subetha.us or for authority, sister services (`reserved-names.ts`), reserved handles, and any name equal to someone else's `@handle`. |
| N10 | Buying needs an admin credential and states the most the buyer will pay (`max_price_usd_micros`), so a price change or a misread can't cost more. |
| N11 | A purchase locks the name, charges once under the purchase's ref, then hands over. The row alone says how to finish or undo it, so a retry, the next reader or the nightly cron can. |
| N12 | The owner of a name isn't shown to others. |

## Left

- `^names-resale` (owner): decided 2026-12-16 that sale credit can't be withdrawn. The clause is
  drafted in [terms §2.1](docs/legal/terms.md#selling-a-name) for the owner to approve. tally
  keeps that credit from leaving: sales are paid with `spend_only` service credit (tally T30,
  `AccountDO.creditSale`; `^names-resale-tally`). Once the terms are approved, set `NAME_RESALE` to `on` in
  production (`workers/api/wrangler.jsonc`).
