# subetha-core bindings

One Rust core, with generated bindings per platform:

| Target | Tool | Package |
|---|---|---|
| Kotlin (JVM/Android) | [UniFFI](https://mozilla.github.io/uniffi-rs/) 0.28 proc-macros + JNA | `sdk/kotlin/subetha-core` |
| Swift (iOS/macOS) | UniFFI 0.28 | `sdk/swift` (`SubEthaCoreFFI`, `ffi/`) |
| React Native | [uniffi-bindgen-react-native](https://github.com/jhugman/uniffi-bindgen-react-native) (ubrn) 0.28 | `sdk/react-native-core` (`@subetha/react-native-core`), used by `sdk/react-native`'s `loadCore()` |
| Flutter/Dart | [flutter_rust_bridge](https://github.com/fzyzcjy/flutter_rust_bridge) v2.13 | `sdk/flutter_core` (`subetha_core`); `sdk/flutter` stays pure Dart and takes the core through its `DeviceSigner` / `EnvelopeCrypto` seams |
| Web | hand-written TS SDK (`sdk/js`) | — |

## The `ffi` surface

`src/ffi.rs` holds the exported functions. They only take and return strings, byte vectors,
bools, integers, `Option`, `Vec<String>` and three records, so every generator handles them
without custom type mapping. Envelopes cross the boundary as JSON text.

| Function | Purpose |
|---|---|
| `new_device_key() -> DeviceKeyRecord` | New Ed25519 key: `seed`, `public_key`, `device_id` |
| `device_key_from_seed(seed) -> DeviceKeyRecord` | Rebuild from a stored seed |
| `new_message_id() -> String` | ULID |
| `canonicalize_json(json) -> String` | Spec §3 canonical JSON |
| `validate_envelope_json(json) -> Vec<String>` | Schema problems, empty = valid |
| `sign_envelope_json(json, seed) -> String` | Sets `sender` and `sig` (spec §4) |
| `verify_envelope_json(json) -> bool` | Never throws |
| `encrypt_envelope_json(json, key, kid) -> String` | Spec §5, random nonce |
| `decrypt_envelope_json(json, key) -> Option<String>` | `None` = wrong key or tampered |
| `wrap_topic_key_json(key, topic, kid, to) -> String` | Spec §5.1: seal a 32-byte topic key to device `to`, for `PUT /v1/keys` |
| `unwrap_topic_key_json(json, seed) -> Option<Vec<u8>>` | Open a wrapped key (an entry of `GET /v1/keys`); `None` = not for this device or tampered |
| `sign_bytes(seed, message) -> Vec<u8>` | Raw Ed25519 signature |
| `new_request_nonce() -> String` | base64url(16 random bytes), for `X-Device-Nonce` |
| `request_signing_input(method, host, path_and_query, body, signed_headers) -> String` | `subetha-req-v2\nMETHOD\nhost\npath?query\nhex(sha256(body))` + `\nname:value` per signed header (spec §8.1) |
| `sign_request(seed, method, host, path_and_query, time, nonce?, body, headers) -> SignedRequestRecord` | `device_id`, `time`, `nonce`, `signed_headers`, `signature` for the `X-Device-*` headers. `headers` are the ones the request carries (content and routing headers must be signed). `None` draws a nonce |
| `enrollment_proof(seed, time) -> EnrollmentProofRecord` | Proof for `POST /v1/devices/dba` |

### Edge transports (`src/ffi_edge.rs`)

Stateless helpers: `audio_modulate`, `audio_demodulate`, `audio_resample`, `ble_chunk`,
`edge_deliver_payload` (the payload one-way links carry), `base45_encode_bytes` /
`base45_decode_text`, `lan_beacon`, `lan_parse_beacon`, `lan_new_node_id`, `lan_datagrams`.

Stateful objects (`uniffi::Object`, each a `Mutex` around the core type, safe to share across
threads):

| Object | Drive it with | Gives back |
|---|---|---|
| `EdgeGossipNode(require_signatures)` | `subscribe`, `set_relayable`, `publish(json, now)`, `handle(bytes, now)`, `prune` | `summary(now)` bytes; `EdgeHandledRecord { replies, delivered, dropped }` |
| `EdgeChunkReassembler()` | `push(chunk, now_ms)` per BLE notification/write or LAN datagram | whole gossip messages |
| `EdgeQrEncoder(payload, frame_size)` | `frame(seq)` / `frame_text(seq)` on a display timer | base45 text for alphanumeric QR codes |
| `EdgeQrDecoder()` | `push_text(text)` / `push_frame(bytes)` per camera detection | `EdgeQrProgress`, then `result()` |
| `EdgeAudioReceiver(sample_rate, window_seconds)` | `push(samples)` per microphone buffer | payloads as frames are heard |

`src/ffi_store.rs` adds `CoreOutbox` (store-and-forward queue with backoff, `to_json` /
`restore_json` for persistence) and `CoreDeduper` (spec §6).

Swift wraps them in `SubEthaCore/Edge.swift` (`Edge.modulate`, `Edge.bleChunks`, typealiases,
GATT UUIDs). Kotlin uses `us.subetha.core.ffi` directly. Both test suites check them against
`spec/vectors/edge.json` and run a gossip exchange over 23-byte BLE chunks.

`host` is what WHATWG `URL.host` gives: lowercase, with `:port` only when the port is not
the scheme's default. The Kotlin, Swift and Dart clients also implement request signing
natively (JDK / CryptoKit / pure-Dart Ed25519) so it works without the native library. Their
tests pin the same signature as `ffi::tests::request_signing`, which is cross-checked against
Node's Ed25519.

Errors map to `FfiError::Failed { msg }`, which becomes a thrown error/exception in each language.

Each function carries `#[cfg_attr(feature = "uniffi", uniffi::export)]`, and `lib.rs` calls
`uniffi::setup_scaffolding!()` when the feature is on. Without the feature, the crate
forbids `unsafe` code, has no UniFFI dependency, and the functions are plain Rust.

## Build artifacts and generation

- `crate-type = ["lib", "cdylib", "staticlib"]`. The `lib` is for Rust users and tests. The
  `cdylib` is what JNA (JVM/Android) loads, and the `staticlib` goes into the iOS/macOS
  XCFramework. Without the `uniffi` feature the extra artifacts export nothing; they cost one
  link step in `cargo test`.
- Feature `bindgen` = `uniffi` + `uniffi/cli`. It gates the `uniffi-bindgen` binary
  (`src/bin/uniffi-bindgen.rs`, the standard `uniffi::uniffi_bindgen_main()`), so the generator
  always matches the library's UniFFI version. Library builds for phones use only `uniffi`
  and don't compile clap/askama/goblin.
- `uniffi.toml` sets the Kotlin package (`us.subetha.core.ffi`) and the Swift FFI module name
  (`subetha_coreFFI`).

```bash
sdk/core/scripts/gen-bindings.sh            # build the cdylib (debug) and regenerate Kotlin + Swift
sdk/core/scripts/gen-bindings.sh --check    # CI: fail if the committed bindings are stale
sdk/swift/scripts/build-xcframework.sh      # macOS + Xcode: iOS, simulator and macOS slices
cargo test   --workspace --features subetha-core/uniffi
cargo clippy --workspace --all-targets --features subetha-core/bindgen -- -D warnings
```

The generated sources are **committed**. That lets Gradle and SwiftPM consumers build without cargo for the bindings.
Only the native libraries come from cargo or CI. Regenerate whenever `ffi.rs` changes.
`mobile.yml` enforces this with `--check`.

## What's automated vs. manual

| Step | Status |
|---|---|
| Generate Kotlin + Swift bindings from the cdylib | Automated (`gen-bindings.sh`), drift-checked in CI |
| Kotlin tests against the real library (JNA), spec signature/E2EE vectors | Automated (`mobile.yml` → kotlin) |
| macOS XCFramework slice + `swift test` (client + core, vectors) | Automated (`mobile.yml` → swift) |
| Full XCFramework (iOS device, simulator, macOS) | Automated on `main` as a CI artifact (`build-xcframework.sh --zip`) |
| Publish the XCFramework zip + checksum (`SUBETHA_CORE_XCFRAMEWORK_URL/_CHECKSUM`) | Manual (release step not written) |
| Android `.so` per ABI (cargo-ndk) and an AAR bundling them with `subetha-core` | Manual (commands in `sdk/kotlin/README.md`) |
| Maven Central / SwiftPM tag publishing | Manual |
| React Native Turbo Module via ubrn (`sdk/react-native-core`) | Generated sources automated (`gen-rn-bindings.sh`), drift- and type-checked in CI (`mobile.yml` → react-native-core); Android build inside the Expo sample in CI (`mobile.yml` → react-native-sample-android) |
| Flutter plugin via flutter_rust_bridge (`sdk/flutter_core`) | Automated: host build + `flutter test` in CI (`mobile.yml` → flutter-core); per-platform builds through cargokit in apps |

## Next steps

1. **Android packaging.** A Gradle task (or CI job) that runs cargo-ndk for arm64-v8a,
   armeabi-v7a and x86_64 and publishes `subetha-core` as an AAR with `jniLibs` and `jna@aar`.
2. **Releases.** On tags, upload `subetha_coreFFI.xcframework.zip` and publish its checksum
   for `Package.swift`; publish `us.subetha:subetha` / `subetha-core` to Maven Central and
   `@subetha/react-native-core` to npm.
3. **React Native iOS in CI**: `ubrn build ios` + `expo prebuild` + `xcodebuild` for the Expo sample.
4. **Flutter**: LAN gossip and wrapped-key FFI in `subetha_core` (next codegen regeneration).
5. **LAN on physical iPhones** needs Apple's multicast entitlement.
