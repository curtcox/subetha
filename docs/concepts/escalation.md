---
title: Escalation
summary: Escalation delivers an unacknowledged message over more insistent paths in steps, such as push at once, SMS after 30 seconds and a phone call after a minute, and stops when anyone acknowledges it.
status: stable
links:
  uses: [subetha:op/ack, subetha:op/createSubscription]
  see_also: [subetha:concept/subscription, subetha:concept/transport, subetha:concept/quiet-hours]
---
Each [subscription](subetha:concept/subscription) has an `after_s` delay and a `min_priority`; a
message's plan is the set of steps whose priority it meets. `X-Deadline` (`route.deadline_s`) sets
a target: steps at or after the deadline are left out, and a step that runs late is skipped.

Each step reserves its price from the owner's balance when the message is published and checks
again before sending. A step is skipped, and its reservation released, once the message is
acknowledged, after the deadline or expiry, or if the subscription, topic or account was paused or
the device's credential revoked.

Acknowledgements come from an SDK, a WebSocket ack frame, an `ACK <id>` SMS reply, pressing 1 on a
call, clicking a Web Push notification, or `POST /v1/ack`. They are idempotent. See
[Alerts & acknowledgements](subetha:guide/alerts).
