# Production onboarding

People sign in to the console with devicebasedauth.org (DBA) or, optionally, Clerk (Google or
GitHub, invitation only). This page is the current production configuration and the runbook for
inviting, linking, deploying, and verifying. Secrets and variables are listed in
[`secrets.md`](secrets.md); deployment is in [`README.md`](README.md).

## Configuration

- **DBA**: client/audience `subetha.us`, issuer `https://devicebasedauth.org`, callback
  `https://subetha.us/auth/dba/callback`. Signup is open; the first-party audience covers online
  sign-in costs.
- **Clerk**: application [SubEtha production](https://dashboard.clerk.com/apps/app_3MtN0BPenqSRS3dB0KbRuQXlLZH/instances/ins_3MtN3afFy5Mg2tkdgWggGwq9Bhf),
  issuer `https://clerk.subetha.us`, Home URL `https://subetha.us/console/`. The publishable key,
  issuer and authorized origin are `wrangler.jsonc` production vars; no Clerk secret API key is
  needed. DNS (`clerk`, `accounts`, `clkmail`, `clk._domainkey`, `clk2._domainkey`, DMARC) is set
  through Cloudflare Domain Connect as DNS-only CNAMEs.
- **Clerk admissions**: **Invite-only** access mode (API value `restricted`). Existing Clerk users
  keep signing in; new ones need an invitation. `CLERK_SIGNUP_MODE=restricted` only drives the
  console notice; it is not an admission control.
- **Social providers** (custom OAuth clients; secrets live only in Clerk's provider settings):
  - Google project `subetha-516423` (number `324351752504`), client
    `324351752504-pj4k9culsruihsehaapdrdr2ev86508p.apps.googleusercontent.com`, scopes
    OpenID/email/profile, JavaScript origin `https://subetha.us`, publishing status
    **In production** (so Clerk invitations, not a Google test-user list, control admission).
  - GitHub OAuth app [SubEtha](https://github.com/settings/applications/4073313), client
    `Ov23liE5LJXDLR9ESsEe`, scopes `user:email`, `read:user`.
  - Both use the callback `https://clerk.subetha.us/v1/oauth_callback`.
- **Clerk webhook**: `https://subetha.us/v1/hooks/clerk` for `user.updated`, `user.deleted`,
  `organization.deleted`, `session.ended`, `session.removed`, `session.revoked`; signing secret in the Worker secret `CLERK_WEBHOOK_SECRET`.
- **Money**: kept by tally (tally.devicebasedauth.org). Worker secret `TALLY_KEY` (`tly_subetha_…`,
  see `secrets.md`); no Stripe keys or webhook on subetha.us.

## Inviting someone

In [Clerk production Invitations](https://dashboard.clerk.com/apps/app_3MtN0BPenqSRS3dB0KbRuQXlLZH/instances/ins_3MtN3afFy5Mg2tkdgWggGwq9Bhf/users/invitations),
invite the email address their Google or GitHub account supplies, with redirect URL
`https://subetha.us/console/`. SubEtha sends no invitation email of its own.

## Linking DBA and Clerk

One account can have both sign-ins; `accounts.clerk_id` stores the link. Link before creating a
second account: linking rejects conflicting links and never merges balances or resources. Email
addresses never identify links.

- **DBA first**: sign in with DBA, choose a handle, open **Devices**, sign in with Clerk in the
  Clerk card, then **Link this Clerk sign-in**. The API requires the account's admin credential
  and a verified personal Clerk session.
- **Clerk first**: sign in with Clerk, choose a handle, then **Link devicebasedauth.org** in
  **Devices**. Later DBA sign-ins use that account.

## Deploy and verify

```bash
pnpm typecheck
pnpm --filter @subetha/api test
pnpm --filter @subetha/site test
pnpm --filter @subetha/spec test
pnpm --filter @subetha/e2e e2e
```

The tests use local Clerk and DBA issuers with real JWT verification, mocked provider UIs, and
signed test webhooks; they don't exercise Clerk's invitation enforcement, OAuth consent, or a
real card. Deploy with the release workflow (`README.md`), which applies D1 migrations first.

After a deploy, check `/v1/health`, `/v1/status`, `/v1/config`, the Clerk JWKS endpoint, and the
console sign-in component. Send a sample `user.updated` from Clerk's webhook Testing tab and
confirm it succeeds (a user with no account is ignored).

## Remaining live acceptance checks

- **Social sign-in**: an invited address completes Google and GitHub signup and reaches the
  console; an uninvited address is rejected; an existing user signs in again; DBA signup still works.
- **Linking**: a real account links Clerk and DBA and reaches the same account with each.
- **Payment**: add a real $5 in tally from the DBA identity linked to the account and give
  subetha.us an allowance. Confirm the console shows it, publish and receive a message, and check
  that the use settles on tally's statement.
