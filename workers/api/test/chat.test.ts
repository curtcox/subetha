// SubEtha Chat Phase 1 (CHAT_PLAN.md §9): a workspace end to end over REST and plain publishes —
// workspaces, invites, members, channels, DMs, posts, threads, edits, deletes, reactions, pins,
// history, and the access rules the relay enforces.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Envelope } from "@subetha/sdk/protocol";
import { auth, BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;

async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json", ...headers }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : {} };
}

const poll = async (token: string, topic: string) =>
  (await (await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) })).text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope);

/** An owner with a workspace and a member who joined it by invite. */
async function workspace(ws: string, member = `${ws}-bob`) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(member, 5);
  const created = await call(owner.token, "POST", "/v1/chat/workspaces", { name: `${ws} Inc` });
  expect(created.status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect(inv.status).toBe(201);
  const joined = await call(bob.token, "POST", `/v1/chat/@${ws}/join`, { code: inv.body.code, handle: "bob", name: "Bob" });
  expect(joined.status).toBe(201);
  return { owner, bob, invite: inv.body, created: created.body };
}

describe("chat workspaces", () => {
  it("creates a workspace with #general, invites a member, and lists both sides", async () => {
    const { owner, bob, created } = await workspace("acme1");
    expect(created.workspace).toMatchObject({ workspace: "acme1", name: "acme1 Inc", owner: owner.account_id });
    expect(created.general).toMatchObject({ name: "general", topic: "@acme1/c_general", private: false, member: true });

    const mine = await call(bob.token, "GET", "/v1/chat/workspaces");
    expect(mine.body.workspaces).toEqual([expect.objectContaining({ workspace: "acme1", handle: "bob", role: "member" })]);
    const members = await call(owner.token, "GET", "/v1/chat/acme1/members");
    expect(members.body.members.map((m: Json) => [m.handle, m.role, m.kind])).toEqual([["acme1", "owner", "human"], ["bob", "member", "human"]]);
    const info = await call(bob.token, "GET", "/v1/chat/acme1");
    expect(info.body).toMatchObject({ workspace: "acme1", member_count: 2, you: { handle: "bob", role: "member" } });

    // Only your own handle becomes a workspace; outsiders can't see it.
    expect((await call(bob.token, "POST", "/v1/chat/workspaces", { workspace: "acme1" })).status).toBe(403);
    const carol = await bootstrap("acme1-carol");
    expect((await call(carol.token, "GET", "/v1/chat/acme1")).status).toBe(404);
    expect((await call(owner.token, "POST", "/v1/chat/workspaces")).status).toBe(409);
  });

  it("enforces invites: codes are single-workspace, limited, revocable, and handles are unique", async () => {
    const { owner, invite } = await workspace("acme2");
    const carol = await bootstrap("acme2-carol");
    expect((await call(carol.token, "POST", "/v1/chat/acme2/join", { code: "inv_nope", handle: "carol" })).status).toBe(404);
    expect((await call(carol.token, "POST", "/v1/chat/acme2/join", { code: invite.code, handle: "bob" })).status).toBe(409);
    expect((await call(carol.token, "POST", "/v1/chat/acme2/join", { code: invite.code, handle: "here" })).status).toBe(409);
    await call(owner.token, "DELETE", `/v1/chat/acme2/invites/${invite.id}`);
    expect((await call(carol.token, "POST", "/v1/chat/acme2/join", { code: invite.code, handle: "carol" })).status).toBe(404);
    // Members can't hand out admin invites.
    const dave = await bootstrap("acme2-dave");
    const inv = await call(owner.token, "POST", "/v1/chat/acme2/invites", {});
    await call(dave.token, "POST", "/v1/chat/acme2/join", { code: inv.body.code, handle: "dave" });
    expect((await call(dave.token, "POST", "/v1/chat/acme2/invites", { role: "admin" })).status).toBe(403);
    expect((await call(dave.token, "POST", "/v1/chat/acme2/invites", { role: "member" })).status).toBe(201);
  });
});

describe("chat messages", () => {
  it("posts, threads, edits, reacts, pins and reads history with relay-attested from", async () => {
    const { owner, bob } = await workspace("acme3");
    const post = await call(bob.token, "POST", "/v1/chat/acme3/channels/general/messages", { message: "Deploying *now* cc @acme3" });
    expect(post.status).toBe(200);
    const root = post.body as Envelope;
    expect(root.chat).toEqual({ v: 1, kind: "post", mentions: ["acme3"] });
    expect(root.content_type).toBe("text/x-subetha-markdown");
    expect(root.from).toEqual({ account: bob.account_id, handle: "bob", name: "Bob", kind: "human" });

    const reply = await call(owner.token, "POST", "/v1/chat/acme3/channels/general/messages", { message: "ok", thread: root.id });
    expect(reply.status).toBe(200);
    expect(reply.body.chat).toEqual({ v: 1, kind: "reply", thread: root.id });
    // One level only, and threads live in this topic.
    const deep = await call(bob.token, "POST", "/v1/chat/acme3/channels/general/messages", { message: "nested", thread: reply.body.id });
    expect(deep.status).toBe(400);
    expect(deep.body.error).toBe("invalid_message");
    const broadcast = await call(bob.token, "POST", "/v1/chat/acme3/channels/general/messages", { message: "done!", thread: root.id, broadcast: true });
    expect(broadcast.status).toBe(200);

    // Only the author edits.
    expect((await call(owner.token, "PATCH", `/v1/chat/acme3/channels/general/messages/${root.id}`, { message: "hijack" })).status).toBe(403);
    const edit = await call(bob.token, "PATCH", `/v1/chat/acme3/channels/general/messages/${root.id}`, { message: "Deployed :rocket:" });
    expect(edit.status).toBe(200);
    expect(edit.body.chat).toEqual({ v: 1, kind: "edit", target: root.id });

    expect((await call(owner.token, "PUT", `/v1/chat/acme3/channels/general/messages/${root.id}/reactions/${encodeURIComponent(":tada:")}`)).status).toBe(200);
    expect((await call(bob.token, "PUT", `/v1/chat/acme3/channels/general/messages/${root.id}/reactions/${encodeURIComponent("👍")}`)).status).toBe(200);
    expect((await call(bob.token, "PUT", `/v1/chat/acme3/channels/general/messages/${root.id}/reactions/nope`)).status).toBe(400);
    expect((await call(owner.token, "PUT", `/v1/chat/acme3/channels/general/messages/${root.id}/pin`)).status).toBe(200);
    expect((await call(bob.token, "DELETE", `/v1/chat/acme3/channels/general/messages/${root.id}/reactions/${encodeURIComponent("👍")}`)).status).toBe(200);

    const hist = await call(bob.token, "GET", "/v1/chat/acme3/channels/general/messages");
    expect(hist.status).toBe(200);
    expect(hist.body.has_more).toBe(false);
    // The main list: the root and the broadcast reply, oldest first.
    expect(hist.body.messages.map((m: Json) => m.id)).toEqual([root.id, broadcast.body.id]);
    const r0 = hist.body.messages[0];
    expect(r0).toMatchObject({ kind: "post", message: "Deployed :rocket:", reply_count: 2, pinned_by: owner.account_id, from: { handle: "bob" } });
    expect(r0.edited_at).toBeTypeOf("number");
    expect(r0.mentions).toBeUndefined();
    expect(r0.reactions).toEqual([{ emoji: ":tada:", count: 1, accounts: [owner.account_id] }]);

    const thread = await call(owner.token, "GET", `/v1/chat/acme3/channels/general/messages?thread=${root.id}`);
    expect(thread.body.messages.map((m: Json) => m.message)).toEqual(["Deployed :rocket:", "ok", "done!"]);
    const one = await call(owner.token, "GET", `/v1/chat/acme3/channels/general/messages/${reply.body.id}`);
    expect(one.body).toMatchObject({ kind: "reply", thread: root.id, message: "ok", from: { handle: "acme3" } });

    // Paging.
    const p1 = await call(owner.token, "GET", "/v1/chat/acme3/channels/general/messages?limit=1");
    expect(p1.body).toMatchObject({ has_more: true, messages: [{ id: broadcast.body.id }] });
    const p2 = await call(owner.token, "GET", `/v1/chat/acme3/channels/general/messages?limit=1&before=${broadcast.body.id}`);
    expect(p2.body).toMatchObject({ has_more: false, messages: [{ id: root.id }] });
    const p3 = await call(owner.token, "GET", `/v1/chat/acme3/channels/general/messages?after=${root.id}`);
    expect(p3.body.messages.map((m: Json) => m.id)).toEqual([broadcast.body.id]);
  });

  it("deletes purge the body and its edits and keep a tombstone; admins may delete others' messages", async () => {
    const { owner, bob } = await workspace("acme4");
    const post = (await call(bob.token, "POST", "/v1/chat/acme4/channels/general/messages", { message: "secret v1" })).body as Envelope;
    await call(bob.token, "PATCH", `/v1/chat/acme4/channels/general/messages/${post.id}`, { message: "secret v2" });
    const reply = (await call(owner.token, "POST", "/v1/chat/acme4/channels/general/messages", { message: "re", thread: post.id })).body as Envelope;
    // A member can't delete someone else's message; an admin can.
    expect((await call(bob.token, "DELETE", `/v1/chat/acme4/channels/general/messages/${reply.id}`)).status).toBe(403);
    const del = await call(owner.token, "DELETE", `/v1/chat/acme4/channels/general/messages/${post.id}`);
    expect(del.status).toBe(200);
    expect(del.body.chat).toEqual({ v: 1, kind: "delete", target: post.id });
    expect(del.body.message).toBeUndefined();

    const all = await poll(owner.token, "@acme4/c_general");
    expect(JSON.stringify(all)).not.toContain("secret");
    expect(all.map((m) => m.chat!.kind)).toEqual(["reply", "delete"]);
    const tomb = (await call(bob.token, "GET", `/v1/chat/acme4/channels/general/messages/${post.id}`)).body;
    expect(tomb).toMatchObject({ id: post.id, kind: "post", deleted_by: owner.account_id, reply_count: 1, from: { handle: "bob" } });
    expect(tomb.message).toBeUndefined();
    expect(tomb.deleted_at).toBeTypeOf("number");
    // Nothing more happens to a deleted message.
    expect((await call(bob.token, "PATCH", `/v1/chat/acme4/channels/general/messages/${post.id}`, { message: "again" })).status).toBe(409);
    expect((await call(owner.token, "POST", "/v1/chat/acme4/channels/general/messages", { message: "late", thread: post.id })).status).toBe(409);
    // A retried delete (same idempotency key) is answered as a duplicate, not refused.
    const k = { "idempotency-key": "del-reply-1" };
    expect((await call(owner.token, "DELETE", `/v1/chat/acme4/channels/general/messages/${reply.id}`, undefined, k)).status).toBe(200);
    const again = await SELF.fetch(`${BASE}/v1/chat/acme4/channels/general/messages/${reply.id}`, { method: "DELETE", headers: auth(owner.token, k) });
    expect(again.status).toBe(200);
    expect(again.headers.get("x-duplicate")).toBe("1");
  });

  it("treats plain ntfy publishes as posts and keeps outsiders out", async () => {
    const { owner, bob } = await workspace("acme5");
    const r = await SELF.fetch(`${BASE}/@acme5/c_general`, { method: "POST", body: "from curl", headers: auth(bob.token) });
    expect(r.status).toBe(200);
    const m = (await r.json()) as Envelope;
    expect(m.chat).toEqual({ v: 1, kind: "post" });
    expect(m.from).toMatchObject({ handle: "bob", kind: "human" });

    const carol = await bootstrap("acme5-carol");
    expect((await SELF.fetch(`${BASE}/@acme5/c_general`, { method: "POST", body: "spam", headers: auth(carol.token) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/@acme5/c_general`, { method: "POST", body: "anon" })).status).toBe(403);
    expect((await call(carol.token, "GET", "/v1/chat/acme5/channels/general/messages")).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/@acme5/c_general/json?poll=1&since=all`, { headers: auth(carol.token) })).status).toBe(403);
    // Bad chat events are refused with invalid_message.
    const bad = await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(bob.token), body: JSON.stringify({ topic: "@acme5/c_general", message: "x", chat: { v: 1, kind: "system" } }) });
    expect(bad.status).toBe(400);

    // Chat topics are managed through /v1/chat, and rooms aren't created by publishing.
    expect((await call(owner.token, "PUT", "/v1/topics/@acme5/c_general", { policy: {} })).status).toBe(409);
    expect((await call(owner.token, "DELETE", "/v1/topics/@acme5/c_general")).status).toBe(409);
    expect((await call(owner.token, "PUT", "/v1/topics/@acme5/c_new", { policy: {} })).status).toBe(409);
    const ghost = await SELF.fetch(`${BASE}/@acme5/c_ghost`, { method: "POST", body: "hi", headers: auth(owner.token) });
    expect(ghost.status).toBe(404);
    // A plain topic in the same namespace is unaffected.
    expect((await SELF.fetch(`${BASE}/@acme5/alerts`, { method: "POST", body: "hi", headers: auth(owner.token) })).status).toBe(200);
  });

  it("charges the poster for the publish and chat bookkeeping", async () => {
    const { bob } = await workspace("acme6");
    const r = await SELF.fetch(`${BASE}/v1/chat/acme6/channels/general/messages`, { method: "POST", headers: auth(bob.token, { "content-type": "application/json" }), body: JSON.stringify({ message: "hi" }) });
    const prices = (await (await SELF.fetch(`${BASE}/v1/prices`)).json()) as Json;
    expect(prices).toMatchObject({ operator: "subetha.us", platform: "Cloudflare Workers (Workers Paid)" });
    const nanos = (sku: string) => prices.skus[sku].price_nanos.standard as number;
    expect(Number(r.headers.get("x-cost-micros"))).toBe(Math.ceil(nanos("publish") / 1000) + Math.ceil(nanos("chat_event") / 1000));
  });
});

describe("chat channels and DMs", () => {
  it("keeps private channels to their members and follows membership changes", async () => {
    const { owner, bob } = await workspace("acme7");
    const ch = await call(owner.token, "POST", "/v1/chat/acme7/channels", { name: "secret", private: true, description: "shh", topic_line: "launch" });
    expect(ch.status).toBe(201);
    expect(ch.body).toMatchObject({ name: "secret", topic: "@acme7/c_secret", private: true, member: true, member_count: 1, created_by: "acme7" });
    expect((await call(bob.token, "GET", "/v1/chat/acme7/channels")).body.channels.map((c: Json) => c.name)).toEqual(["general"]);
    expect((await call(bob.token, "GET", "/v1/chat/acme7/channels/secret")).status).toBe(404);
    expect((await call(bob.token, "POST", "/v1/chat/acme7/channels/secret/messages", { message: "let me in" })).status).toBe(403);
    expect((await call(bob.token, "POST", "/v1/chat/acme7/channels/secret/members", {})).status).toBe(404);

    expect((await call(owner.token, "POST", "/v1/chat/acme7/channels/secret/members", { handle: "bob" })).status).toBe(201);
    expect((await call(bob.token, "POST", "/v1/chat/acme7/channels/secret/messages", { message: "in" })).status).toBe(200);
    expect((await call(bob.token, "GET", "/v1/chat/acme7/channels/secret/messages")).body.messages).toHaveLength(1);
    expect((await call(bob.token, "GET", "/v1/chat/acme7/channels/secret/members")).body.members.map((m: Json) => m.handle)).toEqual(["acme7", "bob"]);

    // Leaving takes access away at once.
    expect((await call(bob.token, "DELETE", "/v1/chat/acme7/channels/secret/members/bob")).status).toBe(200);
    expect((await call(bob.token, "GET", "/v1/chat/acme7/channels/secret/messages")).status).toBe(403);

    // Channel resources and archiving.
    const upd = await call(owner.token, "PATCH", "/v1/chat/acme7/channels/general", { topic_line: "Welcome!" });
    expect(upd.body.topic_line).toBe("Welcome!");
    expect((await call(bob.token, "PATCH", "/v1/chat/acme7/channels/general", { topic_line: "mine" })).status).toBe(403);
    await call(owner.token, "POST", "/v1/chat/acme7/channels", { name: "old" });
    await call(owner.token, "PATCH", "/v1/chat/acme7/channels/old", { archived: true });
    expect((await call(bob.token, "POST", "/v1/chat/acme7/channels/old/messages", { message: "x" })).status).toBe(403);
    expect((await call(owner.token, "DELETE", "/v1/chat/acme7/channels/old")).status).toBe(200);
    expect((await call(owner.token, "GET", "/v1/chat/acme7/channels/old")).status).toBe(404);
    expect((await call(owner.token, "DELETE", "/v1/chat/acme7/channels/general")).status).toBe(403);
  });

  it("removing a member ends their access everywhere", async () => {
    const { owner, bob } = await workspace("acme8");
    expect((await call(bob.token, "GET", "/v1/chat/acme8/channels/general/messages")).status).toBe(200);
    expect((await call(owner.token, "DELETE", "/v1/chat/acme8/members/bob")).status).toBe(200);
    expect((await call(bob.token, "GET", "/v1/chat/acme8/channels/general/messages")).status).toBe(403);
    expect((await call(bob.token, "GET", "/v1/chat/acme8")).status).toBe(404);
    expect((await call(bob.token, "GET", "/v1/chat/workspaces")).body.workspaces).toEqual([]);
    expect((await call(owner.token, "DELETE", "/v1/chat/acme8/members/acme8")).status).toBe(403);
  });

  it("labels bots and agents, and roles gate admin actions", async () => {
    const { owner } = await workspace("acme9");
    const botAcct = await bootstrap("acme9-bot");
    const inv = await call(owner.token, "POST", "/v1/chat/acme9/invites", { role: "bot" });
    const joined = await call(botAcct.token, "POST", "/v1/chat/acme9/join", { code: inv.body.code, handle: "deploybot", agent: "deploy-runner/2" });
    expect(joined.body).toMatchObject({ role: "bot", kind: "bot", agent: "deploy-runner/2" });
    const m = await call(botAcct.token, "POST", "/v1/chat/acme9/channels/general/messages", { message: "build green" });
    expect(m.body.from).toMatchObject({ handle: "deploybot", kind: "bot", agent: "deploy-runner/2" });
    await call(owner.token, "PATCH", "/v1/chat/acme9/members/deploybot", { kind: "agent" });
    const m2 = await call(botAcct.token, "POST", "/v1/chat/acme9/channels/general/messages", { message: "again" });
    expect(m2.body.from.kind).toBe("agent");
    expect((await call(botAcct.token, "PATCH", "/v1/chat/acme9/members/deploybot", { role: "admin" })).status).toBe(403);
  });

  it("opens DMs shared by exactly their members", async () => {
    const { owner, bob } = await workspace("acme10");
    const dm = await call(bob.token, "POST", "/v1/chat/acme10/dms", { members: ["acme10"] });
    expect(dm.status).toBe(201);
    expect(dm.body.members).toEqual(["acme10", "bob"]);
    expect(dm.body.topic).toMatch(/^@acme10\/d_[a-z2-7]{26}$/);
    const same = await call(owner.token, "POST", "/v1/chat/acme10/dms", { members: ["bob"] });
    expect(same.body.topic).toBe(dm.body.topic);
    expect((await call(bob.token, "POST", `/v1/chat/acme10/dms/${dm.body.id}/messages`, { message: "psst" })).status).toBe(200);
    const hist = await call(owner.token, "GET", `/v1/chat/acme10/dms/${dm.body.id}/messages`);
    expect(hist.body.messages.map((x: Json) => x.message)).toEqual(["psst"]);
    expect((await call(owner.token, "GET", "/v1/chat/acme10/dms")).body.dms).toHaveLength(1);

    const carol = await bootstrap("acme10-carol");
    const inv = await call(owner.token, "POST", "/v1/chat/acme10/invites", {});
    await call(carol.token, "POST", "/v1/chat/acme10/join", { code: inv.body.code, handle: "carol" });
    expect((await call(carol.token, "GET", `/v1/chat/acme10/dms/${dm.body.id}/messages`)).status).toBe(403);
  });

  it("deletes a workspace with its rooms", async () => {
    const { owner, bob } = await workspace("acme11");
    await call(bob.token, "POST", "/v1/chat/acme11/channels/general/messages", { message: "bye" });
    expect((await call(bob.token, "DELETE", "/v1/chat/acme11")).status).toBe(403);
    const del = await call(owner.token, "DELETE", "/v1/chat/acme11");
    expect(del.body).toMatchObject({ deleted: true, topics: 1 });
    expect((await call(owner.token, "GET", "/v1/chat/acme11")).status).toBe(404);
    expect((await call(owner.token, "GET", "/v1/chat/workspaces")).body.workspaces).toEqual([]);
    // The handle can host a workspace again.
    expect((await call(owner.token, "POST", "/v1/chat/workspaces")).status).toBe(201);
  });

  it("manages channel bookmarks with URL validation and authorization (^chat-app-bookmarks-files)", async () => {
    const { owner, bob } = await workspace("acme12");
    expect((await call(bob.token, "POST", "/v1/chat/acme12/channels/general/bookmarks", { title: "Bad", url: "javascript:alert(1)" })).status).toBe(400);
    const created = await call(bob.token, "POST", "/v1/chat/acme12/channels/general/bookmarks", { title: "Runbook", url: "https://subetha.us/docs/chat" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ title: "Runbook", url: "https://subetha.us/docs/chat", added_by: "bob" });

    const list = await call(owner.token, "GET", "/v1/chat/acme12/channels/general/bookmarks");
    expect(list.status).toBe(200);
    expect(list.body.bookmarks).toHaveLength(1);

    // Owner/admin can remove another member's bookmark; author can too.
    expect((await call(owner.token, "DELETE", `/v1/chat/acme12/channels/general/bookmarks/${created.body.id}`)).body).toEqual({ deleted: true });
    expect((await call(owner.token, "GET", "/v1/chat/acme12/channels/general/bookmarks")).body.bookmarks).toEqual([]);
  });
});
