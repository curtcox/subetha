# SubEtha Privacy Policy

_Effective date: [DATE OF APPROVAL]._

This policy explains what CONCURRENT VIRTUAL ENTERPRISES LLC collects when you use SubEtha, why, and for how long. It is
written to match how the system actually works.

## What we collect

| Data | Why | Retention |
|---|---|---|
| Account: linked devicebasedauth.org account id (or Clerk user/org id), email, handle | sign-in, billing receipts, notices | while the account exists |
| Billing: the paying devicebasedauth.org account, amounts drawn from and settled with tally, ledger entries; Stripe ids of card payments made here before money moved to tally | prepaid balance, reconciliation, tax | as required by law (typically 7 years) |
| Rolling 12-month top-up total from tally | volume discounts while the subetha allowance is funded | cleared on the next successful tally refresh after funding ends; pricing refreshes occur on account reads and nightly |
| API tokens (hashed), devicebasedauth.org device and credential ids, attached device public keys and names, last-seen times | authentication | until revoked or deleted |
| Endpoints you add: email addresses, phone numbers, webhook URLs, push tokens, Slack channel ids, LXMF addresses | delivering messages you route there | until you delete them, or 30 days after a frozen account's grace period (notice sent first) |
| Messages and attachments | store-and-forward delivery | until the message expires (topic retention, default 12 hours, max 30 days); SubEtha Chat rooms with `history_archive` keep archived messages until deleted or the workspace is deleted |
| Message traces (route, costs, delivery results, acks) | showing the topic owner what happened | until the message expires (or 1 hour after its last escalation step, if later) |
| Audit log of account changes | security | while the account exists (nightly D1 backups in R2 are pruned after 35 days) |
| Problem reports you choose to send with "Report a problem" (the app, its version, your last steps, errors and note, encrypted to the people who run that app) | fixing problems | 30 days, or as long as the app says when you send it (at most 90); sooner if its owner deletes it |
| Request logs and metrics (IP address, user agent, timing) | abuse prevention, rate limiting, debugging | 30 days (Cloudflare Workers observability and Analytics Engine retention); D1 Time Travel keeps 30 days and nightly R2 backups keep 35 days |

We don't sell personal data and don't use Content for advertising or model training.

## End-to-end encryption
If a topic uses E2EE, message bodies, titles, and attachments are encrypted on your devices; we
only see metadata needed for routing (topic, id, time, priority, tags, sender device id if
signed).

## SubEtha Chat
When you use SubEtha Chat, we additionally store:
- **Workspace records:** workspace settings, membership, roles, handles, display names, invite
  codes/credits, channel lists, policy settings, and the workspace policy audit log.
- **Room content and uploads:** messages, threads, reactions, pins, bookmarks, reminders,
  scheduled posts, saved-later items, uploaded files and thumbnails, custom emoji, and — when
  enabled — the per-workspace full-text search index and R2 history archive (`history_archive`),
  plus incoming/outgoing webhook definitions and feed tokens.
- **Search by meaning (off unless the workspace's owner turns it on):** numeric embeddings of up to
  20,000 messages, made from their text by a model on Cloudflare Workers AI. Search queries of this
  kind go to the same model. Never encrypted rooms. Turning it off deletes the embeddings.
- **Encrypted rooms (what we can and can't see):**
  - *We cannot see:* plaintext message bodies, titles, edits, or the plaintext bytes of encrypted
    attachments in encrypted channels or encrypted DMs. Encrypted rooms are excluded from
    server-side full-text search, link previews, incoming/outgoing webhooks, and feeds.
  - *We can see:* workspace and room membership, registered device public keys, wrapped room-key
    envelopes, the append-only key transparency log (device registrations, removals, and key
    rotations), message ids and timestamps, sender account/handle/device ids, ciphertext sizes,
    and attachment ids/sizes.
- **Deletion and retention:** deleting a message purges its text, edit history, reactions, pin,
  search index entry and embedding, and uploaded files (including from the archive). Deleting a workspace removes
  its Durable Objects, search index, and archive. Copies already delivered to external endpoints
  (such as email, SMS, webhooks, or feeds) cannot be recalled.

## Who processes data for us
Cloudflare (hosting, storage, email routing, and the model behind search by meaning where a workspace turns it on), tally (keeps your money and takes card payments through Stripe), devicebasedauth.org (sign-in and device credentials), Clerk (sign-in, where offered), and — only for
transports you enable — Apple/Google push services, Slack, Twilio (SMS/voice), email providers
(Cloudflare Email Service or Amazon SES), and the Reticulum network via our gateway. Data may be processed in the United States and
other countries where they operate.

## Visibility between users
Devices never learn which other devices subscribe to a topic or how they're reached. Topic owners
see traces of their own topics, including masked destination addresses.

## Your rights
You can export your account data at any time for free using **Export my data** in the console
(under the **Account** tab) or by calling `GET /v1/export` with an admin credential (SubEtha
Chat workspaces also provide `GET /v1/chat/{ws}/export` for full archived room history). To request
account deletion, or to exercise any data-protection right you have where you live, contact
curtcox@gmail.com. We respond within 30 days. Billing and audit records may be kept where the law
requires it.

## Children
The Service is not directed to children under 13 (or the age required by local law).

## Changes and contact
We'll post changes here with a new effective date. Contact: CONCURRENT VIRTUAL ENTERPRISES LLC, 7425 AMHERST UNIVERSITY CITY MO 63130,
curtcox@gmail.com.
