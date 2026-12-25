# Channel privacy and encryption

Every SubEtha Chat channel has two settings, and they answer different questions:

- **Privacy** (public or private) decides **who in the workspace can see the channel**: find it,
  read it and join it.
- **End-to-end encryption** (on or off) decides **who can read what is written in it**. Is it
  only the members' own devices, or also the relay that stores and delivers the messages?

A private channel isn't encrypted unless you turn encryption on. And while encryption is on, the
channel is always private.

## At a glance

| | Public | Private | Private, end-to-end encrypted |
|---|---|---|---|
| Listed for | Everyone in the workspace (guests: only if added) | Its members only | Its members only |
| Who can join or add people | Anyone in the workspace joins; admins add guests | Its members add people; admins add guests | Its members add people; admins add guests |
| Who can read the history | Everyone in the workspace | Its members | Its members, on devices that were given the room key |
| Workspace admins who aren't members | Can read it | Can't see it | Can't see it |
| The relay (subetha.us) | Stores and can read every message | Stores and can read every message | Stores ciphertext; can't read messages |
| Notifications (email, SMS, push, Slack) | Carry the message text | Carry the message text | Say "(encrypted message)" |
| Search, link previews, feeds, webhooks, commands, AI transforms | Available | Available (to members) | Off: they would need the relay to read messages |
| Files | Uploaded to the relay | Uploaded to the relay | Off in the web app |
| Encrypted to | Nobody: TLS protects messages in transit only | Nobody: TLS protects messages in transit only | Every device of every member of the channel |

**Who "the relay" is.** The relay is the service at `subetha.us` (or your own deployment) and the
infrastructure it runs on. Messages in channels that aren't end-to-end encrypted are protected in
transit (HTTPS/TLS) and by access control, but the relay stores them in a form it can read. People
with operator access to the relay could read them, and so could anyone who compelled or
compromised it. End-to-end encryption is what removes the relay from that list.

## Public channels

A public channel is for the whole workspace. Everyone in it except guests can find the channel,
read its whole history and join. Guests see it only if an admin adds them. New workspace members
can read everything posted before they joined. #general is always public and never encrypted.

## Private channels

A private channel is visible only to its members. Others in the workspace don't see it in the list,
can't read it, and get "no such channel" if they try. That includes workspace admins who aren't
in it. Any member of the channel can add other workspace members, and only admins add guests.
Someone added later reads the whole history.

Private isn't secret from the relay. Messages are stored in a form the relay can read, so search,
link previews, feeds and the other features keep working for members, and notifications carry the
text to wherever each member routes them.

## End-to-end encrypted channels

In an end-to-end encrypted channel, message content is encrypted on the sender's device and
decrypted on the readers' devices. The relay stores and delivers only ciphertext.

- **Encrypted to whom.** Each message is encrypted with the channel's room key. The room key
  itself is sealed separately to each device of each channel member: each browser, CLI or app that
  registered with the workspace. A member's own client does the sealing; the relay never holds the
  key in a form it can open. A device that wasn't given the key yet shows *Waiting for this
  room's key*; it arrives when a device that has it, your own or another member's, has the channel
  open.
- **Encrypted:** the message text, title, attachments and actions.
- **Not encrypted (metadata):** who posted, when, which thread, who reacted with which emoji, who
  is mentioned, and who the members are. The relay needs these to deliver messages, count unreads
  and send notifications.
- **New members** are sealed the keys, so they can read the history from before they joined.
- **Members who leave** have their copies of the keys deleted, and the next member to post makes a
  new key that leaves them out. They keep whatever they already read or saved on their devices.
- **Off:** search, link previews, feeds, webhooks, slash commands (built-in and registered), AI
  transforms, and file attachments in the web app. Each of these would need the relay to read
  messages.
- **Trust.** The relay can't read messages, but it is the directory that says who the members and
  their devices are. A dishonest relay could add a device of its own to receive future keys.
  Members can list the channel's devices (`subetha chat keys WORKSPACE/CHANNEL`) and should
  question ones they don't recognize. Lose every one of your devices and you lose the keys: there
  is no recovery from the relay.

Encryption keeps the relay out. Everyone who can read the channel can still copy, forward or
screenshot what they read, including AI clients you give access to.

## Encrypted direct messages

A DM can be end-to-end encrypted too, chosen when it's opened. It is a separate conversation from
the plain DM with the same people, and works like an encrypted channel. A DM's encryption can't be
changed after it's opened; open the encrypted one instead.

## What the relay can always see

Whatever the settings, the relay knows the workspace's members and their roles, which channels
exist and who is in them (the names of private channels included), and for every message: who
posted it, when, where, in which thread, the reactions and the mentions. In encrypted channels it
also knows the size of each message. This lets it deliver messages, keep unread counts and send
notifications. It doesn't let it read the messages.

## AI clients and bridges

An AI client linked to a member (ChatGPT as `@dot`, say) reads what that member can read:

- **Public and private channels:** through `https://subetha.us/mcp`. The AI provider sees the
  messages it reads, as do you when it shows them.
- **Encrypted channels:** only through a [chat bridge](chat-bridge.md), a device of the member that
  you run and that decrypts for the AI client. The relay still sees only ciphertext. The bridge's
  host and the AI provider see plaintext.

Who that host is depends on where the bridge runs. The bridge signs it into its pairing, and the
approval page shows it before the member approves:

| The bridge runs | Who sees an encrypted room's plaintext |
|---|---|
| **Locally** (stdio), launched by an AI client on your own device: Claude Code, Claude Desktop, Cursor and others | Your device, and the AI client's provider |
| **With Node** on a machine you control, usually behind a tunnel | That machine (and whoever can get into it), and the AI client's provider |
| **In your own Cloudflare account**, as a Worker | You, as the account's owner; Cloudflare; and the AI client's provider |

SubEtha's operators (subetha.us, devicebasedauth.org, cronly.org, hashbin.org) can't read the
rooms in any of these. They don't host bridges, and devicebasedauth.org only approves and revokes
connections. **The Cloudflare caveat:** the relay also runs on Cloudflare, so with a Worker bridge
Cloudflare as a company handles both a room's ciphertext and its plaintext. If that matters to
you, run the bridge locally or with Node instead.

## Changing the settings

The channel's owner (the member who created it) or a workspace admin changes privacy and
encryption in the web app: open the channel, choose **⚙ Settings**, pick the new setting, read
what will change, and confirm. Or use `PATCH /v1/chat/{ws}/channels/{channel}` with `private`
and/or `encrypted`. Every change is announced in the channel as a system message: who made it,
what it means, and a link here. #general can't be made private or encrypted.

### Making a channel private

Only the channel's current members can see it from then on. Workspace members who hadn't joined
lose access to it, its history included, and it disappears from their channel list. Nothing that
was posted is deleted, and members can add people back.

### Making a channel public

Everyone in the workspace can find it, join it and read its **whole history**, including
everything posted while it was private. Think about what was said there before you do this. An
encrypted channel can't be public: turn encryption off first (the settings panel does both in one
step, after asking).

### Turning encryption on

- The channel becomes private if it wasn't, so only its current members can see it.
- **From then on**, messages are encrypted on members' devices. The first member to open the
  channel makes a new room key and seals it to every member's devices.
- **Earlier messages stay as they were:** stored in a form the relay can read, readable by
  members, included in exports and still findable in search by members. Encryption doesn't apply
  retroactively. If earlier messages shouldn't stay readable to the relay, delete them, or start a
  new encrypted channel and archive this one.
- The channel's feeds are revoked and its webhooks are turned off. Its slash commands, search of
  new messages, link previews and AI transforms stop working. AI clients without a
  [bridge](chat-bridge.md) can still read the earlier messages but can't post.
- A client that was open during the change can't send in the clear by accident: the relay
  refuses unencrypted posts from then on, and the app switches over.

### Turning encryption off

- **From then on**, messages are sent in the clear: the relay can read and store them, and
  search, previews, feeds, webhooks and commands work again (feeds and webhooks that were turned
  off stay off until someone sets them up again).
- **Messages sent while it was encrypted stay encrypted.** The relay keeps the sealed keys, so the
  members' devices that had them can still read that part of the history. People who join after
  encryption is turned off, or who use a device that never got the key, see those messages as
  encrypted and can't read them.
- The channel stays private. Make it public separately, if you want to.
- Members are told: the system message says so, and the web app shows a notice and asks each
  person to confirm before their first unencrypted message. A client that still thinks the
  channel is encrypted can't post (the relay refuses ciphertext in a plain channel) until it
  catches up, so nobody sends something in a form they didn't expect.
- Because turning encryption off exposes future messages to the relay, the notice can't be
  skipped. If you didn't expect the change, ask the channel's owner or an admin before you post.

Turning encryption on again later makes a new room key for the members at that time. Anyone who
left in between never gets it.
