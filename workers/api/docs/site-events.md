# Shared site event signing (operators)

subetha implements the bounded `site-event+jwt` envelope from devicebasedauth.org's
[site-event specification](https://github.com/curtcox/device-based-auth/blob/main/spec/site-events.md)
(DBA B11 J7). `GET /.well-known/jwks.json` publishes public signing keys (60-second cache) and
`/.well-known/dba-site.json` names it as `events_jwks_url`. Without configuration it returns
`{"keys":[]}`. No producer or background delivery is enabled by this step and no fee is added.

`src/site-events.ts` (`signSubethaEvent`) signs only subetha's own types — `balance.low`,
`balance.deposited`, `account.frozen`, `account.link_removed`, `endpoint.failed` — with the issuer
fixed to `BASE_URL` (so staging signs as https://staging.subetha.us) and a fresh `iat`.

## Keys

The optional Worker secret `SITE_EVENT_KEYS` is a JSON array of at most four entries
`{ "kid": "subetha-events-1", "jwk": <P-256 private JWK> }`, uploaded by the deploy workflow from
the GitHub secret of the same name when present (absent leaves the installed secret unchanged).
Generate an independent key per environment. Never reuse DBA's issuer key, VAPID or APNs keys,
or another site's key; never commit or log it.

The first entry that is neither `retired` nor `withdrawn` signs. Retired entries stay in the JWKS
(their `d` may be removed); withdrawn entries are dropped and cannot sign. Malformed, duplicate or
oversized configuration fails closed with a generic 503 `provider_unavailable`. Rotate by
appending a new active key and retiring the old one; withdraw a compromised key at once.

Before any producer is enabled: DBA's explicit topic/type consent, short-lived topic-scoped
publish tokens, a bounded prepaid outbox and replay-safe receivers.
