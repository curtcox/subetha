---
title: Endpoint
summary: An endpoint is a destination the relay pushes to (a push token, email address, phone number, Slack channel, webhook URL or gateway address), owned by the account that pays for it.
status: stable
links:
  uses: [subetha:op/createEndpoint, subetha:op/verifyEndpoint, subetha:op/testEndpoint, subetha:op/listEndpoints, subetha:op/deleteEndpoint, subetha:price/endpoint_day]
  see_also: [subetha:concept/subscription, subetha:concept/transport]
---
Create one with `POST /v1/endpoints`, giving its `kind` (a transport) and `address`. Email, SMS,
voice and WhatsApp endpoints receive a 6-digit code, charged like one delivery, which must be
confirmed with `POST /v1/endpoints/{id}/verify` within 30 minutes (5 attempts). Unverified paid
endpoints receive nothing.

An endpoint receives a topic's messages only through a
[subscription](subetha:concept/subscription), and only the topic owner can subscribe endpoints to a
topic, because the owner pays for delivery. Verified paid endpoints carry a small daily rent.
See [Transports](subetha:guide/transports).
