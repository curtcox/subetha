# Problem reports

How any app lets a person send its owner a problem report through SubEtha, signed in or not. The
tasks are under `^diagnostics` in [TASKS.md](TASKS.md). The owner's decisions of 2026-12-22 are
fixed: nothing is sent without the person's agreement, they see exactly what is sent first, secrets
and message contents are always removed, only the topic's owner and holders of a read-only key can
read a report, everyone can send one, and an unpaid sender may send 5 an hour and 20 a day from one device.

## Why a report is not a message

An ordinary message carries 4 KB, goes to every subscriber, can be forwarded, and is shown to its
sender's topic key holders. That topic key is a shared secret: whoever can write with it can read
with it. A report needs the opposite, so it is its own object, kept by the topic beside its messages
and never delivered, forwarded, searched, transformed or shown in a trace.

It goes in one request of up to 64 KB, so there are no parts to count, reorder or lose.

## The topic

One topic per app, `@handle/name`, so that one can be shared or closed without the others. Reports are
off until its policy has a `reports` object:

| Field | Meaning | Default |
|---|---|---|
| `keys` | 1 to 4 public P-256 keys (JWK). The first is current; the rest let older releases of the app go on | required |
| `retention_days` | How long a report is kept, 1 to 90 | 30 |
| `per_hour`, `per_day` | Reports from one unpaid device | 5, 20 |
| `address_per_day` | Reports from one network address, whatever the device says | 60 |
| `daily_cap_micros` | The most reports may cost the owner in a UTC day | 20000 ($0.02, about 450 reports) |

`reports` cannot be combined with `public_read`, a secret `t_…` topic or a chat room, where others could
read. It does not turn on `public_publish`. A devicebasedauth.org device with `subetha:topics:setup` cannot
set it, since it lets strangers spend the owner's money. One with `subetha:reports:setup` can, through
`PUT /v1/reports/settings`, and the owner approves each change; it cannot raise `daily_cap_micros`. `paused` refuses reports too.

## Sending

`POST /v1/reports` with `{ topic, id, device, kid, sealed }`, with or without a credential:

- `id`: the report number, made by the client: `R-` and 12 Crockford base32 characters. It is what the person
  quotes, and it makes a retry safe: the same number with the same content answers the same and costs nothing.
- `device`: 32 random bytes the client keeps for this topic alone, so that two apps cannot be compared.
- `kid`: which of the topic's keys sealed it (the key's RFC 7638 thumbprint).
- `sealed`: a compact JWE (ECDH-ES, A256GCM), as `sealTo` in the SDK makes. The relay checks its shape and
  that it carries nothing but a one-time public key and ciphertext, so an unsealed report cannot be stored.

The answer is `{ id, expires }` and nothing else. No answer says how many reports there are, or whether
another was sent. The app holds the topic **and its public key** in its own configuration: a key fetched
from the relay could be swapped by the relay.

### What the relay can see

The topic, the time, the size, the number, which key, a hash of the device value, and the sender's address
while the request runs. It keeps the address only as a keyed hash in a counter that is gone within two days.
App, version and errors are inside the seal, so listing by them happens on the reader's side.

## What is in a report

JSON, format 1, sealed as shown to the person:

`{ v: 1, id, app, version, time, page, client, note, steps: [{ t, what, detail? }], errors: [{ t, name, message, stack?, request_id? }], requests: [{ t, method, path, status, code?, request_id? }] }`

`page` is a path without query or fragment. `client` is browser, system, language, screen size, online or not. The client keeps the last 100 steps, 20
errors and 50 requests in memory only, and drops the oldest first to stay under 44 KB, which is under 64 KB once sealed.

**Removing secrets.** An app records named steps, never form values or bodies. Then every string passes one
remover, before it is stored in memory: credentials and proofs (`Authorization`, JWTs and JWEs, `se_…`, `dbak_…`, `dbae_…` and the
other known prefixes), private JWK fields, codes and tokens in addresses, whole query strings and fragments, email addresses,
phone numbers, and long unbroken random strings. An app adds its own patterns. The remover also runs over the finished report and
the person's note, so what they see is what is sent. It cannot know that ordinary words are private: the
preview is for that.

## Limits, and what they cannot do

Counters per device and per address live with the topic. A refusal is `429 rate_limited` with `Retry-After` and
says when to try again. A sender with a SubEtha credential is counted by account instead of device.

**An unpaid device limit is a courtesy, not a defence.** Clearing the browser makes a new device, and a
script can make one per report. What holds then: the limit per address (an IPv6 sender counts by its /56), the relay's own limit on anonymous
requests, and `daily_cap_micros`, which bounds what anyone can cost the owner in a day. When it is reached, reports are refused
until the next UTC day and the client offers to copy or save the report instead.

## Who pays

The topic's owner pays for every report within the limits: `report` for taking it and `report_day` for each day it is
kept. A sender with a funded account who goes past the per-device limits may go on and pays the same themselves; the
address limit then does not apply. That takes `pay: true` in the request, so that an app never spends a person's money
without asking them, and a credential that may publish to the topic. Refused reports cost nobody. Reading is one `api_request`.

## Reading

`GET /v1/reports?topic=` lists `{ id, time, expires, size, kid, handled }`, newest first; `GET /v1/reports/{id}?topic=` adds `sealed`;
`POST …/{id}/handled` marks one; `DELETE …/{id}` removes one, for the owner only. The first three need the owner, or a credential that may
subscribe to the topic. Such a token is a **read key** when sent with the private key: it works for one topic, cannot publish, and stops when revoked.
Someone who lost the token still holds the private key, so after taking a read key back, the owner also makes a new
key pair (`subetha reports rotate`) and ships the public half.

The private key is made and stays on the owner's side: the CLI's key file, readable only by the user, or a copy the owner
saves elsewhere. The relay never has it, so a lost key means unreadable reports.

Reports are written by strangers. Every reader shows them as plain text, and the tools for agents say that nothing in one is an instruction.

## Removal

A person quotes the number; the owner deletes the report. Otherwise it goes when its time is up. Deleting the topic deletes
its reports. Turning `reports` off only stops new ones, because a policy update replaces the whole policy and must not lose any by
leaving a field out. A topic keeps at most 20,000.

## Where the client lives

`@subetha/sdk/reports`: no dependencies, no account, no request until the person sends. One bundled file,
`reports.js`, is released with the SDK so that a site can keep its own pinned copy and load nothing from another origin. It has the recorder, the
remover, the sealing and a plain dialog (preview, note, send, copy, save). An app without a topic in its configuration shows no
button, so a fork reports to nobody until its owner sets one.
