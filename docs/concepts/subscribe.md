---
title: Subscribe
summary: Devices and scripts receive a topic's messages by connecting to it as a JSON stream, server-sent events, raw lines, a WebSocket, or by polling.
status: stable
links:
  uses: [subetha:op/subscribeJson, subetha:op/subscribeSse, subetha:op/subscribeRaw, subetha:op/subscribeWs, subetha:price/deliver_live, subetha:tool/poll, subetha:tool/wait_for_message]
  see_also: [subetha:concept/topic, subetha:concept/subscription, subetha:concept/transport]
---
| Path | Format |
|---|---|
| `GET /{topics}/json` | Newline-delimited JSON, one envelope per line |
| `GET /{topics}/sse` | Server-sent events |
| `GET /{topics}/raw` | Message bodies only |
| `GET /{topics}/ws` | WebSocket, one envelope per frame |
| `GET /{topics}/json?poll=1` | Cached messages, then the connection closes |

`{topics}` is one topic or several separated by commas. Messages are kept until they expire (12
hours by default), so a subscriber that reconnects catches up with `since=`.

Reading is charged to the topic owner: one API request per connection or poll, a live-delivery fee
per message, and connection time for long-lived streams. To have the relay push to an email
address, phone, Slack channel or webhook instead, use an [endpoint](subetha:concept/endpoint) and a
[subscription](subetha:concept/subscription). See [Subscribing](subetha:guide/subscribing).
