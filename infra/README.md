# Infrastructure

SubEtha runs as one Cloudflare Worker (`workers/api`) with Durable Objects, D1, KV, R2, a Queue,
Rate Limiting bindings, Cron Triggers, Email Routing, and static assets (`apps/site/public`).
Everything is declared in [`workers/api/wrangler.jsonc`](../workers/api/wrangler.jsonc), with the
top level for local development and `env.staging` / `env.production` for the deployed
environments.

| File | What |
|---|---|
| [`secrets.md`](secrets.md) | Every binding, variable, and secret the Worker reads, and where to get each |
| [`cloudflare-zone.md`](cloudflare-zone.md) | DNS, custom domains, Email Routing, and zone settings for `subetha.us` |
| [`terraform/`](terraform/README.md) | Terraform configuration for the Cloudflare zone, DNS, Email Routing, and D1/KV/R2/Queues bindings |
| [`../.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) | Push to `main`: staging, then production; `v*` tags: production only (steps in `deploy-env.yml`) |
| [`../.github/workflows/pages.yml`](../.github/workflows/pages.yml) | GitHub Pages: docs, build info, pricing report |

Use [`infra/terraform/`](terraform/README.md) to provision the zone settings and Cloudflare bindings
declaratively, or run the `wrangler` commands below by hand.

## One-time setup per environment

You need a Cloudflare account on the Workers Paid plan (Durable Objects with SQLite, Queues), the
`subetha.us` zone on that account, and `wrangler` (`pnpm install` provides it; run the commands
below from `workers/api`, e.g. `pnpm --filter @subetha/api exec wrangler …`, after
`wrangler login`).

Replace `staging` with `production` for the production environment.

```bash
cd workers/api

# D1 (prints database_id)
npx wrangler d1 create subetha-staging

# KV for the token/policy cache (prints id)
npx wrangler kv namespace create subetha-cache-staging

# R2 for attachments, and a separate private bucket for nightly D1 backups
npx wrangler r2 bucket create subetha-files-staging
npx wrangler r2 bucket create subetha-backups-staging

# Queues for paid deliveries, plus the dead-letter queue
npx wrangler queues create subetha-delivery-staging
npx wrangler queues create subetha-delivery-dlq-staging
```

Then put the printed ids into `workers/api/wrangler.jsonc` under that environment (staging's and
production's are already there). A new environment starts from the placeholders
`REPLACE_WITH_<ENV>_D1_ID` and `REPLACE_WITH_<ENV>_KV_ID`; the deploy workflow fails before deployment
while they remain. These ids aren't secret; commit them.

Other bindings need no creation step:

- **Durable Objects** (`TopicDO`, `AccountDO`) are created by the first deploy (migration tag `v1`).
- **Rate limits** (`RL_AUTH` 600/min per credential, `RL_ANON` 60/min per IP) use
  `namespace_id`s `3001`/`3002` in production and `3003`/`3004` in staging, so staging load
  tests don't use up production's limits. These must be unique among rate-limit bindings in the
  Cloudflare account (another Worker there uses `1001`), so change them if they collide.
- **Cron**: `17 3 * * *` (daily rent metering, freeze/cleanup, volume tiers from tally, Twilio price
  check, expired-attachment cleanup).
- **Custom domains** (`staging.subetha.us`; `subetha.us` and `mcp.subetha.us` for production)
  are attached by `wrangler deploy` because the routes use `custom_domain: true`.
- **Outbound email**: to use Cloudflare Email Service instead of SES, add a `send_email` binding
  named `EMAIL` to the environment (see `cloudflare-zone.md`).
- **Inbound email**: an Email Routing rule, set up in the dashboard (see `cloudflare-zone.md`).

Apply the database schema and deploy once by hand, or let the workflow do it:

```bash
npx wrangler d1 migrations apply DB --env staging --remote
pnpm --filter @subetha/sdk build && pnpm --filter @subetha/site build   # static assets
npx wrangler deploy --env staging
curl https://staging.subetha.us/v1/health
curl https://staging.subetha.us/v1/status   # which transports are configured
curl https://staging.subetha.us/v1/config   # console config, including telephony {sms, voice, whatsapp}
```

## GitHub configuration

1. Create the GitHub Environments **`staging`** and **`production`** (Settings → Environments).
   `production` deploys on every push to `main`; to gate it, add required reviewers to the
   environment (the run then waits for approval after staging).
2. In each environment, add the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`:
   - `CLOUDFLARE_ACCOUNT_ID`: Cloudflare dashboard → Workers & Pages → Account ID (right sidebar).
   - `CLOUDFLARE_API_TOKEN`: My Profile → API Tokens → Create Token → "Edit Cloudflare Workers"
     template, plus **Account › D1 › Edit**, **Account › Queues › Edit**,
     **Account › Workers R2 Storage › Edit**, **Account › Workers KV Storage › Edit**, and
     **Zone › Workers Routes › Edit** and **Zone › DNS › Edit** for `subetha.us` (custom domains).
3. Add whichever Worker secrets from [`secrets.md`](secrets.md) the environment should have.
   The deploy job pushes every one that is set with `wrangler secret bulk`; unset ones are left
   alone (so secrets put by hand with `wrangler secret put` survive).
4. For Pages: Settings → Pages → Source: **GitHub Actions**. For a custom domain, set the repository variables `PAGES_BASE_PATH=/` and `PAGES_URL=https://dev.subetha.us`
   and add the CNAME in Pages settings.

To add the deployment token from a terminal, run these commands and paste the token into each
hidden prompt (use a token scoped to both environments, or a separate token for each):

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo curtcox/subetha --env staging
gh secret set CLOUDFLARE_API_TOKEN --repo curtcox/subetha --env production
```

Both environments need credentials because a push to `main` deploys staging before production.
After adding them, push the workflow changes to `main`, or rerun **Deploy** if the updated workflow
is already on `main`. A green `main` run means both deployments and their health checks succeeded;
missing credentials fail the run.

## Deploying

- **Every push to `main`** runs `deploy.yml`: typecheck and tests, then staging — build `sdk.js` and
  the docs into `apps/site/public`, `wrangler d1 migrations apply --remote`,
  `wrangler deploy --env staging`, push secrets, then a health check — and, once staging's health
  check passes, the same steps with `--env production` (`subetha.us`). A failed staging deploy stops
  production. Deploys run one at a time. An environment missing `CLOUDFLARE_API_TOKEN`,
  `CLOUDFLARE_ACCOUNT_ID` or its `wrangler.jsonc` ids fails the run rather than skipping it.
- **SubEtha Chat's own site** (`chat-staging.subetha.us`, `chat.subetha.us`) follows the relay in each
  environment (`deploy-chat.yml`), when a file it is built from differs from the commit live there
  (`/version.json`). Otherwise the live site is only tried with the new relay. If it fails, the relay
  stays deployed.
- **A `v*` tag** (e.g. `git tag v0.1.0 && git push origin v0.1.0`) deploys production only.
- **By hand**: Actions → Deploy → Run workflow redeploys `main` to both.

Migrations run before the new code is deployed, so they must be backward compatible with the
running version (add columns and tables; don't rename or drop in the same release).

### Approving migrations

Cloudflare gives the right to change a D1 database for a whole account, and most deployments don't need
it. `deploy.yml` therefore compares `workers/api/migrations` with the commit last deployed to production
(`scripts/migrations-due.mjs`). With the repository variable `MIGRATIONS_NEED_APPROVAL` set to `true`, a
deployment whose migrations differ, or can't be compared, first waits for a person: the job `migrate`
then migrates staging and production, in that order, before either is deployed. Every other deployment
goes ahead by itself. Without the variable, each deployment migrates its own database with its own token.

| Environment | Used by | Deployable from | `CLOUDFLARE_API_TOKEN` there |
|---|---|---|---|
| `staging` | The deployment, and the nightly checks | `main` | Its two Workers (relay and chat), Workers Routes on `subetha.us`, Queues |
| `production` | The deployment | `main`, tags `v*` | The same for production's Workers |
| `database` | `migrate`, after a reviewer's approval | `main`, tags `v*` | D1 Edit |
| `restore-drill` | The restore drill, after a reviewer's approval | `main` | D1 Edit, Workers R2 Storage Read |

Make `database` and `restore-drill` with a required reviewer before giving them a token: GitHub makes a
missing environment by itself, without one. Each also needs `CLOUDFLARE_ACCOUNT_ID`. Turn the approval on
only once both have their secrets, and only then take D1 away from the other two tokens:

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo curtcox/subetha --env database
```

```bash
gh secret set CLOUDFLARE_API_TOKEN --repo curtcox/subetha --env restore-drill
```

```bash
gh variable set MIGRATIONS_NEED_APPROVAL --repo curtcox/subetha --body true
```

Both databases change before staging is tried, so the migrations themselves are first tested by CI and then
by staging's database. The run that waits names them in its summary, and later pushes wait behind it. Refuse
it to let a newer commit through, which then asks for the same migrations and its own. To go back, set the
variable to `false`, which needs tokens that may edit D1 in `staging` and `production`.

### A Worker's first deployment

A token limited to named Workers can deploy only those, and a Worker must exist before a token can name it
([Cloudflare's roles](https://developers.cloudflare.com/workers/authorization/workers/)). So whoever owns the
account deploys a new Worker once, which also makes its domain, and then adds it to the environment's token
with the role Editor. For chat's own sites, signed in with `wrangler login`:

```bash
pnpm install && pnpm --filter @subetha/sdk build
```

```bash
VITE_RELAY_URL=https://staging.subetha.us pnpm --filter @subetha/chat build && pnpm --filter @subetha/api exec wrangler deploy --config "$PWD/apps/chat/wrangler.jsonc" --env staging
```

```bash
VITE_RELAY_URL=https://subetha.us pnpm --filter @subetha/chat build && pnpm --filter @subetha/api exec wrangler deploy --config "$PWD/apps/chat/wrangler.jsonc" --env production
```

Then, in Cloudflare under Manage Account → Account API Tokens, add `subetha-chat-staging` to the token of
`staging` and `subetha-chat-production` to that of `production`, and run **Deploy** again. It replaces what
was deployed by hand, which names no commit.

The live checks that need the owner are in one list: [guided-session.md](guided-session.md).

## Staging money

Staging spends test money from tally's preview (`tally-preview.devicebasedauth.org`: its own book,
Stripe in test mode). Until its `TALLY_KEY` is set, staging's paid work fails closed. Once, as the
owner:

1. Register subetha with the preview, and store the key it shows once as staging's secret. This is
   not the production key: the two books know different ones.

   ```bash
   dba --profile tally-operator curl --dba-wait=345600 -sS -X POST https://tally-preview.devicebasedauth.org/v1/admin/services -H "X-Operator-Key: $TALLY_OPERATOR_KEY" -H "Content-Type: application/json" -d '{"id":"subetha","name":"subetha.us staging"}' | jq -er .service_key | gh secret set TALLY_KEY --env staging --repo curtcox/subetha
   ```

2. Deploy: Actions → Deploy → Run workflow, or push to `main`.
3. Sign in with devicebasedauth.org at <https://staging.subetha.us/console/> and choose the handle
   `samples`. That makes an account linked to the identity that pays.
4. Follow the console's Billing link to the preview tally, add $5 with Stripe's test card
   (4242 4242 4242 4242, any future date and CVC), and move it to the subetha.us allowance.
5. In the staging console, make a token with the scope `admin`, and store it for the nightly jobs:

   ```bash
   gh secret set SAMPLES_TOKEN --env staging --repo curtcox/subetha
   ```

6. Run the nightly checks: the docs samples and the escalation end-to-end test.

   ```bash
   gh workflow run nightly.yml --repo curtcox/subetha
   ```

## Backups and restore

Two layers protect D1, which holds everything except live Durable Object state:

1. **D1 Time Travel** (built in, 30 days): point-in-time restore of the whole database.
   `npx wrangler d1 time-travel restore subetha-production --timestamp <unix or RFC 3339>`
2. **Nightly logical backups** (`workers/api/src/backup.ts`, run by the 03:17 UTC cron) to the
   `BACKUPS` bucket. Each day `d1/<YYYY-MM-DD>/` holds one gzip'd NDJSON file per table and
   a `manifest.json` (schema, row counts, SHA-256 of every file). Days older than
   `BACKUP_RETENTION_DAYS` (default 35) are pruned. These survive deleting the database or
   the account it's in, and they're portable to plain SQLite.

Balances live in each account's Durable Object, but every ledger entry is journaled to D1's
`ledger_journal` with `available_after` and `reserved_after`, so the newest row per account
restores its balance. The backup bucket contains personal data (emails, phone numbers): keep it
private, and limit the API tokens that can read it.

To restore a nightly backup into a new, empty database (with `--verify` to test the SQL in a fresh
in-memory SQLite database first):

```bash
node --experimental-strip-types scripts/restore-d1.mjs --bucket subetha-backups-production --day YYYY-MM-DD --verify --out restore.sql
npx wrangler d1 create subetha-production-restore
npx wrangler d1 execute subetha-production-restore --remote --file restore.sql
```

The script checks every file's SHA-256 before writing SQL, and `--verify` replays the generated SQL
into a fresh SQLite database to confirm `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and
every table's row count match `manifest.json`. Point `wrangler.jsonc` at the new `database_id` and
deploy, then rehydrate the account Durable Objects from `ledger_journal` if they were lost too.

### Quarterly staging restore drill

Run the workflow **Restore drill** from the Actions tab (or `scripts/restore-drill.mjs` with
Cloudflare credentials). It checks staging's newest nightly backup as `--verify` does, restores it into
a new D1 database, compares every table's row count with the manifest, and deletes that database.

## Local development

```bash
pnpm install
pnpm --filter @subetha/sdk build && pnpm --filter @subetha/site build
pnpm --filter @subetha/api exec wrangler d1 migrations apply DB --local
pnpm --filter @subetha/api dev     # http://localhost:8787
curl -X POST localhost:8787/v1/dev/bootstrap -d '{"secret":"local-dev-only","handle":"me","credit_usd":5}'
```

Local secrets go in `workers/api/.dev.vars` (gitignored), one `NAME=value` per line.

## Load testing

`scripts/loadtest.mjs` opens S subscriber streams on one topic, then P publishers send N messages
each, and reports publish and publish→receive latency. Every message is charged to the token's
account. API tokens are limited to 600 requests a minute (`RL_AUTH`), and subscriber connections
count toward that, so keep `S + P×N` under 600 per token per minute, or use several tokens.

```bash
SUBETHA_URL=https://staging.subetha.us SUBETHA_TOKEN=se_… node scripts/loadtest.mjs --topic @me/load --subscribers 100 --publishers 10 --messages 30
```
