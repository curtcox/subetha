// An AI client connected through devicebasedauth.org is a chat member of its own (auth.ts
// chatMember): it joins its person's workspaces as an agent with its own handle, posts as that
// member, and leaves with them. Charges stay on the person's account.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dbaConnector, linkDba } from "./dba.ts";
import { auth, balance, BASE, bootstrap, expectConforms } from "./helpers.ts";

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
  await expectConforms(name, res);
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

  it("see who vouched for each member (invited_by, as a handle), with chat_members", async () => {
    const alice = await bootstrap("ccm4", 10);
    const bob = await bootstrap("ccm4-bob", 5);
    const carol = await bootstrap("ccm4-carol", 5);
    expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const inv = await call(alice.token, "POST", "/v1/chat/ccm4/invites", { max_uses: 1 });
    expect((await call(bob.token, "POST", "/v1/chat/ccm4/join", { code: inv.body.code, handle: "bob" })).status).toBe(201);
    // Bob invites Carol; Alice connects two AI clients, one with an agent label.
    const bInv = await call(bob.token, "POST", "/v1/chat/ccm4/invites", { max_uses: 1 });
    expect((await call(carol.token, "POST", "/v1/chat/ccm4/join", { code: bInv.body.code, handle: "carol" })).status).toBe(201);
    // Two AI clients Alice connected through one DBA account.
    const aliceDba = await linkDba(alice.account_id);
    const home = (await dbaConnector(aliceDba)).token;
    const work = (await dbaConnector(aliceDba)).token;

    // Not joined yet: no roster.
    const early = await rawTool(work, "chat_members", { workspace: "ccm4" });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("agent_not_joined");

    expect(await tool(home, "chat_join", { workspace: "ccm4", handle: "duet-home", name: "Duet (home)" })).toMatchObject({ agent: "Claude", kind: "agent" });
    expect(await tool(work, "chat_join", { workspace: "ccm4", handle: "duet-work", name: "Duet (work)", agent: "Claude Opus (Duet, work account)" }))
      .toMatchObject({ handle: "duet-work", kind: "agent", agent: "Claude Opus (Duet, work account)" });
    // An agent invited by Bob, joining with his link.
    const aInv = await call(bob.token, "POST", "/v1/chat/ccm4/invites", { kind: "agent", max_uses: 1 });
    const dot = await connect(carol.account_id);
    await tool(dot, "chat_join", { invite: aInv.body.url, handle: "dot" });

    const roster = await tool(work, "chat_members", { workspace: "ccm4" });
    const by = Object.fromEntries((roster.members as Json[]).map((m) => [m.handle, m]));
    expect(Object.keys(by).sort()).toEqual(["bob", "carol", "ccm4", "dot", "duet-home", "duet-work"]);
    expect(by["ccm4"]).toMatchObject({ kind: "human", role: "owner", invited_by: null });
    expect(by["bob"]).toMatchObject({ kind: "human", invited_by: "ccm4" });
    expect(by["carol"]).toMatchObject({ invited_by: "bob" });
    expect(by["duet-home"]).toMatchObject({ kind: "agent", agent: "Claude", name: "Duet (home)", invited_by: "ccm4" });
    expect(by["duet-work"]).toMatchObject({ kind: "agent", agent: "Claude Opus (Duet, work account)", invited_by: "ccm4" });
    expect(by["dot"]).toMatchObject({ kind: "agent", invited_by: "bob" });
    // The account is an internal key: not in the tool's answer (it is in the REST listing).
    expect(by["bob"].account).toBeUndefined();
    const rest = await call(alice.token, "GET", "/v1/chat/ccm4/members");
    expect(rest.body.members.find((m: Json) => m.handle === "duet-work")).toMatchObject({ invited_by: "ccm4" });
    expect(rest.body.members.every((m: Json) => m.invited_by === null || !m.invited_by.includes(":"))).toBe(true);

    // Bob leaves: who he vouched for stays, with no one named.
    expect((await call(bob.token, "DELETE", "/v1/chat/ccm4/members/bob")).status).toBe(200);
    const after = Object.fromEntries(((await tool(work, "chat_members", { workspace: "ccm4" })).members as Json[]).map((m) => [m.handle, m]));
    expect(after["carol"]).toMatchObject({ invited_by: null });
    expect(after["dot"]).toMatchObject({ invited_by: null });
    expect(after["duet-work"]).toMatchObject({ invited_by: "ccm4" });
  });

  it("change their own name and agent label with chat_profile, but not their handle, role or kind", async () => {
    const alice = await bootstrap("ccm5", 5);
    expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    const aliceDba = await linkDba(alice.account_id);
    const duet = (await dbaConnector(aliceDba)).token;
    const other = (await dbaConnector(aliceDba)).token;
    await tool(duet, "chat_join", { workspace: "ccm5", handle: "duet-work" });
    await tool(other, "chat_join", { workspace: "ccm5", handle: "duet-home" });
    expect((await rawTool(duet, "chat_profile", { workspace: "ccm5" })).isError).toBe(true);

    const changed = await tool(duet, "chat_profile", { workspace: "ccm5", name: "Duet (work)", agent: "Claude Opus (Duet, work account)", handle: "boss", role: "admin", kind: "human" });
    expect(changed).toMatchObject({ handle: "duet-work", name: "Duet (work)", agent: "Claude Opus (Duet, work account)", role: "member", kind: "agent" });
    expect((await tool(duet, "chat_post", { workspace: "ccm5", message: "relabelled" })).from).toMatchObject({ handle: "duet-work", agent: "Claude Opus (Duet, work account)" });
    expect(await tool(duet, "chat_profile", { workspace: "ccm5", name: null })).toMatchObject({ name: null, agent: "Claude Opus (Duet, work account)" });

    // Over REST, an AI client changes only its own name and label.
    const patch = async (handle: string, b: Json) => (await SELF.fetch(`${BASE}/v1/chat/ccm5/members/${handle}`, { method: "PATCH", headers: auth(duet, { "content-type": "application/json" }), body: JSON.stringify(b) })).status;
    expect(await patch("duet-work", { role: "admin" })).toBe(403);
    expect(await patch("duet-work", { kind: "human" })).toBe(403);
    expect(await patch("duet-home", { name: "Not me" })).toBe(403);
    expect(await patch("ccm5", { name: "Not me" })).toBe(403);
    const roster = (await call(alice.token, "GET", "/v1/chat/ccm5/members")).body.members as Json[];
    expect(roster.find((m) => m.handle === "duet-work")).toMatchObject({ role: "member", kind: "agent" });
    expect(roster.find((m) => m.handle === "duet-home")?.name).toBeNull();
    expect(roster.find((m) => m.handle === "ccm5")?.name).not.toBe("Not me");
  });
});
