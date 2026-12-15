---
title: End-to-end encryption keys
summary: A 32-byte topic key encrypts message content on the sending device, and the owner can share it by sealing copies to devices' attached keys, which the relay stores but cannot open.
status: stable
links:
  uses: [subetha:op/putWrappedKeys, subetha:op/listWrappedKeys, subetha:op/deleteWrappedKeys]
  see_also: [subetha:concept/publish, subetha:concept/token]
---
With a topic key, the SDK encrypts `title`, `message`, `attachment`, `attachments`, `click`,
`actions` and `content_type` with XChaCha20-Poly1305 before the message leaves the device. The
relay routes ciphertext and never sees keys. Push, email, SMS and Slack deliveries of encrypted
messages show a short notice instead of the text.

Instead of copying the key to each device by hand, the owner seals it to devices' attached Ed25519
keys and stores the sealed copies with `PUT /v1/keys`. Each device fetches only the copies
addressed to it, with a signed request, and opens them with its own key. To rotate, share a new
`kid`; to stop sharing with a device, delete its copies and rotate. Each call is metered as one API
request. See [Publishing](subetha:guide/publishing) and [Devices](subetha:guide/devices).
