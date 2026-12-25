// End-to-end encrypted channels and DMs (spec/chat.md §5, CHAT_PLAN.md C3, Phase 9): chosen at
// creation (a channel's owner can change it later: chat-privacy.test.ts); the relay takes content only as ciphertext, keeps the room keys members seal to each
// other's devices without being able to open them, and turns off what would read content.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ChatClient, ChatEncryption, chatDeviceProof, verifyKeyLog, type EncryptedAttachmentMeta } from "@subetha/sdk/chat";
import { SubEtha } from "@subetha/sdk";
import { generateDeviceKey, ulid } from "@subetha/sdk/protocol";
import { auth, BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}
const chatFor = (token: string) => new ChatClient(new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, token }));

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  return { owner, bob };
}

describe("encrypted rooms", () => {
  it("are chosen at creation, private, and take only ciphertext", async () => {
    const { owner } = await workspace("e2e1");
    expect((await call(owner.token, "POST", "/v1/chat/e2e1/channels", { name: "open", encrypted: true, private: false })).body.error).toBe("bad_request");
    const ch = await call(owner.token, "POST", "/v1/chat/e2e1/channels", { name: "secret", encrypted: true });
    expect(ch.status, ch.text).toBe(201);
    expect(ch.body).toMatchObject({ encrypted: true, private: true });
    expect((await call(owner.token, "GET", "/v1/chat/e2e1/channels/general")).body.encrypted).toBe(false);
    // It stays private while it is encrypted (turning encryption on and off: chat-privacy.test.ts).
    expect((await call(owner.token, "PATCH", "/v1/chat/e2e1/channels/secret", { private: false })).body.code).toBe("encrypted_is_private");

    const plain = await call(owner.token, "POST", "/v1/chat/e2e1/channels/secret/messages", { message: "in the clear" });
    expect(plain.status).toBe(400);
    expect(plain.body.error).toBe("encryption_required");
    // A plain room refuses ciphertext.
    const fake = { id: ulid(), time: Math.floor(Date.now() / 1000), topic: "@e2e1/c_general", message: "Y2lwaGVy", enc: { alg: "xchacha20poly1305", kid: "k1", nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, chat: { v: 1, kind: "post" } };
    const r = await call(owner.token, "POST", "/v1/chat/e2e1/channels/general/messages", { envelope: fake });
    expect(r.body.error, r.text).toBe("invalid_message");
    expect((await call(owner.token, "POST", "/v1/chat/e2e1/channels/general/messages", { envelope: { ...fake, topic: "@e2e1/c_secret" } })).body.error).toBe("bad_request");

    // What would read content is off.
    expect((await call(owner.token, "POST", "/v1/chat/e2e1/feeds", { channel: "secret" })).body.error).toBe("encryption_required");
    expect((await call(owner.token, "POST", "/v1/chat/e2e1/webhooks", { channel: "secret", direction: "incoming", name: "ci" })).body.error).toBe("encryption_required");
    expect((await call(owner.token, "PUT", "/v1/chat/e2e1/commands/deploy", { channel: "secret", description: "d", handler: { type: "topic" } })).body.error).toBe("encryption_required");
    expect((await call(owner.token, "POST", "/v1/chat/e2e1/channels/secret/commands", { text: "/help" })).body.error).toBe("encryption_required");
    expect((await call(owner.token, "GET", "/v1/chat/e2e1/channels/general/keys")).status).toBe(400);
  });

  it("devices register with proof; members seal the room key to each other; messages round-trip", async () => {
    const { owner, bob } = await workspace("e2e2");
    const alice = chatFor(owner.token), bobChat = chatFor(bob.token);
    await alice.createChannel("e2e2", { name: "secret", encrypted: true });
    const room = { channel: "secret" } as const;

    const aKey = await generateDeviceKey(), bKey = await generateDeviceKey();
    // A proof for another account, or by another key, doesn't register.
    const wrong = await call(owner.token, "PUT", `/v1/chat/e2e2/me/devices/${aKey.deviceId}`, { proof: await chatDeviceProof("e2e2", bob.account_id, aKey) });
    expect(wrong.body.error).toBe("bad_signature");
    expect((await call(owner.token, "PUT", `/v1/chat/e2e2/me/devices/${aKey.deviceId}`, { proof: await chatDeviceProof("e2e2", owner.account_id, bKey) })).body.error).toBe("bad_signature");

    const a = new ChatEncryption(alice, "e2e2", aKey);
    const b = new ChatEncryption(bobChat, "e2e2", bKey);
    expect(await a.register("laptop")).toMatchObject({ device: aKey.deviceId, name: "laptop" });
    expect((await alice.devices("e2e2")).devices).toHaveLength(1);
    const first = await a.ready(room);
    expect(first?.key).toHaveLength(32);

    await alice.addToChannel("e2e2", "secret", "bob");
    await b.register("phone");
    // Bob's device has no copy yet; Alice's client seals one to it when it next gets ready.
    expect(await b.ready(room)).toBeNull();
    await a.ready(room);
    const bobs = await b.ready(room);
    expect(bobs?.kid).toBe(first!.kid);
    // The relay holds sealed copies only.
    const dir = await bobChat.roomKeys("e2e2", room);
    expect(dir.keys).toHaveLength(1);
    expect(dir.keys[0]).toMatchObject({ alg: "x25519-xchacha20poly1305", to: bKey.deviceId, kid: first!.kid, by: "e2e2" });
    expect(JSON.stringify(dir)).not.toContain(Buffer.from(first!.key).toString("base64url"));
    expect(dir.members.map((m) => [m.handle, m.devices.map((d) => d.kids)])).toEqual([["bob", [[first!.kid]]], ["e2e2", [[first!.kid]]]]);

    // Bob posts; the relay stores ciphertext; Alice reads it.
    const posted = await b.post(room, "launch is **Friday**, @e2e2");
    const hist = await alice.history("e2e2", room);
    const stored = hist.messages.find((m) => m.id === posted.id!)!;
    expect(stored.message).not.toContain("Friday");
    expect(stored.enc).toMatchObject({ kid: first!.kid });
    expect(stored.mentions).toEqual(["e2e2"]);
    expect(stored.from).toMatchObject({ handle: "bob" });
    const [open] = await a.decrypt(room, [stored]);
    expect(open).toMatchObject({ id: posted.id!, message: "launch is **Friday**, @e2e2", content_type: "text/x-subetha-markdown" });

    // Replies and edits too; reactions and pins stay in the clear.
    const reply = await a.post(room, "noted", { thread: posted.id });
    await b.edit(room, posted.id!, "launch is **Monday**");
    expect((await call(owner.token, "PUT", `/v1/chat/e2e2/channels/secret/messages/${posted.id!}/reactions/%F0%9F%91%8D`)).status).toBe(200);
    const after = await a.decrypt(room, (await alice.history("e2e2", room)).messages);
    const root = after.find((m) => m.id === posted.id!)!;
    expect(root).toMatchObject({ message: "launch is **Monday**", reply_count: 1, reactions: [{ emoji: "👍", count: 1 }] });
    expect(root.edited_at).toBeDefined();
    const thread = await b.decrypt(room, (await bobChat.history("e2e2", room, { thread: posted.id })).messages);
    expect(thread.map((m) => m.message)).toContain("noted");
    expect(thread.find((m) => m.id === reply.id)?.message).toBe("noted");
    // Plain edits are refused here; encrypted reactions anywhere.
    expect((await call(bob.token, "PATCH", `/v1/chat/e2e2/channels/secret/messages/${posted.id!}`, { message: "clear" })).body.error).toBe("encryption_required");

    // Search never sees it.
    expect((await call(owner.token, "GET", "/v1/chat/e2e2/search?q=Monday")).body.results).toEqual([]);

    // Sealing to a device of someone outside the room is refused.
    const outsider = await generateDeviceKey();
    const sealed = { ...dir.keys[0]!, to: outsider.deviceId };
    delete (sealed as Json).by; delete (sealed as Json).created_at;
    expect((await call(bob.token, "PUT", "/v1/chat/e2e2/channels/secret/keys", { keys: [sealed] })).body.error).toBe("forbidden");

    // Bob leaves: his copies go, the next key leaves him out, and old messages stay readable to Alice.
    await alice.removeFromChannel("e2e2", "secret", "bob");
    expect((await call(bob.token, "GET", "/v1/chat/e2e2/channels/secret/keys")).status).toBe(404);
    const rotated = await a.ready(room);
    expect(rotated!.kid).not.toBe(first!.kid);
    const dir2 = await alice.roomKeys("e2e2", room);
    expect(dir2.rotate_after).toBeGreaterThan(0);
    expect(dir2.members.map((m) => m.handle)).toEqual(["e2e2"]);
    await a.post(room, "after bob");
    const all = await a.decrypt(room, (await alice.history("e2e2", room)).messages);
    expect(all.filter((m) => !m.undecryptable).map((m) => m.message)).toEqual(expect.arrayContaining(["launch is **Monday**", "after bob"]));
    expect(all.find((m) => m.message === "after bob")?.enc).toBeUndefined();
  });

  it("one person's second device gets the history from the first, and loses what comes after it is removed", async () => {
    const { owner } = await workspace("e2e5");
    const alice = chatFor(owner.token), room = { channel: "diary" } as const;
    await alice.createChannel("e2e5", { name: "diary", encrypted: true });
    const laptop = new ChatEncryption(alice, "e2e5", await generateDeviceKey()), phone = new ChatEncryption(alice, "e2e5", await generateDeviceKey());
    const read = async (e: ChatEncryption) => (await e.decrypt(room, (await alice.history("e2e5", room)).messages)).map((m) => (m.undecryptable ? null : m.message));
    await laptop.register("Chrome on Mac");
    await laptop.ready(room);
    await laptop.post(room, "before the phone");

    // The same account, and still no key: the phone waits for a device that has it.
    await phone.register("Safari on iPhone");
    expect(await phone.ready(room)).toBeNull();
    expect(await read(phone)).toEqual([null]);
    await laptop.ready(room);
    const shared = await phone.ready(room);
    expect(shared).not.toBeNull();
    await phone.post(room, "from the phone");
    expect(await read(phone)).toEqual(["before the phone", "from the phone"]);
    expect(await read(laptop)).toEqual(["before the phone", "from the phone"]);

    // Lost: even while it is still signed in, it can't be the one that makes or shares the next key.
    await alice.removeDevice("e2e5", phone.device.deviceId);
    expect(await phone.ready(room)).toBeNull();
    const next = await laptop.ready(room);
    expect(next!.kid).not.toBe(shared!.kid);
    await laptop.post(room, "after the phone");
    expect(await phone.ready(room)).toBeNull();
    expect(await read(phone)).toEqual(["before the phone", "from the phone", null]);
    expect(await read(laptop)).toEqual(["before the phone", "from the phone", "after the phone"]);
  });

  it("an encrypted DM is a separate room with the same people", async () => {
    const { owner, bob } = await workspace("e2e3");
    const alice = chatFor(owner.token), bobChat = chatFor(bob.token);
    const plain = await alice.openDm("e2e3", ["bob"]);
    const secret = await alice.openDm("e2e3", ["bob"], { encrypted: true });
    expect(plain.encrypted).toBe(false);
    expect(secret).toMatchObject({ encrypted: true, members: ["bob", "e2e3"] });
    expect(secret.id).not.toBe(plain.id);
    expect((await bobChat.dms("e2e3")).dms.map((d) => d.encrypted).sort()).toEqual([false, true]);

    const a = new ChatEncryption(alice, "e2e3", await generateDeviceKey());
    const b = new ChatEncryption(bobChat, "e2e3", await generateDeviceKey());
    await a.register();
    await b.register();
    // Both devices are known before the first key: it's sealed to both at once.
    const k = await a.ready({ dm: secret.id });
    expect((await b.ready({ dm: secret.id }))?.kid).toBe(k!.kid);
    await b.post({ dm: secret.id }, "psst");
    const [m] = await a.decrypt({ dm: secret.id }, (await alice.history("e2e3", { dm: secret.id })).messages);
    expect(m!.message).toBe("psst");
    expect((await call(owner.token, "POST", `/v1/chat/e2e3/dms/${secret.id}/messages`, { message: "clear" })).body.error).toBe("encryption_required");
    expect((await call(owner.token, "POST", `/v1/chat/e2e3/dms/${plain.id}/messages`, { message: "clear" })).status).toBe(200);
  });

  it("supports encrypted uploads and an append-only hash-chained key transparency log (^chat-e2ee)", async () => {
    const { owner, bob } = await workspace("e2e4");
    const alice = chatFor(owner.token), bobChat = chatFor(bob.token);
    await alice.createChannel("e2e4", { name: "vault", encrypted: true });
    await alice.addToChannel("e2e4", "vault", "bob");
    const room = { channel: "vault" } as const;

    const aKey = await generateDeviceKey(), bKey = await generateDeviceKey();
    const a = new ChatEncryption(alice, "e2e4", aKey);
    const b = new ChatEncryption(bobChat, "e2e4", bKey);
    await a.register("alice-laptop");
    await b.register("bob-phone");
    await a.ready(room);
    await b.ready(room);

    // Encrypted upload: relay receives opaque ciphertext named encrypted.bin, never plaintext or real filename.
    const secretBytes = new TextEncoder().encode("classified-launch-codes-42");
    const encAtt = await a.uploadEncrypted({ name: "launch-codes.txt", bytes: secretBytes, type: "text/plain" });
    expect(encAtt.url).toContain("encrypted.bin");
    expect(encAtt.url).not.toContain("launch-codes");
    const rawResp = await SELF.fetch(encAtt.url!);
    expect(rawResp.status).toBe(200);
    const rawBytes = new Uint8Array(await rawResp.arrayBuffer());
    expect(new TextDecoder().decode(rawBytes)).not.toContain("classified-launch-codes-42");

    const posted = await a.post(room, "see attached", { attachments: [encAtt] });
    const stored = (await bobChat.history("e2e4", room)).messages.find((m) => m.id === posted.id!)!;
    // Attachment metadata (key, iv, real name) stays inside the encrypted envelope, never leaked on stored row.
    expect(stored.attachments).toBeUndefined();
    const [opened] = await b.decrypt(room, [stored]);
    expect(opened!.message).toBe("see attached");
    expect(opened!.attachments).toHaveLength(1);
    const gotAtt = opened!.attachments![0]! as { url?: string; enc?: EncryptedAttachmentMeta };
    expect(gotAtt.enc?.name).toBe("launch-codes.txt");
    const decrypted = await b.downloadEncrypted(gotAtt, SELF.fetch.bind(SELF) as typeof fetch);
    expect(decrypted).not.toBeNull();
    expect(new TextDecoder().decode(decrypted!)).toBe("classified-launch-codes-42");

    // Key transparency log records device registrations, room key distributions, and device removal with a valid hash chain.
    await bobChat.removeDevice("e2e4", bKey.deviceId);
    const log1 = await alice.keyLog("e2e4");
    expect(log1.entries.map((e) => e.action)).toEqual(["device.add", "device.add", "room.keys", "device.remove"]);
    const v1 = await verifyKeyLog(log1.entries);
    expect(v1.ok).toBe(true);
    expect(log1.head).toEqual(v1.ok ? v1.head : null);

    // Incremental fetch (?after=2) verifies cleanly against pinned seq 2.
    const logInc = await alice.keyLog("e2e4", { after: 2 });
    expect(logInc.entries.map((e) => e.seq)).toEqual([3, 4]);
    const vInc = await verifyKeyLog(logInc.entries, { seq: 2, hash: log1.entries[1]!.entry_hash });
    expect(vInc).toEqual({ ok: true, head: log1.head });
  });
});
