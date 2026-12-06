# Security review: relay Worker

Scope: `workers/api/src`, checked against these invariants:
- no unpaid usage, and a balance that never goes negative;
- tokens act only within their scopes, and only owners subscribe paid endpoints;
- paid endpoints are verified;
- webhooks and devices are authenticated.

The review's findings are fixed, and `workers/api/test/security-review.test.ts` pins each one.

## Open (to confirm on staging)

- Does Cloudflare Email Routing reject spoofed senders (SPF/DMARC)? `email_senders` trusts the
  envelope `From`.
- What shape are Clerk's OAuth access tokens? `clerk.ts` treats a JWT with neither `typ: at+jwt`
  nor `client_id` as a full session.
