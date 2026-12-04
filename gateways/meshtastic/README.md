# SubEtha Meshtastic / LoRa gateway

Bridges [Meshtastic](https://meshtastic.org) LoRa radios (serial USB, TCP, or BLE) to SubEtha
topics, and accepts relay-pushed `meshtastic` endpoint deliveries (`!a1b2c3d4` node DMs or
`channel:0`..`channel:7` broadcasts) via HMAC-signed `POST /deliver`.

## How it works

| Direction | What happens |
|---|---|
| LoRa → SubEtha | Text received on a mapped channel is published to the SubEtha topic with `meshtastic_from` set to the sender's `!nodeid` for echo suppression. |
| SubEtha → LoRa | Messages are compacted to ≤ 228 bytes UTF-8 (safe for Meshtastic `TEXT_MESSAGE_APP` frames) and delivered to `/subscribe`'d nodes (and optionally broadcast when `broadcast = true`). |
| Commands | `/subscribe`, `/unsubscribe`, `/ack <id>`, `/status`, `/help`. Prefix with `//` to send literal text starting with `/`. |
| Relay `/deliver` | When `deliver_secret` (`SUBETHA_DELIVER_SECRET`) matches the relay's `MESHTASTIC_GATEWAY_SECRET`, the relay pushes `meshtastic` endpoint deliveries to `POST /deliver`. |

## Run it

```bash
pip install -e sdk/python -e "gateways/meshtastic[radio]"
cp gateways/meshtastic/gateway.example.toml gateway.toml   # edit interface and topics
export SUBETHA_TOKEN=se_...
subetha-meshtastic --config gateway.toml
```
