# SubEtha MQTT gateway

Bridges an MQTT broker (Mosquitto, EMQX, HiveMQ, Home Assistant, etc.) to SubEtha topics, and
accepts relay-pushed `mqtt` endpoint deliveries via HMAC-signed `POST /deliver`.

## How it works

| Direction | What happens |
|---|---|
| MQTT → SubEtha | A message on a mapped `mqtt_topic` is published to the SubEtha `topic` with `mqtt_from` set for echo suppression. JSON payloads with `"message"` (and optional `"title"`) are extracted; plain UTF-8 text is published as-is. |
| SubEtha → MQTT | Every SubEtha message on a mapped topic is published to `mqtt_topic` as JSON (`payload_format = "json"`) or plain text (`"text"`), with configured `qos` and `retain`. |
| Ack topic | Messages on `ack_topic` carrying a message ULID (`<id>`, `/ack <id>`, or `{"id":"<id>"}`) call `POST /v1/ack` to stop escalation. |
| Relay `/deliver` | When `deliver_secret` (`SUBETHA_DELIVER_SECRET`) matches the relay's `MQTT_GATEWAY_SECRET`, the relay pushes `mqtt` endpoint deliveries directly to `POST /deliver`. |

## Run it

```bash
pip install -e sdk/python -e "gateways/mqtt[mqtt]"
cp gateways/mqtt/gateway.example.toml gateway.toml   # edit broker and topics
export SUBETHA_TOKEN=se_...
subetha-mqtt --config gateway.toml
```
