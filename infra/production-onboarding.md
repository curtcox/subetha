# Production customer onboarding

Clerk application: [SubEtha production](https://dashboard.clerk.com/apps/app_3MtN0BPenqSRS3dB0KbRuQXlLZH/instances/ins_3MtN3afFy5Mg2tkdgWggGwq9Bhf).
Created December 1, 2026; Google and GitHub sign-in are enabled with invitation-only Clerk signup. Issuer: `https://clerk.subetha.us`.
Clerk's Home URL is `https://subetha.us/console/`, so hosted signups return to the console.
The public publishable key, issuer and authorized origin are in `wrangler.jsonc` production vars.
The API fetches the issuer's JWKS; it needs no Clerk secret API key.

## Deployment evidence (December 1, 2026)

Worker version `f7ee6d2d-fe17-43c6-aa1d-010dbb623df3` deployed to `subetha.us` and `mcp.subetha.us`.
Production D1 is migrated through `0024`. Health/status checks passed, public config advertises
the live Clerk key, and the Clerk link route rejects unauthenticated access. The real Clerk sign-in
component renders in a fresh browser, and an existing DBA customer's Devices panel shows both
its DBA link and the new Clerk linking card. A sample `user.updated` sent from Clerk's production
webhook Testing tab succeeded with the configured signing secret. All 369 API tests, 33 browser
tests, 28 site tests, 134 spec tests, and workspace typechecks passed.

Account-holder social sign-in, live Clerk linking, and a live Stripe top-up remain to be
verified. No card was charged during this implementation.

## Provider configuration

- Clerk DNS is configured through Cloudflare Domain Connect: `clerk`, `accounts`, `clkmail`,
  `clk._domainkey`, `clk2._domainkey`, and the domain's DMARC TXT record. Clerk verifies DNS and
  issues certificates for its Frontend API and account portal. DNS-only CNAMEs are required.
- Clerk's production webhook targets `https://subetha.us/v1/hooks/clerk` and subscribes to
  `user.updated`, `user.deleted`, and `organization.deleted`. Its signing secret is
  `CLERK_WEBHOOK_SECRET` on the production Worker; do not put it in git.
- DBA uses client/audience `subetha.us`, issuer `https://devicebasedauth.org`, and callback
  `https://subetha.us/auth/dba/callback`. The first-party audience covers online sign-in costs.
- Stripe uses the existing `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` Worker secrets.
  Its webhook targets `https://subetha.us/v1/hooks/stripe`; event types are in `secrets.md`.
  The presence of these secrets alone does not prove live Checkout settlement works.

## Invitation-only Google and GitHub sign-in

Rollout version: `0469af75-2b2c-4db7-8377-d0bf855762be` (December 1, 2026).

This follows hashbin's `todo/clerk_remaining.md` CL3/CL16: use custom production social OAuth
clients and enforce admissions with Clerk's **Invite-only** access mode (API value `restricted`).
The mode has been saved on SubEtha's production instance. Google and GitHub both show **Used for sign-in**,
and Google's publishing status is **In production**. A fresh production browser renders both provider
buttons and omits the public signup link. Existing Clerk users keep signing in;
new Clerk users need an invitation. DBA admission is unchanged, as requested December 1, 2026.
`CLERK_SIGNUP_MODE=restricted` only supplies the console notice; it is not an admission control.

Google project: `subetha-516423` (project number `324351752504`), created for SubEtha with the
owner's approval. OAuth client: `324351752504-pj4k9culsruihsehaapdrdr2ev86508p.apps.googleusercontent.com`.
GitHub OAuth app: [SubEtha](https://github.com/settings/applications/4073313), client ID
`Ov23liE5LJXDLR9ESsEe`. Both use the exact callback
`https://clerk.subetha.us/v1/oauth_callback`; the Google JavaScript origin is `https://subetha.us`.
Client secrets are saved in Clerk's provider settings, never in the Worker, browser bundle or git.
Google uses only OpenID/email/profile; GitHub uses only `user:email` and `read:user`. The new
OAuth clients are separate from hashbin's clients. Provider configuration used the supported
Google, GitHub and Clerk dashboards because no connected management API was available.

Invite a person from [Clerk production Invitations](https://dashboard.clerk.com/apps/app_3MtN0BPenqSRS3dB0KbRuQXlLZH/instances/ins_3MtN3afFy5Mg2tkdgWggGwq9Bhf/users/invitations),
using the email address their Google or GitHub account supplies and redirect URL
`https://subetha.us/console/`. Invitations are operator actions; no invitation emails are sent by
this implementation. Google must have publishing status **In production** so Clerk invitations
are the admission control rather than a separate Google test-user list.

Acceptance: an invited address completes signup and reaches the console; an uninvited address
is rejected by Clerk; existing linked users can sign in again; DBA signup still works. A mocked
browser fixture tests the console notice and existing flows, but does not verify Clerk's
provider-side invitation enforcement or OAuth consent.

## Account continuity

DBA-first: sign in with DBA, choose a handle, open **Devices**, sign in with Clerk in the
Clerk card, then choose **Link this Clerk sign-in**. The API requires both the current account's
admin credential and a verified personal Clerk session. Email addresses do not identify links.

Clerk-first: sign in with Clerk, choose a handle, then use **Link devicebasedauth.org** in
**Devices**. Subsequent DBA sign-ins use that existing account. Link before creating a second
SubEtha account; this flow rejects conflicting links and does not merge balances or resources.

## Verification and rollout

```bash
pnpm typecheck
pnpm --filter @subetha/api test
pnpm --filter @subetha/site test
pnpm --filter @subetha/spec test
pnpm --filter @subetha/e2e e2e
```

The API suite checks signed JWTs, issuer validation, origin restrictions, linking proofs and
concurrency. Browser tests use local Clerk and DBA issuers, real JWT verification and mocked
provider UIs. Payment tests deliver signed test webhooks without charging a card.

Build site assets for the deployment URL, apply pending backward-compatible D1 migrations,
then deploy with the repository's release workflow (`infra/README.md`). No schema migration is
required specifically for Clerk linking: the existing nullable, unique `accounts.clerk_id`
stores the link. Production also needs migrations through `0024` for the current Worker.

After deployment, check `/v1/health`, `/v1/status`, `/v1/config`, the Clerk JWKS endpoint, and
the actual console sign-in component. Send a sample `user.updated` from Clerk's webhook Testing
tab and confirm a successful response. A sample user with no account is safely ignored.

Live customer acceptance requires a person to complete email verification, sign in with each
provider to the same linked account, and make a real minimum $5 top-up. Confirm the Stripe
webhook credits that account once, publish and receive a message, and inspect the debit and
receipt. Automated tests do not substitute for this live payment check.
