// Moving a handle, with its chat workspace, to another account (ACCOUNT_MOVE_PLAN.md §4): who can
// make topics under it, what @me/ means on each side, and who is who in the workspace.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ChatClient, ChatEncryption } from "@subetha/sdk/chat";
import { SubEtha } from "@subetha/sdk";
import { generateDeviceKey } from "@subetha/sdk/protocol";
import { moveHandleRow } from "../src/accounts.ts";
import { topicStub } from "../src/durable/topic.ts";
import type { Env } from "../src/types.ts";
import { call, dryRun, moveAll, person, stuck, type Account, type Json } from "./account-move-helpers.ts";
import { dbaConnector, dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";
import { chatDescribe, chatIt } from "./with-chat.ts";

const E = env as unknown as Env;
const account = async (a: Account) => (await call(a.token, "GET", "/v1/account")).body;
const post = async (token: string, topic: string) => (await publish(topic, "hi", auth(token))).status;
const owner = async (topic: string) => (await topicStub(E, topic).getMeta())?.owner;
const chatFor = (token: string) => new ChatClient(new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, token }));

describe("moving a handle", () => {
  it("gives the new account the prefix, and keeps @me/ as it was on both", async () => {
    const a = await person("hm-old"), b = await person("hm-new");
    await publish("@hm-old/door", "ding", auth(a.token));
    const scoped = (await call(a.token, "POST", "/v1/tokens", { name: "door", scopes: ["publish:@me/door"] })).body.token as string;
    await E.DB.prepare("DELETE FROM dba_links WHERE account_id = ?").bind(a.account_id).run();
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish"], resources: ["@me/*"] }] });
    const plan = (await dryRun(a, "@hm-new", { handle: "hm-old" })).body;
    expect(plan).toMatchObject({ handle: "hm-old", notes: [], changes: [{ kind: "handle", what: "@hm-old", result: "moves" }] });
    expect(await moveAll(a, b, { handle: "hm-old" })).toMatchObject({ handle: "hm-old", topic_count: 1 });

    expect(await account(a)).toMatchObject({ handle: null, former_handle: "hm-old", other_handles: [] });
    expect(await account(b)).toMatchObject({ handle: "hm-new", former_handle: null, other_handles: ["hm-old"] });
    // New topics under it are the new account's to make, by the full name; its own handle still works.
    expect([await post(b.token, "@hm-old/fresh"), await post(b.token, "@hm-new/x"), await post(a.token, "@hm-old/other")]).toEqual([200, 200, 402]);
    expect([await owner("@hm-old/door"), await owner("@hm-old/fresh")]).toEqual([b.account_id, b.account_id]);
    // @me/ on each side: the old account's scripts, scoped token and device reach the same topic.
    expect((await call(a.token, "GET", "/v1/whoami")).body.handle).toBe("hm-old");
    expect([await post(a.token, "@me/door"), await post(scoped, "@me/door"), await post(scoped, "@hm-old/door")]).toEqual([200, 200, 200]);
    expect((await dbaFetch(device, "/@me/door", { method: "POST", body: "hi" })).status).toBe(200);
    expect(await post(b.token, "@me/mine")).toBe(200);
    expect(await owner("@hm-new/mine")).toBe(b.account_id);
    // The old account can't take another name, which would change what @me/ means on its devices.
    expect((await call(a.token, "PATCH", "/v1/account", { handle: "hm-other" })).status).toBe(409);
  });

  it("becomes the own handle of an account that has none, and can go back", async () => {
    const a = await person("hm-back"), b = await person("hm-none");
    await E.DB.batch([E.DB.prepare("UPDATE accounts SET handle = NULL WHERE id = ?").bind(b.account_id), E.DB.prepare("DELETE FROM handles WHERE account_id = ?").bind(b.account_id)]);
    await E.CACHE.delete(`acct:${b.account_id}`);
    const nameless = { ...b, handle: b.account_id };
    const plan = (await dryRun(a, b.account_id, { topics: [], handle: "@hm-back" })).body;
    expect(plan.topics).toEqual([]);
    await moveHandleRow(E, "hm-back", a.account_id, nameless.account_id);
    expect(await account(b)).toMatchObject({ handle: "hm-back", other_handles: [] });
    await moveHandleRow(E, "hm-back", b.account_id, a.account_id);
    expect(await account(a)).toMatchObject({ handle: "hm-back", former_handle: null, other_handles: [] });
    expect(await post(a.token, "@hm-back/x")).toBe(200);
  });

  chatIt("creates independent workspaces on held handles, even after the primary moves away", async () => {
    const a = await person("hm-space-owner", 5);
    const secondary = await person("hm-space-secondary", 5);
    const recipient = await person("hm-space-recipient", 5);
    const first = await call(a.token, "POST", "/v1/chat/workspaces", {});
    expect(first.status).toBe(201);
    await moveAll(secondary, a, { topics: [], handle: secondary.handle });
    const second = await call(a.token, "POST", "/v1/chat/workspaces", { workspace: secondary.handle });
    expect(second.status, second.text).toBe(201);
    expect([await owner(first.body.general.topic), await owner(second.body.general.topic)]).toEqual([a.account_id, a.account_id]);
    expect((await call(a.token, "POST", `/v1/chat/${secondary.handle}/channels`, { name: "plans" })).status).toBe(201);
    expect((await call(a.token, "GET", `/v1/chat/${a.handle}/channels`)).body.channels.map((room: Json) => room.name)).toEqual(["general"]);
    const invitation = await call(a.token, "POST", `/v1/chat/${secondary.handle}/invites`, {});
    expect(invitation.status).toBe(201);
    expect((await call(recipient.token, "POST", `/v1/chat/${a.handle}/join`, { code: invitation.body.code })).status).toBe(404);

    expect((await call(a.token, "DELETE", `/v1/chat/${secondary.handle}`)).status).toBe(200);
    expect((await call(a.token, "GET", `/v1/chat/${a.handle}`)).status).toBe(200);
    await moveAll(a, recipient, { topics: [], handle: a.handle });
    expect((await account(a)).handle).toBeNull();
    expect((await call(a.token, "POST", "/v1/chat/workspaces", {})).status).toBe(409);
    expect((await call(a.token, "POST", "/v1/chat/workspaces", { workspace: a.handle })).status).toBe(403);
    const restored = await call(a.token, "POST", "/v1/chat/workspaces", { workspace: secondary.handle });
    expect(restored.status, restored.text).toBe(201);
    expect(restored.body.workspace.owner).toBe(a.account_id);
  });

  it("is never free for anyone else, and at most five go to one account", async () => {
    const a = await person("hm-take"), b = await person("hm-take2");
    await moveAll(a, b, { topics: [], handle: "hm-take" });
    const other = await bootstrap("hm-thief");
    const taken = await SELF.fetch(`${BASE}/v1/dev/bootstrap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: "test-secret", handle: "hm-take" }) });
    expect(taken.status).not.toBe(201);
    expect(await post(other.token, "@hm-take/x")).toBe(402);
    // Naming it finds the account that has it now.
    expect((await dryRun(await person("hm-asker"), "@hm-take")).status).toBe(400); // nothing to move, but the account is known
    await E.DB.batch([1, 2, 3, 4].map((n) => E.DB.prepare("INSERT INTO handles (handle, account_id, added_at) VALUES (?, ?, 0)").bind(`hm-extra${n}`, b.account_id)));
    await E.CACHE.delete(`acct:${b.account_id}`);
    const c = await person("hm-sixth");
    expect((await dryRun(c, "@hm-take2", { topics: [], handle: "hm-sixth" })).body.blocked).toEqual([expect.stringContaining("5 handles")]);
    expect((await dryRun(c, "@hm-take2", { topics: [], handle: "hm-take" })).status).toBe(404);
  });

  it("says which topics under it stay behind, and they keep working", async () => {
    const a = await person("hm-part"), b = await person("hm-part2");
    await publish("@hm-part/stays", "x", auth(a.token));
    expect((await dryRun(a, "@hm-part2", { topics: [], handle: "hm-part" })).body.notes).toEqual(["1 topic under @hm-part/ stays with this account"]);
    await moveAll(a, b, { topics: [], handle: "hm-part" });
    expect(await owner("@hm-part/stays")).toBe(a.account_id);
    expect([await post(a.token, "@me/stays"), await post(b.token, "@hm-part/stays")]).toEqual([200, 403]);
  });
});

chatDescribe("moving a chat workspace with its handle", () => {
  const role = async (token: string, ws: string) => Object.fromEntries((await call(token, "GET", `/v1/chat/${ws}/members`)).body.members.map((m: Json) => [m.handle, m.role]));
  const say = (token: string, ws: string, message: string, channel = "general") => call(token, "POST", `/v1/chat/${ws}/channels/${channel}/messages`, { message });
  async function workspace(ws: string) {
    const a = await person(ws, 5), b = await person(`${ws}-new`, 5), bob = await bootstrap(`${ws}-bob`, 5);
    expect((await call(a.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = await call(a.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
    return { a, b, bob };
  }

  it("makes the new account the owner of the workspace and pays for its rooms from there on", async () => {
    const { a, b, bob } = await workspace("hw1");
    const mine = (await say(a.token, "hw1", "before the move, @bob")).body.id as string; // makes bob's inbox too
    await call(a.token, "POST", "/v1/chat/hw1/channels", { name: "plans", private: true });
    const dm = await call(a.token, "POST", "/v1/chat/hw1/dms", { members: ["bob"] });
    expect(dm.status, dm.text).toBeLessThan(300);
    const rooms = (await E.DB.prepare("SELECT name FROM topics WHERE owner_account_id = ?").bind(a.account_id).all<{ name: string }>()).results.map((r) => r.name);
    expect(rooms.length).toBeGreaterThanOrEqual(4);
    const plan = (await dryRun(a, "@hw1-new", { topics: [], handle: "hw1" })).body;
    expect(plan.changes.map((c: Json) => c.kind)).toEqual(["handle", "workspace"]);
    await moveAll(a, b, { topics: [], handle: "hw1" });

    for (const r of rooms) expect(await owner(r), r).toBe(b.account_id);
    expect(await E.DB.prepare("SELECT COUNT(*) AS n FROM topics WHERE owner_account_id = ?").bind(a.account_id).first()).toEqual({ n: 0 });
    expect(await role(b.token, "hw1")).toEqual({ hw1: "admin", "hw1-new": "owner", bob: "member" });
    // Everyone goes on, the old account as itself: its message is still its own to edit.
    expect([(await say(a.token, "hw1", "still me")).status, (await say(b.token, "hw1", "new owner", "plans")).status, (await say(bob.token, "hw1", "hi @hw1")).status]).toEqual([200, 200, 200]);
    expect((await call(a.token, "PATCH", `/v1/chat/hw1/channels/general/messages/${mine}`, { message: "edited" })).status).toBe(200);
    // The direct message stays between the two who are in it.
    expect((await call(b.token, "GET", "/v1/chat/hw1/dms")).body.dms).toEqual([]);
    expect((await call(a.token, "GET", "/v1/chat/hw1/dms")).body.dms).toHaveLength(1);
    // New rooms are the new account's, whoever makes them, and only it can delete the workspace.
    expect((await call(bob.token, "POST", "/v1/chat/hw1/channels", { name: "later" })).status).toBe(201);
    expect(await owner("@hw1/c_later")).toBe(b.account_id);
    expect((await call(a.token, "DELETE", "/v1/chat/hw1")).status).toBe(403);
    expect((await call(b.token, "DELETE", "/v1/chat/hw1")).status).toBe(200);
  });

  it("keeps a new owner who was already a member, and an AI client's own membership", async () => {
    const { a, b } = await workspace("hw2");
    const inv = await call(a.token, "POST", "/v1/chat/hw2/invites", {});
    expect((await call(b.token, "POST", "/v1/chat/hw2/join", { code: inv.body.code, handle: "me-too" })).status).toBe(201);
    await E.DB.prepare("DELETE FROM dba_links WHERE account_id = ?").bind(a.account_id).run();
    const { token: ai } = await dbaConnector(await linkDba(a.account_id));
    const tool = async (name: string, args: Json) => (await call(ai, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).body.result;
    expect(await tool("chat_join", { workspace: "hw2", handle: "duet" })).toMatchObject({ structuredContent: { handle: "duet" } });
    await moveAll(a, b, { topics: [], handle: "hw2" });
    expect(await role(b.token, "hw2")).toEqual({ hw2: "admin", "me-too": "owner", bob: "member", duet: "member" });
    expect((await tool("chat_post", { workspace: "hw2", message: "still here" })).structuredContent).toMatchObject({ from: { handle: "duet", kind: "agent" } });
  });

  it("lets the old account's device pass the keys of an encrypted room to the new owner", async () => {
    const { a, b } = await workspace("hw3");
    const old = chatFor(a.token);
    await old.createChannel("hw3", { name: "secret", encrypted: true });
    const room = { channel: "secret" } as const;
    const from = new ChatEncryption(old, "hw3", await generateDeviceKey()), to = new ChatEncryption(chatFor(b.token), "hw3", await generateDeviceKey());
    await from.register("laptop");
    await from.ready(room);
    const posted = await from.post(room, "before the move");
    await moveAll(a, b, { topics: [], handle: "hw3" });
    await to.register("phone");
    expect(await to.ready(room)).toBeNull();
    await from.ready(room);
    expect(await to.ready(room)).not.toBeNull();
    const seen = await to.decrypt(room, (await chatFor(b.token).history("hw3", room)).messages);
    expect(seen.find((m) => m.id === posted.id)).toMatchObject({ message: "before the move" });
  });

  it("finishes a workspace whose move stopped after the handle", async () => {
    const { a, b } = await workspace("hw4");
    // Accepted and paid, and the prefix has changed hands; the workspace hasn't yet.
    const id = await stuck(a, b, "running", true, { topics: [], handle: "hw4" });
    await moveHandleRow(E, "hw4", a.account_id, b.account_id);
    expect(await role(a.token, "hw4")).toMatchObject({ hw4: "owner" });
    expect((await call(a.token, "POST", "/v1/chat/workspaces", { workspace: "hw4" })).status).toBeGreaterThanOrEqual(403);
    for (let n = 0; n < 5; n++) if ((await call(b.token, "GET", `/v1/account/moves/${id}`)).body.state === "done") break;
    expect((await call(b.token, "GET", `/v1/account/moves/${id}`)).body.state).toBe("done");
    expect(await role(b.token, "hw4")).toMatchObject({ hw4: "admin", "hw4-new": "owner" });
    expect(await owner("@hw4/c_general")).toBe(b.account_id);
  });
});
