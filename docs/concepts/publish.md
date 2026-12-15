---
title: Publish
summary: Publishing sends one message to a topic; the relay plans and pays for its delivery to every subscriber over whatever transports are allowed.
status: stable
links:
  uses: [subetha:op/publish, subetha:op/publishPut, subetha:op/publishJson, subetha:price/publish, subetha:tool/publish]
  see_also: [subetha:concept/topic, subetha:concept/subscribe, subetha:concept/transport, subetha:concept/e2ee-keys]
---
Publish with `PUT` or `POST /{topic}` (ntfy-compatible headers such as `Title`, `Priority` and
`Tags`), or `POST /` with a JSON envelope. A message body is at most 4096 bytes; larger content goes
in an attachment.

On every publish the relay builds a delivery plan: for each subscriber it intersects what the
account, topic policy, subscription, token and message allow, then orders what is left by the
message's route mode (`any`, `fast`, `all` or `cheap`).

- **Who pays:** the publisher pays for the publish; the topic owner pays for delivery.
- **Dry runs:** `X-Dry-Run: 1` returns the route plan and its cost without sending.
- **Idempotency:** a retry with the same `Idempotency-Key`, or a message `id` that already exists,
  returns the stored message instead of delivering and charging again.
- **Balance:** every action is prepaid; `402` means the balance cannot cover the worst-case cost.

Messages can be signed with a device key and end-to-end encrypted. See
[Publishing](subetha:guide/publishing).
