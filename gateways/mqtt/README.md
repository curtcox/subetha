# SubEtha MQTT gateway

Bridges an MQTT broker (Mosquitto, EMQX, HiveMQ, Home Assistant, etc.) to SubEtha topics, and
accepts relay-pushed `mqtt` endpoint deliveries via HMAC-signed `POST /deliver`.

## How it works

| Direction | What happens |
|---|---|
| MQTT → SubEtha | A message on a mapped `mqtt_topic` is published to the SubEtha `topic` with `mqtt_from` set for echo suppression. JSON payloads with `"message"` (and optional `"title"`, and SubEtha Chat's `"chat"` header and `"content_type"`) are extracted; plain UTF-8 text is published as-is. |
| SubEtha → MQTT | Every SubEtha message on a mapped topic is published to `mqtt_topic` as JSON (`payload_format = "json"`) or plain text (`"text"`), with configured `qos` and `retain`. |
| Ack topic | Messages on `ack_topic` carrying a message ULID (`<id>`, `/ack <id>`, or `{"id":"<id>"}`) call `POST /v1/ack` to stop escalation. |
| Relay `/deliver` | When `deliver_secret` (`SUBETHA_DELIVER_SECRET`) matches the relay's `MQTT_GATEWAY_SECRET`, the relay pushes `mqtt` endpoint deliveries directly to `POST /deliver`. |

Each mapping publishes to one SubEtha topic. To read many of them in one place, forward them to
a shared topic with `topic` endpoints ([topic forwarding](../../docs/transports.md#topic-forwarding))
until subscriptions take topic patterns.

## Run it

```bash
pip install -e sdk/python -e "gateways/mqtt[mqtt]"
cp gateways/mqtt/gateway.example.toml gateway.toml   # edit broker and topics
export SUBETHA_TOKEN=se_...
subetha-mqtt --config gateway.toml
```

## Chat bots

Mapped to a SubEtha Chat command topic (`topic = "@acme/k_deploy"`) and run with a bot member's
token, the gateway turns an MQTT client into a slash-command bot: each `/deploy …` arrives as a
JSON `command` event, and the bot answers by publishing
`{"message": "…", "chat": {"v": 1, "kind": "response", "target": "<command id>", "visibility": "in_channel"}}`
to the same MQTT topic. See `docs/samples/python/deploy_bot_mqtt.py` and
[docs/chat.md](../../docs/chat.md#slash-commands-and-bots).
