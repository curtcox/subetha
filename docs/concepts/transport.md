---
title: Transport
summary: A transport is one path a message can take to a subscriber: live connections, push services, relay-pushed destinations, gateways, or edge links between nearby devices.
status: stable
links:
  uses: [subetha:price/deliver_live, subetha:price/deliver_push, subetha:price/deliver_webhook, subetha:price/deliver_email, subetha:price/deliver_sms_us, subetha:price/deliver_voice_us]
  see_also: [subetha:concept/endpoint, subetha:concept/subscription, subetha:concept/escalation]
---
Transports come in four kinds:

- **Live:** `ws`, `sse` and `poll` (and `mcp` for agents). A device holds the connection.
- **Push:** `webpush`, `apns` and `fcm`.
- **Relay-pushed:** `webhook`, `email`, `slack`, `discord`, `telegram`, `matrix`, `sms`, `voice`,
  `whatsapp` and `topic` (forwarding to another of the owner's topics), plus the gateways `mqtt`,
  `lxmf` and `meshtastic`. Each needs an [endpoint](subetha:concept/endpoint).
- **Edge:** `ble`, `audio`, `qr` and `lan` run entirely on devices through the SDKs, never touch the
  relay, and are free.

Paid destinations a third party could be spammed through (email, SMS, voice, WhatsApp) must be
verified with a code first. Deliveries are queued, retried with backoff on transient failures and
dropped on permanent ones; every attempt is in the message's trace. Accounts, topic policies,
tokens and messages can allow or deny transports. See [Transports](subetha:guide/transports).
