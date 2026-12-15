---
title: Subscription
summary: A subscription delivers one topic to one endpoint, with optional filters, a minimum priority and an escalation delay.
status: stable
links:
  uses: [subetha:op/createSubscription, subetha:op/updateSubscription, subetha:op/listSubscriptions, subetha:op/deleteSubscription]
  see_also: [subetha:concept/endpoint, subetha:concept/escalation, subetha:concept/topic]
---
`POST /v1/subscriptions` links a topic the caller owns to an [endpoint](subetha:concept/endpoint).
Optional fields:

- `filter`: `priority`, `tags` that must all be present, or `tags_any` of which one must be.
- `min_priority`: messages below it are not delivered here.
- `after_s`: an [escalation](subetha:concept/escalation) delay; the delivery waits and is skipped
  if the message is acknowledged first.

A subscription can be paused, changed with `PATCH` or removed with `DELETE`. Devices that connect
with an SDK, stream or WebSocket [subscribe](subetha:concept/subscribe) directly and need no
subscription record. See [Transports](subetha:guide/transports).
