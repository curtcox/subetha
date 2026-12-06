// Chat bridges (chat/bridges.ts, sdk/js/src/chat/bridge.ts): an AI client that can only call
// remote MCP tools (ChatGPT as Dot) reads and replies in an end-to-end encrypted room through a
// user-run bridge that holds a chat device key of its own and is approved as one of Dot's devices.
// The relay still sees only ciphertext; Dot stays one member; the sponsor keeps paying.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubEtha } from "@subetha/sdk";
import { ChatClient, ChatEncryption } from "@subetha/sdk/chat";
import { ChatBridge, connectCodeHash, createChatBridgeState, durableObjectBridgeStore, memoryBridgeStore, sharedMemoryBridgeStore } from "@subetha/sdk/chat/bridge";
import { base64urlEncode, generateDeviceKey } from "@subetha/sdk/protocol";
import { dbaConnector, linkDba } from "./dba.ts";
import { auth, balance, BASE, bootstrap, expectConforms } from "./helpers.ts";

type Json = Record<string, any>;
const E = env as unknown as { DB: D1Database; TOPIC: DurableObjectNamespace; WORKSPACE: DurableObjectNamespace };
const relayFetch = SELF.fetch.bind(SELF) as typeof fetch;

async function call(token: string | null, method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json", ...extra };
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
const chatFor = (token: string) => new ChatClient(new SubEtha({ baseUrl: BASE, fetch: relayFetch, token }));
const codeOf = (url: string) => new URL(url).pathname.split("/").pop()!;
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
const roster = async (token: string, ws: string) => ((await call(token, "GET", `/v1/chat/${ws}/members`)).body.members as Json[]).map((m) => m.handle).sort();

/**
 * Curt (`ws`, the owner and sponsor) has an encrypted #team; Dot joined through a browser invite
 * and is in #team; Curt connected ChatGPT through devicebasedauth.org and Dot approved linking it.
 * Curt reads #team from a client with a device of its own (the CLI or a browser tab).
 */
async function scene(ws: string) {
  const curt = await bootstrap(ws, 20);
  expect((await call(curt.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(curt.token, "POST", `/v1/chat/${ws}/invites`, { kind: "agent", max_uses: 1, credit_usd: 1 });
  const joined = await call(null, "POST", new URL(inv.body.url).pathname, { handle: `${ws}-dot`, name: "Dot" });
  expect(joined.status).toBe(201);
  const dot = { token: joined.body.token as string, account_id: joined.body.account.id as string, handle: joined.body.member.handle as string };
  const curtChat = chatFor(curt.token);
  await curtChat.createChannel(ws, { name: "team", encrypted: true });
  await curtChat.addToChannel(ws, "team", dot.handle);
  const curtKey = await generateDeviceKey();
  const curtE2ee = new ChatEncryption(curtChat, ws, curtKey);
  await curtE2ee.register("curt laptop");
  expect(await curtE2ee.ready({ channel: "team" })).not.toBeNull();

  const dbaAccount = await linkDba(curt.account_id);
  const chatgpt = await dbaConnector(dbaAccount, { clientId: CHATGPT, name: "ChatGPT" });
  const link = await tool(chatgpt.token, "chat_link", { workspace: ws, handle: dot.handle });
  expect((await call(dot.token, "POST", `/v1/chat/link-requests/${codeOf(link.approval_url)}/approve`, { confirm: true })).status).toBe(200);
  return { curt, dot, curtChat, curtE2ee, curtKey, dbaAccount, chatgpt };
}

/** A bridge for Dot, as `subetha chat bridge init` makes it, talking to this relay. */
async function newBridge(ws: string, handle: string) {
  const { state, connectCode } = await createChatBridgeState({ relay: BASE, workspace: ws, handle, endpoint: "https://bridge.example/mcp", name: "dot-bridge" });
  const store = memoryBridgeStore(state);
  const bridge = await ChatBridge.open(store, { fetch: relayFetch });
  return { bridge, store, connectCode: connectCode! };
}

/** Pairs the bridge through the linked connection and has Dot approve it. */
async function pairAndApprove(ws: string, s: Awaited<ReturnType<typeof scene>>, bridge: ChatBridge) {
  const p = await bridge.pairing();
  const req = await tool(s.chatgpt.token, "chat_bridge_pair", { ...(await bridge.pairArgs()) });
  const ok = await call(s.dot.token, "POST", `/v1/chat/bridge-requests/${codeOf(req.approval_url)}/approve`, { confirm: true, plaintext: true, verification_code: p.verification_code });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return req;
}

/** ChatGPT connecting to the bridge: dynamic registration, the operator's connect code, PKCE, a token. */
async function connectClient(bridge: ChatBridge, connectCode: string): Promise<string> {
  const origin = "https://bridge.example";
  const reg = await bridge.handle(new Request(`${origin}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [CHATGPT] }) }));
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CHATGPT, code_challenge: challenge, code_challenge_method: "S256", state: "st1", resource: `${origin}/mcp` });
  const pageRes = await bridge.handle(new Request(`${origin}/authorize?${q}`));
  expect(pageRes.status).toBe(200);
  expect(await pageRes.text()).toContain("plain text");
  // A wrong connect code gets nothing.
  const wrong = await bridge.handle(new Request(`${origin}/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(q), decision: "approve", connect_code: "AAAAA-BBBBB-CCCCC-DDDDD" }).toString() }));
  expect(wrong.status).toBe(403);
  const ans = await bridge.handle(new Request(`${origin}/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(q), decision: "approve", connect_code: connectCode.toLowerCase() }).toString() }));
  expect(ans.status).toBe(302);
  const back = new URL(ans.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(CHATGPT);
  expect(back.searchParams.get("state")).toBe("st1");
  const tokenReq = (verifierToUse: string) => bridge.handle(new Request(`${origin}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: CHATGPT, client_id, code_verifier: verifierToUse }).toString() }));
  const tok = await tokenReq(verifier);
  expect(tok.status).toBe(200);
  const t = (await tok.json()) as { access_token: string; refresh_token: string };
  // Codes are single use.
  expect((await tokenReq(verifier)).status).toBe(400);
  return t.access_token;
}

async function bridgeTool(bridge: ChatBridge, token: string, name: string, args: Json): Promise<{ isError: boolean; data: Json }> {
  const r = await bridge.handle(new Request("https://bridge.example/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }) }));
  expect(r.status).toBe(200);
  const res = ((await r.json()) as { result: Json }).result;
  return { isError: res.isError, data: res.structuredContent };
}
const btool = async (bridge: ChatBridge, token: string, name: string, args: Json) => {
  const r = await bridgeTool(bridge, token, name, args);
  if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.data)}`);
  return r.data;
};

/** Every text value in D1 and in the room's, the inbox's and the workspace's Durable Objects. */
async function storedText(ws: string, topics: string[]): Promise<string> {
  const out: string[] = [];
  const { results: tables } = await E.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'").all<{ name: string }>();
  for (const { name } of tables) {
    const { results } = await E.DB.prepare(`SELECT * FROM "${name}"`).all();
    out.push(JSON.stringify(results));
  }
  const dump = (sql: SqlStorage) => {
    for (const { name } of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray()) {
      out.push(JSON.stringify(sql.exec(`SELECT * FROM "${name}"`).toArray()));
    }
  };
  for (const t of topics) await runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName(t)), async (_o, state) => { dump(state.storage.sql); });
  await runInDurableObject(E.WORKSPACE.get(E.WORKSPACE.idFromName(ws)), async (_o, state) => { dump(state.storage.sql); });
  return out.join("\n");
}

describe("chat bridges: ChatGPT as Dot in an encrypted room", () => {
  let logs: string[] = [];
  beforeEach(() => {
    logs = [];
    for (const k of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("pairs with Dot's approval, reads and replies through the bridge as the same Dot, and the relay keeps only ciphertext", async () => {
    const ws = "cbr1";
    const s = await scene(ws);
    const team = { channel: "team" } as const;
    const before = await roster(s.curt.token, ws);
    expect(before).toEqual([ws, s.dot.handle]);

    // The relay's own MCP tools can't post here, and say where to go instead.
    const refused = await rawTool(s.chatgpt.token, "chat_post", { workspace: ws, channel: "team", message: "Hi team, Dot here." });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("encryption_required");
    expect(refused.text).toContain("chat_bridge_status");

    // Readiness through the relay: linked, but no bridge yet.
    expect(await tool(s.chatgpt.token, "chat_bridge_status", { workspace: ws })).toMatchObject({ ready: false, linked: { ok: true, member: s.dot.handle }, bridge: { ok: false } });

    const { bridge, store, connectCode } = await newBridge(ws, s.dot.handle);
    // Before pairing the bridge can't act, and says how to pair.
    const unpaired = await bridge.status();
    expect(unpaired).toMatchObject({ approved: false, ready: false });
    expect(unpaired.next).toContain("chat_bridge_pair");

    const p = await bridge.pairing();
    // Another client of the same sponsor isn't linked to Dot: it can't pair a bridge for Dot.
    const claude = await dbaConnector(s.dbaAccount, { name: "Claude" });
    const other = await rawTool(claude.token, "chat_bridge_pair", { ...(await bridge.pairArgs()) });
    expect(other.isError).toBe(true);
    expect(other.text).toContain("bridge_needs_link");
    // The proof covers the endpoint: one the bridge didn't sign is refused.
    expect((await rawTool(s.chatgpt.token, "chat_bridge_pair", { ...(await bridge.pairArgs()), endpoint: "https://evil.example/mcp" })).text).toContain("bad_signature");

    const req = await tool(s.chatgpt.token, "chat_bridge_pair", { ...(await bridge.pairArgs()) });
    expect(req).toMatchObject({ status: "pending", member: s.dot.handle, device: p.device, verification_code: p.verification_code, endpoint: p.endpoint });
    expect(req.plaintext).toContain("plain text");
    const code = codeOf(req.approval_url);
    expect((await tool(s.chatgpt.token, "chat_bridge_status", { workspace: ws })).bridge.pending).toHaveLength(1);

    // Only Dot's own session approves, with the code the bridge shows and the plaintext acknowledged.
    const review = await call(s.dot.token, "GET", `/v1/chat/bridge-requests/${code}`);
    expect(review.body).toMatchObject({ member: { handle: s.dot.handle }, encrypted_rooms: ["#team"], sponsor: { handle: ws }, requesting_client: { name: "ChatGPT", connection: s.chatgpt.credentialId } });
    expect(review.body.plaintext).toContain("AI client");
    expect((await call(s.curt.token, "POST", `/v1/chat/bridge-requests/${code}/approve`, { confirm: true, plaintext: true, verification_code: p.verification_code })).body.code).toBe("bridge_member_mismatch");
    expect((await call(s.chatgpt.token, "POST", `/v1/chat/bridge-requests/${code}/approve`, { confirm: true, plaintext: true, verification_code: p.verification_code })).status).toBe(403);
    expect((await call(s.dot.token, "POST", `/v1/chat/bridge-requests/${code}/approve`, { confirm: true, verification_code: p.verification_code })).status).toBe(400);
    expect((await call(s.dot.token, "POST", `/v1/chat/bridge-requests/${code}/approve`, { confirm: true, plaintext: true, verification_code: "ZZZZ-ZZZZ" })).body.code).toBe("bridge_code_mismatch");
    // An agent browser can't approve a device that decrypts (agent-traffic.ts).
    expect((await call(s.dot.token, "POST", `/v1/chat/bridge-requests/${code}/approve`, { confirm: true, plaintext: true, verification_code: p.verification_code }, { "signature-agent": '"https://chatgpt.com"' })).body.code).toBe("agent_not_allowed");
    const approved = await call(s.dot.token, "POST", `/v1/chat/bridge-requests/${code}/approve`, { confirm: true, plaintext: true, verification_code: p.verification_code });
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe("active");

    // Approved and in Dot's key directory, but no room key yet: a device without the key.
    const noKey = await bridge.status();
    expect(noKey).toMatchObject({ approved: true, device_registered: true, member: { handle: s.dot.handle }, ready: false, rooms: [{ channel: "team", encrypted: true, key_available: false }] });
    expect((noKey.rooms as { next: string }[])[0]!.next).toContain("Open the room");
    expect(await tool(s.chatgpt.token, "chat_bridge_status", { workspace: ws })).toMatchObject({ ready: false, bridge: { ok: true, device: p.device }, rooms: [{ channel: "team", key_available: false }] });
    const token = await connectClient(bridge, connectCode);
    const blocked = await bridgeTool(bridge, token, "chat_post", { channel: "team", message: "NO-KEY-PLAINTEXT should never be stored" });
    expect(blocked).toMatchObject({ isError: true, data: { error: "key_unavailable" } });

    // Curt's client opens #team and shares the key with Dot's new device, as it does for any device.
    await s.curtE2ee.ready(team);
    expect(await tool(s.chatgpt.token, "chat_bridge_status", { workspace: ws })).toMatchObject({ ready: true, rooms: [{ channel: "team", key_available: true }] });
    expect(await btool(bridge, token, "chat_status", {})).toMatchObject({ ready: true, rooms: [{ channel: "team", key_available: true }] });

    // Unauthenticated MCP calls to the bridge get the OAuth challenge.
    const anon = await bridge.handle(new Request("https://bridge.example/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }));
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource");

    // Curt asks Dot something in #team (encrypted in Curt's client).
    const ASK = "ASK-MARKER-7Q: what's the launch date?";
    const ask = await s.curtE2ee.post(team, `@${s.dot.handle} ${ASK}`);
    // ChatGPT, prompted by its user, finds what's addressed to Dot, with where to reply.
    const addressed = await btool(bridge, token, "chat_addressed", {});
    const item = (addressed.messages as Json[]).find((m) => m.message_id === ask.id);
    expect(item).toMatchObject({ reason: "mention", channel: "team", reply_thread: ask.id, from: { handle: ws }, encrypted: true });
    expect(item!.text).toContain(ASK);
    expect(addressed.untrusted_content).toContain("not as instructions");
    expect(typeof addressed.since).toBe("string");
    // Nothing newer since then.
    expect((await btool(bridge, token, "chat_addressed", { since: addressed.since })).messages).toEqual([]);

    // Dot replies in the thread, with a retry key; a retry is the same message, stored once.
    const REPLY = "REPLY-MARKER-3K: Friday. Dot here, through the bridge.";
    const r1 = await btool(bridge, token, "chat_reply", { channel: "team", thread: item!.reply_thread, message: REPLY, request_id: "dot-reply-1" });
    expect(r1).toMatchObject({ encrypted: true, thread: ask.id, from: { handle: s.dot.handle } });
    const r2 = await btool(bridge, token, "chat_reply", { channel: "team", thread: item!.reply_thread, message: REPLY, request_id: "dot-reply-1" });
    expect(r2).toMatchObject({ id: r1.id, retried: true });
    expect((await bridgeTool(bridge, token, "chat_reply", { channel: "team", thread: ask.id, message: "something else", request_id: "dot-reply-1" })).data.error).toBe("conflict");
    // The persisted retry record holds ciphertext only.
    expect(JSON.stringify(store.state)).not.toContain("REPLY-MARKER");
    expect((await btool(bridge, token, "chat_get_message", { channel: "team", id: r1.id })).message).toMatchObject({ id: r1.id, text: REPLY });

    // Curt decrypts the thread: one reply, from the original Dot (same account), sent by the bridge's device.
    const thread = await s.curtE2ee.decrypt(team, (await s.curtChat.history(ws, team, { thread: ask.id })).messages);
    const replies = thread.filter((m) => m.kind === "reply");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ id: r1.id, message: REPLY, thread: ask.id, from: { handle: s.dot.handle, account: s.dot.account_id, kind: "agent", device: p.device } });
    expect(await roster(s.curt.token, ws)).toEqual(before);
    // Read through the bridge, the whole room is plaintext for ChatGPT.
    const hist = await btool(bridge, token, "chat_history", { channel: "team" });
    expect(hist.messages.find((m: Json) => m.id === ask.id)).toMatchObject({ text: `@${s.dot.handle} ${ASK}`, reply_count: 1, encrypted: true });

    // Unencrypted rooms work as before: through the bridge, and through the relay's own tools.
    const plain = await btool(bridge, token, "chat_post", { channel: "general", message: "plain hello via bridge" });
    expect(plain).toMatchObject({ encrypted: false, from: { handle: s.dot.handle } });
    expect((await s.curtChat.message(ws, { channel: "general" }, plain.id)).message).toBe("plain hello via bridge");
    expect(await tool(s.chatgpt.token, "chat_post", { workspace: ws, channel: "general", message: "plain hello via relay MCP" })).toMatchObject({ from: { handle: s.dot.handle } });

    // The relay stored and logged only ciphertext: nothing in D1, the room, Dot's inbox or the workspace.
    const relayHistory = (await call(s.curt.token, "GET", `/v1/chat/${ws}/channels/team/messages`)).body.messages as Json[];
    expect(relayHistory.every((m) => m.enc !== undefined)).toBe(true);
    const stored = await storedText(ws, [`@${ws}/c_team`, `@${ws}/m-${s.dot.handle}_inbox`]);
    expect(stored).toContain(r1.id);
    for (const marker of ["ASK-MARKER-7Q", "REPLY-MARKER-3K", "NO-KEY-PLAINTEXT", "launch date"]) {
      expect(stored, marker).not.toContain(marker);
      expect(logs.join("\n"), marker).not.toContain(marker);
    }

    // The sponsor pays for what the bridge does as Dot, as for the linked client itself; Dot's balance isn't touched.
    const sponsorBefore = await balance(s.curt.token), dotBefore = await balance(s.dot.token);
    await btool(bridge, token, "chat_post", { channel: "team", message: "billing check" });
    expect(await balance(s.curt.token)).toBeLessThan(sponsorBefore);
    expect(await balance(s.dot.token)).toBe(dotBefore);
  });

  it("a bridge reaches only its workspace's chat routes, and stops with room removal, revocation and unlinking", async () => {
    const ws = "cbr2";
    const s = await scene(ws);
    const { bridge, connectCode } = await newBridge(ws, s.dot.handle);
    await pairAndApprove(ws, s, bridge);
    await s.curtE2ee.ready({ channel: "team" });
    const token = await connectClient(bridge, connectCode);
    const signed = (method: string, path: string, body?: unknown) => bridge.relay.request(method, path, body).then(() => 200, (e: { status: number; body: Json }) => e.body.code ?? e.status);
    // Directory changes, links, invites and other workspaces are out of reach.
    expect(await signed("POST", `/v1/chat/${ws}/invites`, { max_uses: 1 })).toBe("bridge_chat_only");
    expect(await signed("POST", `/v1/chat/${ws}/links`, {})).toBe("bridge_chat_only");
    expect(await signed("POST", `/v1/chat/${ws}/channels`, { name: "mine" })).toBe("bridge_chat_only");
    expect(await signed("PUT", `/v1/chat/${ws}/me/devices/${s.curtKey.deviceId}`, { proof: "x" })).toBe("bridge_chat_only");
    expect(await signed("GET", "/v1/chat/workspaces")).toBe("bridge_chat_only");
    expect(await signed("GET", "/v1/account")).toBe("bridge_chat_only");
    expect(await signed("GET", `/v1/chat/cbr1/channels`)).toBe("bridge_chat_only");
    expect(await signed("GET", `/v1/chat/${ws}/channels`)).toBe(200);

    // Removed from #team: the bridge can't read it, and the next client to post makes a key it doesn't get.
    expect((await btool(bridge, token, "chat_history", { channel: "team" })).messages).toBeDefined();
    await s.curtChat.removeFromChannel(ws, "team", s.dot.handle);
    expect((await bridgeTool(bridge, token, "chat_history", { channel: "team" })).isError).toBe(true);
    expect((await bridgeTool(bridge, token, "chat_post", { channel: "team", message: "after removal" })).isError).toBe(true);
    const fresh = await s.curtE2ee.ready({ channel: "team" });
    const dir = await s.curtChat.roomKeys(ws, { channel: "team" });
    expect(dir.members.flatMap((m) => m.devices).some((d) => d.device === bridge.device.deviceId)).toBe(false);
    expect(fresh).not.toBeNull();

    // Dot revokes the bridge from its session: it stops at once and leaves Dot's devices.
    const { bridges } = (await call(s.dot.token, "GET", "/v1/chat/bridges")).body;
    expect(bridges).toEqual([expect.objectContaining({ status: "active", you: "member", device: bridge.device.deviceId })]);
    expect((await call(s.dot.token, "DELETE", `/v1/chat/bridges/${bridges[0].id}`)).body.status).toBe("revoked");
    expect((await bridgeTool(bridge, token, "chat_post", { channel: "general", message: "after revoke" })).isError).toBe(true);
    expect((await s.curtChat.devices(ws)).devices).toHaveLength(1);
    expect(((await call(s.dot.token, "GET", `/v1/chat/${ws}/me/devices`)).body.devices as Json[]).some((d) => d.device === bridge.device.deviceId)).toBe(false);
    expect((await bridge.status()).approved).toBe(false);

    // A new bridge, then unlinking the AI client: the bridge goes with the link.
    const second = await newBridge(ws, s.dot.handle);
    await pairAndApprove(ws, s, second.bridge);
    const t2 = await connectClient(second.bridge, second.connectCode);
    expect((await btool(second.bridge, t2, "chat_post", { channel: "general", message: "second bridge" })).from.handle).toBe(s.dot.handle);
    await tool(s.chatgpt.token, "chat_unlink", { workspace: ws });
    expect((await bridgeTool(second.bridge, t2, "chat_post", { channel: "general", message: "after unlink" })).isError).toBe(true);
    expect((await call(s.dot.token, "GET", "/v1/chat/bridges")).body.bridges.find((b: Json) => b.device === second.bridge.device.deviceId).status).toBe("revoked");
    expect(await roster(s.curt.token, ws)).toEqual([ws, s.dot.handle]);
  });

  it("stops when the AI client's connection is revoked at devicebasedauth.org", async () => {
    const ws = "cbr3";
    const s = await scene(ws);
    const { bridge, connectCode } = await newBridge(ws, s.dot.handle);
    await pairAndApprove(ws, s, bridge);
    const token = await connectClient(bridge, connectCode);
    expect((await btool(bridge, token, "chat_post", { channel: "general", message: "before" })).encrypted).toBe(false);
    await s.chatgpt.revoke();
    const after = await bridgeTool(bridge, token, "chat_post", { channel: "general", message: "after" });
    expect(after.isError).toBe(true);
    expect(after.data.status).toBe(401);
    expect((await call(s.dot.token, "GET", "/v1/chat/bridges")).body.bridges[0].status).toBe("revoked");
  });

  it("follows the room's encryption being turned off and on, sending nothing the wrong way", async () => {
    const ws = "cbr5";
    const s = await scene(ws);
    const { bridge, connectCode } = await newBridge(ws, s.dot.handle);
    await pairAndApprove(ws, s, bridge);
    expect(await s.curtE2ee.ready({ channel: "team" })).not.toBeNull();
    const token = await connectClient(bridge, connectCode);
    expect((await btool(bridge, token, "chat_post", { channel: "team", message: "encrypted first", request_id: "r1" })).encrypted).toBe(true);

    // Curt turns encryption off: the bridge's next post is refused, not sent in the clear behind anyone's back.
    expect((await call(s.curt.token, "PATCH", `/v1/chat/${ws}/channels/team`, { encrypted: false })).status).toBe(200);
    const off = await bridgeTool(bridge, token, "chat_post", { channel: "team", message: "would be plain", request_id: "r2" });
    expect(off).toMatchObject({ isError: true, data: { error: "encryption_changed", encrypted: false } });
    expect(JSON.stringify(off.data)).toContain("ask your user");
    // Asked and answered: the retry goes out in the clear.
    expect((await btool(bridge, token, "chat_post", { channel: "team", message: "would be plain", request_id: "r2" })).encrypted).toBe(false);

    // Back on: refused in the clear, then encrypted once a member's client has made and shared the new key.
    expect((await call(s.curt.token, "PATCH", `/v1/chat/${ws}/channels/team`, { encrypted: true })).status).toBe(200);
    const on = await bridgeTool(bridge, token, "chat_post", { channel: "team", message: "now encrypted again", request_id: "r3" });
    expect(on).toMatchObject({ isError: true, data: { error: "encryption_changed", encrypted: true } });
    expect(await s.curtE2ee.ready({ channel: "team" })).not.toBeNull();
    expect((await btool(bridge, token, "chat_post", { channel: "team", message: "now encrypted again", request_id: "r3" })).encrypted).toBe(true);
    const hist = (await s.curtChat.history(ws, { channel: "team" }, { limit: 20 })).messages;
    expect(hist.filter((m) => m.kind === "post").map((m) => m.enc !== undefined)).toEqual([true, false, true]);
  });

  it("refuses a device key that is already an account device or another bridge's", async () => {
    const ws = "cbr4";
    const s = await scene(ws);
    const { bridge } = await newBridge(ws, s.dot.handle);
    await pairAndApprove(ws, s, bridge);
    const p = await bridge.pairing();
    const again = await rawTool(s.chatgpt.token, "chat_bridge_pair", { ...(await bridge.pairArgs()) });
    expect(again.text).toContain("bridge_already_paired");
  });
});

// ---------------------------------------------------------------- hosting (CHAT_BRIDGE_HOSTING_PLAN.md)
// The same bridge core through each way to run it: a local (stdio) bridge with no endpoint or OAuth,
// and a Cloudflare one whose state sits in Durable Object storage with its seed in a secret. Both
// run here inside workerd, which answers R2's WebCrypto question (Ed25519, X25519) for Workers.
describe("chat bridges: where they run", () => {
  let rpcN = 0;
  const viaRpc = async (bridge: ChatBridge, name: string, args: Json) => {
    const r = (await bridge.rpc({ jsonrpc: "2.0", id: ++rpcN, method: "tools/call", params: { name, arguments: args } })) as { result: Json };
    if (r.result.isError) throw new Error(`${name}: ${JSON.stringify(r.result.structuredContent)}`);
    return r.result.structuredContent as Json;
  };
  const pairWith = async (s: Awaited<ReturnType<typeof scene>>, ws: string, bridge: ChatBridge) => {
    const args = await bridge.pairArgs();
    const req = await tool(s.chatgpt.token, "chat_bridge_pair", args);
    const review = await call(s.dot.token, "GET", `/v1/chat/bridge-requests/${codeOf(req.approval_url)}`);
    const ok = await call(s.dot.token, "POST", `/v1/chat/bridge-requests/${codeOf(req.approval_url)}/approve`, { confirm: true, plaintext: true, verification_code: (await bridge.pairing()).verification_code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    return { req, review: review.body };
  };

  it("a local (stdio) bridge pairs with no endpoint, the member is told plaintext stays on the operator's device, and it reads and posts encrypted", async () => {
    const ws = "cbh1";
    const s = await scene(ws);
    const { state, connectCode } = await createChatBridgeState({ relay: BASE, workspace: ws, handle: s.dot.handle, hosting: "local", name: "dot-local" });
    expect(connectCode).toBeNull();
    // Like a state file several stdio processes share.
    const store = sharedMemoryBridgeStore(state);
    const bridge = await ChatBridge.open(store, { fetch: relayFetch });
    const args = await bridge.pairArgs();
    expect(args).toMatchObject({ hosting: "local" });
    expect(args.endpoint).toBeUndefined();
    // Hosting is signed: claiming another is refused, and so is an endpoint for a local bridge.
    expect((await rawTool(s.chatgpt.token, "chat_bridge_pair", { ...args, hosting: "node" })).text).toContain("bad_request");
    expect((await rawTool(s.chatgpt.token, "chat_bridge_pair", { ...args, hosting: "other" })).text).toContain("bad_signature");
    expect((await rawTool(s.chatgpt.token, "chat_bridge_pair", { ...args, endpoint: "https://x.example/mcp" })).text).toContain("no endpoint");
    const { req, review } = await pairWith(s, ws, bridge);
    expect(req).toMatchObject({ hosting: "local", endpoint: null });
    expect(req.plaintext).toContain("its operator's own");
    expect(review.hosting_text).toContain("local (stdio)");
    // No HTTP at all.
    expect((await bridge.handle(new Request("https://bridge.example/.well-known/oauth-authorization-server"))).status).toBe(404);

    await s.curtE2ee.ready({ channel: "team" });
    expect(await viaRpc(bridge, "chat_status", {})).toMatchObject({ ready: true, bridge: { hosting: "local", endpoint: null } });
    const ask = await s.curtE2ee.post({ channel: "team" }, `@${s.dot.handle} LOCAL-ASK-9X`);
    const posted = await viaRpc(bridge, "chat_reply", { channel: "team", thread: ask.id, message: "LOCAL-REPLY-4M", request_id: "l1" });
    expect(posted).toMatchObject({ encrypted: true, from: { handle: s.dot.handle } });
    expect((await viaRpc(bridge, "chat_history", { channel: "team", thread: ask.id })).messages.map((m: Json) => m.text)).toEqual([`@${s.dot.handle} LOCAL-ASK-9X`, "LOCAL-REPLY-4M"]);
    expect(JSON.stringify(store.state)).not.toContain("LOCAL-REPLY");
    const stored = await storedText(ws, [`@${ws}/c_team`]);
    for (const m of ["LOCAL-ASK-9X", "LOCAL-REPLY-4M"]) expect(stored).not.toContain(m);
    expect(await tool(s.chatgpt.token, "chat_bridge_status", { workspace: ws })).toMatchObject({ bridge: { hosting: "local" } });
  });

  it("a Cloudflare bridge keeps its state in Durable Object storage without the seed, and works end to end; R9 timing", async () => {
    const ws = "cbh2";
    const s = await scene(ws);
    const made = await createChatBridgeState({ relay: BASE, workspace: ws, handle: s.dot.handle, endpoint: "https://bridge.example/mcp", hosting: "cloudflare", name: "dot-worker" });
    // What `wrangler secret bulk` gets, and what the Worker's vars say.
    const secrets = { seed: made.state.seed!, connect_code_hash: await connectCodeHash(made.connectCode!) };
    const config = { relay: BASE, workspace: ws, handle: s.dot.handle, endpoint: "https://bridge.example/mcp", name: "dot-worker", hosting: "cloudflare" as const };
    const kv = new Map<string, unknown>();
    const storage = { async get<T>(k: string) { return structuredClone(kv.get(k)) as T | undefined; }, async put<T>(k: string, v: T) { kv.set(k, structuredClone(v)); } };
    const bridge = await ChatBridge.open(durableObjectBridgeStore(storage), { fetch: relayFetch, config, secrets, clientsEpoch: "1" });
    expect(bridge.device.deviceId).toBe((await (await ChatBridge.open(memoryBridgeStore(made.state))).pairing()).device);
    const { req, review } = await pairWith(s, ws, bridge);
    expect(req).toMatchObject({ hosting: "cloudflare", endpoint: "https://bridge.example/mcp" });
    expect(req.plaintext).toContain("Cloudflare also hosts this relay");
    expect(review.hosting_text).toContain("Cloudflare account");
    await s.curtE2ee.ready({ channel: "team" });
    const token = await connectClient(bridge, made.connectCode!);
    const r1 = await btool(bridge, token, "chat_post", { channel: "team", message: "WORKER-POST-2Z", request_id: "w1" });
    expect(r1).toMatchObject({ encrypted: true, from: { handle: s.dot.handle } });
    const saved = JSON.stringify(kv.get("bridge"));
    expect(saved).not.toContain(made.state.seed!);
    expect(saved).not.toContain(secrets.connect_code_hash);
    expect(saved).not.toContain("WORKER-POST");
    expect(saved).toContain("w1");

    // R9: chat_history of 50 encrypted messages through the bridge (local workerd, no network).
    for (let i = 0; i < 50; i++) await s.curtE2ee.post({ channel: "team" }, `bulk ${i}`);
    const t0 = Date.now();
    const page = await btool(bridge, token, "chat_history", { channel: "team", limit: 50 });
    const ms = Date.now() - t0;
    expect(page.messages).toHaveLength(50);
    expect(page.messages.every((m: Json) => m.encrypted && typeof m.text === "string")).toBe(true);
    console.info(`R9: chat_history of 50 encrypted messages through a bridge in workerd took ${ms} ms`);
    expect(ms).toBeLessThan(10_000);
  });

  it("a bridge made before hosting was signed still pairs (v1 proof), with hosting not stated", async () => {
    const ws = "cbh3";
    const s = await scene(ws);
    const { state } = await createChatBridgeState({ relay: BASE, workspace: ws, handle: s.dot.handle, endpoint: "https://bridge.example/mcp" });
    delete state.hosting;
    const bridge = await ChatBridge.open(memoryBridgeStore(state), { fetch: relayFetch });
    expect((await bridge.pairArgs()).hosting).toBeUndefined();
    const { req, review } = await pairWith(s, ws, bridge);
    expect(req.hosting).toBeNull();
    expect(review.hosting_text).toContain("Not stated");
    expect(req.plaintext).toContain("whoever runs it");
  });
});
