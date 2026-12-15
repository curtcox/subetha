---
title: Ingest source
summary: An ingest source receives a vendor's webhooks (Standard Webhooks, Anthropic, OpenAI, GitHub, Azure Event Grid or Google Pub/Sub push), verifies them, and publishes each as a thin event on one of your topics.
status: stable
links:
  uses: [subetha:op/createIngestSource, subetha:op/listIngestSources, subetha:op/rotateIngestSecret, subetha:op/deleteIngestSource]
  see_also: [subetha:concept/topic, subetha:concept/publish]
---
`POST /v1/ingest-sources` takes a `provider` and a `topic` you own and returns a `url` to give the
sender. subetha makes the secret for `standard`, `github` and `azure` and shows it once; for
`anthropic` and `openai` you pass the `whsec_…` secret their dashboard shows; for `google` you pass
the push subscription's service account email.

Each verified delivery is published to the topic, which pays as for any publish, as a thin event:
title `<provider>.<type>`, tags `ingest` and the provider, and a JSON message with ids and a few
fields, never the whole payload. A repeated delivery id is published once. Subscription tag filters
can pick out event types. Up to 50 sources per account. See [API reference](subetha:guide/api).
