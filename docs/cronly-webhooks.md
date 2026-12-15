# Deliver a topic to a Cronly job

A `webhook` endpoint with `"format": "cronly"` runs a [Cronly](https://cronly.org) [job](cronly:concept/job) for each
message (it arrives as one of the job's [triggers](cronly:concept/trigger)).

1. On Cronly, create a job-only trigger with `verify:{subetha:true}` (the job editor's SubEtha
   signed webhook option). Cronly returns the hook URL and a `subetha_secret`.
2. `POST /v1/endpoints` (admin) with:
   - `kind`: `webhook`
   - `format`: `cronly`
   - `address`: the full `https://cronly.org/hook/tk_…` URL (no query or fragment)
   - `secret`: the `ses_cronly_…` secret from Cronly
3. `POST /v1/subscriptions` to deliver a topic to it, with any filters.

SubEtha sends its ordinary JSON envelope, signed with `X-SubEtha-Signature` using the supplied
secret. The destination is restricted to Cronly's origin and hook path, and listings never show
the secret or the full hook URL. There is no extra fee: endpoint rent, publishing and the usual
webhook delivery price apply. Cronly reserves its own hook/run price and applies the job
creator's caps and expiry, and uses the signed message id to avoid running twice for a repeated
delivery.

The job receives the envelope as `input.subetha_message`, plus `input.subetha_message_id`. The
signature authenticates the transport only; a job that relies on an embedded `site-event+jwt`
must verify its issuer/key, devicebasedauth.org account, age and event id itself.

For local development only (`ENVIRONMENT=local`), `LOCAL_CRONLY_ORIGIN` maps the Cronly origin to
a separate HTTP loopback origin.
