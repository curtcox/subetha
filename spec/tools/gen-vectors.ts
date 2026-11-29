// Generates spec/vectors/*.json from the TypeScript reference implementation.
// Run: pnpm vectors. Other SDKs must reproduce these outputs exactly.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  base64urlEncode, canonicalEnvelope, canonicalize, decryptEnvelope, ed25519ToX25519Public, wrapAad, wrapTopicKey, x25519SecretFromSeed, deviceKeyFromSeed, encryptEnvelope, headersToSign, hexDecode, hexEncode, isTopicPattern, requestSigningInputV2, resolveMeResource, topicPatternMatches, signEnvelope, signRequestV2, utf8, type Json,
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
  valid: ["@alice/doorbell", "@a/b", "@a1-b2/Name_with-dash", "@" + "a".repeat(39) + "/x", "@alice/" + "n".repeat(64), "t_mfrggzdfmztwq2lknnwg23tpoa", "t_aaaaaaaaaaaaaaaaaaaaaaaaaa"],
  invalid: ["doorbell", "@Alice/x", "@alice-/x", "@-alice/x", "@alice", "@alice/", "@alice/a/b", "@" + "a".repeat(40) + "/x", "@alice/" + "n".repeat(65), "t_MFRGGZDFMZTWQ2LKNNWG23TPOA", "t_mfrggzdfmztwq2lknnwg23tpo", "t_mfrggzdfmztwq2lknnwg23tpoa1", "t_mfrggzdfmztwq2lknnwg23tp01", "@alice/door bell", ""],
});

// ---- scopes (topic patterns) ----
{
  const patterns = ["*", "@alice/doorbell", "t_mfrggzdfmztwq2lknnwg23tpoa", "@alice/*", "@alice/pages_*", "@alice/pages-pro_*"];
  const topics = ["@alice/doorbell", "@alice/doorbellx", "@alice/pages_notes", "@alice/pages_", "@alice/pages-pro_x", "@alice/pagesx", "@alice/Pages_x", "@bob/pages_notes", "t_mfrggzdfmztwq2lknnwg23tpoa"];
  const matches = patterns.flatMap((pattern) => topics.map((topic) => ({ pattern, topic, match: topicPatternMatches(pattern, topic) })));
  const handles: (string | null)[] = ["alice", null];
  const expectAll = (list: string[], valid: boolean) => list.map((p) => { if (isTopicPattern(p) !== valid) throw new Error(`${p} should be ${valid ? "valid" : "invalid"}`); return p; });
  const resources = ["@me/pages_*", "@me/*", "@me/doorbell", "@meg/x", "@m*", "*", "@alice/pages_*"];
  write("scopes.json", {
    description: "Topic patterns in token scopes and devicebasedauth.org grant resources (spec §1.4). `valid`/`invalid`: patterns subetha accepts in publish:/subscribe: token scopes. `matches`: whether a pattern matches a topic. `me`: a grant resource with @me/ resolved for the linked account's handle (null resolves to nothing).",
    valid: expectAll(["*", "@alice/doorbell", "t_mfrggzdfmztwq2lknnwg23tpoa", "@alice/*", "@alice/pages_*", "@alice/pages-pro_*", "@a1-b2/X-y_*", "@alice/" + "n".repeat(63) + "_*"], true),
    invalid: expectAll(["", "**", "@alice/pages*", "@alice/pa_ges_*", "@alice/_*", "@alice/pages_**", "@Alice/pages_*", "@alice-/pages_*", "@alice/" + "n".repeat(64) + "_*", "pages_*", "@alice", "@alice/", "@alice/pages_*/x", "@me/*x"], false),
    matches,
    me: handles.flatMap((handle) => resources.map((resource) => ({ resource, handle, resolved: resolveMeResource(resource, handle) }))),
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
  description: "Device ids (spec §1.3) and Ed25519 envelope signatures (spec §4). `signed` must verify; signing `unsigned` with `seed` must yield `signed.sig` exactly. Changing `hops` or adding the relay-set `event` (event_added) must not affect verification. Every `negative` envelope must fail verification.",
  devices,
  cases: sigCases,
  hops_change: { envelope: { ...good, hops: 0 }, valid: true },
  event_added: { envelope: { ...good, event: "message" }, valid: true },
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
  description: "E2EE (spec §5). Encrypting `plaintext` with `key`, `kid`, and `nonce` must yield `encrypted` exactly; decrypting must restore `plaintext`. `encrypted_signed` is `encrypted` signed with signatures.devices[0]; decrypting it must yield `decrypted_signed` (sender and sig kept, enc removed). The AAD excludes message, sender, sig, and hops.",
  key: hexEncode(key),
  kid: "topic-key-3",
  nonce: hexEncode(nonce),
  nonce_b64: base64urlEncode(nonce),
  plaintext: plain,
  aad: canonicalEnvelope({ ...encrypted, message: undefined }),
  encrypted,
  encrypted_signed: encSigned,
  decrypted_signed: await decryptEnvelope(encSigned, key),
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
