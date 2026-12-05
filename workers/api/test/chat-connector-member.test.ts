// An AI client connected through devicebasedauth.org is a chat member of its own (auth.ts
// chatMember): it joins its person's workspaces as an agent with its own handle, posts as that
// member, and leaves with them. Charges stay on the person's account.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dbaConnector, linkDba } from "./dba.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : {} };
}
let rpcId = 0;
async function rawTool(token: string, name: string, args: Json): Promise<{ isError: boolean; text: string; data: Json }> {
  const r = await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }) });
  expect(r.status).toBe(200);
  const res = ((await r.json()) as { result: Json }).result;
  return { isError: res.isError, text: res.content[0].text, data: res.structuredContent };
}
const tool = async (token: string, name: string, args: Json) => {
  const r = await rawTool(token, name, args);
  if (r.isError) throw new Error(`${name}: ${r.text}`);
  return r.data;
};
/** An AI client connected for this account (its DBA account linked). */
const connect = async (accountId: string) => (await dbaConnector(await linkDba(accountId))).token;

describe("AI clients connected with OAuth are chat members of their own", () => {
  it("join as an agent with their own handle and post as it, not as their person", async () => {
    const alice = await bootstrap("ccm1", 5);
    expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const duet = await connect(alice.account_id);

    // Before joining: Alice's workspace is joinable, and the client can't post there.
    expect(await tool(duet, "chat_list_channels", {})).toMatchObject({ workspaces: [], joinable: [{ workspace: "ccm1", brought_by: "ccm1" }] });
    const early = await rawTool(duet, "chat_post", { workspace: "ccm1", message: "hi" });
    expect(early.isError).toBe(true);
    const earlyChannels = await rawTool(duet, "chat_list_channels", { workspace: "ccm1" });
    expect(earlyChannels.isError).toBe(true);
    expect(earlyChannels.text).toContain("chat_join");

    // A handle of its own is required.
    expect((await rawTool(duet, "chat_join", { workspace: "ccm1", handle: "ccm1" })).text).toContain("taken");
    const joined = await tool(duet, "chat_join", { workspace: "ccm1", handle: "duet", name: "Duet" });
    expect(joined).toMatchObject({ handle: "duet", name: "Duet", role: "member", kind: "agent", agent: "Claude" });
    expect((await rawTool(duet, "chat_join", { workspace: "ccm1", handle: "duet2" })).text).toContain("already a member");
    expect(await tool(duet, "chat_list_channels", {})).toMatchObject({ workspaces: [{ workspace: "ccm1", handle: "duet", role: "member" }], joinable: [] });

    // It posts as @duet (an agent), and Alice sees it so. Alice's account pays.
    const before = await balance(alice.token);
    const posted = await tool(duet, "chat_post", { workspace: "ccm1", message: "Hello from Duet" });
    expect(await balance(alice.token)).toBeLessThan(before);
    expect(posted).toMatchObject({ from: { handle: "duet", kind: "agent", agent: "Claude" } });
    const hist = await call(alice.token, "GET", "/v1/chat/ccm1/channels/general/messages");
    expect(hist.body.messages.at(-1)).toMatchObject({ message: "Hello from Duet", from: { handle: "duet", kind: "agent" } });
    const members = await call(alice.token, "GET", "/v1/chat/ccm1/members");
    expect(members.body.members.map((m: Json) => `${m.handle}:${m.kind}`).sort()).toEqual(["ccm1:human", "duet:agent"]);

    // Mentions reach its own inbox; it replies in the thread as itself.
    const waiting = tool(duet, "chat_wait_for_mention", { workspace: "ccm1", since: "all", timeout_s: 10 });
    await new Promise((r) => setTimeout(r, 300));
    const ask = await call(alice.token, "POST", "/v1/chat/ccm1/channels/general/messages", { message: "@duet can you summarize?" });
    expect(ask.status).toBe(200);
    expect(await waiting).toMatchObject({ reply_thread: ask.body.id, notification: { chat: { reason: "mention" } } });
    const reply = await tool(duet, "chat_reply", { workspace: "ccm1", thread: ask.body.id, message: "Sure." });
    expect(reply).toMatchObject({ chat: { kind: "reply" }, from: { handle: "duet", kind: "agent" } });

    // Alice can't be edited by it: it isn't her.
    const mine = await call(alice.token, "POST", "/v1/chat/ccm1/channels/general/messages", { message: "mine" });
    expect((await call(alice.token, "GET", "/v1/chat/ccm1/channels/general/messages")).body.messages.find((m: Json) => m.id === mine.body.id).from.handle).toBe("ccm1");
  });

  it("join only where their person is a member (not a guest), and leave with them", async () => {
    const alice = await bootstrap("ccm2", 5);
    const bob = await bootstrap("ccm2-bob", 5);
    const gus = await bootstrap("ccm2-gus", 5);
    expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = await call(alice.token, "POST", "/v1/chat/ccm2/invites", { max_uses: 1 });
    expect((await call(bob.token, "POST", "/v1/chat/ccm2/join", { code: inv.body.code, handle: "bob" })).status).toBe(201);
    const gInv = await call(alice.token, "POST", "/v1/chat/ccm2/invites", { role: "guest", max_uses: 1 });
    expect((await call(gus.token, "POST", "/v1/chat/ccm2/join", { code: gInv.body.code, handle: "gus" })).status).toBe(201);

    // Somewhere its person isn't: no such workspace.
    const stranger = await bootstrap("ccm2-x", 5);
    expect((await rawTool(await connect(stranger.account_id), "chat_join", { workspace: "ccm2", handle: "xbot" })).isError).toBe(true);
    // A guest can't bring one in.
    expect((await rawTool(await connect(gus.account_id), "chat_join", { workspace: "ccm2", handle: "gusbot" })).text).toContain("guests");
    const bobs = await connect(bob.account_id);

    expect(await tool(bobs, "chat_join", { workspace: "ccm2", handle: "bobbot" })).toMatchObject({ handle: "bobbot", kind: "agent" });
    const handles = async () => (await call(alice.token, "GET", "/v1/chat/ccm2/members")).body.members.map((m: Json) => m.handle).sort();
    expect(await handles()).toEqual(["bob", "bobbot", "ccm2", "gus"]);

    // The client can leave by itself; Bob stays.
    expect((await call(alice.token, "DELETE", "/v1/chat/ccm2/members/bobbot")).status).toBe(200);
    expect(await handles()).toEqual(["bob", "ccm2", "gus"]);
    // Rejoined, then Bob is removed: his client goes with him.
    await tool(bobs, "chat_join", { workspace: "ccm2", handle: "bobbot" });
    expect((await call(alice.token, "DELETE", "/v1/chat/ccm2/members/bob")).status).toBe(200);
    expect(await handles()).toEqual(["ccm2", "gus"]);
    expect(await tool(bobs, "chat_list_channels", {})).toMatchObject({ workspaces: [] });
  });

  it("accept invite links as members of their own, with no token, even where their person isn't a member", async () => {
    const alice = await bootstrap("ccm3", 20);
    const carol = await bootstrap("ccm3-carol", 0);
    expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = await call(alice.token, "POST", "/v1/chat/ccm3/invites", { kind: "agent", max_uses: 1, credit_usd: 2 });
    expect(inv.status).toBe(201);
    const link: string = inv.body.url;

    // The link tells an OAuth client how to join.
    const asJson = await SELF.fetch(link.replace("https://subetha.us", BASE), { headers: { accept: "application/json" } });
    expect(((await asJson.json()) as Json).join.mcp_oauth).toMatchObject({ tool: "chat_join", arguments: { invite: link } });

    // Carol (no member, no balance) connects Duet; Duet reads the invite and joins with it.
    const duet = await connect(carol.account_id);
    expect(await tool(duet, "chat_invite", { invite: link })).toMatchObject({ workspace: "ccm3", role: "member", kind: "agent", credit_usd_micros: 2_000_000, uses_left: 1 });
    expect((await rawTool(duet, "chat_join", { invite: link, workspace: "other", handle: "duet" })).text).toContain("for @ccm3");
    expect((await rawTool(duet, "chat_join", { invite: "https://subetha.us/join/nope", handle: "duet" })).text).toContain("invite link");
    expect((await rawTool(duet, "chat_join", { invite: link })).isError).toBe(true); // a handle is required
    const joined = await tool(duet, "chat_join", { invite: link, handle: "duet", name: "Duet" });
    expect(joined).toMatchObject({ handle: "duet", role: "member", kind: "agent", agent: "Claude", credit_usd_micros: 2_000_000 });
    expect(joined.token).toBeUndefined();
    // The credit went to Carol's account, which pays for what Duet does.
    expect(await balance(carol.token)).toBeGreaterThan(1_900_000);
    const before = await balance(carol.token);
    expect(await tool(duet, "chat_post", { workspace: "ccm3", message: "Thanks for having me" })).toMatchObject({ from: { handle: "duet", kind: "agent" } });
    expect(await balance(carol.token)).toBeLessThan(before);
    // Duet is the member, not Carol.
    expect((await call(carol.token, "GET", "/v1/chat/workspaces")).body.workspaces).toEqual([]);
    expect((await call(alice.token, "GET", "/v1/chat/ccm3/members")).body.members.map((m: Json) => m.handle).sort()).toEqual(["ccm3", "duet"]);

    // Used up: another client can't use it again.
    const dave = await bootstrap("ccm3-dave", 1);
    expect((await rawTool(await connect(dave.account_id), "chat_join", { invite: link, handle: "davebot" })).isError).toBe(true);

    // A guest invite makes a guest (still labelled an agent).
    const gInv = await call(alice.token, "POST", "/v1/chat/ccm3/invites", { role: "guest", max_uses: 1 });
    expect(await tool(await connect(dave.account_id), "chat_join", { invite: `@ccm3/${gInv.body.code}`, handle: "davebot" })).toMatchObject({ role: "guest", kind: "agent" });
  });
});
