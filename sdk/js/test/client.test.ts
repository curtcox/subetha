import { describe, expect, it } from "vitest";
import { SubEtha, SubEthaError, webCryptoSigner, type DeviceSigner } from "../src/client.ts";
import { deviceKeyFromSeed, hexDecode, verifyEnvelope } from "../src/protocol/index.ts";

type Call = { url: string; init: RequestInit };
function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  }) as typeof fetch;
  return { f, calls };
}

describe("SubEtha client", () => {
  it("pushMessage reads FCM, APNs and Web Push payloads and fetches trimmed ones", async () => {
    const { f, calls } = mockFetch(() => new Response(JSON.stringify({ id: "01A", topic: "@a/door", message: "the whole message" }) + "\n"));
    const c = new SubEtha({ baseUrl: "https://x.test", token: "se_t", fetch: f });
    expect((await c.pushMessage({ aps: {}, subetha: { id: "01A", topic: "@a/door", message: "short" } }))?.message).toBe("short");
    expect((await c.pushMessage({ id: "01A", topic: "@a/door", message: "web push", ack_url: "https://x.test/a" }))?.message).toBe("web push");
    expect(calls).toHaveLength(0);
    const fcm = { subetha: JSON.stringify({ id: "01A", topic: "@a/door", message: "the who…", truncated: true }) };
    expect(SubEtha.pushEnvelope(fcm)?.truncated).toBe(true);
    expect((await c.pushMessage(fcm))?.message).toBe("the whole message");
    expect(calls[0]!.url).toBe("https://x.test/%40a/door/json?poll=1&id=01A");
    expect(SubEtha.pushEnvelope({ subetha: "not json" })).toBeNull();
    expect(SubEtha.pushEnvelope({ other: 1 })).toBeNull();
    expect(SubEtha.pushEnvelope(null)).toBeNull();
  });

  it("redeliver posts the topic, id and subscription", async () => {
    const { f, calls } = mockFetch(() => Response.json({ queued: true, transport: "webhook", cost_micros: 12 }, { status: 202 }));
    const c = new SubEtha({ baseUrl: "https://x.test", token: "se_t", fetch: f });
    expect(await c.redeliver("@a/orders", "01A", "sub_1")).toEqual({ queued: true, transport: "webhook", cost_micros: 12 });
    expect(calls[0]!.url).toBe("https://x.test/v1/redeliver");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ topic: "@a/orders", id: "01A", subscription: "sub_1" });
  });

  it("poll sends tags and tagsAny as tags and tags_any", async () => {
    const { f, calls } = mockFetch(() => new Response(""));
    const c = new SubEtha({ baseUrl: "https://x.test", token: "se_t", fetch: f });
    await c.poll("@a/b", { tags: ["prod"], tagsAny: ["disk", "cpu"] });
    expect(calls[0]!.url).toBe("https://x.test/%40a/b/json?poll=1&since=all&tags=prod&tags_any=disk%2Ccpu");
  });

  it("registerPush registers and subscribes in one request; unregisterPush deletes the endpoint", async () => {
    const { f, calls } = mockFetch((u) => u.endsWith("/v1/endpoints")
      ? Response.json({ id: "ep_1", kind: "apns", subscriptions: [{ id: "sub_a", topic: "@a/door", created: false }, { id: "sub_b", topic: "@a/bell", created: true }] })
      : Response.json({ deleted: true }));
    const c = new SubEtha({ baseUrl: "https://x.test", token: "se_t", fetch: f });
    const r = await c.registerPush("apns", "ab".repeat(32), ["@a/door", "@a/bell", "@a/bell"], { credentialId: "pc_1" });
    expect(r).toMatchObject({ endpointId: "ep_1", addedTopics: ["@a/bell"] });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ kind: "apns", address: "ab".repeat(32), topics: ["@a/door", "@a/bell"], credential_id: "pc_1" });
    await c.unregisterPush("ep_1");
    expect(`${calls[1]!.init.method} ${calls[1]!.url}`).toBe("DELETE https://x.test/v1/endpoints/ep_1");
  });

  it("publishes JSON with auth, idempotency, and route options", async () => {
    const { f, calls } = mockFetch((_u, init) => new Response(init.body as string, { status: 200 }));
    const c = new SubEtha({ baseUrl: "https://x.test/", token: "se_t", fetch: f });
    const m = await c.publish("@a/b", "hi", { title: "T", priority: 3, tags: ["x"], route: { mode: "fast", maxCostUsd: 0.02, deny: ["sms"] }, idempotencyKey: "k" });
    expect(calls[0]!.url).toBe("https://x.test/");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer se_t");
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("k");
    expect(m).toEqual({ topic: "@a/b", message: "hi", title: "T", tags: ["x"], route: { mode: "fast", max_cost_usd_micros: 20000, deny: ["sms"] } });
  });

  it("uploads and dry-runs attachments with publishFile and estimateFile", async () => {
    const { f, calls } = mockFetch(() => new Response(JSON.stringify({ id: "01A", topic: "@a/b", message: "snap", attachment: { name: "snap.jpg", url: "https://x.test/file/1/snap.jpg", size: 3, type: "image/jpeg" } })));
    const c = new SubEtha({ baseUrl: "https://x.test", token: "se_t", fetch: f });
    const bytes = new Uint8Array([1, 2, 3]);
    const m = await c.publishFile("@a/b", { name: "snap.jpg", bytes, type: "image/jpeg" }, { title: "Door", message: "snap", priority: 4, click: "https://example.com", route: { deny: ["voice"] } });
    expect(calls[0]!.url).toBe("https://x.test/%40a/b");
    expect(calls[0]!.init.method).toBe("PUT");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h["x-filename"]).toBe("snap.jpg");
    expect(h["content-type"]).toBe("image/jpeg");
    expect(h["x-title"]).toBe("Door");
    expect(h["x-message"]).toBe("snap");
    expect(h["x-priority"]).toBe("4");
    expect(h["x-click"]).toBe("https://example.com");
    expect(h["x-deny"]).toBe("voice");
    expect(m.attachment?.name).toBe("snap.jpg");

    await c.estimateFile("@a/b", { name: "snap.jpg", bytes, type: "image/jpeg" });
    expect((calls[1]!.init.headers as Record<string, string>)["x-dry-run"]).toBe("1");
  });

  it("signs and encrypts when configured, and decrypts on poll", async () => {
    const deviceKey = await deviceKeyFromSeed(hexDecode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"));
    const key = crypto.getRandomValues(new Uint8Array(32));
    let stored = "";
    const { f } = mockFetch((u, init) => {
      if (u.endsWith("/")) { stored = init.body as string; return new Response(stored); }
      return new Response(stored + "\n");
    });
    const c = new SubEtha({ baseUrl: "https://x.test", fetch: f, deviceKey, topicKeys: { "@a/b": { kid: "k1", key } } });
    const sent = await c.publish("@a/b", "secret", { title: "shh" });
    expect(sent.message).not.toBe("secret");
    expect(sent.title).toBeUndefined();
    expect(sent.sender).toBe(deviceKey.deviceId);
    expect(await verifyEnvelope(sent)).toBe(true);
    const [got] = await c.poll("@a/b");
    expect(got).toMatchObject({ message: "secret", title: "shh" });
  });

  it("setTopicKey adds and forgets a topic's E2EE key on a live client", async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    let stored = "";
    const { f } = mockFetch((u, init) => {
      if (u.endsWith("/")) { stored = init.body as string; return new Response(stored); }
      return new Response(stored + "\n");
    });
    const c = new SubEtha({ baseUrl: "https://x.test", fetch: f, token: "se_t" });
    expect(() => c.setTopicKey("@a/b", { kid: "k1", key: new Uint8Array(16) })).toThrow(/32 bytes/);
    c.setTopicKey("@a/b", { kid: "k1", key });
    const sent = await c.publish("@a/b", "secret");
    expect(sent.enc).toMatchObject({ kid: "k1" });
    expect((await c.poll("@a/b"))[0]).toMatchObject({ message: "secret" });
    c.setTopicKey("@a/b", null);
    expect((await c.poll("@a/b"))[0]!.message).not.toBe("secret");
    await expect(c.publish("@a/b", "x", { encrypt: true })).rejects.toThrow(/no E2EE key/);
  });

  it("signs envelopes and requests through a custom DeviceSigner, and verifies with verifyEnvelope", async () => {
    const deviceKey = await deviceKeyFromSeed(hexDecode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"));
    const inner = webCryptoSigner(deviceKey);
    const seen: string[] = [];
    const signer: DeviceSigner = {
      deviceId: deviceKey.deviceId,
      signEnvelope: (env) => (seen.push("env:" + env.topic), inner.signEnvelope(env)),
      signRequest: (method, url, body, headers, now) => {
        seen.push(`req:${method} ${url} ${[...headers].map(([k]) => k).sort().join(",")}`);
        return inner.signRequest(method, url, body, headers, now);
      },
    };
    const { f, calls } = mockFetch((u, init) => new Response(u.endsWith("/") ? (init.body as string) : "{}"));
    const c = new SubEtha({ baseUrl: "https://x.test", fetch: f, signer, signRequests: true, token: "se_t" });
    const sent = await c.publish("@a/b", "hi");
    expect(sent.sender).toBe(deviceKey.deviceId);
    expect(await verifyEnvelope(sent)).toBe(true);
    // Authorization is dropped from signed requests; content-type is signed.
    expect(seen).toEqual(["env:@a/b", "req:POST https://x.test/ content-type"]);
    const h = calls[0]!.init.headers as Headers;
    expect(h.get("x-device-id")).toBe(deviceKey.deviceId);
    expect(h.get("x-device-signed-headers")).toBe("x-device-id,x-device-time,x-device-nonce,content-type");
    expect(h.get("authorization")).toBeNull();

    // subscribe's verify uses the client's verifyEnvelope.
    const checked: string[] = [];
    const lines = [{ ...sent, id: "01A", sig: "ed25519:bogus" }, { ...sent, id: "01B" }].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const { f: f2 } = mockFetch((u) => new Response(u.endsWith("/v1/ack") ? "{}" : lines));
    const c2 = new SubEtha({ baseUrl: "https://x.test", fetch: f2, verifyEnvelope: (e) => (checked.push(e.id!), e.id === "01B") });
    const got: string[] = [];
    await new Promise<void>((resolve) => {
      const sub = c2.subscribe("@a/b", (m) => { got.push(m.id!); sub.close(); resolve(); }, { transport: "poll", verify: true, autoAck: false });
    });
    expect(checked).toEqual(["01A", "01B"]);
    expect(got).toEqual(["01B"]);
  });

  it("raises SubEthaError with the machine-readable code", async () => {
    const { f } = mockFetch(() => new Response(JSON.stringify({ error: "insufficient_balance", http: 402, message: "no money", shortfall_usd_micros: 5 }), { status: 402 }));
    const c = new SubEtha({ fetch: f });
    const e = await c.publish("@a/b", "x").catch((err) => err);
    expect(e).toBeInstanceOf(SubEthaError);
    expect(e.code).toBe("insufficient_balance");
    expect(e.body.shortfall_usd_micros).toBe(5);
  });

  it("subscribes over a JSON stream, dedupes, resumes from the last id, and acks", async () => {
    let n = 0;
    const urls: string[] = [];
    const acks: string[] = [];
    const { f } = mockFetch((u, init) => {
      if (u.endsWith("/v1/ack")) { acks.push(JSON.parse(init.body as string).id); return new Response("{}"); }
      urls.push(u);
      n++;
      const lines = n === 1
        ? ['{"event":"open","topic":"@a/b"}', '{"id":"01JD0000000000000000000001","topic":"@a/b","message":"one","event":"message"}', '{"id":"01JD0000000000000000000001","topic":"@a/b","message":"one","event":"message"}']
        : ['{"event":"open","topic":"@a/b"}', '{"id":"01JD0000000000000000000002","topic":"@a/b","message":"two","event":"message"}'];
      return new Response(lines.join("\n") + "\n");
    });
    const c = new SubEtha({ baseUrl: "https://x.test", fetch: f, WebSocket: undefined });
    const got: string[] = [];
    await new Promise<void>((resolve) => {
      const sub = c.subscribe("@a/b", (m) => {
        got.push(m.message!);
        if (got.length === 2) { sub.close(); resolve(); }
      }, { transport: "stream" });
    });
    expect(got).toEqual(["one", "two"]);
    expect(urls[1]).toContain("since=01JD0000000000000000000001");
    await new Promise((r) => setTimeout(r, 10));
    expect(acks).toContain("01JD0000000000000000000001");
  });

  it("supports dynamic async token providers, updateAccount micros conversion, topic encoding, and custom KeyWrapper", async () => {
    let n = 0;
    const { f, calls } = mockFetch((u, init) => {
      if (u.endsWith("/v1/keys")) return new Response(JSON.stringify({ stored: JSON.parse(init.body as string).keys.length }));
      return new Response(JSON.stringify({ ok: true }));
    });
    const c = new SubEtha({ baseUrl: "https://x.test", token: async () => `jwt_${++n}`, fetch: f });
    await c.balance();
    await c.updateAccount({ daily_cap_usd: 2.5, monthly_cap_micros: 10_000_000, paused: false });
    await c.topic("@a/b");
    const wrappedRes = await c.shareTopicKey("@a/b", "k1", new Uint8Array(32).fill(7), ["dev_a"], {
      wrapper: { wrap: (_k, m) => ({ alg: "x25519-xchacha20poly1305", topic: m.topic, kid: m.kid, to: m.to, epk: "A".repeat(43), nonce: "B".repeat(32), ct: "C".repeat(64) }) },
    });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer jwt_1");
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe("Bearer jwt_2");
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ daily_cap_micros: 2_500_000, monthly_cap_micros: 10_000_000, paused: false });
    expect(calls[2]!.url).toBe("https://x.test/v1/topics/%40a/b");
    expect(wrappedRes).toEqual({ stored: 1 });
  });
});
