---
title: Quiet hours
summary: A topic policy's quiet hours suppress paid transports during a daily window in the owner's time zone.
status: stable
links:
  uses: [subetha:op/putTopic]
  see_also: [subetha:concept/topic, subetha:concept/escalation, subetha:concept/transport]
---
Set `quiet_hours` in a topic's policy (`PUT /v1/topics/{topic}`):

```json
{ "quiet_hours": { "start": "22:00", "end": "07:00", "tz": "America/Chicago" } }
```

`tz` is an IANA time zone (UTC by default). During the window, paid transports are left out of the
delivery plan, and the message's trace gives `quiet hours` as the reason. Quiet hours sit beside
the policy's other limits, such as per-transport minimum priorities and spend caps. See
[Tokens & policies](subetha:guide/tokens).
