# Deliver a topic to a Cronly job

On Cronly, create a job-only trigger with `verify:{subetha:true}` (the job editor has a
Subetha signed webhook option). Review the normal change price before creating it. Copy the
returned URL and `subetha_secret` into a Subetha endpoint creation request:

- `kind`: `webhook`
- `format`: `cronly`
- `address`: the full `https://cronly.org/hook/tk_…` URL
- `secret`: the `ses_cronly_…` secret returned by Cronly

Use `POST /v1/endpoints` under your normal account administration authorization, then subscribe
that endpoint through `POST /v1/subscriptions` to your chosen topic and filters. This preset
requires the Cronly release with Subetha signature verification. Existing Cronly/Subetha
production release gates still apply.

Subetha keeps the ordinary JSON envelope and sends its normal fresh `X-Subetha-Signature`.
The preset stores the supplied secret, restricts the destination to Cronly's fixed HTTPS origin
and hook path, and never returns the secret or full hook URL in endpoint listings. It adds no
new transport fee: normal endpoint rent, API, publishing and prepaid webhook delivery apply.
Cronly additionally reserves its ordinary hook/run maximum and applies the job creator's caps
and expiry. Repeated transport delivery uses the HMAC-covered message id to avoid another run
within normal Cronly receipt/history retention.

Cronly receives the exact JSON as `input.subetha_message`, plus `input.subetha_message_id`.
The HMAC authenticates the transport; a job using an embedded `site-event+jwt` must separately
verify the producer's trusted issuer/key, DBA account, age and event id. This preset does not
enable site producers or create publish-token consent.

For the disposable four-Worker local stack only, `LOCAL_CRONLY_ORIGIN` can map this preset's
fixed destination to a separate exact HTTP loopback origin. Staging and production ignore the
override. Ordinary webhook destinations retain the existing public-host restrictions.
