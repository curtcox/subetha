# Topic transforms

A topic can have a model **summarize**, **translate** or **classify** every message before it is
delivered, and can [answer questions](#asking-a-topic) from its recent messages. The model runs on your own account at
[devicebasedauth.org](https://devicebasedauth.org): its model broker calls Claude, OpenAI or Gemini
models through a provider link you created there (your Anthropic, OpenAI, Google Cloud or Azure
account), so the model usage is billed to you by that provider. devicebasedauth.org charges its
broker fee to your devicebasedauth.org balance. SubEtha charges its own small `transform` price to
the topic owner for each message (and `ask` for each answer) (see [Pricing](pricing.md)).

## Setting one up

Your SubEtha account must be linked to devicebasedauth.org first (Devices → Link
devicebasedauth.org, or `POST /v1/dba/link`).

1. `PUT /v1/transforms?topic=@you/alerts` with the settings below. The answer is `202` with
   `state: "pending"` and an `approval_url`.
2. Open `approval_url` and approve it on devicebasedauth.org. You are approving a credential for
   this topic alone that may call exactly one model, with the monthly spend limit you chose. Only
   your linked devicebasedauth.org account can approve it.
3. `POST /v1/transforms/finish?topic=@you/alerts`. SubEtha checks what was approved and turns the
   transform on (`state: "active"`).

| Setting | Meaning |
|---|---|
| `kind` | `summarize` (the text becomes a short summary, tagged `summarized`), `translate` (title and text, tagged `translated-<language>`), `classify` (adds one of your labels as a tag), or `none` (no change to messages; only [asking](#asking-a-topic)) |
| `ask` | Optional: who may [ask the topic questions](#asking-a-topic) on this credential: `owner` (only you) or `readers` (anyone allowed to read the topic). Off when left out |
| `provider`, `model` | `anthropic`, `openai` or `google`, and a model name such as `claude-haiku-4-5` or `gemini-2.5-flash` |
| `link` | Optional: the devicebasedauth.org provider link to pay with (`lnk_…`); otherwise devicebasedauth.org picks one that serves the model |
| `language` | `translate` only: a language tag such as `fr` or `pt-BR` |
| `labels`, `priorities` | `classify` only: 2–20 labels, and optionally the priority (1–5) to set for a label |
| `instructions` | Optional guidance of your own, up to 2000 characters, such as "disk alerts above 95% are urgent" |
| `on_failure` | Not for `none`. `deliver` (default: the original message, tagged `transform-failed`) or `reject` (the publish fails with 503 and nothing is delivered) |
| `budget_usd_per_month` | The most devicebasedauth.org fees this topic's credential may spend in a month; devicebasedauth.org enforces it |
| `lifetime_days` | 1–30 (default 30). SubEtha renews the credential a week before it ends |

Changing the instructions, labels, language, kind, `ask` or `on_failure` applies at once. Changing the
provider, model, budget or lifetime needs a new approval: the old credential is revoked and the
topic stops transforming until you approve the new one.

`GET /v1/transforms` lists your transforms; `DELETE /v1/transforms?topic=…` stops one and revokes
its credential. Deleting the topic does the same.

## What happens to a message

- Only unsigned, unencrypted messages are transformed: rewriting a signed or end-to-end encrypted
  message would break it, so those are delivered exactly as sent.
- The message's title, text and tags are sent to the model as data, separately from the
  instructions, and the model must answer with a fixed JSON shape. A transform can only change the
  text, the title, the tags and (for `classify`) the priority.
- The publish answer's `X-Transform` header says `ok` or `failed; reason=…`, and the message's
  [trace](publishing.md) records the kind, model, link, SubEtha's price and devicebasedauth.org's
  fee. Reasons include `credential_budget_reached` (the monthly limit),
  `link_cap_reached`, `credential_revoked`, `owner_balance`, `refused` and `cut_off`.
- `X-Dry-Run: 1` quotes the transform price without calling the model.
- Publishing takes longer on a transformed topic: the model answers before the message is stored.
- Retrying a publish with the same `Idempotency-Key` returns the first result and does not call the
  model again.

## Asking a topic

With `ask` set, `POST /v1/ask?topic=…` with `{"question": "What happened to db-1?"}` (and
optionally `since`: a message id, unix time, duration like `1h`, or `all`) has the topic's model
answer from its newest readable messages: up to 100, and 48 KB. Encrypted messages are skipped and
counted in `skipped_encrypted`. The answer is
`{answer, message_ids, messages_used, written_by, subetha_microdollars, dba_microdollars}`, where
`message_ids` are the messages the model relied on (only ids it was given). MCP clients use the
`ask` tool.

- The caller needs to be able to read the topic (the `subscribe` scope on a token or
  devicebasedauth.org grant). With `ask: "owner"`, only you may ask.
- You pay, not the caller: SubEtha's `ask` price and the usual poll fees for reading the messages
  go on your balance, and the model and devicebasedauth.org's fee on your link, within the
  credential's monthly budget. With `ask: "readers"` on a busy topic, choose that budget with care.
- The messages go to the model as data, and the question separately, and the model must answer
  with a fixed JSON shape. Failures are `503` with an `ask` member giving the reason (the same
  reasons as a transform's).

## Revoking

You can revoke a topic's credential on devicebasedauth.org at any time; SubEtha checks it before
every call, stops the transform and shows `state: "revoked"`. Set it up again to resume.
