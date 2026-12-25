# Self-hosting & gateways

There are three ways to run SubEtha pieces yourself: run the whole relay locally (for
development or your own deployment), run a **gateway** that bridges another network to topics,
or write your own gateway with an SDK.

## Run the relay locally

The relay is one Cloudflare Worker with Durable Objects, D1, KV, R2, and a Queue. `pnpm dev:local`
runs `wrangler dev --local` alongside a built-in local tally stand-in (`scripts/dev-local.mjs`),
applying local D1 migrations automatically — no Cloudflare login, no third-party accounts, and no
separate `tally` checkout are needed.

<!-- include: samples/curl/local-dev.sh -->

`POST /v1/dev/bootstrap` exists only when `ENVIRONMENT=local` and `DEV_BOOTSTRAP_SECRET` is set
(both are, in the default local config in `workers/api/wrangler.jsonc`). To point local dev at a
real local `tally` instance instead of the stand-in, pass `--no-mock-tally` and set `TALLY_KEY` in
`workers/api/.dev.vars`. Other provider integrations (Twilio, Slack, push, email) stay disabled
until you set their secrets in `workers/api/.dev.vars`; see
[`infra/secrets.md`](https://github.com/curtcox/subetha/blob/main/infra/secrets.md).

## Deploy your own

[`infra/README.md`](https://github.com/curtcox/subetha/blob/main/infra/README.md) has the
one-time Cloudflare setup (D1, KV, R2, Queues, rate limits, custom domains) and the GitHub Actions
deploy workflow (every push to `main` deploys staging, then production). Point SDKs and
clients at your deployment with `baseUrl` / `SUBETHA_URL`.

Before deploying your own instance, edit `pricing/costs.yaml` to set your `operator` and `platform`
labels and replace the unit costs with your own hosting and provider rates, then regenerate the
price table:

```bash
pnpm pricing
```

That updates `pricing/generated/prices.json` (served at `GET /v1/prices`) and
`pricing/generated/report.md`, checking that every SKU at every tier stays above the minimum
margin. You can also override the `operator` and `platform` labels at deploy time with the
`OPERATOR_NAME` and `PLATFORM_NAME` Worker variables.

To deliver to iOS through APNs, also run the
[APNs relay](https://github.com/curtcox/subetha/tree/main/gateways/apns-relay): APNs needs
HTTP/2, which a Worker can't be relied on to speak. It's one dependency-free Node process (or
Docker image) with no Apple credentials; set `APNS_ENDPOINT` and `APNS_RELAY_SECRET` to point the
Worker at it.

## Reticulum gateway

[`gateways/reticulum`](https://github.com/curtcox/subetha/tree/main/gateways/reticulum) bridges
[Reticulum](https://reticulum.network)/LXMF meshes to topics. Each mapped topic gets its own LXMF
address, so anyone on the mesh (Sideband, NomadNet, MeshChat) can publish to it and `/subscribe`
to it with no IP connectivity at all.

```bash
pip install -e sdk/python -e "gateways/reticulum[rns]"
cp gateways/reticulum/gateway.example.toml gateway.toml   # list your topics
export SUBETHA_TOKEN=se_…   # publish + subscribe on those topics, with a spend cap
subetha-reticulum --config gateway.toml
```

It runs anywhere Reticulum does (a Raspberry Pi with an RNode, a home server, a VPS) and needs no
special access: it uses only the public API. Several gateways can serve the same topic, and they
won't echo each other's messages. The gateway's token pays for what mesh users publish, so scope
it and cap it. The hosted gateway also accepts relay-pushed deliveries for `lxmf` endpoints on
`POST /deliver` (HMAC-signed with `LXMF_GATEWAY_SECRET`). Docker and Cloudflare Containers notes
are in the gateway's README.

## Bring your own gateway

Anything that can subscribe and publish is a gateway. The pattern: subscribe to the topic and
forward to your transport; read from your transport and publish to the topic; remember the ids you
published so you don't echo them back.

<!-- include: samples/python/byo_gateway.py -->

Tips:

- Use a dedicated token scoped to the bridged topics, with a daily cap and a transport allow-list.
- Tag bridged messages (`tags=["lora"]`) and deny expensive transports on them if they can be
  noisy (`route={"deny": ["sms", "voice"]}`).
- Persist the last message id and resume with `since=<id>` after restarts. In Python, `subetha.gateway`
  does this and echo suppression, and checks the signature on deliveries the relay pushes; ours are
  built on it.
- Sign messages with the gateway's device key if downstream devices require signatures; E2EE
  messages pass through unreadable, which is the point.

## Registering with devicebasedauth.org

The Worker publishes its actions, redirect URIs and revocation webhook at
`/.well-known/dba-audience.json`
([DBA's setup file](https://github.com/curtcox/device-based-auth/blob/main/spec/audience-setup.md)).
The `DBA_AUDIENCE_ACCOUNTS` variable (comma-separated devicebasedauth.org account ids) names who may
register it. The owner enters `subetha.us` at <https://devicebasedauth.org/app.html#audiences>,
chooses Register, and applies the differences shown. Do it again when
`workers/api/src/audience-setup.ts` changes. Staging accepts credentials issued for `subetha.us`, so
it answers 404 here and has nothing to register.

## Automated DBA domain ownership proof

The Worker serves proofs only on its `BASE_URL`. Production, staging, and self-hosted instances have independent proof storage and publishing credentials.

Set the optional Worker secret `DBA_DOMAIN_PROOF_KEY` to a unique random base64url value of 32–128
characters for this deployment. Use a different secret in each environment. The publishing API
requires it in `X-DBA-Domain-Proof-Key`. Account keys, browser sessions and MCP tokens do not
authorize this operator API.

1. Get the challenge document from DBA's
   [domain proof API](https://github.com/curtcox/device-based-auth/blob/main/spec/domain-proof.md).
2. `PUT /v1/dba/domain-proof` with the returned `document` as the JSON body. Save the
   returned `ETag`. `GET /v1/dba/domain-proof` checks the active document using the same secret.
3. DBA fetches `GET /.well-known/devicebasedauth.json` from the exact configured origin without
   credentials. The operator can request DBA verification before registering the audience.
4. After registration, `DELETE /v1/dba/domain-proof` with `If-Match` set to the saved
   ETag. A stale ETag returns `412 proof_changed` so one run cannot delete another run's proof.
   A repeated cleanup of an absent proof returns 204. Proofs stop being served at expiry.

From the DBA checkout, set `DBA_API_KEY` and `DBA_DOMAIN_PROOF_KEY` in the environment and run
the [publish, verify and remove example](https://github.com/curtcox/device-based-auth/blob/main/docs/samples/domain-proof.mjs).
This verifies publication without registering an audience. Add `--mcp` to use DBA's MCP tools
for challenge issuance and verification.

```sh
node docs/samples/domain-proof.mjs https://staging.subetha.us/v1/dba/domain-proof
```
