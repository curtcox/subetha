---
title: Topic
summary: A topic is the rendezvous point for messages; publishers and subscribers only ever name topics, never each other.
status: stable
links:
  uses: [subetha:op/putTopic, subetha:op/getTopic, subetha:op/listTopics, subetha:op/deleteTopic]
  see_also: [subetha:concept/publish, subetha:concept/subscribe, subetha:concept/token, subetha:concept/quiet-hours]
---
A topic name takes one of two forms:

| Form | Example | Notes |
|---|---|---|
| Namespaced | `@alice/doorbell` | `@handle/name`. Only Alice's account can create topics under `@alice/`. Names are 1–64 letters, digits, `_` or `-`. |
| Secret | `t_mfrggzdfmztwq2lknnwg23tpoa` | `t_` and 26 base32 characters (128 random bits). Anyone who knows the name can use it, like an ntfy secret URL. |

A topic is created by its owner's first publish to it, or explicitly with `PUT /v1/topics/{topic}`,
which also sets its policy. Subscribing to a topic that does not exist yet returns 404.

Namespaced topics are private by default: only the owner's credentials can read and publish. A
topic policy can open them up (`public_read`, `public_publish`, `allowed_publishers`,
`allowed_readers`) and limit what deliveries may cost (transports, minimum priorities, spend caps,
retention, [quiet hours](subetha:concept/quiet-hours)).

The topic owner pays for fan-out and delivery. See [Concepts](subetha:guide/concepts) and
[Tokens & policies](subetha:guide/tokens).
