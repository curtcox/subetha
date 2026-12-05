// A channel's owner (its creator) or an admin changes its privacy and end-to-end encryption after
// creation (docs/chat-privacy.md, spec/chat.md §5): who can then see and read it, what happens to
// earlier messages and keys, and what stops working. The relay still takes only ciphertext while a
// room is encrypted, and only cleartext while it isn't, so a client that missed the change fails
// closed instead of sending the wrong kind.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ChatClient, ChatEncryption } from "@subetha/sdk/chat";
import { SubEtha } from "@subetha/sdk";
import { generateDeviceKey } from "@subetha/sdk/protocol";
import { auth, BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;
const E = env as unknown as { BASE_URL: string };

async function call(token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const headers = token ? auth(token, { "content-type": "application/json" }) : { "content-type": "application/json" };
  const r = await SELF.fetch(path.startsWith("http") ? path : `${BASE}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}
const chatFor = (token: string) => new ChatClient(new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, token }));

/** Owner (admin), Bob (a member who creates #proj) and Carol (a member who never joins it). */
async function scene(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  const carol = await bootstrap(`${ws}-carol`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  expect((await call(carol.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "carol" })).status).toBe(201);
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/channels`, { name: "proj" })).status).toBe(201);
  expect((await call(owner.token, "POST", `/v1/chat/${ws}/channels/proj/members`, {})).status).toBeLessThan(300);
  return { owner, bob, carol };
}

const systemTexts = async (token: string, ws: string, ch: string) =>
  ((await call(token, "GET", `/v1/chat/${ws}/channels/${ch}/messages?limit=100`)).body.messages as Json[]).filter((m) => m.kind === "system").map((m) => String(m.message));

describe("changing a channel's privacy and encryption", () => {
  it("only the channel's creator or an admin; #general stays public and plain; encrypted stays private", async () => {
    const { owner, bob, carol } = await scene("prv1");
    expect((await call(carol.token, "PATCH", "/v1/chat/prv1/channels/proj", { private: true })).status).toBe(403);
    expect((await call(owner.token, "PATCH", "/v1/chat/prv1/channels/general", { private: true })).status).toBe(403);
    expect((await call(owner.token, "PATCH", "/v1/chat/prv1/channels/general", { encrypted: true })).status).toBe(403);
    expect((await call(bob.token, "PATCH", "/v1/chat/prv1/channels/proj", { encrypted: true, private: false })).body.code).toBe("encrypted_is_private");
    expect((await call(bob.token, "PATCH", "/v1/chat/prv1/channels/proj", { encrypted: "yes" })).status).toBe(400);
    // Unchanged values change nothing and announce nothing.
    const same = await call(bob.token, "PATCH", "/v1/chat/prv1/channels/proj", { private: false, encrypted: false });
    expect(same.status, same.text).toBe(200);
    expect(same.body.changed).toBeUndefined();
    expect(await systemTexts(bob.token, "prv1", "proj")).toEqual([]);

    // The creator (a plain member) and an admin may.
    const made = await call(bob.token, "PATCH", "/v1/chat/prv1/channels/proj", { encrypted: true });
    expect(made.status, made.text).toBe(200);
    expect(made.body).toMatchObject({ private: true, encrypted: true, encryption_changed_by: "bob", changed: { private: true, encrypted: true } });
    expect((await call(bob.token, "PATCH", "/v1/chat/prv1/channels/proj", { private: false })).body.code).toBe("encrypted_is_private");
    const back = await call(owner.token, "PATCH", "/v1/chat/prv1/channels/proj", { encrypted: false, private: false });
    expect(back.status, back.text).toBe(200);
    expect(back.body).toMatchObject({ private: false, encrypted: false, encryption_changed_by: "prv1", changed: { private: false, encrypted: false } });
  });

  it("public ↔ private changes who can see and read the channel, and is announced", async () => {
    const { bob, carol } = await scene("prv2");
    expect((await call(bob.token, "POST", "/v1/chat/prv2/channels/proj/messages", { message: "posted while public" })).status).toBe(200);
    expect((await call(carol.token, "GET", "/v1/chat/prv2/channels/proj/messages")).status).toBe(200);

    const priv = await call(bob.token, "PATCH", "/v1/chat/prv2/channels/proj", { private: true });
    expect(priv.body).toMatchObject({ private: true, encrypted: false, changed: { private: true } });
    // Carol never joined: the channel is gone for her (history, the list, posting).
    expect([403, 404]).toContain((await call(carol.token, "GET", "/v1/chat/prv2/channels/proj/messages")).status);
    expect(((await call(carol.token, "GET", "/v1/chat/prv2/channels")).body.channels as Json[]).map((c) => c.name)).not.toContain("proj");
    expect((await call(carol.token, "POST", "/v1/chat/prv2/channels/proj/members", {})).status).toBe(404);
    const notices = await systemTexts(bob.token, "prv2", "proj");
    expect(notices.at(-1)).toMatch(/@bob made this channel private: only its members can see it/);
    expect(notices.at(-1)).toContain("/docs/chat-privacy");

    const pub = await call(bob.token, "PATCH", "/v1/chat/prv2/channels/proj", { private: false });
    expect(pub.body).toMatchObject({ private: false, changed: { private: false } });
    // Now everyone in the workspace reads its whole history, including what was posted while private.
    const read = await call(carol.token, "GET", "/v1/chat/prv2/channels/proj/messages");
    expect(read.status).toBe(200);
    expect((read.body.messages as Json[]).some((m) => m.message === "posted while public")).toBe(true);
    expect((await systemTexts(carol.token, "prv2", "proj")).at(-1)).toMatch(/made this channel public: everyone in the workspace can find it, join it and read its history/);
  });

  it("turning encryption on: private, ciphertext only from now on, feeds and webhooks off, earlier messages as they were", async () => {
    const { owner, bob, carol } = await scene("prv3");
    const ws = "prv3", room = { channel: "proj" } as const;
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/channels/proj/messages`, { message: "before encryption" })).status).toBe(200);
    const feed = await call(bob.token, "POST", `/v1/chat/${ws}/feeds`, { channel: "proj" });
    expect(feed.status, feed.text).toBe(201);
    const hook = await call(owner.token, "POST", `/v1/chat/${ws}/webhooks`, { direction: "incoming", channel: "proj", name: "CI" });
    expect(hook.status, hook.text).toBe(201);

    const on = await call(bob.token, "PATCH", `/v1/chat/${ws}/channels/proj`, { encrypted: true });
    expect(on.body).toMatchObject({ private: true, encrypted: true, changed: { private: true, encrypted: true, feeds_revoked: 1, webhooks_disabled: 1 } });
    expect(typeof on.body.encryption_changed_at).toBe("number");
    const notice = (await systemTexts(bob.token, ws, "proj")).at(-1)!;
    expect(notice).toMatch(/@bob turned on end-to-end encryption\. The channel is now private/);
    expect(notice).toMatch(/Earlier messages stay as they were: stored in the clear/);
    expect(notice).toMatch(/Turned off: 1 feed and 1 webhook/);

    // Carol (not a member) is out; the feed and the webhook stop; cleartext is refused.
    expect([403, 404]).toContain((await call(carol.token, "GET", `/v1/chat/${ws}/channels/proj/messages`)).status);
    expect((await call(null, "GET", feed.body.urls.json.replace(E.BASE_URL, BASE))).status).toBe(404);
    const viaHook = await call(null, "POST", hook.body.url.replace(E.BASE_URL, BASE), { text: "from CI" });
    expect(viaHook.status).toBeGreaterThanOrEqual(400);
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/channels/proj/messages`, { message: "in the clear" })).body.error).toBe("encryption_required");

    // Members' devices make a key and round-trip ciphertext; the earlier message is still there, in the clear.
    const bobKey = await generateDeviceKey(), ownerKey = await generateDeviceKey();
    const b = new ChatEncryption(chatFor(bob.token), ws, bobKey), o = new ChatEncryption(chatFor(owner.token), ws, ownerKey);
    await b.register("laptop"); await o.register("phone");
    expect((await chatFor(bob.token).roomKeys(ws, room)).rotate_after).not.toBeNull();
    expect(await b.ready(room)).not.toBeNull();
    expect(await o.ready(room)).not.toBeNull();
    const sent = await b.post(room, "SECRET-AFTER-ON");
    const hist = (await chatFor(owner.token).history(ws, room, { limit: 50 })).messages;
    expect(hist.find((m) => m.id === sent.id)?.message).not.toContain("SECRET-AFTER-ON");
    expect(hist.some((m) => m.message === "before encryption" && m.enc === undefined)).toBe(true);
    const opened = await o.decrypt(room, hist);
    expect(opened.find((m) => m.id === sent.id)?.message).toBe("SECRET-AFTER-ON");
  });

  it("turning encryption off: cleartext from now on, ciphertext refused, the encrypted history stays readable to members", async () => {
    const { owner, bob } = await scene("prv4");
    const ws = "prv4", room = { channel: "proj" } as const;
    await call(bob.token, "PATCH", `/v1/chat/${ws}/channels/proj`, { encrypted: true });
    const bobKey = await generateDeviceKey(), ownerKey = await generateDeviceKey();
    const b = new ChatEncryption(chatFor(bob.token), ws, bobKey), o = new ChatEncryption(chatFor(owner.token), ws, ownerKey);
    await b.register("laptop"); await o.register("phone");
    await b.ready(room); await o.ready(room);
    const secret = await b.post(room, "SECRET-WHILE-ENCRYPTED");
    const firstKid = (await chatFor(bob.token).roomKeys(ws, room)).keys[0]!.kid;

    const off = await call(owner.token, "PATCH", `/v1/chat/${ws}/channels/proj`, { encrypted: false });
    expect(off.body).toMatchObject({ private: true, encrypted: false, encryption_changed_by: "prv4", changed: { encrypted: false } });
    expect((await systemTexts(bob.token, ws, "proj")).at(-1)).toMatch(/@prv4 turned off end-to-end encryption\. From now on messages are sent in the clear: the relay can read and store them\. Messages sent while it was encrypted stay encrypted/);

    // A client that missed the change can't post ciphertext (it fails instead of sending something unexpected) …
    await expect(b.post(room, "stale client")).rejects.toThrow(/isn't end-to-end encrypted/);
    // … cleartext is accepted, and the keys still open the encrypted history.
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/channels/proj/messages`, { message: "now in the clear" })).status).toBe(200);
    const keys = await chatFor(owner.token).roomKeys(ws, room);
    expect(keys).toMatchObject({ encrypted: false, rotate_after: null });
    const fresh = new ChatEncryption(chatFor(owner.token), ws, ownerKey);
    const hist = (await chatFor(owner.token).history(ws, room, { limit: 50 })).messages;
    expect((await fresh.decrypt(room, hist)).find((m) => m.id === secret.id)?.message).toBe("SECRET-WHILE-ENCRYPTED");

    // Back on: a new key for the members there now, not the old one.
    await call(owner.token, "PATCH", `/v1/chat/${ws}/channels/proj`, { encrypted: true });
    const again = new ChatEncryption(chatFor(bob.token), ws, bobKey);
    expect((await again.ready(room))?.kid).not.toBe(firstKid);
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/channels/proj/messages`, { message: "clear again?" })).body.error).toBe("encryption_required");
  });

  it("a member removed while the room was plain loses their copies of the old keys", async () => {
    const { owner, bob, carol } = await scene("prv5");
    const ws = "prv5", room = { channel: "proj" } as const;
    expect((await call(carol.token, "POST", `/v1/chat/${ws}/channels/proj/members`, {})).status).toBeLessThan(300);
    await call(bob.token, "PATCH", `/v1/chat/${ws}/channels/proj`, { encrypted: true });
    const devs = { bob: await generateDeviceKey(), carol: await generateDeviceKey() };
    const b = new ChatEncryption(chatFor(bob.token), ws, devs.bob), c = new ChatEncryption(chatFor(carol.token), ws, devs.carol);
    await b.register("b"); await c.register("c");
    await b.ready(room);
    expect(await c.ready(room)).not.toBeNull();
    await call(bob.token, "PATCH", `/v1/chat/${ws}/channels/proj`, { encrypted: false });
    expect((await call(owner.token, "DELETE", `/v1/chat/${ws}/channels/proj/members/carol`)).status).toBeLessThan(300);
    expect((await chatFor(bob.token).roomKeys(ws, room)).members.map((m) => m.handle)).not.toContain("carol");
    // Back in later: no copy waits for her from before.
    expect((await call(owner.token, "POST", `/v1/chat/${ws}/channels/proj/members`, { handle: "carol" })).status).toBeLessThan(300);
    expect((await chatFor(carol.token).roomKeys(ws, room)).keys).toEqual([]);
  });
});
