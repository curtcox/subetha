// Generates spec/vectors/*.json from the TypeScript reference implementation.
// Run: pnpm vectors. Other SDKs must reproduce these outputs exactly.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  base64urlEncode, canonicalEnvelope, canonicalize, decryptEnvelope, validateEnvelope, ed25519ToX25519Public, wrapAad, wrapTopicKey, x25519SecretFromSeed, deviceKeyFromSeed, encryptEnvelope, headersToSign, hexDecode, hexEncode, isNotifyPattern, isTopicPattern, notifyPatternMatches, requestSigningInputV2, resolveMeResource, topicPatternMatches, signEnvelope, signRequestV2, utf8, type Envelope, type Json,
} from "@subetha/sdk/protocol";
import {
  audioFrameSamples, audioTones, base45Encode, chunk, encodeBeacon, FountainEncoder, frameBlocks, LAN_CHUNK_MTU, modulate, robustSolitonCdf, SplitMix64,
} from "@subetha/sdk/edge";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors");
const write = (name: string, data: unknown) => writeFileSync(join(out, name), JSON.stringify(data, null, 2) + "\n");

// ---- canonical ----
const canonicalValid: { name: string; input: Json; canonical: string }[] = [
  { name: "empty object", input: {}, canonical: "" },
  { name: "key order", input: { b: 2, a: 1, A: 0, _: 3, "1": 4 }, canonical: "" },
  { name: "nested", input: { z: { y: [3, { b: null, a: "x" }], x: true }, a: false }, canonical: "" },
  { name: "nulls dropped in objects, kept in arrays", input: { a: null, b: [null, 1] }, canonical: "" },
  { name: "escapes", input: { s: "quote\" backslash\\ nl\n cr\r tab\t bs\b ff\f nul\u0000 us\u001f del\u007f" }, canonical: "" },
  { name: "non-ascii raw", input: { s: "héllo 🚪 日本  " }, canonical: "" },
  { name: "integers", input: { a: 0, b: -1, c: 9007199254740991, d: -9007199254740991 }, canonical: "" },
  { name: "slash not escaped", input: { u: "https://subetha.us/@a/b" }, canonical: "" },
];
for (const v of canonicalValid) v.canonical = canonicalize(v.input);
const canonicalInvalid = [
  { name: "float", input_json: '{"a":1.5}' },
  { name: "unsafe integer", input_json: '{"a":9007199254740993}' },
  { name: "exponent float", input_json: '{"a":1e-7}' },
  { name: "non-ascii key", input_json: '{"é":1}' },
];
write("canonical.json", { description: "Canonical JSON (spec §3). Valid inputs must serialize to `canonical`; invalid ones must be rejected.", valid: canonicalValid, invalid: canonicalInvalid });

// ---- topics ----
write("topics.json", {
  description: "Topic grammar (spec §1.2).",
  valid: ["@alice/doorbell", "@a/b", "@a1-b2/Name_with-dash", "@" + "a".repeat(39) + "/x", "@alice/" + "n".repeat(64), "t_mfrggzdfmztwq2lknnwg23tpoa", "t_aaaaaaaaaaaaaaaaaaaaaaaaaa", "doorbell", "a-1_b", "abc", "n".repeat(64)],
  invalid: ["ab", "Doorbell", "-door", "door-", "door.bell", "door/bell", "t_door", "n".repeat(65), "@Alice/x", "@alice-/x", "@-alice/x", "@alice", "@alice/", "@alice/a/b", "@" + "a".repeat(40) + "/x", "@alice/" + "n".repeat(65), "t_MFRGGZDFMZTWQ2LKNNWG23TPOA", "t_mfrggzdfmztwq2lknnwg23tpo", "t_mfrggzdfmztwq2lknnwg23tpoa1", "t_mfrggzdfmztwq2lknnwg23tp01", "@alice/door bell", ""],
});

// ---- scopes (topic patterns) ----
{
  const patterns = ["*", "@alice/doorbell", "t_mfrggzdfmztwq2lknnwg23tpoa", "@alice/*", "@alice/pages_*", "@alice/pages-pro_*"];
  const topics = ["@alice/doorbell", "@alice/doorbellx", "@alice/pages_notes", "@alice/pages_", "@alice/pages-pro_x", "@alice/pagesx", "@alice/Pages_x", "@bob/pages_notes", "t_mfrggzdfmztwq2lknnwg23tpoa"];
  const matches = patterns.flatMap((pattern) => topics.map((topic) => ({ pattern, topic, match: topicPatternMatches(pattern, topic) })));
  const handles: (string | null)[] = ["alice", null];
  const expectAll = (list: string[], valid: boolean, accepts: (p: string) => boolean = isTopicPattern) => list.map((p) => { if (accepts(p) !== valid) throw new Error(`${p} should be ${valid ? "valid" : "invalid"}`); return p; });
  const resources = ["@me/pages_*", "@me/*", "@me/doorbell", "@meg/x", "@m*", "*", "@alice/pages_*"];
  write("scopes.json", {
    description: "Topic patterns in token scopes and devicebasedauth.org grant resources (spec §1.4). `valid`/`invalid`: patterns subetha accepts in publish:/subscribe: token scopes. `matches`: whether a pattern matches a topic. `notify`: the same for notify: scopes, which also take a shape of names. `me`: a grant resource with @me/ resolved for the linked account's handle (null resolves to nothing).",
    valid: expectAll(["*", "@alice/doorbell", "t_mfrggzdfmztwq2lknnwg23tpoa", "@alice/*", "@alice/pages_*", "@alice/pages-pro_*", "@a1-b2/X-y_*", "@alice/" + "n".repeat(63) + "_*"], true),
    invalid: expectAll(["", "**", "@alice/pages*", "@alice/pa_ges_*", "@alice/_*", "@alice/pages_**", "@Alice/pages_*", "@alice-/pages_*", "@alice/" + "n".repeat(64) + "_*", "pages_*", "@alice", "@alice/", "@alice/pages_*/x", "@me/*x"], false),
    matches,
    notify: {
      valid: expectAll(["@*/m-*_inbox", "@*/-*_x", "@alice/pages_*", "*"], true, isNotifyPattern),
      invalid: expectAll(["@*/*", "@*/inbox", "@*/m-*", "@*/*_inbox", "@*/m_*_inbox", "@*/m-*_", "@*/m-*_in_box", "@*/m-**_inbox", "@al*/m-*_inbox", "*/m-*_inbox"], false, isNotifyPattern),
      matches: ["@alice/m-bob_inbox", "@bob/m-al-ice_inbox", "@alice/m-_inbox", "@alice/m-a_b_inbox", "@alice/xm-bob_inbox", "@alice/m-bob_inbox2", "@alice/c_general", "m-bob_inbox"]
        .map((topic) => ({ pattern: "@*/m-*_inbox", topic, match: notifyPatternMatches("@*/m-*_inbox", topic) })),
    },
    me: handles.flatMap((handle) => resources.map((resource) => ({ resource, handle, resolved: resolveMeResource(resource, handle) }))),
  });
}

// What a relay attests about a publisher (spec §2.1); outside the canonical form.
const FROM_ALICE = { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", handle: "alice", name: "Alice", kind: "human" as const };

// ---- envelope validation ----
{
  const base = { topic: "@acme/c_general", message: "hi" };
  const att = (n: number) => ({ name: `f${n}.png`, url: `https://subetha.us/file/f${n}/f${n}.png`, size: 10, type: "image/png" });
  const valid: { name: string; envelope: Record<string, unknown> }[] = [
    { name: "minimal", envelope: base },
    { name: "chat post", envelope: { ...base, content_type: "text/x-subetha-markdown", chat: { v: 1, kind: "post", mentions: ["bob", "here"] } } },
    { name: "chat reply in broadcast", envelope: { ...base, chat: { v: 1, kind: "reply", thread: "01JD5A2Z3K8Q9V6X7W4T1R0S2N", broadcast: true } } },
    { name: "chat kind from a later version, extra keys", envelope: { ...base, chat: { v: 2, kind: "poll_vote", x_future: [1, 2] } } },
    { name: "ten attachments", envelope: { ...base, attachments: Array.from({ length: 10 }, (_, i) => att(i)) } },
    { name: "from human", envelope: { ...base, from: FROM_ALICE } },
    { name: "from agent with device", envelope: { ...base, from: { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", kind: "agent", agent: "triage-bot (claude)", device: "dev_x" } } },
    { name: "from anonymous", envelope: { ...base, from: { kind: "anonymous" } } },
  ];
  const invalid: { name: string; envelope: Record<string, unknown> }[] = [
    { name: "attachments empty", envelope: { ...base, attachments: [] } },
    { name: "eleven attachments", envelope: { ...base, attachments: Array.from({ length: 11 }, (_, i) => att(i)) } },
    { name: "attachment without url", envelope: { ...base, attachments: [{ name: "x" }] } },
    { name: "attachment with negative size", envelope: { ...base, attachment: { name: "x", url: "https://x", size: -1 } } },
    { name: "unknown content type", envelope: { ...base, content_type: "text/html" } },
    { name: "chat not an object", envelope: { ...base, chat: ["post"] } },
    { name: "chat without v", envelope: { ...base, chat: { kind: "post" } } },
    { name: "chat v 0", envelope: { ...base, chat: { v: 0, kind: "post" } } },
    { name: "chat kind upper case", envelope: { ...base, chat: { v: 1, kind: "Post" } } },
    { name: "chat thread not a ULID", envelope: { ...base, chat: { v: 1, kind: "reply", thread: "01JD5A2Z3K8Q9V6X7W4T1R0S2" } } },
    { name: "chat target with I", envelope: { ...base, chat: { v: 1, kind: "react", target: "01JD5A2Z3K8Q9V6X7W4T1R0S2I" } } },
    { name: "chat mention with @", envelope: { ...base, chat: { v: 1, kind: "post", mentions: ["@bob"] } } },
    { name: "chat 65 mentions", envelope: { ...base, chat: { v: 1, kind: "post", mentions: Array.from({ length: 65 }, (_, i) => `u${i}`) } } },
    { name: "chat broadcast not boolean", envelope: { ...base, chat: { v: 1, kind: "reply", broadcast: "yes" } } },
    { name: "from unknown kind", envelope: { ...base, from: { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", kind: "robot" } } },
    { name: "from anonymous with account", envelope: { ...base, from: { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", kind: "anonymous" } } },
    { name: "from human without account", envelope: { ...base, from: { kind: "human", handle: "alice" } } },
    { name: "from bad account id", envelope: { ...base, from: { account: "acct_alice", kind: "human" } } },
    { name: "from handle upper case", envelope: { ...base, from: { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", handle: "Alice", kind: "human" } } },
    { name: "from name over 128 bytes", envelope: { ...base, from: { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", name: "n".repeat(129), kind: "human" } } },
    { name: "several problems in order", envelope: { topic: "No pe", chat: {}, attachments: [], from: {}, content_type: "x" } },
  ];
  for (const c of valid) if (validateEnvelope(c.envelope).length) throw new Error(`${c.name} should be valid: ${validateEnvelope(c.envelope)}`);
  write("envelopes.json", {
    description: "Envelope validation (spec §2 and the JSON Schema). Every `valid` envelope must validate with no problems; validating each `invalid` envelope must return exactly `errors`, in order (SDK validators report the same messages).",
    valid,
    invalid: invalid.map((c) => ({ ...c, errors: validateEnvelope(c.envelope) })),
  });
}

// ---- signatures ----
const seeds = [
  "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
  "0000000000000000000000000000000000000000000000000000000000000001",
];
const devices = [];
for (const s of seeds) {
  const k = await deviceKeyFromSeed(hexDecode(s));
  devices.push({ seed: s, public_key: hexEncode(k.publicKey), device_id: k.deviceId });
}
const envs = [
  { id: "01JD5A2Z3K8Q9V6X7W4T1R0S2M", time: 1763750000, topic: "@alice/doorbell", message: "Opened" },
  { id: "01JD5A2Z3K8Q9V6X7W4T1R0S2N", time: 1763750001, expires: 1763836400, topic: "@alice/doorbell", title: "Front door", message: "Opened", priority: 4, tags: ["door", "warning"], hops: 2, route: { mode: "any", max_cost_usd_micros: 20000, deny: ["sms"], deadline_s: 60 } },
  { id: "01JD5A2Z3K8Q9V6X7W4T1R0S2P", time: 1763750002, topic: "t_mfrggzdfmztwq2lknnwg23tpoa", message: "héllo 🚪\nline2", content_type: "text/plain", actions: [{ action: "view", label: "Open", url: "https://example.com" }], x_future_field: { nested: [1, 2, 3] } },
  // A chat reply (spec/chat.md): chat header, several attachments, the chat Markdown content type.
  { id: "01JD5A2Z3K8Q9V6X7W4T1R0S2R", time: 1763750004, topic: "@acme/c_general", content_type: "text/x-subetha-markdown", message: "Deployed :rocket: see #ops cc @bob", chat: { v: 1, kind: "reply", thread: "01JD5A2Z3K8Q9V6X7W4T1R0S2N", mentions: ["bob"] }, attachment: { name: "log.txt", url: "https://subetha.us/file/f1/log.txt", size: 120, type: "text/plain" }, attachments: [{ name: "log.txt", url: "https://subetha.us/file/f1/log.txt", size: 120, type: "text/plain" }, { name: "graph.png", url: "https://subetha.us/file/f2/graph.png", size: 5120, type: "image/png" }] },
];
const sigCases = [];
for (let i = 0; i < envs.length; i++) {
  const k = await deviceKeyFromSeed(hexDecode(seeds[i % seeds.length]!));
  const signed = await signEnvelope(envs[i]!, k);
  sigCases.push({ seed: seeds[i % seeds.length], unsigned: envs[i], canonical: canonicalEnvelope(signed), signing_input: "subetha-sig-v1\n" + canonicalEnvelope(signed), signed });
}
const good = sigCases[1]!.signed as Record<string, unknown>;
const negative = [
  { name: "tampered message", envelope: { ...good, message: "Closed" } },
  { name: "tampered priority", envelope: { ...good, priority: 5 } },
  { name: "wrong sender", envelope: { ...good, sender: devices[0]!.device_id } },
  { name: "sig removed", envelope: { ...good, sig: undefined } },
  { name: "truncated sig", envelope: { ...good, sig: (good.sig as string).slice(0, 50) } },
  { name: "non-canonical sender id (unused low bits set)", envelope: { ...good, sender: (good.sender as string).slice(0, -1) + String.fromCharCode((good.sender as string).charCodeAt(55) + 1) } },
];
write("signatures.json", {
  description: "Device ids (spec §1.3) and Ed25519 envelope signatures (spec §4). `signed` must verify; signing `unsigned` with `seed` must yield `signed.sig` exactly. Changing `hops` or adding the relay-set `event` (event_added) or `from` (from_added, on the chat case) must not affect verification. Every `negative` envelope must fail verification.",
  devices,
  cases: sigCases,
  hops_change: { envelope: { ...good, hops: 0 }, valid: true },
  event_added: { envelope: { ...good, event: "message" }, valid: true },
  from_added: { envelope: { ...(sigCases[3]!.signed as Record<string, unknown>), event: "message", from: FROM_ALICE }, valid: true },
  negative: negative.map((n) => ({ name: n.name, envelope: JSON.parse(JSON.stringify(n.envelope)) })),
});

// ---- device-signed requests (spec §8.1) ----
{
  const NONCE = "nonce_0123456789abcdef";
  const reqCases: { name: string; method: string; url: string; body: string; headers: Record<string, string>; time: number }[] = [
    { name: "GET poll, no content headers", method: "GET", url: "https://subetha.us/@alice/doorbell/json?poll=1&since=all", body: "", headers: {}, time: 1763750000 },
    { name: "publish with ntfy headers", method: "post", url: "https://subetha.us/@alice/doorbell", body: "Opened", headers: { "X-Title": "Front door", "X-Priority": "4", "X-Tags": "door,warning", "Content-Type": "text/plain;charset=UTF-8", Authorization: "Bearer ignored", "User-Agent": "subetha-test/1", Accept: "application/json" }, time: 1763750001 },
    { name: "JSON publish, port and routing", method: "POST", url: "http://localhost:8787/", body: "{\"topic\":\"@a/b\",\"message\":\"héllo 🚪\"}", headers: { "content-type": "application/json", "idempotency-key": "k-1", "x-route-mode": "cheap", "x-max-cost": "  0.002\t" }, time: 1763750002 },
    { name: "percent-encoded path", method: "PUT", url: "https://staging.subetha.us:443/@a/b%20c?x=%2F", body: "", headers: { "X-Dry-Run": "1" }, time: 1763750003 },
  ];
  const key = await deviceKeyFromSeed(hexDecode(seeds[0]!));
  const cases = [];
  for (const c of reqCases) {
    const body = utf8.encode(c.body);
    const signed = headersToSign(key.deviceId, c.time, NONCE, c.headers);
    const out = await signRequestV2(key, c.method, c.url, body, c.headers, c.time, NONCE);
    const u = new URL(c.url);
    cases.push({
      ...c,
      host: u.host,
      path_and_query: u.pathname + u.search,
      signed_headers: out["x-device-signed-headers"],
      signing_input: await requestSigningInputV2(c.method, c.url, body, signed),
      signature: out["x-device-signature"],
    });
  }
  write("requests.json", {
    description: "Device-signed requests (spec §8.1, subetha-req-v2), signed with signatures.devices[0] and `nonce`. `body` is UTF-8. `headers` are the headers the client sends; with the SDK convention (x-device-id, x-device-time, x-device-nonce, then the other headers lowercased and sorted, skipping Authorization, Host, Content-Length, Connection, Transfer-Encoding, User-Agent, Accept, Accept-Encoding) they give `signed_headers` and `signing_input`, and Ed25519 over `signing_input` gives `signature`. `host` and `path_and_query` are WHATWG URL.host and pathname + search.",
    seed: seeds[0],
    device_id: key.deviceId,
    nonce: NONCE,
    cases,
  });
}

// ---- e2ee ----
const key = hexDecode("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const nonce = hexDecode("a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7");
const plain = { id: "01JD5A2Z3K8Q9V6X7W4T1R0S2Q", time: 1763750003, topic: "@alice/secret", title: "Vault", message: "The code is 1234", priority: 5, tags: ["lock"], click: "https://example.com/x" };
const encrypted = await encryptEnvelope(plain, key, "topic-key-3", nonce);
const signer = await deviceKeyFromSeed(hexDecode(seeds[0]!));
const encSigned = await signEnvelope(encrypted, signer);
write("e2ee.json", {
  description: "E2EE (spec §5). Encrypting `plaintext` with `key`, `kid`, and `nonce` must yield `encrypted` exactly; decrypting must restore `plaintext`. `encrypted_signed` is `encrypted` signed with signatures.devices[0]; decrypting it must yield `decrypted_signed` (sender and sig kept, enc removed). The AAD excludes message, sender, sig, hops, event and from. `chat` is the same for a chat message: `attachments` is protected, the `chat` header stays in the clear, and the relay-set `event` and `from` on `delivered` don't change the AAD.",
  key: hexEncode(key),
  kid: "topic-key-3",
  nonce: hexEncode(nonce),
  nonce_b64: base64urlEncode(nonce),
  plaintext: plain,
  aad: canonicalEnvelope({ ...encrypted, message: undefined }),
  encrypted,
  encrypted_signed: encSigned,
  decrypted_signed: await decryptEnvelope(encSigned, key),
  chat: await (async () => {
    const chatPlain = {
      id: "01JD5A2Z3K8Q9V6X7W4T1R0S2T", time: 1763750005, topic: "@acme/d_mfrggzdfmztwq2lknnwg23tpoa", content_type: "text/x-subetha-markdown" as const,
      message: "Here's the **draft**", chat: { v: 1, kind: "post", mentions: ["bob"] },
      attachment: { name: "draft.pdf", url: "https://subetha.us/file/f3/draft.pdf", size: 2048, type: "application/pdf" },
      attachments: [{ name: "draft.pdf", url: "https://subetha.us/file/f3/draft.pdf", size: 2048, type: "application/pdf" }],
    };
    const chatEnc = await encryptEnvelope(chatPlain, key, "topic-key-3", nonce);
    const delivered = { ...chatEnc, event: "message" as const, from: FROM_ALICE };
    return { plaintext: chatPlain, encrypted: chatEnc, aad: canonicalEnvelope({ ...chatEnc, message: undefined }), delivered, decrypted_delivered: await decryptEnvelope(delivered, key) };
  })(),
  key_wrap: await (async () => {
    // §5.1: `key` wrapped for signatures.devices[0] with a fixed ephemeral secret and nonce.
    const ephemeral = hexDecode("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
    const wrapNonce = hexDecode("c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7");
    const wrapped = await wrapTopicKey(key, { topic: "@alice/secret", kid: "topic-key-3", to: signer.deviceId }, { ephemeralSecret: ephemeral, nonce: wrapNonce });
    const { ct: _ct, ...head } = wrapped;
    return {
      description: "Wrapped topic key (spec §5.1). Wrapping `key` for `recipient_seed`'s device with `ephemeral_secret` and `nonce` must yield `wrapped` exactly; unwrapping it with `recipient_seed` must return `key`. Each entry of `invalid` must fail to unwrap with `recipient_seed`. `ed25519_to_x25519` pairs Ed25519 public keys with their Montgomery u-coordinates.",
      recipient_seed: seeds[0],
      recipient_x25519_public: hexEncode(ed25519ToX25519Public(signer.publicKey)),
      recipient_x25519_secret: hexEncode(await x25519SecretFromSeed(signer.seed!)),
      ephemeral_secret: hexEncode(ephemeral),
      nonce: hexEncode(wrapNonce),
      aad: new TextDecoder().decode(wrapAad(head)),
      wrapped,
      invalid: [
        { name: "other recipient", wrapped: { ...wrapped, to: devices[1]!.device_id } },
        { name: "kid changed", wrapped: { ...wrapped, kid: "topic-key-4" } },
        { name: "topic changed", wrapped: { ...wrapped, topic: "@alice/other" } },
        { name: "ciphertext flipped", wrapped: { ...wrapped, ct: (wrapped.ct[0] === "A" ? "B" : "A") + wrapped.ct.slice(1) } },
        { name: "low-order epk", wrapped: { ...wrapped, epk: base64urlEncode(new Uint8Array(32)) } },
        { name: "unknown alg", wrapped: { ...wrapped, alg: "x25519-aes256gcm" } },
      ],
      ed25519_to_x25519: devices.map((d) => ({ ed25519: d.public_key, x25519: hexEncode(ed25519ToX25519Public(hexDecode(d.public_key))) })),
    };
  })(),
});

// ---- edge framings (spec §11) ----
{
  const ascii = (t: string) => new TextEncoder().encode(t);
  const sm = (seed: bigint) => {
    const r = new SplitMix64(seed);
    const u64 = [0, 1, 2, 3].map(() => r.nextU64().toString(16).padStart(16, "0"));
    const r2 = new SplitMix64(seed);
    const f64 = [0, 1, 2].map(() => r2.nextF64());
    const below = [10, 1000, 7, 65536].map((n) => r2.below(n));
    return { seed: seed.toString(), next_u64_hex: u64, then_f64_from_fresh: f64, then_below: { n: [10, 1000, 7, 65536], values: below } };
  };
  const audioPayloads = ["", "hi", "01JD5A2Z3K8Q9V6X7W4T1R0S2M"];
  // A short frame as signed 16-bit PCM (little-endian, base64url), after 1000 samples of silence.
  const pcmPayload = ascii("hi");
  const pcm = modulate(pcmPayload);
  const s16 = new Uint8Array((pcm.length + 1000) * 2);
  const view = new DataView(s16.buffer);
  pcm.forEach((x, i) => view.setInt16((1000 + i) * 2, Math.round(x * 32767), true));
  const fountainPayload = ascii("The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.");
  const enc = new FountainEncoder(fountainPayload, 30);
  const blePayload = ascii("{\"type\":\"request\",\"ids\":[\"01JD5A2Z3K8Q9V6X7W4T1R0S2M\"]}");
  write("edge.json", {
    description: "Edge framings (spec §11). crc: check values. splitmix64: first outputs per seed (u64 as hex; f64 and below() continue from a fresh generator). base45: RFC 9285. audio: the symbol tones (Hz) for each payload must match exactly; pcm_s16le is `pcm_payload` modulated after 1000 samples of silence, quantized round(x*32767): demodulating it must give the payload, and modulating must match within ±2 per sample. fountain: robust soliton CDFs (compare within 1e-12), frame_blocks for given (seq, k, crc), and the frames of `payload` at `frame_size` (hex). ble: chunks (hex) of `payload` with `seq` at `att_mtu`. lan: the beacon's exact bytes, and the datagrams (hex) for a generated payload. gossip: wire messages each implementation must parse.",
    crc: { input: "123456789", crc16_ccitt_false: 0x29b1, crc32: 0xcbf43926 },
    splitmix64: [sm(0n), sm(7n), sm(0xdeadbeefcafef00dn)],
    base45: [["", ""], ["AB", "BB8"], ["Hello!!", "%69 VD92EX0"], ["base-45", "UJCLQE7W581"], ["ietf!", "QED8WEX0"]].map(([p, e]) => ({ plain: p, encoded: e }))
      .concat([{ hex: "00ff10a55a", encoded: base45Encode(hexDecode("00ff10a55a")) } as never]),
    audio: {
      sample_rate: 48000,
      symbol_samples: 480,
      cases: audioPayloads.map((p) => ({ payload: p, frame_samples: audioFrameSamples(ascii(p).length), tones: audioTones(ascii(p)) })),
      pcm_payload: "hi",
      pcm_lead_samples: 1000,
      pcm_s16le: base64urlEncode(s16),
    },
    fountain: {
      cdf: [1, 2, 3, 10, 40].map((k) => ({ k, cdf: robustSolitonCdf(k) })),
      frame_blocks: [[40, 0x12345678], [10, 0xcbf43926], [100, 0xffffffff]].map(([k, crc]) => ({
        k, crc, seqs: Array.from({ length: 12 }, (_, i) => k! - 2 + i * 7).map((seq) => ({ seq, blocks: frameBlocks(seq, k!, crc!, robustSolitonCdf(k!)) })),
      })),
      payload: new TextDecoder().decode(fountainPayload),
      frame_size: 30,
      source_blocks: enc.sourceBlocks,
      frames: Array.from({ length: 12 }, (_, s) => ({ seq: s, hex: hexEncode(enc.frame(s)) })),
    },
    ble: { seq: 7, att_mtu: 23, payload: new TextDecoder().decode(blePayload), chunks: chunk(7, blePayload, 23).map(hexEncode) },
    lan: {
      group: "239.255.83.69",
      port: 47353,
      beacon: { node: "0123456789abcdef", port: 51234, bytes: new TextDecoder().decode(encodeBeacon({ node: "0123456789abcdef", port: 51234 })) },
      seq: 513,
      payload_len: 2500,
      payload_rule: "byte i = (i * 31 + 7) mod 256",
      datagrams: chunk(513, Uint8Array.from({ length: 2500 }, (_, i) => (i * 31 + 7) & 0xff), LAN_CHUNK_MTU).map(hexEncode),
    },
    gossip: [
      { type: "summary", topics: { "@alice/doorbell": ["01JD5A2Z3K8Q9V6X7W4T1R0S2M", "01JD5A2Z3K8Q9V6X7W4T1R0S2N"] } },
      { type: "request", ids: ["01JD5A2Z3K8Q9V6X7W4T1R0S2M"] },
      { type: "deliver", envelopes: [{ id: "01JD5A2Z3K8Q9V6X7W4T1R0S2M", time: 1763750000, topic: "@alice/doorbell", message: "Opened", hops: 1 }] },
    ],
  });
}
console.log("vectors written to", out);

// ---- chat profile (spec/chat.md) → vectors/chat/ ----
{
  const chat = await import("@subetha/sdk/chat");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(out, "chat"), { recursive: true });
  const writeChat = (name: string, data: unknown) => write(join("chat", name), data);

  // Names and permalinks (§2).
  const A = "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", B = "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2T", C = "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2V";
  const topics = ["@acme/c_general", "@acme/c_a", "@acme/c_dev-ops_2", "@acme/c_General", "@acme/c_1st", "@acme/c_ops-", "@acme/d_mfrggzdfmztwq2lknnwg23tpoa", "@acme/d_MFRGGZDFMZTWQ2LKNNWG23TPOA", "@acme/m-alice_inbox", "@acme/m-bob-smith_later", "@acme/m-alice_", "@acme/k_deploy", "@acme/doorbell", "t_mfrggzdfmztwq2lknnwg23tpoa"];
  const permalinks = [
    "https://subetha.us/chat/@acme/general",
    "https://subetha.us/chat/@acme/general/01jd5a2z3k8q9v6x7w4t1r0s2n",
    "https://staging.subetha.us/chat/@acme/general/01JD5A2Z3K8Q9V6X7W4T1R0S2N?reply=01JD5A2Z3K8Q9V6X7W4T1R0S2P",
    "https://subetha.us/chat/@acme/General",
    "https://subetha.us/chat/@acme/general/01JD5A2Z3K8Q9V6X7W4T1R0S2N?reply=nope",
    "https://subetha.us/@acme/c_general",
  ];
  writeChat("names.json", {
    description: "Chat topic names and permalinks (spec/chat.md §2). `channel`, `member` and `command` map names to topics. `dm`: sorted unique account ids give the topic (d_ + the first 26 base32 chars of SHA-256(\"subetha-dm-v1\\n\" + workspace + \"\\n\" + ids joined by \"\\n\"); an end-to-end encrypted DM (`encrypted: true`) uses \"subetha-dm-e2ee-v1\" instead, so the same members can have both). `parse`: what a topic is (null = not a chat topic). `permalinks`: the parsed form, or null.",
    channel: [["acme", "general"], ["acme", "dev-ops_2"]].map(([ws, ch]) => ({ workspace: ws, channel: ch, topic: chat.channelTopic(ws!, ch!) })),
    member: [["acme", "alice", "inbox"], ["acme", "bob-smith", "later"]].map(([ws, h, s]) => ({ workspace: ws, handle: h, suffix: s, topic: chat.memberTopic(ws!, h!, s) })),
    command: [{ workspace: "acme", command: "deploy", topic: chat.commandTopic("acme", "deploy") }],
    invalid_channel_names: ["General", "1st", "ops-", "a_", "", "x".repeat(63), "dev ops", "dév"].map((n) => { try { chat.channelTopic("acme", n); throw new Error(`${n} should be invalid`); } catch (e) { if ((e as Error).message.endsWith("should be invalid")) throw e; return n; } }),
    dm: [
      ...await Promise.all([[A], [A, B], [B, A, A], [A, B, C]].map(async (ids) => ({ workspace: "acme", accounts: ids, topic: await chat.dmTopic("acme", ids) }))),
      ...await Promise.all([[A, B], [B, A]].map(async (ids) => ({ workspace: "acme", accounts: ids, encrypted: true, topic: await chat.dmTopic("acme", ids, { encrypted: true }) }))),
    ],
    parse: topics.map((t) => ({ topic: t, chat: chat.parseChatTopic(t) })),
    permalinks: permalinks.map((u) => ({ url: u, parsed: chat.parsePermalink(u) })),
    build: [{ base: "https://subetha.us/", link: { workspace: "acme", channel: "general", id: "01jd5a2z3k8q9v6x7w4t1r0s2n", reply: "01JD5A2Z3K8Q9V6X7W4T1R0S2P" } }, { base: "https://subetha.us", link: { workspace: "acme", channel: "general" } }].map((c) => ({ ...c, url: chat.permalink(c.base, c.link) })),
  });

  // SubEtha Markdown (§4).
  const md: [string, string][] = [
    ["plain text", "hello world"],
    ["empty", ""],
    ["blank lines only", "\n \n\t\n"],
    ["line breaks within a paragraph", "one\ntwo\r\nthree"],
    ["paragraphs", "one\n\n\ntwo"],
    ["leading and trailing spaces trimmed per line", "  hi  \n  there"],
    ["strong, em, strike, code", "**b** *i* _i_ ~~s~~ `c`"],
    ["nested emphasis; a run of three stars is text", "**bold *and em* inside** and *em **and bold***"],
    ["same delimiter nested", "**a **b** c**"],
    ["intraword delimiters stay text", "2*3*4 snake_case_name foo**bar** a~~b~~c"],
    ["unmatched delimiters", "*open ** and _ and ~~"],
    ["delimiters need non-space inside", "x * not em * and ** not strong **"],
    ["triple stars are text", "***x***"],
    ["single tilde is text", "~x~"],
    ["punctuation around emphasis", "(*em*), \"**b**\"! _u_."],
    ["emphasis does not cross lines", "*one\ntwo*"],
    ["code spans keep everything", "`**not bold** @no #no :no:` and ``a ` b``"],
    ["unclosed code span", "`open and ``also"],
    ["escapes", "\\*not em\\* \\@nobody \\#nochannel \\:no\\: \\\\ \\a"],
    ["link", "[the docs](https://subetha.us/docs/)"],
    ["link text formatting and emoji", "[**bold** :tada: `code` @bob #general](https://e.com)"],
    ["link schemes", "[m](mailto:a@b.c) [s](subetha:@acme/c_general) [j](javascript:alert(1)) [f](ftp://x) [r](/relative)"],
    ["link with escaped bracket", "[a\\]b](https://e.com)"],
    ["broken links", "[no url]() [space](https://e.com/a b) [](https://e.com) [unclosed](https://e.com"],
    ["autolinks", "see https://e.com/a?b=1&c=2#frag, and http://x.y."],
    ["autolink trailing punctuation", "(https://e.com/x) https://e.com/a_(b)). https://e.com/y!?"],
    ["autolink needs a word boundary", "xhttps://e.com https:// HTTPS://E.COM/Up"],
    ["mentions", "@alice @Bob-Smith @here @channel @everyone"],
    ["mention boundaries", "bob@example.com @@alice @alice. @alice, (@alice) @alice-x @alice_x @-x a.@b"],
    ["long handle", "@" + "a".repeat(39) + " @" + "a".repeat(40)],
    ["channels", "#general #Dev-Ops #a #general."],
    ["channel boundaries", "a#b #123 &#39; ##x path/#x #ops_ #ops-"],
    ["workspace channels", "#@other/general #@Other/Ops #@other/ #@other #@other/123"],
    ["message references", "#general/01JD5A2Z3K8Q9V6X7W4T1R0S2N #@other/ops/01jd5a2z3k8q9v6x7w4t1r0s2n #general/01JD5A2Z3K8Q9V6X7W4T1R0S2NX #general/short"],
    ["federation syntax is reserved and stays text", "#@acme@host.example/general"],
    ["emoji", ":tada: :+1: :-1: :t-rex: :skin-tone-2::wave:"],
    ["emoji boundaries", "10:30:45 :30: a:tada: :Tada: : spaced : ::"],
    ["unicode", "héllo 🚪 日本 **ünïcode**"],
    ["quote", "> quoted **text**\n> second line"],
    ["nested quotes", "> one\n>> two\n>>> three"],
    ["quote depth limit", ">>>>>> six"],
    ["quote then paragraph", "> q\nnot quoted"],
    ["bullet list", "- one\n* two\n+ three"],
    ["ordered list", "3. three\n4) four"],
    ["list then paragraph", "- item\nparagraph"],
    ["list kinds don't mix", "- a\n1. b"],
    ["not lists", "-no space\n1.no space\n2024 was good"],
    ["code block", "```\nlet x = *1*;\n@no #no\n```"],
    ["code block with language", "```ts\nconst a = 1\n```\nafter"],
    ["unclosed code block runs to the end", "```py\nprint(1)\n\nprint(2)"],
    ["code block inside a quote", "> ```\n> code\n> ```"],
    ["no headings or html", "# heading\n<b>html</b> &amp;"],
    ["mixed", "Deployed :rocket: to #ops — cc @bob, see [log](https://e.com/log) and #ops/01JD5A2Z3K8Q9V6X7W4T1R0S2N\n- [x] done\n> @here please check"],
  ];
  writeChat("markdown.json", {
    description: "SubEtha Markdown (spec/chat.md §4). Parsing `input` must yield `ast` exactly; `refs` is what the message refers to (sorted, unique) and `plain` its plain-text form.",
    cases: md.map(([name, input]) => { const ast = chat.parse(input); return { name, input, ast, refs: chat.extractRefs(ast), plain: chat.toPlainText(ast) }; }),
  });

  // Chat events (§3).
  const T = "@acme/c_general";
  const ID = "01JD5A2Z3K8Q9V6X7W4T1R0S2N";
  const MD = "text/x-subetha-markdown";
  const ev = (chatHeader: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ topic: T, ...extra, chat: { v: 1, ...chatHeader } });
  const encStub = { enc: { alg: "xchacha20poly1305", kid: "k1", nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, message: "Y2lwaGVydGV4dA" };
  const events: { name: string; envelope: Record<string, unknown>; relay?: boolean }[] = [
    { name: "post", envelope: ev({ kind: "post" }, { message: "hi" }) },
    { name: "post with markdown and mentions", envelope: ev({ kind: "post", mentions: ["bob", "here"] }, { message: "@here hi @Bob", content_type: MD }) },
    { name: "post with only attachments", envelope: ev({ kind: "post" }, { attachments: [{ name: "a.png", url: "https://x/a.png" }] }) },
    { name: "reply", envelope: ev({ kind: "reply", thread: ID }, { message: "+1" }) },
    { name: "reply broadcast", envelope: ev({ kind: "reply", thread: ID, broadcast: true }, { message: "+1" }) },
    { name: "edit", envelope: ev({ kind: "edit", target: ID }, { message: "fixed", content_type: MD }) },
    { name: "delete", envelope: ev({ kind: "delete", target: ID }) },
    { name: "react with shortcode", envelope: ev({ kind: "react", target: ID }, { message: ":tada:" }) },
    { name: "react with unicode", envelope: ev({ kind: "react", target: ID }, { message: "🎉" }) },
    { name: "react with a ZWJ sequence", envelope: ev({ kind: "react", target: ID }, { message: "👩🏽‍💻" }) },
    { name: "react with a flag", envelope: ev({ kind: "react", target: ID }, { message: "🇺🇸" }) },
    { name: "react with a keycap", envelope: ev({ kind: "react", target: ID }, { message: "1️⃣" }) },
    { name: "unreact", envelope: ev({ kind: "unreact", target: ID }, { message: ":+1:" }) },
    { name: "pin", envelope: ev({ kind: "pin", target: ID }) },
    { name: "unpin", envelope: ev({ kind: "unpin", target: ID }) },
    { name: "encrypted post (mentions not checked)", envelope: ev({ kind: "post", mentions: ["bob"] }, { ...encStub }) },
    { name: "encrypted react", envelope: ev({ kind: "react", target: ID }, { ...encStub }) },
    { name: "system from the relay", envelope: ev({ kind: "system" }, { message: "alice renamed the channel" }), relay: true },
    { name: "no chat header", envelope: { topic: T, message: "hi" } },
    { name: "chat version 2", envelope: ev({ v: 2, kind: "post" }, { message: "hi" }) },
    { name: "unknown kind", envelope: ev({ kind: "poll" }, { message: "hi" }) },
    { name: "command from the relay", envelope: { ...ev({ kind: "command" }, { message: JSON.stringify({ command: "deploy", text: "prod", args: { env: "prod" }, room: "c_ops", user: "alice" }), content_type: "application/json" }), topic: "@acme/k_deploy" }, relay: true },
    { name: "command from a publisher", envelope: { ...ev({ kind: "command" }, { message: "{\"command\":\"deploy\"}", content_type: "application/json" }), topic: "@acme/k_deploy" } },
    { name: "command that isn't JSON naming the command", envelope: { ...ev({ kind: "command", target: ID }, { message: "/deploy", content_type: "application/json" }), topic: "@acme/k_deploy" }, relay: true },
    { name: "ephemeral response", envelope: { ...ev({ kind: "response", target: ID }, { message: "Deploying **prod**", content_type: MD }), topic: "@acme/k_deploy" } },
    { name: "in-channel response", envelope: { ...ev({ kind: "response", target: ID, visibility: "in_channel" }, { message: "Deployed" }), topic: "@acme/k_deploy" } },
    { name: "response without target, visibility or text", envelope: { ...ev({ kind: "response", visibility: "everyone", thread: ID }, { content_type: "application/json" }), topic: "@acme/k_deploy" } },
    { name: "system from a publisher", envelope: ev({ kind: "system" }, { message: "fake" }) },
    { name: "empty post", envelope: ev({ kind: "post" }, { message: "" }) },
    { name: "post with thread and target", envelope: ev({ kind: "post", thread: ID, target: ID, broadcast: false }, { message: "x" }) },
    { name: "reply without thread", envelope: ev({ kind: "reply" }, { message: "x" }) },
    { name: "edit without message", envelope: ev({ kind: "edit", target: ID }) },
    { name: "edit without target", envelope: ev({ kind: "edit" }, { message: "x" }) },
    { name: "delete with content", envelope: ev({ kind: "delete", target: ID }, { message: "gone", title: "t" }) },
    { name: "react with text", envelope: ev({ kind: "react", target: ID }, { message: "nice" }) },
    { name: "react with two shortcodes", envelope: ev({ kind: "react", target: ID }, { message: ":a::b:" }) },
    { name: "react with digits", envelope: ev({ kind: "react", target: ID }, { message: ":30:" }) },
    { name: "react with mentions and files", envelope: ev({ kind: "react", target: ID, mentions: ["bob"] }, { message: ":tada:", attachments: [{ name: "a", url: "https://x/a" }] }) },
    { name: "html content type", envelope: ev({ kind: "post" }, { message: "<b>x</b>", content_type: "application/json" }) },
    { name: "mentions that don't match the message", envelope: ev({ kind: "post", mentions: ["alice"] }, { message: "hi @bob", content_type: MD }) },
    { name: "mentions out of order", envelope: ev({ kind: "post", mentions: ["here", "bob"] }, { message: "@here @bob", content_type: MD }) },
    { name: "post narrowing its mechanisms", envelope: ev({ kind: "post", deny: ["link_unfurl", "external_images"] }, { message: "see https://example.com" }) },
    { name: "deny that isn't a list of mechanism ids", envelope: ev({ kind: "post", deny: ["Link Unfurl"] }, { message: "x" }) },
    { name: "deny with duplicates", envelope: ev({ kind: "reply", thread: ID, deny: ["link_unfurl", "link_unfurl"] }, { message: "x" }) },
    { name: "deny on a reaction", envelope: ev({ kind: "react", target: ID, deny: ["link_unfurl"] }, { message: ":tada:" }) },
    { name: "mentions on plain text", envelope: ev({ kind: "post", mentions: ["bob"] }, { message: "hi @bob" }) },
  ];
  const fill = [
    ev({ kind: "post" }, { message: "hi @Bob and @here, see #ops", content_type: MD }),
    ev({ kind: "post" }, { message: "hi @bob" }),
    ev({ kind: "post" }, { message: "no mentions", content_type: MD }),
    ev({ kind: "post" }, { message: "@bob", content_type: MD, sig: "ed25519:" + "A".repeat(86) }),
    ev({ kind: "react", target: ID }, { message: ":tada:", content_type: MD }),
  ];
  writeChat("events.json", {
    description: "Chat events on channel, DM and command topics (spec/chat.md §3, §3.5). Checking `envelope` (as the relay when `relay` is true) must return exactly `problems` (empty = accepted). `fill`: for unsigned, unencrypted chat Markdown without `chat.mentions`, the relay fills them in; `output` is the result.",
    cases: events.map((c) => ({ ...c, problems: chat.validateChatEvent(c.envelope as Envelope, { relay: c.relay }) })),
    fill: fill.map((input) => ({ input, output: chat.withMentions(input as Envelope) })),
  });

  // Mechanisms (§6). A fixed registry so the vectors don't move when the real one grows.
  const registry = { version: 1, mechanisms: [
    { id: "per_member", title: "t", description: "d", risk: "r", default: "deny" as const, consent: "member" as const },
    { id: "everyone", title: "t", description: "d", risk: "r", default: "deny" as const, consent: "unanimous" as const },
    { id: "on", title: "t", description: "d", risk: "r", default: "allow" as const, consent: "unanimous" as const },
    { id: "off", title: "t", description: "d", risk: "r", default: "forbid" as const, consent: "member" as const },
  ] };
  const scenarios: { name: string; policies: Record<string, Record<string, string>> }[] = [
    { name: "defaults", policies: {} },
    { name: "operator overrides defaults", policies: { operator: { per_member: "allow", on: "deny", off: "deny" } } },
    { name: "workspace turns off", policies: { workspace: { on: "deny" } } },
    { name: "channel opts in to denied mechanisms", policies: { channel: { per_member: "allow", everyone: "allow", on: "allow" } } },
    { name: "workspace opts in, channel inherits", policies: { workspace: { per_member: "allow" }, channel: { per_member: "inherit" } } },
    { name: "workspace opts in, channel allows again", policies: { workspace: { per_member: "allow" }, channel: { per_member: "allow" } } },
    { name: "workspace denies, channel opts in", policies: { workspace: { on: "deny" }, channel: { on: "allow" } } },
    { name: "workspace forbids", policies: { workspace: { on: "forbid", per_member: "forbid" }, channel: { on: "allow", per_member: "allow" } } },
    { name: "operator forbids", policies: { operator: { on: "forbid" }, workspace: { on: "allow" }, channel: { on: "deny" }, message: { on: "deny" } } },
    { name: "a message narrows", policies: { message: { on: "deny" } } },
    { name: "a message can't widen", policies: { message: { per_member: "allow" } } },
    { name: "a message forbids after a channel opt-in", policies: { channel: { per_member: "allow" }, message: { per_member: "forbid" } } },
  ];
  const consents: { name: string; consented: ("workspace" | "channel")[]; all: boolean }[] = [
    { name: "nobody consented", consented: [], all: false },
    { name: "this member consented in the channel", consented: ["channel"], all: false },
    { name: "this member consented in the workspace", consented: ["workspace"], all: false },
    { name: "everyone consented in the channel", consented: ["channel"], all: true },
  ];
  const layerChecks: { layer: "operator" | "workspace" | "channel" | "message"; policy: Record<string, string> }[] = [
    { layer: "workspace", policy: { on: "deny", per_member: "inherit" } },
    { layer: "operator", policy: { on: "inherit" } },
    { layer: "message", policy: { on: "allow", off: "deny" } },
    { layer: "channel", policy: { nope: "allow", on: "maybe" } },
  ];
  writeChat("mechanisms.json", {
    description: "Layered chat mechanisms (spec/chat.md §6) over `registry`. For each scenario, evaluating every mechanism must give `effective`; `applies` says whether each mechanism applies to a member with the given consents. `layer_checks`: problems validating one layer's settings.",
    registry,
    scenarios: scenarios.map((s) => {
      const effective = chat.evaluateAll(registry, s.policies as never);
      return { ...s, effective, applies: consents.map((c) => ({ ...c, result: Object.fromEntries(Object.entries(effective).map(([id, e]) => [id, chat.appliesTo(e, c.consented, c.all)])) })) };
    }),
    layer_checks: layerChecks.map((c) => ({ ...c, problems: chat.validateLayer(registry, c.layer, c.policy as never) })),
  });
}
