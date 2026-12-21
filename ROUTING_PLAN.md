# Routing additions: any-of tag filters, dead-letter topics, topic forwarding

> Three routing features borrowed from message brokers such as RabbitMQ, adapted to SubEtha's
> rules: the owner pays and owns the topology, policies intersect, every message has a trace, and
> signed or encrypted messages are never altered.

Status: **all four phases built** (any-of tag filters, dead-letter topics, exhausted escalations, topic forwarding). This file holds the design, its decisions (cited as **[R n]**)
and the phases of work (§5). The comparison that led here is in the
[options doc](https://claude.ai/artifact/PgCG3TZGX5fGPEo85EAoCM). This plan narrows it in two places:
dead-letter events are thin (**[R5]**), and replay is a redeliver call, not a republish (**[R7]**).

## 1. Why these three

| Gap today | Feature | Cost |
|---|---|---|
| Subscription tag filters are AND-only (`routing.ts`, `durable/topic.ts` `matches`) | **Any-of tag filter** `tags_any` | Small: one filter field, two match sites, one query parameter |
| Deliveries that fail for good are dropped after 5 attempts; only a trace and an hourly `endpoint.failed` site event record them (`delivery/consumer.ts`) | **Dead-letter topic**: failures become messages on a topic the owner picks | Small to medium: one policy field, one publish at the failure point, a redeliver call |
| A subscription only goes topic → endpoint, so a publisher must name every topic its readers want | **Topic forwarding**: an endpoint whose address is another of the owner's topics | Medium: a new relay-internal transport, a sender, a SKU, loop limits |

Out of scope: prefix and wildcard subscriptions, work-queue (competing consumer) mode, live
streams across several topics, and forwarding to another account's topic. Each one builds on
forwarding, so they are listed as next steps in §6.

## 2. Any-of tag filters

### Design

- `SubscriptionFilter` (`workers/api/src/model.ts`) gains `tags_any?: string[]`, with the same limits
  as `tags`: at most 32 strings of 1–64 characters each.
- A message passes when **every** `tags` entry is present **and**, if `tags_any` is set, **at least
  one** `tags_any` entry is present. Both lists can be set on one subscription. **[R1]**
- Live subscribers use the query parameter `tags_any=a,b` (alias `any_tags`). `tags` keeps its
  ntfy meaning (all of these), so stock ntfy clients see no change.

### Changes

| Area | File | Change |
|---|---|---|
| Model | `workers/api/src/model.ts` | `tags_any` on `SubscriptionFilter` |
| Queued match | `workers/api/src/routing.ts` (the `filtered` check) | add the any-of test |
| Live match | `workers/api/src/durable/topic.ts` (`matches`, ~line 110) | same test |
| Parsing | `workers/api/src/ntfy.ts` `parseFilter`; `subscription-routes.ts` `validateSubFilter` | parse and validate |
| Spec | `spec/README.md` (subscribe parameters), `spec/openapi.yaml` `SubscriptionFilter`, `spec/tools.json` (MCP `poll` / `wait_for_message` arguments) | document the field |
| SDKs | `sdk/js/src/client-receive.ts` (`query`, subscribe options), `sdk/js/src/cli.ts` (`--tags-any`), `sdk/python/src/subetha/_receive.py` | pass it through |
| Console | `apps/site/public/console/console.js` subscription form | an "any of these tags" input |
| Docs | `docs/subscribing.md` filter table, `docs/transports.md` recipe step 2 | one row, one clause |

The Rust core and the mobile SDKs subscribe through the same query string. Add the option to
their subscribe calls only if they already expose `tags`.

### Tests

- `routing.ts` unit cases: all-only, any-only, both, neither, and an empty message tag list.
- `workers/api/test/relay.test.ts`: a live stream with `tags_any` gets only matching messages.
  `policies.test.ts` or `transports.test.ts`: a queued subscription filtered by `tags_any`.
  Validation: 33 entries and empty strings are rejected.
- `sdk/js` query-string test.

**Done when** the tests pass, the docs list the parameter, and `pnpm -r test` is green.

## 3. Dead-letter topics

### Design

- **Policy field.** `TopicPolicy.dead_letter?: string`, set with `PUT /v1/topics/{topic}`. The value
  is a topic name. It must belong to the same account, must not be the topic itself, and must not
  be a chat topic, checked when the policy is set. **[R2]** The target is checked again on every
  dead letter: if it was deleted or changed hands, the trace records `dead letter failed` and the
  field stays, so re-creating the topic resumes dead-lettering.
- **What gets dead-lettered.** `TopicPolicy.dead_letter_on?: ("failed" | "unacknowledged" |
  "not_sent")[]`, default `["failed"]`. **[R3]**
  - `failed`: the permanent-failure branch in `delivery/consumer.ts`, meaning a 4xx, a
    `PermanentError`, the deadline passed, or the 5th attempt failed.
  - `unacknowledged`: an escalation used every step and nobody acked
    (`deliveryState` → `unacknowledged`). Today this state is only computed when a trace is read.
    Phase 3 adds the transition (§5).
  - `not_sent`: the reservation was refused (`recordDelivery … result: "not sent"` in
    `durable/topic.ts`). This is opt-in, because it usually means the balance is empty, and the
    dead-letter publish would be refused for the same reason.
- **Thin events.** **[R5]** A dead-letter message is a thin event, as ingest publishes them
  (`ingest.ts` `publishThin`). The original message is not copied: it may be larger than the
  4,096-byte limit, and copying would put its text in a second place. The event looks like this:

  ```json
  {
    "title": "Delivery failed: webhook",
    "tags": ["dead-letter", "failed", "webhook"],
    "content_type": "application/json",
    "message": "{\"topic\":\"@me/orders\",\"id\":\"01JD…\",\"subscription\":\"sub_…\",\"endpoint\":\"end_…\",\"transport\":\"webhook\",\"reason\":\"failed\",\"error\":\"HTTP 410\",\"attempts\":5,\"suppressed\":0}"
  }
  ```

  The tags let owners route dead letters with ordinary subscriptions. Tags filter by reason and
  transport, and `tags_any` (§2) covers "webhook or slack".
- **Idempotency.** The publish uses `Idempotency-Key: dl:<message id>:<subscription id>`. A
  consumer retry after the publish therefore cannot double it.
- **Recursion guard.** **[R4]** The topic DO publishes dead-letter events with an internal flag,
  `PublishInput.deadLetter = true`. That flag is copied onto each `DeliveryJob` (`dl: true`), and
  the consumer never dead-letters a job that carries it. Tags aren't used for this, because a
  publisher controls tags.
- **Flood cap.** **[R6]** The cap is 60 dead-letter events per (source topic, subscription) per
  hour. Beyond that the source topic DO counts suppressed failures in storage and sends
  the count when the hour ends (**[R16]**). The cap is a policy field,
  `dead_letter_per_hour`, from 1 to 600.
- **Billing.** Each dead-letter event is a normal publish charged to the owner, plus the
  dead-letter topic's own fan-out. It appears in the source message's trace as
  `dead-lettered → @me/dlq (01JE…)` and in dry runs as a possible cost.
- **Redeliver, not republish.** **[R7]** Republishing the original with the same id is dropped
  as a duplicate by id dedupe, so replay needs its own call:
  `POST /v1/redeliver {"topic":"@me/orders","id":"01JD…","subscription":"sub_…"}`. It queues one new
  delivery job for that subscription from the stored message. It reserves funds, checks the
  current policy and records the attempt in the original trace. It needs owner credentials and
  answers `404 not_found` once the message is gone (no new error code). It answers `409 conflict`
  when the current policy would filter the subscription out. Docs advise a `retention_s` on the
  source topic that covers the replay window.

### Changes

| Area | File | Change |
|---|---|---|
| Model | `model.ts` `TopicPolicy`; `types.ts` `DeliveryJob` (`dl`), `PublishInput` (`deadLetter`) | fields |
| Policy validation | `app.ts` `PUT /v1/topics/:topic` (policy validation it calls) | same owner, not self, not chat, cap range |
| Failure hook | `delivery/consumer.ts` permanent branch, beside `stageSiteEvent(... "endpoint.failed")` | call `topic.deadLetter(...)` unless `job.dl` |
| Topic DO | `durable/topic.ts` | new RPC `deadLetter(msgId, sub, reason, error, attempts)`: the hourly counter, then `topicStub(dl).publish(...)`; add to `TopicRpc` |
| Redeliver | `app.ts` (route), `durable/topic.ts` (`redeliver` RPC that rebuilds one job, reusing the reservation code in `publishInner`) | new endpoint |
| Exhausted escalation (phase 3) | `durable/topic.ts` `recordDelivery` | after recording, if the plan has an `after_s` step and the state is now `unacknowledged`, dead-letter once (an `unacked_dead_letter` flag in the trace); `deliveryState` counts only delivery outcomes, not notes |
| Spec | `spec/openapi.yaml` (`TopicPolicy`, `/v1/redeliver`); `spec/README.md` covers the protocol only, so it is unchanged | document |
| Console | `console.js` policy form | dead-letter topic, reasons, cap |
| Docs | `docs/alerts.md` (new "Dead letters" section with a replay recipe), `docs/tokens.md#topic-policies`, `docs/concepts.md` routing paragraph, a `docs/samples/curl/dead-letter.sh` sample (CI runs samples) | document |
| SDKs | `redeliver()` in `sdk/js` and `sdk/python` (their topic policies are untyped objects) | pass through |

### Tests

- `workers/api/test/transports.test.ts`, or a new `dead-letter.test.ts`, covering:
  - a webhook answering 410 produces one dead-letter message with the right tags and fields;
  - a 5xx dead-letters only after the 5th attempt;
  - a consumer retry after the dead-letter publish does not duplicate it;
  - a failure on the dead-letter topic's own subscriptions is not dead-lettered;
  - the 61st failure in an hour is suppressed, and the next event carries `suppressed`;
  - policy validation refuses another owner's topic, the topic itself and chat topics;
  - deleting the dead-letter topic clears the field.
- `escalation.test.ts` (phase 3): with `unacknowledged`, an escalation whose steps all run with
  no ack dead-letters exactly once, and an ack before the last step prevents it.
- Redeliver: it queues one job, is charged, honours current pause and policy, and returns 410
  after expiry.
- Pricing invariants are unchanged: a dead-letter event is a `publish`.

**Done when** the tests pass, the sample runs in CI, and the console can set and clear the policy.

## 4. Topic forwarding

### Design

- **An endpoint kind, a relay transport.** **[R8]** `POST /v1/endpoints {"kind":"topic","address":"@me/all-alerts"}`
  adds `topic` to the transport list (`spec/schema/message.schema.json` enum, the Rust
  `Transport` enum in `sdk/core/src/envelope.rs`, the TS `Transport` type). A forward is then an
  ordinary subscription and gets everything subscriptions already have: filters, `min_priority`,
  pause, `after_s` (so "forward to `@me/oncall` if unacked after 60 s" works), route `allow`/`deny`
  and traces.
- **Own topics only.** **[R9]** The address must be a topic owned by the endpoint's account. No
  verification code is needed, so the endpoint is created verified. The target is checked again
  when the job runs, because ownership can change.
- **Delivery through the queue.** A `topic` sender in `delivery/senders.ts` calls
  `topicStub(target).publish(...)` with the owner as caller and a new
  `PublishInput.forward = { from: <source topic>, depth: n }`. The publish keeps the
  original `id`, `time`, `sender`, `sig` and `enc` unchanged. The target stores the envelope as is
  and does not run its transform on forwarded messages, so signed and encrypted messages stay
  valid and unsigned ones aren't rewritten twice. **[R10]**
- **Loops.** **[R11]** There are two guards:
  - Id dedupe in the target topic, which already exists. A message coming back to a topic that
    has it is a duplicate and fans out no further, which ends A → B → A.
  - A depth cap of 4, which ends long chains. `forward.depth` is relay-side input, not an
    envelope field, so publishers can't set it, and `hops` keeps its edge meaning.
- **Policy.** **[R12]** The source's account/topic/subscription intersection decides **whether**
  to forward. The target's own policy, subscriptions and route intersection decide where the
  message goes **from there**. The message's own `route` (mode, `deny`, `max_cost_usd_micros`)
  travels with it. The cost cap covers the whole chain (**[R14]**).
- **Billing.** **[R13]** A new SKU `deliver_topic` in `pricing/costs.yaml`, priced from a Durable
  Object request and duration like `publish`, kept above cost by the margin invariants. The
  target's fan-out is charged as usual. Dry runs on the source show the forward step and
  the targets' fan-out (**[R15]**).
- **Traces.** The source trace records `delivered → @me/all-alerts`. The target trace records
  `forwarded from @me/orders (depth 1)`. Both are visible only to the owner, who owns both
  topics.

### Changes

| Area | File | Change |
|---|---|---|
| Transport enum | `spec/schema/message.schema.json`, `sdk/core/src/envelope.rs`, TS SDK protocol types, `pnpm vectors` | add `topic` |
| Endpoint validation | `endpoint-model.ts` `validateAddress` and endpoint create | `kind === "topic"`: a topic name owned by the caller; created verified |
| Sender | `delivery/senders.ts`, a new `delivery/topic.ts` | publish to the target; a refused or missing target is a `PermanentError` (so it dead-letters, §3) |
| Publish input | `types.ts` `PublishInput.forward`; `durable/topic.ts` `publishInner` | keep the id and envelope, skip the transform, enforce depth, write the trace line |
| Pricing | `pricing/costs.yaml` `deliver_topic`; `pnpm pricing` | new SKU, regenerated table |
| Topic deletion | `app.ts` `DELETE /v1/topics/:topic` | pause `topic` endpoints that point at a deleted topic |
| Spec / docs | `spec/README.md` (routing and transports), `spec/openapi.yaml` (endpoint kind), `docs/transports.md` (new "Topic forwarding" section), `docs/concepts.md` (Transport row), `docs/pricing.md`, a `docs/samples/curl/forward.sh` sample | document |
| Console | `console.js` endpoint form | "Another of my topics" kind with a topic picker |
| MQTT gateway | `gateways/mqtt` docs | a note that fan-in from many MQTT topics goes through forwarding until patterns exist |

### Tests

- `transports.test.ts` or a new `forwarding.test.ts`, covering:
  - a forward delivers the same id to the target's live subscribers and queued endpoints;
  - a signed message still verifies after forwarding;
  - an encrypted message passes through unchanged;
  - the target's transform does not run on forwarded messages;
  - A → B → A stops at the duplicate, and a chain of 5 stops at depth 4 with a trace line;
  - another account's topic is refused at endpoint create and at send time;
  - `after_s` on a forward is skipped once the message is acked;
  - the owner is charged `deliver_topic` plus the target's fan-out;
  - a missing target dead-letters.
- Pricing invariant tests cover `deliver_topic`.
- Conformance vectors are regenerated with `topic` in the transport enum, and the Rust,
  Python, Swift and Kotlin vector tests pass.

**Done when** the tests pass, the vectors and price table are regenerated and committed, and the
sample runs in CI.

### As built

- The forwarded envelope keeps its `topic` field (the source topic): it's inside the signature
  and the E2EE associated data, so it is left alone for unsigned messages too.
- The target charges no publish fee for a forward (`deliver_topic` on the source pays for it),
  and a forward that arrives as a duplicate is free.
- The depth check is in the sender: the fifth forward fails with `forward depth limit reached`
  before it calls the target.
- A topic can't forward to itself (refused when subscribing). A job for a subscription paused by
  a topic deletion is skipped, like any paused subscription.
- Conformance vectors carry no transport ids, so regenerating them changed nothing.
- Not tested separately: the transform skip (forwards never ask for one) and `after_s` on a
  forward (the same consumer path as every escalation).

## 5. Phases

Each phase is one PR and leaves `main` deployable. Phase 1 has no dependencies. Phase 2 uses
phase 1's `tags_any` only in its docs example. Phase 4 uses phase 2 so that a failed forward
dead-letters.

| Phase | Scope | Depends on |
|---|---|---|
| 1 | Any-of tag filters (§2): **built** | — |
| 2 | Dead-letter topics for `failed` and `not_sent`, flood cap, redeliver (§3): **built** | 1 (docs only) |
| 3 | Dead-lettering exhausted escalations (`unacknowledged`): **built** | 2 |
| 4 | Topic forwarding (§4): **built** | 2 |

Every phase adds an entry to [CHANGELOG.md](CHANGELOG.md) and ticks its part of `^routing` in
[TASKS.md](TASKS.md).

## 6. Next steps after this plan

- **Prefix patterns for endpoint subscriptions** (`@me/prod-*`). They reuse the namespace-prefix
  grammar already used for tokens and DBA grants (spec §1.4), with a per-owner pattern table
  cached in each topic DO.
- **Cross-account forwarding**, gated on publish permission on the target topic.
- **Endpoint pools** (one of N webhooks per message), only when a customer asks for failover.

## 7. Decisions and open questions

### Decisions

| # | Decision |
|---|---|
| R1 | `tags` stays all-of (ntfy meaning); `tags_any` is a separate list, and both may be set. |
| R2 | A dead-letter topic belongs to the same owner, isn't the source itself, and isn't a chat topic; checked when set and again on every dead letter. |
| R3 | Dead-letter reasons are `failed` (default), `unacknowledged` and `not_sent`, chosen per topic. |
| R4 | Recursion is stopped by a relay-set flag on the publish and the job, never by tags. |
| R5 | Dead-letter messages are thin events that reference the original by topic and id; no copy. |
| R6 | Up to 60 dead-letter events per source subscription per hour by default; the rest are counted in `suppressed`. |
| R7 | Replay is `POST /v1/redeliver` for one subscription, because republishing the same id is deduped. |
| R8 | Forwarding is an endpoint kind and transport named `topic`, so it reuses subscriptions as they are. |
| R9 | Forwarding goes only to the owner's own topics for now. |
| R10 | Forwarded envelopes are stored unchanged; the target's transform doesn't run on them. |
| R11 | Loops end at id dedupe and a relay-side depth cap of 4. |
| R12 | Source policy decides whether to forward; target policy decides fan-out; the message's `route` travels with it. |
| R13 | Forwards are billed under a new `deliver_topic` SKU; the target's fan-out is billed as usual. |
| R14 | `max_cost_usd_micros` caps the whole forwarding chain. The topic first published to keeps the budget in the message's trace (`chain`), and each topic claims its planned deliveries there before making them, first come first served; a claim is keyed by topic, so a retried forward counts once. Live deliveries are always made. A topic's own `max_cost_per_message_micros` stays per topic. |
| R15 | Dry runs on a source include the targets' fan-out (`forwards`): nearest first, each topic once, within the same budget, at most 32, one API request each. |
| R16 | The default cap stays 60 an hour. The count held back goes out when the hour ends (the DO alarm), as an event with the tag `suppressed`; if it can't be sent it waits for the next dead letter. |
| R17 | Dead letters never copy the original: R5 stands, and `retention_s` covers replay. |
| R18 | Mobile SDKs get `tags_any` when they expose subscription filters generally. |

R14 to R18 answer the plan's open questions; the owner decided them on 2026-12-15.
