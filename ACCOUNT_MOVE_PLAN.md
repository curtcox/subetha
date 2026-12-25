# Moving between accounts

> Move topics, a handle or money from one SubEtha account to another, or bring two accounts together,
> without renaming anything.

Status: **designed 2026-12-24 and built: moving topics (§3), the handle (§4) and money (§5), and joining two accounts (§6)**. The tasks are under `^account-move` in
[TASKS.md](TASKS.md). The owner decided **M1**; the rest follow from it or from how the relay
works, and stand unless the owner says otherwise.

Below, **old** is the account that gives and **new** the one that receives.

## 1. Decisions

| # | Decision |
|---|---|
| M1 | **Names never change.** A moved topic keeps its name; only its owner changes. `@old/door` stays `@old/door` when `@new` owns it. (Owner, 2026-12-24.) |
| M2 | A name's prefix says who *made* it, not who owns it. Ownership is already stored for each topic (`TopicMeta.owner`), and every access and billing check but one uses that. The exception, creating a topic by its prefix, asks who holds the handle (M7). |
| M3 | Moving topics and moving the handle are separate. Moving a topic doesn't need the handle to move, and moving the handle moves no existing topic by itself. |
| M4 | Both accounts must be proven, each by a sign-in in the last 10 minutes (§2). |
| M5 | Every move has a dry run that lists what changes, what stops and what it costs. The move carries the dry run's hash, and is refused if anything on the list has changed since. |
| M6 | The old account keeps access to a topic it gave unless the person turns that off: its account id is added to the topic's `allowed_publishers` and `allowed_readers`. Its sensors, tokens and scripts then work as before. They pay for what they publish, as any allowed publisher does; the new owner pays for the rest. A token's own cap then covers only what it pays for, so the dry run points at the topic's daily cap for a limit on deliveries. |
| M7 | An account can hold several handles. Its own handle is what it is called and what `@me/` means, and never changes. A handle it receives only gives it the right to make topics under that prefix. |
| M8 | SubEtha moves no money. The person transfers it in tally, under tally's limits (§5). |
| M9 | History stays where it happened: ledger, receipts, usage and audit log are not rewritten. |
| M10 | There is no undo button. While both accounts are open, moving back is the same operation the other way, with the same proof. §3 lists what a move back doesn't restore. |

M1 has a second benefit: signatures and encryption cover the topic's name, so old messages still
verify and decrypt after a move, and bookmarks, feeds and email addresses keep working.

## 2. Proving both accounts

1. On the old account, the person picks what to move and names the new account by its handle or id.
   They sign in again, and the relay stores a pending move for that one account, for an hour.
2. On the new account, in this browser or on another device, the pending move is listed. The person
   reviews what it changes there (§7), signs in again and accepts. Until then nothing has changed, and either
   account can cancel.

There is no link or code to accept with, so nothing to leak: only the named account sees the offer.

**What counts as signing in again**

- devicebasedauth.org: a sign-in with `prompt=login`, started for this move, by the account that is
  linked. The ID token must carry `dba_confirmed_at`, under 10 minutes old. Without it the sign-in is
  refused: the request passes through the browser, which could drop `prompt`.
- Google or GitHub: a session whose first-factor age (`fva`, as devicebasedauth.org's
  `src/auth/reverify.js` reads it) is under 10 minutes.
- Nothing else. An admin API token or a console session can run a dry run and cancel an offer, no
  more; devices, AI clients and agent browsers (`agent-traffic.ts`) can do nothing here. An account that has only an API
  token, as from a chat invite, adds a sign-in first.

An organization's account needs an admin of the organization. Both accounts' audit logs name the
other account, and both consoles show the finished move for 30 days.

## 3. Moving topics

Any `@handle/…`, `t_…` or global topic can move: one, several or all. Chat rooms are owned through
their workspace and move only with it (§4).

### What follows the topic

| Thing | What happens |
|---|---|
| Messages, schedule of expiry, acks, idempotency keys | Stay in the topic's Durable Object, untouched |
| Policy | Kept. `allowed_*` lists keep naming the same accounts, tokens and devices; M6 adds the old account |
| Open streams | Kept if the caller may still read; otherwise closed with 4403 |
| Wrapped topic keys (`topic_keys`) | Kept, and now the new owner's to manage. Its devices need the key from a device that has it: the relay can't open one |
| Attachments (`files`) | Same links. The new owner pays for downloads and storage |
| Problem reports | Kept. They are sealed to keys in the policy, which only holders of the key file can open |
| Webhook sources (`ingest_sources`) that post to it | Move, with the same address and secrets, so the sender changes nothing |
| Endpoints subscribed to it | Moved when every topic they serve moves, else copied. They stay verified: one person has just proved both accounts |
| Slack bindings | Move when the new account has the same Slack workspace connected |
| Global name (`topic_names`) | Moves with its topic, free, and off sale. Refused while someone is buying it. A name with no topic can be moved too |

### What doesn't, and is listed in the dry run

| Thing | What happens |
|---|---|
| Browser push endpoints | Belong to a browser signed in to the old account. Paused until that browser signs in to the new one |
| "As me" and app endpoints, transforms, guarded-voice credentials | Hold a devicebasedauth.org approval paid by the old account. Paused until the new owner approves again (PRINCIPLES.md §11.4) |
| Slack bindings, otherwise | The channel's messages stop going out; what is posted there still comes in while the old account has access (M6) |
| Dead-letter topics and forwards between a topic that moves and one that stays | Paused, as when their target is deleted: both ends must have one owner |
| Phone endpoints outside the US | Deliver only if the new account has that country on |
| Tokens and devices of the old account | Stay with it, and work through M6. With M6 off they stop |
| devicebasedauth.org grants that name the topic | Unchanged, as the name is. Grants on `@me/…` see §4 |

A move is refused, with the reason, while the topic has a guarded-voice call open, when either
account is paused or frozen, or when the new account can't pay the charge below.

**Clashes.** Names are unique, so two topics can't clash. What can is an endpoint the new account
already has for the same address: the existing one is used, and its settings are kept.

**If a moved topic is deleted,** its name goes back to whoever holds the handle, who may make it
again. The delete confirmation says so when that is another account.

**Price.** Two `record_change` for each topic and about one for each other thing, paid by the new account and shown in the dry run.

**Moving back** restores all of the first table. What was paused stays paused until turned on.

### Doing it safely

A move touches a Durable Object for each topic and rows in D1, so it can stop halfway. It uses the
pattern of `names.ts` (N11): a row in `account_moves` alone says how to finish.

1. **Lock.** `account_move_items` has a row for each topic until it has moved. Accepting writes the move with its topics. Until it is done, neither account can delete
   or edit those topics, sell their names, or start another move of them.
2. **Hand over each topic**, in one call to its Durable Object, `changeOwner(move, from, to)`:
   - bill connection rent so far, settle rounded-off debt and return every credit lease, all to the
     old account. `returnLeases` pays back `meta.owner`, so if a return fails the owner must not
     change yet: the step ends and is tried again;
   - then, in one storage write, set the owner, tier, account transports and pause state;
   - then close the streams that lost access.

   Repeating it for the same move only applies the new owner's settings again. Publishes under way
   finish first and new ones wait (`whileOwned`), so
   each one is billed to exactly one owner. Deliveries already queued stay reserved on, and settle
   to, the old account.
3. **Move the rows** in one D1 batch for each topic. `topicQueries.upsert` never changes an owner, on
   purpose, so this needs its own query. Then `syncTopicSubscriptions`.
4. **Finish.** Audit both accounts and release the lock.

Any reader of the move, a retry or the nightly cron carries on from the first topic that isn't done.
It only goes forward: undoing half a move could fail halfway too.

## 4. Moving a handle

A new table, `handles (handle PRIMARY KEY, account_id, added_at)`, says who holds each prefix, filled
from `accounts.handle`. A handle that moved can move on, or back. `handleAvailable`, `autoCreateOwnerFor`, `idByHandle` and the reserved-name
check read it instead. The move updates that one row, so there is no moment when the handle is free
for someone else to take.

- **New account has a handle.** It keeps its own, and `@me/` still means that one. It can now also
  make `@old/…` topics, by the full name.
- **New account has none.** The one it receives becomes its own.
- **Old account.** `accounts.handle` is cleared and `former_handle` keeps the name. `@me/` goes on
  meaning `@old/…` there, so devices with grants or code that say `@me/` still reach the same topics,
  under M6. `@me/` only spells out a name; access is still checked. It can't take another handle, as
  that would silently change what `@me/` means on its devices.
- **Stored token scopes** hold the full name (`resolveMeScopes`), so they don't change.
- An account can hold 5 handles besides its own.

A handle is one item of a move, `@old`, next to its topics. Once the workspace has its new owner, each
of its rooms becomes an item too, so a big workspace moves in batches like topics do.

The dry run offers to move all `@old/…` topics as well, since most people mean both. Those left
behind stay the old account's.

**The chat workspace goes with the handle**, because a workspace is its handle. Its rooms' topics get
the new owner by §3. The new account becomes the workspace's owner, and the old one a plain admin, so
its messages stay its own to edit and its devices can pass on the keys of encrypted rooms. The new one
joins the channels the old one is in, but not its direct messages, which belong to who is in them. A
connected AI client or bridge keeps its own membership, but the account that pays for it stays the
old one. Memberships in other people's workspaces don't move: the person joins with the new account.

## 5. Moving money

A SubEtha account holds no money. Its devicebasedauth.org account does, in tally, and SubEtha spends
from the allowance set there for subetha.us. So:

| Case | What to do |
|---|---|
| Only the old account has devicebasedauth.org linked | Move the link to the new account, as a step of the move: linking it there by hand is refused while it opens the old one. The money comes with it, and nothing is transferred. The old account then needs another way in, or closes (§6). It is the last step, so that the old account pays what its topics owe, and it pays for the move, as the new one has nothing to pay with yet |
| Only the new one does | There is nothing to move |
| Both do | The person transfers it in tally, below |

1. SubEtha returns what it holds: `payerChanged(true)` settles what was used and gives the rest of
   the lease back. That also lets a withdrawal waiting in tally go through. Reservations for rent and
   deliveries in flight are shown, and not waited for, since an open stream always has one: they go
   back to the identity that paid for them when they end, also after the link has moved.
2. The person opens tally, signed in with the old devicebasedauth.org account, moves the subetha.us
   allowance to their balance and transfers the balance. SubEtha links there and shows the new
   account's id to copy. It never asks for a grant to do it (`tally:transfer:write`).

tally's limits (its T7 and T30) can leave some behind, and the page says so with the reason:

- a transfer is at least $1, and at most $500 per UTC day;
- money added in the last 7 days can't be transferred yet;
- credit from selling a topic name is spend-only: it can never be transferred, only spent;
- an account with an open card dispute can't transfer.

## 6. Bringing two accounts together

One move of everything, with `join: true`, offered and accepted like any other (§2), from **Account**
and **Devices**. Closing the old account is its last item, so it waits for all others.

1. **Compare.** The old account's plan shows what it holds. The new one sees both side by side, once
   the old one has offered: handle, topics, devices in use, tokens, chat workspaces, sign-ins. If the old
   one has more devices in use, the page suggests keeping that one instead, since those are the work to redo.
2. **Money** (§5). If both accounts have devicebasedauth.org, the person transfers it before the move,
   because closing an account strands what is left in it. Otherwise the link moves with the rest. Credit
   that only SubEtha holds, with nobody paying for the account, is handed over at the end.
3. **Handle, workspace and topics** (§3, §4), as one move.
4. **Credentials**, which is where a closed account differs from M6:
   - an API token limited to topics that moved goes to the new account with the same secret, scopes
     and caps, so what uses it needn't change;
   - a token that can publish or subscribe anywhere is offered narrowed to the moved topics, or ended;
   - admin tokens and console sessions end;
   - signing keys and devices have no scope to narrow, so each is listed and moves only if ticked;
     otherwise it is added again from the new account. One that a devicebasedauth.org device attached
     goes where that link goes, in any move, and ends when the link is removed.
   Places in other people's chat workspaces go too, with direct messages and the inbox. Where both
   accounts are members, they become one.
5. **Sign-ins.** Google and GitHub sign-ins move. An account has one devicebasedauth.org account, so
   if both have one, the old one's isn't moved.
6. **Close the old account:** pause it, end what is left, and record `merged_into`. It isn't deleted,
   so receipts and history can still be exported. Its devicebasedauth.org account stays linked to it,
   and signing in with that says "this account is now part of @new; sign in with …" rather than
   offering to create one.

A join is refused while the old account holds more than one handle, has another move under way, has
money SubEtha can see that wouldn't move (spend-only credit included), or when the two have more than
10 sign-ins together. What the old account makes while it runs goes along before it closes. Once
accepted it only goes forward, like any move (§3): there is no stopping halfway, and no moving back.

## 7. API

All under `/v1/account/moves`, for either account, and refused to agent browsers.

| Route | Does |
|---|---|
| `POST …?dry_run=1` `{to, topics, handle, money, keep_access}` or `{to, join, keep}` | The plan and its hash. Needs only an admin credential |
| `POST …` with the same and `plan_hash` | Offers it, after a fresh sign-in on the old account |
| `GET …`, `GET …/{id}` | Offers and moves of either account, with what is done and left |
| `POST …/{id}/accept` `{plan_hash}` | Starts it, after a fresh sign-in on the new account |
| `GET /v1/export?account=…` | What an account that was brought into this one left |
| `DELETE …/{id}` | Cancels an offer that hasn't been accepted, from either side |

Each side's dry run shows only its own things. The old account sees what leaves and what stops there;
the new one also sees what clashes with its endpoints and what it will pay. The hash covers the list of
things that move, which both see. What only the new account sees is checked again when it accepts.
Offering to a handle nobody has answers `not_found`; chat and topic names already show which exist.

## 8. Order of work

1. `^account-move-topics`: `account_moves`, fresh sign-in, `changeOwner`, the dry run and the console page.
2. `^account-move-handle`: the `handles` table, `former_handle`, and the workspace's owner.
3. `^account-move-balance`: returning the allowance, and the page that sends people to tally.
4. `^account-unify`: comparing, credentials, sign-ins and closing.

Each is useful alone, and each is tested for a stop between any two steps.

## 9. Check while building

- That SubEtha's Clerk instance puts `fva` in its session tokens.
- How long a big move takes: an account with 1,000 topics is 1,000 Durable Object calls, so it must
  run in batches across requests from the start.
