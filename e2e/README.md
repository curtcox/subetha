# Browser end-to-end tests

Playwright tests that drive the web console (`apps/site/public/console`) and SubEtha Chat
(`apps/chat`, `tests/chat.spec.ts`) against the real relay Worker under `wrangler dev`.
`serve.mjs` builds the SDK bundle, the site and the chat app, applies the D1
migrations to a fresh state directory (`e2e/.state`), and starts `wrangler dev` on port 8788.
It serves chat a second time on the next port, 8789. That copy is built for an origin of its own
(`VITE_RELAY_URL`), and the chat tests use it (`CHAT`, `chatPage`), so they reach the relay only as any
other site could. Tests that start from an invite link or the console use the copy the relay serves.
Twilio is pointed at a local mock (`mock-twilio.mjs`, on the port two above) that records each
SMS and call and lists them at `GET /__calls?to=+1…`.
devicebasedauth.org is mocked too (`mock-dba.mjs`: sign-in, linking, device credentials, and
status lists), and the relay's `DBA_ISSUER` points at it.
Clerk session JWTs are signed by `mock-clerk.mjs` (port four above the relay) and verified through
its HTTP JWKS endpoint. Money is kept by a mock tally (`mock-tally.mjs`, port five above), which
answers the relay's meter and the dev bootstrap's play money. The Clerk browser UI is stubbed in the Clerk tests; no real Clerk users
or card payments are made.
Each test creates its own account through the local-only `/v1/dev/bootstrap` endpoint.

```bash
pnpm --filter @subetha/e2e exec playwright install chromium webkit   # once
pnpm --filter @subetha/e2e e2e
```

| Variable | Effect |
|---|---|
| `E2E_PORT` | Port for `wrangler dev` (default 8788) |
| `E2E_SKIP_BUILD=1` | Skip the SDK, site and chat builds (chat's second build names the relay's port, so build again after changing `E2E_PORT`) |
| `E2E_CHROMIUM`, `E2E_WEBKIT` | Paths to browsers to use instead of Playwright's downloads (for WebKit, its `pw_run.sh`) |
| `E2E_PYTHON` | Python for the chat bot test (default `python3`; it needs `pip install -e sdk/python -e "gateways/mqtt[mqtt]"`, and is skipped without them outside CI) |

Outside CI, a server already listening on the port is reused, so you can keep one running with
`node e2e/serve.mjs` while you iterate.

What's covered:

- a curl publish reaches the console inbox, and the balance and
  ledger show the debit;
- a message composed in one console arriving in another, and its trace;
- dry runs, which cost one API call and deliver nothing;
- HTTP 402 with the shortfall, from curl and from the console;
- a scoped token made in the console, which can publish only where its scope allows;
- E2EE: a topic key made in the console is wrapped to an enrolled device; the console encrypts
  what it sends and decrypts its inbox, the relay stores ciphertext, and the device opens the key;
- one person on several devices (`multi-device.spec.ts`, helpers in `people.ts`): a second computer
  and phone reach the existing account by devicebasedauth.org alone, or with Google or GitHub, and a
  sign-in that opens no account asks first and creates nothing;
- signing in with devicebasedauth.org (against `e2e/mock-dba.mjs`): a new account picks its
  handle, and a sign-in that didn't start in the same tab is refused;
- Clerk signup, JWT renewal, rejected sessions without retry loops, provider failures that
  preserve DBA sign-in, and linking a DBA customer to Clerk while keeping the same account;
- devices through devicebasedauth.org: linking from the console, a DBA device publishing within its
  grants until it's paused or revoked there, and this browser enrolling, attaching a key, signing
  messages, unwrapping E2EE keys, and revoking itself;
- attachments uploaded from Compose and downloaded from the inbox; inbox filters and trace links;
  topic policy controls, billing limits, and publishable-token embed snippets;
- Stripe top-ups with printable receipts, and auto-recharge settings;
- escalation through the real delivery queue: an urgent message nobody acks goes to SMS after
  2 s and to a voice call after 4 s (verification codes for both are read back from the mock
  Twilio), a signed keypress callback acks it, and the call-status callback settles the call;
  the same alarm received live by a console is acked over the WebSocket, so both steps are skipped;
- texting in: the Endpoints tab routes a verified number's texts to a topic, a signed inbound
  SMS publishes there, and clearing the topic turns it off;
- the endpoint inspector: a test delivery to a webhook shows the signed request, and the
  in-browser checker verifies its signature with the endpoint's secret;
- the Edge lab's sound transport: a signed envelope modulated into a WAV file is played into
  Chromium as a fake microphone, and the page demodulates, verifies, and shows it (and the Play
  button runs without errors);
- the Edge lab's animated QR, both ways: its canvas decoded here with jsQR until the fountain code
  completes and the signature verifies, and a QR video rendered by the SDK scanned through a fake
  camera (headless Chromium has no BarcodeDetector, so this covers the jsQR fallback);
- SubEtha Chat: two people chat, reply in a thread, link a message and see edits and reactions
  live; one attaches a WebM recorded from a canvas, which the other plays from the relay (with
  the poster frame the app grabbed), then adds a custom emoji from the picker, uses it, and gets
  a reaction with it.
- SubEtha Chat slash commands (`tests/chat-commands.spec.ts`): a Python bot that speaks only
  MQTT (`docs/samples/python/deploy_bot_mqtt.py`) answers `/deploy` through the `subetha-mqtt`
  gateway and an in-process MQTT broker (aedes). Alice completes the command in the composer,
  sees its usage when the arguments are wrong, gets an answer only she sees, then one the bot
  posts in the channel.
- SubEtha Chat integrations (`tests/chat-integrations.spec.ts`): an incoming webhook made in the
  Integrations panel takes Slack's Block Kit payload unchanged (bold, a labelled link, `@here`,
  context) and the app renders it; a feed of the channel is valid RSS 2.0 and Atom 1.0 to Python's
  feedparser (installed in CI; skipped locally without it) and the browser's XML parser, valid
  JSON Feed 1.1, and stops when revoked.
- SubEtha Chat search (`tests/chat-search.spec.ts`): Bob searches from the sidebar and sees his
  two matches in #general (not Alice's private channel) with the words highlighted; modifiers
  narrow, a bad one is explained, and a result opens the message highlighted at its permalink.
  Alice sees all three, ranks by relevance and saves the search as a feed whose items are marked.
- SubEtha Chat encryption (`tests/chat-e2ee.spec.ts`): Alice makes an end-to-end encrypted
  channel in the app and posts; the relay's history holds only ciphertext and commands are
  refused; Bob, added later, waits for the key until Alice's app shares it with his browser, then
  reads the message, answers live, and search finds nothing.
- SubEtha Chat accessibility (`tests/chat-a11y.spec.ts`): axe-core (WCAG 2.1 A and AA) over
  sign-in, the room, a thread, the emoji picker, search, the new-channel dialog and the
  notifications, policy and integrations panels, in light and dark; then the keyboard — the skip
  link, arrow keys through messages, reacting without a mouse, Escape to the composer — the live
  region and reduced motion.
