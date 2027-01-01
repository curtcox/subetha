# SDKs & CLI

You never *need* an SDK (the API is plain HTTP), but the SDKs handle the fiddly parts:
reconnecting with `since=`, dedupe across transports, acks, signatures, end-to-end encryption,
and typed errors. All of them pass the same
[conformance vectors](https://github.com/curtcox/subetha/tree/main/spec/vectors), so a message
signed or encrypted by one verifies and decrypts in all the others.

| SDK | Package | Runs on | Source |
|---|---|---|---|
| TypeScript (+ CLI, web components) | `@subetha/sdk` | browsers, Node 18+, Deno, Bun, Workers | [`sdk/js`](https://github.com/curtcox/subetha/tree/main/sdk/js) |
| Python | `subetha` | Python 3.11+ | [`sdk/python`](https://github.com/curtcox/subetha/tree/main/sdk/python) |
| Rust core | `subetha-core` | anywhere; the base for Swift, Kotlin, Flutter, and React Native bindings | [`sdk/core`](https://github.com/curtcox/subetha/tree/main/sdk/core) |
| Swift | `SubEtha` (+ `SubEthaCore`) | iOS, macOS | [`sdk/swift`](https://github.com/curtcox/subetha/tree/main/sdk/swift) |
| Kotlin | `us.subetha:subetha` (+ `subetha-core`) | Android, JVM | [`sdk/kotlin`](https://github.com/curtcox/subetha/tree/main/sdk/kotlin) |
| Dart / Flutter | `subetha` (+ the `subetha_core` plugin) | Flutter on Android and iOS; Dart VM | [`sdk/flutter`](https://github.com/curtcox/subetha/tree/main/sdk/flutter), [`sdk/flutter_core`](https://github.com/curtcox/subetha/tree/main/sdk/flutter_core) |
| React Native | `@subetha/react-native` (+ `@subetha/react-native-core`) | React Native and Expo (Hermes) | [`sdk/react-native`](https://github.com/curtcox/subetha/tree/main/sdk/react-native), [`sdk/react-native-core`](https://github.com/curtcox/subetha/tree/main/sdk/react-native-core) |

The packages in parentheses carry the Rust core for that platform: device keys, signatures, E2EE,
and the edge transports. The mobile SDKs work without them for relay messaging.

No package registry has these packages yet, and npm's `subetha` is somebody else's. Install from the repository or a
[release](https://github.com/curtcox/subetha/releases). Build status and
versions are on the [build info page](https://curtcox.github.io/subetha/build-info.html).

## TypeScript

Dependency-free and small enough for web pages.

<!-- include: samples/ts/publish.ts -->

The client also covers attachments, polling, subscriptions, dry runs, tokens, topics, traces, and
billing (`publishFile`, `estimateFile`, `poll`, `subscribe`, `estimate`, `createToken`,
`configureTopic`, `trace`, `balance`, `checkout`), plus `request()` for any other route. Useful options:

| Option | Effect |
|---|---|
| `token` | Bearer token (or a `() => Promise<string \| null>` provider for rotating JWTs). |
| `deviceKey` | Sign every publish ([signed messages](publishing.md#signed-messages)). |
| `signer`, `verifyEnvelope` | Sign and check signatures with something other than WebCrypto Ed25519, e.g. the Rust core in React Native (`createClient({ core, deviceSeed })` in `@subetha/react-native`). |
| `dba` | Authenticate as a [devicebasedauth.org](https://devicebasedauth.org) (DBA) device: anything with `headers(method, url)`, such as `new DBA()` from DBA's browser SDK ([Devices](devices.md)). `attachDeviceKey(key)` then attaches a signing key. |
| `signRequests: true` | Authenticate with device signatures (an attached key) instead of a token ([Devices](devices.md#signed-requests)). |
| `topicKeys` | Per-topic E2EE keys: messages to those topics are encrypted, received ones decrypted. `loadTopicKeys()` adds the ones [shared with this device](publishing.md#sharing-keys-with-devices) (in React Native, pass `unwrapper: coreKeyUnwrapper(core, seed)` and `wrapper: coreKeyWrapper(core)`; in Swift and Kotlin, `CoreDeviceSigner.unwrapTopicKey` and `CoreKeyWrap.wrap`). |
| `fetch`, `WebSocket` | Bring your own (tests, older runtimes). |

`subscribe()` picks a WebSocket when it can and falls back to an NDJSON stream; pass
`transport: "stream" | "ws" | "poll"` to choose. It acks automatically (`autoAck: false` to
disable) and can drop unsigned or badly signed messages (`verify`, `requireSignature`). Errors
are `SubEthaError` with `code`, `status`, and the JSON `body`.

The protocol layer (`@subetha/sdk/protocol`) has canonical JSON, ULIDs, the topic grammar, device
keys, Ed25519 signatures, XChaCha20-Poly1305 encryption, wrapped topic keys (`wrapTopicKey`,
`unwrapTopicKey`), compact JWE token sealing (`generateSealingKey`, `sealTo`, `openSealed` — used
with `createToken({ seal_to })`), and the `Deduper`. `turnOnBrowserPush()` and `turnOffBrowserPush()` send topics to the browser a page runs in by [Web Push](transports.md#web-push); `subscribeWebPush()` makes only the push subscription.

## Web components

One script tag gives you a live feed and a send box. Use [publishable tokens](tokens.md#publishable-tokens):
they're visible to anyone who views the page.

For production pages, load an immutable versioned bundle with Subresource Integrity (SRI):
`https://subetha.us/sdk/vX.Y.Z/sdk.js` (and `edge.js` for edge transports), served with
`Cache-Control: public, max-age=31536000, immutable` and `Access-Control-Allow-Origin: *`. The
current version and its SHA-384 `integrity` hashes are published at
`https://subetha.us/sdk/manifest.json` (and pre-filled in the console's Web embed snippet):

```html
<script src="https://subetha.us/sdk/v0.1.0/sdk.js"
        integrity="sha384-..." crossorigin="anonymous"></script>
```

The unversioned `https://subetha.us/sdk.js` remains available for quick demos.

<!-- include: samples/web/feed.html -->

`<subetha-feed>` takes `topic` (comma-separated for several), `token`, `since`, `max`,
`priority`, `tags`, and `base-url`; its items are styleable with `::part(list)` and
`::part(item)`, and it fires a `message` event. `<subetha-send>` takes `topic`, `token`,
`placeholder`, `label`, `title`, `priority`, and `tags`, and fires `sent` and `error`.

## CLI

### Install the CLI

**Don't run `npx subetha` or `npm install subetha`.** That name on npm belongs to an unrelated package, and
`npx` would run its code. Install from a checkout, which needs Node 22+, pnpm and git:

<!-- include: samples/cli/install.sh -->

Or install a [release](https://github.com/curtcox/subetha/releases) for everyone on the machine, after checking the
archive against its checksum. It also holds the TypeScript SDK. Release 0.3.0 lacks
the newest commands, such as `endpoints` and `reports`:

<!-- include: samples/cli/install-release.sh -->

### Use it

<!-- include: samples/cli/cli.sh -->

`SUBETHA_TOKEN` and `SUBETHA_URL` override the saved login. `subetha login` with no token
attaches a fresh signing key through this machine's DBA device (enroll it first with
`dba enroll --aud subetha.us --action subetha:publish --action subetha:subscribe`) and saves it,
so the CLI signs requests without storing a bearer token. Pass `--dba` or `--dba-profile NAME`
(or set `SUBETHA_DBA=1` / `SUBETHA_DBA_PROFILE`) to authenticate directly as an enrolled DBA device
via `dba headers`: `topics set`/`get`/`list`, `endpoints add`/`verify`/`update`/`delete`,
`subscriptions add`/`update`/`delete`, `dba status`/`link`/`unlink` (link an existing account from a
terminal via DBA OIDC polling or a one-time `--dba` `link_code`, or create and link a new account
with `subetha dba link --dba --handle NAME`), and `token create --sealed` (which generates a P-256 key,
sends `seal_to`, waits through `gate_pending` while the owner approves at DBA, unseals, and writes
only the secret to stdout so it pipes cleanly into a secret store). `subetha pub --file PATH`
uploads an attachment, and `subetha trace` / `subetha ack` inspect or acknowledge messages.
`subetha reports init @you/myapp-reports` takes [problem reports](problem-reports.md) on a topic and keeps the key
that opens them on this device; `reports list`, `show`, `handled` and `delete` work through them, and
`reports mcp` is a local MCP server that lets an agent read them, and with `--setup` turn them on.
`subetha chat …` runs [SubEtha Chat](chat.md) workspaces (`subetha chat help`), and `ChatClient`
from `@subetha/sdk/chat` does the same from code. `subetha handles list`, `handles quote <handle>`,
and `handles claim <handle>` list your account's handles and check or claim an additional handle
(showing its price and noting it can't be renamed before claiming).

### Export your account

`subetha export` prints everything in your account as JSON. It is free and takes an admin token; the
console's **Export my data** gives the same file.

`subetha export --bundle FOLDER` keeps it with your other services' exports, in a
[256t export bundle](https://github.com/curtcox/Tools-for-pages-with-state-in-URL-fragments/blob/main/spec/export-bundle.md):
a list that names each export by the CID of its bytes, so one CID stands for all of them.

```bash
subetha export --bundle backup-2027-01                                            # your SubEtha account
subetha export add todospace.json --service todospace --bundle backup-2027-01     # a file another service gave you
subetha export open backup-2027-01/bundle.jwe                                     # read the list, or any file it names
```

An export is private, so each one is sealed on your device (a JWE, ECDH-ES with A256GCM) and so is the
list. Nothing is uploaded: the folder holds only sealed files, and you can store it anywhere. Each
file is named by its CID, which `open` checks first. The command prints the CID of `bundle.jwe`,
where the rest is found once you store the files as 256t content, such as on HashBin.

The key is made on first use and kept in `~/.config/subetha/export-key.json`. Keep a copy apart from
the folder: without it nobody can open the exports, SubEtha included. Use a new folder for each backup,
since adding to one never replaces what it lists. Exports must be UTF-8 text.

## Python

**Don't run `pip install subetha`.** That name on PyPI belongs to an unrelated package.
The SDK distribution is named `subetha-sdk`, and Python code still imports `subetha`.

Use `pip install ./sdk/python` from a checkout. For a
[GitHub release](https://github.com/curtcox/subetha/releases) that includes a `subetha_sdk-…whl`,
download that wheel and any gateway wheel you need from the same release, then pass both local
files to pip in one command. Releases with the older `subetha-…whl` filename have the old
distribution name. Use a checkout for the corrected dependencies until a new release is available.

<!-- include: samples/python/publish.py -->

<!-- include: samples/python/subscribe.py -->

<!-- include: samples/python/signed.py -->

`Client(dba=…)` authenticates as a DBA device and `attach_device_key()` attaches
a signing key ([Devices](devices.md)). `Client.publish` uses ntfy headers for simple messages and
switches to JSON for signed messages, extension fields, or text that can't travel in a header. Errors raise `SubEthaError` with `code`,
`http`, `message`, and `body`.

## Rust core

`subetha-core` implements the protocol (canonical JSON, signatures, E2EE, dedupe), a
store-and-forward outbox, routing and policy intersection, and the edge transports' protocol
logic (audio modem, fountain-coded QR, BLE chunking, gossip). Platform shims supply radios,
speakers, and cameras. Bindings for Swift and Kotlin (UniFFI), Flutter, and React Native are
generated from it; see [`BINDINGS.md`](https://github.com/curtcox/subetha/blob/main/sdk/core/BINDINGS.md).

<!-- include: samples/rust/sign_and_encrypt.rs -->

## Mobile SDKs (Swift, Kotlin, Flutter, React Native)

All four mobile SDKs share the same API shape (`publish`, `publishFile`, `estimate`, `poll`,
`subscribe`, `ack`, `setTopicKey`, wrapped topic keys, control-plane helpers, and DBA devices
through a `dba` header provider with `attachDeviceKey`) and optionally link `subetha-core` for
Ed25519 signing, E2EE, the store-and-forward outbox, and edge transports:

- **Swift (`sdk/swift`)**: `SubEtha(token: ...)` + `SubEthaCore` (UniFFI). See [`sdk/swift/README.md`](https://github.com/curtcox/subetha/blob/main/sdk/swift/README.md) and [`samples/ios`](https://github.com/curtcox/subetha/tree/main/samples/ios).
- **Kotlin / Android (`sdk/kotlin`)**: `SubEtha(token = ...)` + `subetha-core` (UniFFI). See [`sdk/kotlin/README.md`](https://github.com/curtcox/subetha/blob/main/sdk/kotlin/README.md) and [`samples/android`](https://github.com/curtcox/subetha/tree/main/samples/android).
- **Dart / Flutter (`sdk/flutter`, `sdk/flutter_core`)**: `SubEtha(token: ...)` + `subetha_core` (`flutter_rust_bridge`). See [`sdk/flutter/README.md`](https://github.com/curtcox/subetha/blob/main/sdk/flutter/README.md) and [`samples/flutter`](https://github.com/curtcox/subetha/tree/main/samples/flutter).
- **React Native / Expo (`sdk/react-native`, `sdk/react-native-core`)**: `createClient({ core, deviceSeed, token })` (`uniffi-bindgen-react-native` Turbo Module) with `coreSigner`, `coreVerifier`, `coreKeyWrapper`, and `coreKeyUnwrapper`. See [`sdk/react-native/README.md`](https://github.com/curtcox/subetha/blob/main/sdk/react-native/README.md) and [`samples/react-native`](https://github.com/curtcox/subetha/tree/main/samples/react-native).
