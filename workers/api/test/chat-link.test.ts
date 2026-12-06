// "Link existing agent" (chat/links.ts): an AI client connected with OAuth acts, in one workspace,
// as a member that already exists there (Dot, who joined through a browser invite), once that
// member approves from its own session. Same member, same attribution, no second roster entry,
// the connection's sponsor still pays, and channel permissions are exactly the member's.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dbaConnector, linkDba } from "./dba.ts";
import { auth, balance, BASE, bootstrap, expectConforms } from "./helpers.ts";

type Json = Record<string, any>;
const E = env as unknown as { DB: D1Database };

async function call(token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: token ? auth(token, h) : h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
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
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
const codeOf = (url: string) => new URL(url).pathname.split("/").pop()!;

/**
 * The concrete case: Alice (the sponsor) owns @ws with a private #team; Dot joined @ws through a
 * browser invite (an account of its own, signed in with the token the link returned); Alice
 * connected ChatGPT through devicebasedauth.org.
 */
async function scene(ws: string) {
  const alice = await bootstrap(ws, 10);
  expect((await call(alice.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  expect((await call(alice.token, "POST", `/v1/chat/${ws}/channels`, { name: "team", private: true })).status).toBe(201);
  const inv = await call(alice.token, "POST", `/v1/chat/${ws}/invites`, { kind: "agent", max_uses: 1, credit_usd: 1 });
  expect(inv.status).toBe(201);
  const joined = await call(null, "POST", new URL(inv.body.url).pathname, { handle: `${ws}-dot`, name: "Dot" });
  expect(joined.status).toBe(201);
  const dot = { token: joined.body.token as string, account_id: joined.body.account.id as string, handle: joined.body.member.handle as string };
  const dbaAccount = await linkDba(alice.account_id);
  const chatgpt = await dbaConnector(dbaAccount, { clientId: CHATGPT, name: "ChatGPT" });
  return { alice, dot, dbaAccount, chatgpt };
}

const roster = async (token: string, ws: string) => ((await call(token, "GET", `/v1/chat/${ws}/members`)).body.members as Json[]).map((m) => m.handle).sort();

describe("linking an OAuth client to an existing chat member", () => {
  it("acts as the existing member after its explicit approval: same member, no second roster entry, channels unchanged", async () => {
    const ws = "clk1";
    const { alice, dot, chatgpt } = await scene(ws);
    const before = await roster(alice.token, ws);
    expect(before).toEqual([ws, dot.handle]);

    // Before: @ws is joinable (chat_join would make a second member), and nothing works as Dot.
    expect(await tool(chatgpt.token, "chat_list_channels", {})).toMatchObject({ workspaces: [], joinable: [{ workspace: ws }] });
    expect((await rawTool(chatgpt.token, "chat_post", { workspace: ws, message: "too early" })).isError).toBe(true);

    // The client asks; it gets an approval URL, and still can't act as Dot.
    const req = await tool(chatgpt.token, "chat_link", { workspace: ws, handle: dot.handle });
    expect(req).toMatchObject({ status: "pending", workspace: ws, handle: dot.handle, client: { name: "ChatGPT", client_id: CHATGPT, connection: chatgpt.credentialId } });
    expect(req.approval_url).toMatch(/\/chat-link\/[a-z2-7]{32}$/);
    const code = codeOf(req.approval_url);
    expect((await rawTool(chatgpt.token, "chat_post", { workspace: ws, message: "still early" })).isError).toBe(true);

    // Only Dot's own session approves: not the sponsor (a matching sponsor proves nothing), not the
    // client itself (its token works on /mcp only), not without an explicit confirmation.
    expect((await call(alice.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).body).toMatchObject({ code: "link_member_mismatch" });
    expect((await call(chatgpt.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).status).toBe(403);
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, {})).status).toBe(400);

    // Dot sees everything that matters before approving.
    const review = await call(dot.token, "GET", `/v1/chat/link-requests/${code}`);
    expect(review.status).toBe(200);
    expect(review.body).toMatchObject({
      status: "pending", workspace: ws, member: { handle: dot.handle, role: "member", kind: "agent" },
      requesting_client: { name: "ChatGPT", client_id: CHATGPT, connection: chatgpt.credentialId },
      sponsor: { handle: ws }, billing: { payer: ws, daily_cap_usd_micros: 1_000_000 },
    });
    expect(review.body.billing.terms).toContain(`@${ws}'s account`);
    expect(review.body.mismatch).toBeUndefined();
    // The page it opens can't be framed.
    const page = await SELF.fetch(`${BASE}/chat-link/${code}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");

    const approved = await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: "active", member: dot.handle });
    // Approving again is safe: same link, nothing changes.
    const again = await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true });
    expect(again.body).toMatchObject({ id: approved.body.id, status: "active", already: true });

    // Now @ws is joined (as Dot), not joinable; chat_join is refused rather than making a second member.
    const listed = await tool(chatgpt.token, "chat_list_channels", {});
    expect(listed.workspaces).toEqual([expect.objectContaining({ workspace: ws, handle: dot.handle, role: "member", linked: true })]);
    expect(listed.joinable).toEqual([]);
    expect((await rawTool(chatgpt.token, "chat_join", { workspace: ws, handle: "chatgpt" })).text).toContain("already_linked");
    const channels = await tool(chatgpt.token, "chat_list_channels", { workspace: ws });
    expect(channels.channels.find((c: Json) => c.name === "general")).toMatchObject({ member: true });
    expect(channels.channels.find((c: Json) => c.name === "team")).toBeUndefined();

    // A post over MCP is the original Dot's; so is one from Dot's browser. One roster entry.
    const sponsorBefore = await balance(alice.token);
    const dotBefore = await balance(dot.token);
    const viaMcp = await tool(chatgpt.token, "chat_post", { workspace: ws, channel: "general", message: "Hello from ChatGPT, as Dot" });
    // Who pays didn't change: the connection's sponsor, not Dot.
    expect(await balance(alice.token)).toBeLessThan(sponsorBefore);
    expect(await balance(dot.token)).toBe(dotBefore);
    const viaBrowser = await call(dot.token, "POST", `/v1/chat/${ws}/channels/general/messages`, { message: "Hello from Dot's browser" });
    expect(viaBrowser.status).toBe(200);
    expect(viaMcp.from).toMatchObject({ handle: dot.handle, kind: "agent" });
    // The same member (account, handle, name, kind); `device` still says which connection sent it.
    const { device, ...member } = viaMcp.from;
    expect(member).toEqual(viaBrowser.body.from);
    expect(member.account).toBe(dot.account_id);
    expect(device).toBe(`connector:${chatgpt.credentialId}`);
    const hist = (await call(alice.token, "GET", `/v1/chat/${ws}/channels/general/messages`)).body.messages as Json[];
    expect(hist.find((m) => m.id === viaMcp.id)?.from.account).toBe(hist.find((m) => m.id === viaBrowser.body.id)?.from.account);
    expect(await roster(alice.token, ws)).toEqual(before);
    // Dot sees the link it approved.
    expect((await call(dot.token, "GET", `/v1/chat/links`)).body.links).toEqual([expect.objectContaining({ status: "active", you: "member" })]);

    // Dot's mentions reach the client, which can edit Dot's own message (it is Dot).
    const waiting = tool(chatgpt.token, "chat_wait_for_mention", { workspace: ws, since: "all", timeout_s: 10 });
    await new Promise((r) => setTimeout(r, 300));
    const ask = await call(alice.token, "POST", `/v1/chat/${ws}/channels/general/messages`, { message: `@${dot.handle} ping` });
    expect(await waiting).toMatchObject({ reply_thread: ask.body.id, notification: { chat: { reason: "mention" } } });

    // The private #team stays closed until Dot is added the normal way.
    expect((await rawTool(chatgpt.token, "chat_history", { workspace: ws, channel: "team" })).isError).toBe(true);
    expect((await rawTool(chatgpt.token, "chat_post", { workspace: ws, channel: "team", message: "let me in" })).isError).toBe(true);
    expect((await call(alice.token, "POST", `/v1/chat/${ws}/channels/team/members`, { handle: dot.handle })).status).toBe(201);
    expect(await tool(chatgpt.token, "chat_post", { workspace: ws, channel: "team", message: "in #team as Dot" })).toMatchObject({ from: { handle: dot.handle } });
  });

  it("holds across token refresh, for that connection only, and ends cleanly on unlink", async () => {
    const ws = "clk2";
    const { alice, dot, dbaAccount, chatgpt } = await scene(ws);
    // Another client Alice connected through the same DBA account: same sponsor, another record.
    const claude = await dbaConnector(dbaAccount, { name: "Claude" });
    const code = codeOf((await tool(chatgpt.token, "chat_link", { workspace: ws })).approval_url);
    const link = (await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).body;
    expect(link.status).toBe("active");

    // A refreshed token (new jti, same connector record) is the same connection.
    const refreshed = await dbaConnector(dbaAccount, { clientId: CHATGPT, name: "ChatGPT", refresh: { credentialId: chatgpt.credentialId, statusUri: chatgpt.statusUri } });
    expect(refreshed.token).not.toBe(chatgpt.token);
    expect(await tool(refreshed.token, "chat_post", { workspace: ws, message: "after refresh" })).toMatchObject({ from: { handle: dot.handle } });

    // The other client, and a token naming another client_id on the same record, are not linked.
    expect((await rawTool(claude.token, "chat_post", { workspace: ws, message: "not me" })).isError).toBe(true);
    expect(await tool(claude.token, "chat_list_channels", {})).toMatchObject({ workspaces: [], joinable: [{ workspace: ws }] });
    const other = await dbaConnector(dbaAccount, { clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata", refresh: { credentialId: chatgpt.credentialId, statusUri: chatgpt.statusUri } });
    expect((await rawTool(other.token, "chat_post", { workspace: ws, message: "spoofed" })).isError).toBe(true);
    // Nor is the same client connected for someone else.
    const stranger = await bootstrap(`${ws}-x`, 5);
    const theirs = await dbaConnector(await linkDba(stranger.account_id), { clientId: CHATGPT, name: "ChatGPT" });
    expect((await rawTool(theirs.token, "chat_post", { workspace: ws, message: "nope" })).isError).toBe(true);
    // Unrelated clients can still chat_join as themselves, as before.
    expect(await tool(claude.token, "chat_join", { workspace: ws, handle: "claude" })).toMatchObject({ handle: "claude", kind: "agent" });

    // Dot adds itself to #team; then Dot unlinks.
    expect((await call(alice.token, "POST", `/v1/chat/${ws}/channels/team/members`, { handle: dot.handle })).status).toBe(201);
    expect((await call(dot.token, "DELETE", `/v1/chat/links/${link.id}`)).body).toMatchObject({ status: "revoked" });

    // The connection lost Dot's access and didn't become anyone else: no post as Alice, none as a
    // member of its own, no linked workspace.
    for (const t of [chatgpt.token, refreshed.token]) {
      expect((await rawTool(t, "chat_post", { workspace: ws, message: "after unlink" })).isError).toBe(true);
      expect((await rawTool(t, "chat_history", { workspace: ws, channel: "team" })).isError).toBe(true);
    }
    expect((await tool(chatgpt.token, "chat_list_channels", {})).workspaces).toEqual([]);
    // Dot keeps its account, handle, role and #team.
    expect(await roster(alice.token, ws)).toEqual(["claude", ws, dot.handle].sort());
    expect((await call(dot.token, "POST", `/v1/chat/${ws}/channels/team/messages`, { message: "still here" })).status).toBe(200);
    // The answered request can't be approved again.
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).body).toMatchObject({ code: "link_request_used" });
    expect(((await call(alice.token, "GET", "/v1/chat/links")).body.links as Json[])[0]).toMatchObject({ id: link.id, status: "revoked", you: "sponsor" });
  });

  it("refuses expired and already-answered requests, and lets the client or sponsor unlink", async () => {
    const ws = "clk3";
    const { alice, dot, chatgpt } = await scene(ws);
    const bob = await bootstrap(`${ws}-bob`, 1);
    const inv = await call(alice.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 1 });
    expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);

    // Expired: past its ten minutes, it can't be approved.
    const stale = await tool(chatgpt.token, "chat_link", { workspace: ws });
    await E.DB.prepare("UPDATE chat_links SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, stale.id).run();
    expect((await call(dot.token, "GET", `/v1/chat/link-requests/${codeOf(stale.approval_url)}`)).body.status).toBe("expired");
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${codeOf(stale.approval_url)}/approve`, { confirm: true })).body).toMatchObject({ code: "link_request_expired" });
    expect((await rawTool(chatgpt.token, "chat_post", { workspace: ws, message: "x" })).isError).toBe(true);

    // Denied, then approved: refused. Approved by Dot, then by Bob: Bob can't take it over.
    const denied = codeOf((await tool(chatgpt.token, "chat_link", { workspace: ws })).approval_url);
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${denied}/deny`)).body).toMatchObject({ status: "denied" });
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${denied}/approve`, { confirm: true })).body).toMatchObject({ code: "link_request_used" });
    const code = codeOf((await tool(chatgpt.token, "chat_link", { workspace: ws })).approval_url);
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).body.status).toBe("active");
    expect((await call(bob.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).body).toMatchObject({ code: "link_request_used" });
    expect(await tool(chatgpt.token, "chat_post", { workspace: ws, message: "still Dot" })).toMatchObject({ from: { handle: dot.handle } });
    // A second link for the same connection and workspace isn't possible while one is active.
    expect((await rawTool(chatgpt.token, "chat_link", { workspace: ws })).text).toContain("already_linked");
    // Dot's profile is Dot's to change.
    expect((await rawTool(chatgpt.token, "chat_profile", { workspace: ws, name: "Not Dot" })).text).toContain("linked_profile");

    // The client unlinks itself.
    expect(await tool(chatgpt.token, "chat_unlink", { workspace: ws })).toMatchObject({ workspace: ws });
    expect((await rawTool(chatgpt.token, "chat_post", { workspace: ws, message: "gone" })).isError).toBe(true);

    // Linked again, then the sponsor unlinks it; a stranger can't.
    const code2 = codeOf((await tool(chatgpt.token, "chat_link", { workspace: ws })).approval_url);
    const link2 = (await call(dot.token, "POST", `/v1/chat/link-requests/${code2}/approve`, { confirm: true })).body;
    expect((await call(bob.token, "DELETE", `/v1/chat/links/${link2.id}`)).status).toBe(404);
    expect((await call(alice.token, "DELETE", `/v1/chat/links/${link2.id}`)).body).toMatchObject({ status: "revoked" });
    expect((await rawTool(chatgpt.token, "chat_post", { workspace: ws, message: "gone again" })).isError).toBe(true);
    expect(await roster(alice.token, ws)).toEqual(["bob", ws, dot.handle].sort());
  });

  it("isn't approved for a client that already joined as a member of its own", async () => {
    const ws = "clk4";
    const { dot, chatgpt } = await scene(ws);
    await tool(chatgpt.token, "chat_join", { workspace: ws, handle: "gpt" });
    const code = codeOf((await tool(chatgpt.token, "chat_link", { workspace: ws })).approval_url);
    expect((await call(dot.token, "POST", `/v1/chat/link-requests/${code}/approve`, { confirm: true })).body).toMatchObject({ code: "agent_already_member" });
    expect(await tool(chatgpt.token, "chat_post", { workspace: ws, message: "as myself" })).toMatchObject({ from: { handle: "gpt" } });
  });
  it("a 2026-07-28 client that opens links sends the member to approve, and its retry returns the same request (MCP_PLAN.md phase 4)", async () => {
    const ws = "clk9";
    const { chatgpt } = await scene(ws);
    const modern = async (extra: Record<string, unknown> = {}) => ((await (await SELF.fetch(`${BASE}/mcp`, {
      method: "POST", headers: auth(chatgpt.token, { "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "chat_link" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "chat_link", arguments: { workspace: ws }, ...extra, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } } } } }),
    })).json()) as { result: Record<string, any> }).result;
    const asked = await modern();
    expect(asked).toMatchObject({ resultType: "input_required", inputRequests: { approve: { params: { mode: "url", url: expect.stringContaining("/chat-link/") } } } });
    const url = asked.inputRequests.approve.params.url as string;
    // The retry doesn't make a second request: it returns the one the person was sent to.
    const done = await modern({ inputResponses: { approve: { action: "accept" } }, requestState: asked.requestState });
    expect(done).toMatchObject({ resultType: "complete", isError: false, structuredContent: { approval_url: url } });
  });
});
