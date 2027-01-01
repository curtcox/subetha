# Shared site event signing (operators)

subetha implements the bounded `site-event+jwt` envelope from devicebasedauth.org's
[site-event specification](https://github.com/curtcox/device-based-auth/blob/main/spec/site-events.md)
`GET /.well-known/jwks.json` publishes public signing keys (60-second cache) and
`/.well-known/dba-site.json` names it as `events_jwks_url`. Without configuration it returns
`{"keys":[]}`. Producers (below) run only when `DBA_EVENTS_KEY` is also set.

`src/site-events.ts` (`signSubethaEvent`) signs only subetha's own types — `balance.low`,
`balance.deposited`, `account.frozen`, `account.link_removed`, `endpoint.failed` — with the issuer
fixed to `BASE_URL` (so staging signs as https://staging.subetha.us) and a fresh `iat`.

## Keys

The optional Worker secret `SITE_EVENT_KEYS` is a JSON array of at most four entries
`{ "kid": "subetha-events-1", "jwk": <P-256 private JWK> }`, uploaded by the deploy workflow from
the GitHub secret of the same name when present (absent leaves the installed secret unchanged).
Generate an independent key per environment, for example straight into the GitHub environment
secret, so the private key never reaches disk or a terminal:

```bash
node workers/api/scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/subetha
```

(`--env staging --kid subetha-staging-events-1` for staging.) GitHub secrets can't be read back,
so a rotation that keeps the old key as retired needs a copy saved elsewhere; running the command
again instead replaces the key, and events signed with the old one stop verifying. Never reuse DBA's issuer key, VAPID or APNs keys,
or another site's key; never commit or log it.

The first entry that is neither `retired` nor `withdrawn` signs. Retired entries stay in the JWKS
(their `d` may be removed); withdrawn entries are dropped and cannot sign. Malformed, duplicate or
oversized configuration fails closed with a generic 503 `provider_unavailable`. Rotate by
appending a new active key and retiring the old one; withdraw a compromised key at once.

## Producing events

With `SITE_EVENT_KEYS` and `DBA_EVENTS_KEY` (a devicebasedauth.org API key of the subetha.us
audience owner with scope `events:issue`), subetha produces its own types:

1. `POST /v1/dba/events` receives devicebasedauth.org's signed webhooks (`dba-event+jwt`,
   verified with DBA's JWKS for audience `subetha.us`). `credentials.revoked` takes effect at once
   in this isolate; `sessions.revoked` ends the console sessions of the devices it names (by the `sid`
   in their sign-ins); `events.consent` stores the newest version for the subetha account linked to
   that DBA account (`site_event_consent`). The DBA operator sets this URL as the
   subetha.us audience's webhook (`PATCH /api/v1/audiences/subetha.us { revocation_webhook }`).
2. The operation that causes an event charges `site_event` (49 µ$, the lowest whole µ$ keeping
   the 15% minimum margin after tally's meter and settlement share; once per event id, bypassing pause/caps but not the balance) and queues
   one job on the delivery queue:

   | Type | When | Data |
   |------|------|------|
   | `balance.deposited` | No longer sent: money is added in tally, which subetha does not hear about | — |
   | `balance.low` | Spendable credit falls from $1 or more to below $1 | `balance_microdollars`, `threshold_microdollars` |
   | `account.frozen` | Daily rent fails and the account freezes (if the balance still covers the event) | `reason`, `grace_days` |
   | `account.link_removed` | Unlinking, or linking a different DBA account; sent to the account left | `{}` |
   | `endpoint.failed` | A paid delivery fails permanently; at most once per subscription per hour | `subscription`, `endpoint`, `transport`, `topic` |

3. The consumer asks DBA for a 5-minute publish token (DBA charges the operator 10 µ$), signs the
   event then (fresh `iat`, stable `jti`) and publishes it in process through subetha's own publish
   route with that token, so the consent's topic and monthly budget apply and the publish itself is
   billed normally. One retry a minute later; a 4xx is final; a DBA refusal clears stored consent.
   After an account event (not `endpoint.failed`) it posts the same event to DBA's
   `POST /api/v1/joined/event-receipt` (10 µ$, best effort) so DBA's joined view refreshes.
