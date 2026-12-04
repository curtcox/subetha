// Chat profile Phase 0 on the relay (spec §2.1, spec/chat.md): new envelope fields pass through,
// a publisher-supplied `from` is dropped, and mention keywords are reserved handles.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { deviceKeyFromSeed, hexDecode, signEnvelope, ulid, verifyEnvelope, type Envelope } from "@subetha/sdk/protocol";
import { auth, BASE, bootstrap } from "./helpers.ts";

const poll = async (token: string, topic: string) =>
  (await (await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) })).text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope);

describe("chat envelope fields on the relay", () => {
  it("keeps chat, attachments and the Markdown content type, and drops a publisher's from", async () => {
    const a = await bootstrap("chatenv1");
    const env = {
      topic: "@chatenv1/c_general", message: "hi @bob", content_type: "text/x-subetha-markdown",
      chat: { v: 1, kind: "post", mentions: ["bob"] },
      attachments: [{ name: "a.png", url: "https://x/a.png", size: 1, type: "image/png" }],
      from: { account: "acct_01JD5A2Z3K8Q9V6X7W4T1R0S2S", handle: "mallory", kind: "human" },
    };
    const r = await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(a.token), body: JSON.stringify(env) });
    expect(r.status).toBe(200);
    const [m] = await poll(a.token, "@chatenv1/c_general");
    expect(m!.from).toBeUndefined();
    expect(m!.chat).toEqual(env.chat);
    expect(m!.attachments).toEqual(env.attachments);
    expect(m!.content_type).toBe("text/x-subetha-markdown");
  });

  it("drops from on a signed message without breaking its signature", async () => {
    const a = await bootstrap("chatenv2");
    const key = await deviceKeyFromSeed(hexDecode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"));
    const signed = await signEnvelope({ id: ulid(), time: Math.floor(Date.now() / 1000), topic: "@chatenv2/c_ops", message: "signed" }, key);
    const r = await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ ...signed, from: { kind: "anonymous" } }) });
    expect(r.status).toBe(200);
    const [m] = await poll(a.token, "@chatenv2/c_ops");
    expect(m!.from).toBeUndefined();
    expect(await verifyEnvelope(m!)).toBe(true);
  });

  it("rejects malformed chat fields", async () => {
    const a = await bootstrap("chatenv3");
    for (const bad of [{ chat: { v: 0, kind: "post" } }, { attachments: [] }, { content_type: "text/html" }]) {
      const r = await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@chatenv3/c_x", message: "x", ...bad }) });
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("accepts the Markdown content type in X-Content-Type", async () => {
    const a = await bootstrap("chatenv4");
    const r = await SELF.fetch(`${BASE}/@chatenv4/c_x`, { method: "POST", headers: auth(a.token, { "X-Content-Type": "text/x-subetha-markdown" }), body: "**hi**" });
    expect(r.status).toBe(200);
    const [m] = await poll(a.token, "@chatenv4/c_x");
    expect(m!.content_type).toBe("text/x-subetha-markdown");
  });

  it("reserves the mention keywords as handles", async () => {
    const a = await bootstrap("chatenv5");
    for (const handle of ["here", "channel", "everyone"]) {
      const r = await SELF.fetch(`${BASE}/v1/account`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ handle }) });
      expect(r.status, handle).toBe(409);
    }
  });
});
