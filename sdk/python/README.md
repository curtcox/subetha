# subetha (Python SDK)

Python SDK for [SubEtha](https://subetha.us), a transport-agnostic, ntfy-compatible pub/sub relay.
It implements the protocol in [`spec/README.md`](../../spec/README.md) and passes every
conformance vector in [`spec/vectors`](../../spec/vectors). The distribution is named
`subetha-sdk`, and Python code imports `subetha`. See [SDK installation](../../docs/sdks.md#python)
for source and wheel installs.

```bash
pip install -e "sdk/python[test]"   # from the repo root
pytest sdk/python
```

## Client

```python
from subetha import Client, SubEthaError

c = Client("https://subetha.us", token="se_...")
c.publish("@alice/doorbell", "Opened", title="Front door", priority="high", tags=["door"])
c.publish("@alice/doorbell", "Opened", route={"mode": "cheap", "deny": ["sms"]}, dry_run=True)

for msg in c.poll("@alice/doorbell", since="1h"):
    print(msg["id"], msg.get("message"))

for msg in c.subscribe("@alice/doorbell"):   # NDJSON stream, deduped, auto-reconnects with since=<last id>
    print(msg["message"])
```

Errors from the relay raise `SubEthaError` with `code`, `http`, `message`, and the full JSON `body`
(spec §9).

Signed publishing (spec §4):

```python
from subetha import generate_device_key
key = generate_device_key()           # or device_key_from_seed(seed32)
c.publish("@alice/doorbell", "Opened", sign_with=key)
```

Devices enroll at [devicebasedauth.org](https://devicebasedauth.org) for the audience
`subetha.us`. `dba=` is anything with `headers(method, url)` (or a callable) returning each
request's `Authorization: DBA …` and `DPoP` headers, e.g. a wrapper around `dba headers METHOD URL`.
Such a device can attach a signing key, then authenticate with signed requests (spec §8.1):

```python
dev = Client(dba=my_dba_device)                        # publishes/subscribes within its grants
Client(device_key=key, dba=my_dba_device).attach_device_key(name="garage-pi")
device = Client(device_key=key, sign_requests=True)   # X-Device-* headers, no token
```

## Gateways

`subetha.gateway` has what a bridge between SubEtha and another network needs: `HttpRelayPort` (publish,
subscribe and acknowledge, resuming after errors), `CursorStore` and `SubscriberStore` (what must survive a
restart), `RelaySeen` (dedupe and echo suppression), `relay_settings` and `topic_tables` (the shared part
of a `gateway.toml`), `serve_health` (`GET /health`, and `POST /deliver` with the relay's signature
checked) and `run_gateway` (the command). `subetha.gateway.testing` has a `FakeRelay`. The gateways in
[`gateways/`](../../gateways) are built on it.

## Protocol

`subetha.protocol` has canonical JSON, base32/base64url, ULIDs, the topic grammar, envelope
validation, device keys, Ed25519 sign/verify, device-signed requests (`sign_request`), XChaCha20-Poly1305 E2EE (`encrypt_envelope`,
`decrypt_envelope`), wrapped topic keys (`wrap_topic_key`, `unwrap_topic_key`; spec §5.1), and the
`Deduper`. The client's `share_topic_key`, `list_wrapped_keys`, and `load_topic_keys` hand topic keys
to devices with attached keys through the relay. Names mirror the TypeScript reference in
`sdk/js/src/protocol` in snake_case.
