# Security review: relay Worker

Scope: `workers/api/src`, against these invariants: no unpaid usage, a balance that never goes
negative, scoped tokens, only owners subscribe paid endpoints, verified endpoints, and
authenticated webhooks and devices. Regression tests are in
`workers/api/test/security-review.test.ts`.

## Fixed

| # | Severity | Issue | Fix |
|---|---|---|---|
| 1 | High | The anonymous daily cap didn't count queued paid deliveries, so anonymous publishers on a `public_publish` topic could spend the owner's balance. | The cap counts everything the owner pays for an anonymous publish, including retention (`durable/topic.ts`). |
| 2 | Medium | Signed messages are accepted for 7 days but stored only for the retention period, so a purged signed message could be replayed and paid for again. | Signed ids are remembered for the whole acceptance window. A replay gets 409. |
| 3 | Medium | Token and OAuth-client spend caps didn't apply to polls or stream backlogs. | `capTokenRead` tracks read spend against the caller token's caps. |
| 4 | Medium | Topic daily cap and read-side spend were read before cross-DO awaits and written after, so concurrent requests could exceed them. | Checked and incremented with no await in between, rolled back on failure. |
| 7 | Low | The 5-attempt limit on endpoint verification was check-then-increment. | One conditional `UPDATE … WHERE verify_attempts < 5`. |
| 8 | Low | Web Push endpoints skipped the webhook host checks and followed redirects. | Same host checks as webhooks, and `redirect: "manual"`. |
| 10 | Low | Repeating an `Idempotency-Key` was free and not rate limited. | Charged as an API request, and rate limited when anonymous. |
| 11 | Low | `frozen_since` was never read. | A frozen account's endpoints drop out of delivery plans until it pays again. |
| 12 | Medium | Device request signatures didn't cover content or routing headers, so a relayed captured request could change content, cost, and routing within its 5-minute single-use window. | `subetha-req-v2` (spec §8.1) signs every header named in `X-Device-Signed-Headers`; a signed request carrying an unsigned covered header (every header the ntfy parser reads, plus `Content-Type` and `Idempotency-Key`) is rejected. All SDKs sign v2 and pass `spec/vectors/requests.json`. v1 is accepted only for requests with no covered header. |
| 13 | Low | The one-code-per-destination-per-hour verification throttle used eventually consistent KV. | An atomic conditional upsert into D1 `verify_sends` (`claimVerifySend`), given back if the account can't pay. |
| 14 | Medium | Every Clerk organization member got admin rights on the org account. | When an org claim is present, `requireAdmin` and `POST /v1/account` require `org_role` / `o.rol` `org:admin` or `admin`. Other members can publish, subscribe, poll, and ack only. |

## Open (to confirm on staging)

- Does Cloudflare Email Routing reject spoofed senders (SPF/DMARC)? `email_senders` trusts the
  envelope `From`.
- What shape are Clerk's OAuth access tokens? `clerk.ts` treats a JWT with neither `typ: at+jwt`
  nor `client_id` as a full session.
