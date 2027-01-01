# Getting started

You need an account with a little credit, and a token. Then publishing is one HTTP request.

## 1. Get a token

1. Sign in at [subetha.us/console](https://subetha.us/console/) with
   devicebasedauth.org (DBA) ([how signing in with DBA works](dba:concept/sign-in)), or with Google or GitHub through Clerk
   (invitation only), and pick a **handle**. Your topics live under `@handle/…`.
2. Top up your balance (minimum $5). See [Pricing & billing](pricing.md).
3. Create a token under **Tokens**. For scripts, scope it narrowly and give it a daily cap (see
   [Tokens & policies](tokens.md)).

### On another phone or computer

On the new device, open the console and choose **Yes, use my other device**. It shows a code. On the
device that is already signed in, open **Devices → Add a phone or computer**, which shows one too.
Point either device at the other's screen (or type the code), check that both show the same number,
and approve. The new device opens the same account: the handle at the top is the same. This also
works for a device that is signed in to the wrong account, and for the app on an iPhone's Home
Screen, which is signed in separately from Safari.

If the console asks **Do you already have an account?**, your sign-in opens no account yet, and
nothing has been created. Choose **I already have an account**, then **Use my other device**.

One account can have several ways in: devicebasedauth.org, and any number of Google and GitHub
sign-ins, whatever their email addresses. Sign in with one you have and, under **Devices**, choose
**Add a Google or GitHub sign-in** or **Link devicebasedauth.org**. Do this before creating an
account the other way. You can remove any of them there again, except the last.

**Have two accounts already?** Bring them together. In the one you want to close, open
**Account → Have two accounts?**, name the other, tick **Bring the two together** and look at the
list. Everything goes to the other account: topics, the handle and its chat workspace, your place in
other workspaces, Google and GitHub sign-ins, and API tokens that name their topics, with the same
secret. Tokens for every topic and signing keys go only if you tick them, and admin tokens end. If
only the old account has devicebasedauth.org, that moves too, with its money. If both do, the other
account's stays, and money left in the old one has to be transferred in tally first. Sign in again to
offer it, then accept in the other account, signing in again there. The old account then closes for
good. AI clients connected to chat from it, and its browser notifications, have to be set up again. What is in its encrypted rooms can be read only on devices that have the keys.

**To move only some things** and keep both accounts, leave that box empty and choose the topics.
The handle can go too, with its chat workspace: the other account can then hold both, and
`@me/` keeps its meaning on each. Sign in again to offer them, then accept in the other account, signing in again there too.
Money moves too, by handing over the devicebasedauth.org account it is kept under, if the other
account has none. If both have one, transfer it in tally: **Billing → Move money to another account
of yours** has the steps and tally's limits.
Topics keep their names (`@old/door` stays `@old/door`), messages and settings, and unless you turn
that off, the old account's devices and scripts go on working with them. Browser notifications,
transforms and a few other things hold the old account's approval and have to be set up again; the
list says which.

**Lost a device?** Revoke it at devicebasedauth.org: its own requests stop, it can't sign in again, and
any console it signed in to here with that device's credential ends. On another device you can also
open **Tokens** and revoke its sign-in, which is named after its browser ("Console sign-in: Safari on
iPhone"), then **Devices** and revoke it there too if it is listed. Do that for a sign-in made with
Google or GitHub, or from before this was added. What the device had open closes at once, and your
other devices carry on.

**Signing out** ends the sign-in in that browser only, console and chat together, and stops push
notifications to it. Topic keys, drafts and unsent messages it kept for the account are set aside:
the next account to sign in there doesn't see them, and they are back when you are. They stay in the
browser's storage, so on a computer that isn't yours, clear the site's data too.

```bash
export SUBETHA_TOKEN=se_xxxxxxxxxxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Prefer to try it locally first? Run the relay on your machine and get a funded account
without signing up:

<!-- include: samples/curl/local-dev.sh -->

## 2. Publish

<!-- include: samples/curl/publish.sh -->

The response is the stored message, with its `id`. The `X-Cost-Micros` response header says what
you were charged, in micro-dollars (µ$; 1,000,000 µ$ = $1).

Topics are created on first publish in your own namespace (`@yourhandle/anything`) or as secret
`t_…` topics (see [Concepts](concepts.md#topics)).

## 3. Subscribe

In another terminal:

<!-- include: samples/curl/subscribe-json.sh -->

Publish again and the message appears on the stream immediately. Or open
`https://subetha.us/@me/backups` in a browser: topic URLs open in the web console.

## 4. Use an SDK

The TypeScript SDK handles reconnects, dedupe, acks, signatures, and encryption. It runs in browsers,
Node 18+, Deno, Bun, and Workers. It isn't on npm: [install it from a release](sdks.md#install-the-cli).

<!-- include: samples/ts/publish.ts#snippet -->

<!-- include: samples/ts/subscribe.ts#snippet -->

There are also [Python, Swift, Kotlin, Dart, and React Native SDKs, a Rust core, a CLI, and drop-in web components](sdks.md).

## Built-in tools

- [Pricing calculator](/tools/pricing.html): a month of usage, priced from the same table the
  relay charges from, and the top-up that covers it.
- [Route simulator](/tools/simulator.html): which transports a message would use, in what order,
  and at what cost. It runs the relay's planner in your browser, so it needs no account.
- In the [console](https://subetha.us/console/): **Copy as** curl, JavaScript, Python, Swift,
  Kotlin, or Dart for any message you compose; **Simulate route & cost** (a dry run against your
  real topic); a token builder; a trace viewer; and an **API explorer** that sends any operation
  in the [OpenAPI document](/openapi.yaml) with your credential.

## Next

- Deliver to phones, email, Slack, or SMS: [Transports](transports.md).
- Control cost and routing per message: [Publishing](publishing.md#routing-and-cost).
- Let an AI agent publish and wait for replies: [Agents](agents.md).
