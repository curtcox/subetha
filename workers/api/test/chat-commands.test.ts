// SubEtha Chat commands (spec/chat.md §3.5, CHAT_PLAN.md §3.9, Phase 6): registering commands,
// running them, handlers answering on the command topic, by response URL, as a webhook (Slack's
// form fields) or an MCP server, the mechanisms that gate them, and the built-in commands.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope } from "@subetha/sdk/protocol";
import { renewCommandGrants } from "../src/chat/command-grants.ts";
import type { Env } from "../src/types.ts";
import { hmacSha256Hex } from "../src/crypto.ts";
import { decodeJws } from "../src/vendor/devicebasedauth/jose.js";
import { linkDba } from "./dba.ts";
import { fakeDba } from "./fake-broker.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const OPERATOR = { "x-operator-token": "operator-test", "content-type": "application/json" };
const realFetch = globalThis.fetch;

async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const h = token ? auth(token, { "content-type": "application/json", ...headers }) : { "content-type": "application/json", ...headers };
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed };
}
const operator = (mechanisms: Record<string, string | null>) => SELF.fetch(`${BASE}/v1/chat/operator/policy`, { method: "PUT", headers: OPERATOR, body: JSON.stringify({ mechanisms }) });
const poll = async (token: string, topic: string) => {
  const r = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) });
  return { status: r.status, messages: (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope).filter((m) => m.event === "message") };
};
const history = async (token: string, ws: string, room: string) => (await call(token, "GET", `/v1/chat/${ws}/${room}/messages`)).body.messages as Json[];
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 3000, interval: 25 });

afterEach(async () => {
  vi.unstubAllGlobals();
  await E.DB.prepare("DELETE FROM chat_operator_policy").run();
});

/** A workspace with Bob and a bot member (`<ws>-bot`, role and kind bot). */
async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  const bot = await bootstrap(`${ws}-bot`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  const botInv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { role: "bot", kind: "bot" });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  expect((await call(bot.token, "POST", `/v1/chat/${ws}/join`, { code: botInv.body.code, handle: "deploybot" })).status).toBe(201);
  return { owner, bob, bot };
}

const DEPLOY = {
  description: "Deploy the app",
  args: { type: "object", properties: { env: { type: "string", enum: ["staging", "prod"] }, force: { type: "boolean" } }, required: ["env"] },
  handler: { type: "topic" }, bot: "deploybot",
};

describe("topic commands", () => {
  it("are registered by admins, run by members and answered by their bot on the command topic", async () => {
    const { owner, bob, bot } = await workspace("cmd1");
    await operator({ user_commands: "allow" });
    // Members can't register workspace commands; built-in names are taken.
    expect((await call(bob.token, "PUT", "/v1/chat/cmd1/commands/deploy", DEPLOY)).status).toBe(403);
    expect((await call(owner.token, "PUT", "/v1/chat/cmd1/commands/remind", { ...DEPLOY })).status).toBe(409);
    expect((await call(owner.token, "PUT", "/v1/chat/cmd1/commands/deploy", { ...DEPLOY, bot: "bob" })).status).toBe(403);
    const reg = await call(owner.token, "PUT", "/v1/chat/cmd1/commands/deploy", DEPLOY);
    expect(reg.status).toBe(200);
    expect(reg.body).toMatchObject({ name: "deploy", usage: "<staging|prod> [force]", topic: "@cmd1/k_deploy", bot: "deploybot", channel: null, handler: { type: "topic" } });
    expect(reg.body.secret).toMatch(/^whsec_/);
    const list = await call(bob.token, "GET", "/v1/chat/cmd1/commands");
    expect(list.body.commands.map((c: Json) => c.name)).toEqual(["deploy"]);
    expect(list.body.commands[0].secret).toBeUndefined();
    expect(list.body.system.map((c: Json) => c.name)).toContain("remind");

    // Bob runs it; bad arguments get the usage.
    expect((await call(bob.token, "POST", "/v1/chat/cmd1/channels/general/commands", { text: "/deploy moon" })).body.message).toMatch(/usage: \/deploy <staging\|prod> \[force\].*env must be one of/);
    expect((await call(bob.token, "POST", "/v1/chat/cmd1/channels/general/commands", { text: "/nope" })).status).toBe(404);
    const ran = await call(bob.token, "POST", "/v1/chat/cmd1/channels/general/commands", { text: "/deploy prod force=yes" });
    expect(ran.status).toBe(200);
    expect(ran.body).toMatchObject({ command: "deploy", handler: "topic" });
    const id = ran.body.id as string;

    // The bot reads the invocation on the command topic; Bob can't.
    const k = await poll(bot.token, "@cmd1/k_deploy");
    expect(k.messages).toHaveLength(1);
    const cmd = k.messages[0]!;
    expect(cmd).toMatchObject({ id, content_type: "application/json", chat: { v: 1, kind: "command" }, from: { handle: "bob", kind: "human" }, title: "/deploy prod force=yes" });
    const inv = JSON.parse(cmd.message!);
    expect(inv).toMatchObject({ command: "deploy", text: "prod force=yes", args: { env: "prod", force: true }, workspace: "cmd1", room: "c_general", channel: "general", user: "bob" });
    expect(inv.response_url).toMatch(new RegExp(`/v1/chat/cmd1/commands/deploy/responses/${id}\\?sig=[0-9a-f]{64}$`));
    expect((await poll(bob.token, "@cmd1/k_deploy")).status).toBe(403);
    // Only the relay publishes commands; Bob can't answer one.
    expect((await call(bob.token, "POST", "/", { topic: "@cmd1/k_deploy", message: "{\"command\":\"deploy\"}", content_type: "application/json", chat: { v: 1, kind: "command" } })).status).toBe(403);
    expect((await call(bob.token, "POST", `/v1/chat/cmd1/commands/deploy/responses/${id}`, { message: "nope" })).status).toBe(403);

    // An ephemeral answer reaches Bob's inbox only; the channel doesn't see it.
    expect((await call(bot.token, "POST", `/v1/chat/cmd1/commands/deploy/responses/${id}`, { message: "Deploying **prod**…" })).status).toBe(201);
    await until(async () => {
      const inbox = await poll(bob.token, "@cmd1/m-bob_inbox");
      const n = inbox.messages.find((m) => m.chat?.reason === "response");
      expect(n).toMatchObject({ title: "/deploy · @deploybot", message: "Deploying **prod**…", content_type: "text/x-subetha-markdown", priority: 2, chat: { kind: "notify", reason: "response", room: "c_general", command: id, by: "deploybot" } });
    });
    // An in-channel answer, published straight to the topic (as a bot on MQTT would), is posted as the bot.
    const pub = await call(bot.token, "POST", "/", { topic: "@cmd1/k_deploy", message: "Deployed prod 🚀", chat: { v: 1, kind: "response", target: id, visibility: "in_channel" } });
    expect(pub.status).toBe(200);
    await until(async () => {
      const h = await history(owner.token, "cmd1", "channels/general");
      expect(h.find((m) => m.message === "Deployed prod 🚀")).toMatchObject({ kind: "post", from: { handle: "deploybot", kind: "bot" } });
    });
    expect((await history(owner.token, "cmd1", "channels/general")).some((m) => String(m.message).includes("Deploying"))).toBe(false);

    // The response URL needs no credential, but its signature.
    expect((await call(null, "POST", `/v1/chat/cmd1/commands/deploy/responses/${id}?sig=${"0".repeat(64)}`, { text: "forged" })).status).toBe(403);
    const url = new URL(inv.response_url);
    expect((await call(null, "POST", `${url.pathname}${url.search}`, { text: "Done", response_type: "ephemeral" })).status).toBe(201);
    // At most five responses to a command.
    for (let i = 0; i < 2; i++) expect((await call(bot.token, "POST", `/v1/chat/cmd1/commands/deploy/responses/${id}`, { message: `step ${i}` })).status).toBe(201);
    expect((await call(bot.token, "POST", `/v1/chat/cmd1/commands/deploy/responses/${id}`, { message: "too many" })).status).toBe(409);
    // Responses only answer commands, on command topics.
    expect((await call(bot.token, "POST", "/", { topic: "@cmd1/c_general", message: "x", chat: { v: 1, kind: "response", target: id } })).status).toBe(400);

    // Deleting it removes the topic.
    expect((await call(owner.token, "DELETE", "/v1/chat/cmd1/commands/deploy")).status).toBe(200);
    expect((await call(bob.token, "POST", "/v1/chat/cmd1/channels/general/commands", { text: "/deploy prod" })).status).toBe(404);
  });

  it("can be limited to a channel, run in threads, and answered in the thread", async () => {
    const { owner, bob, bot } = await workspace("cmd2");
    await operator({ user_commands: "allow" });
    expect((await call(owner.token, "POST", "/v1/chat/cmd2/channels", { name: "ops" })).status).toBe(201);
    expect((await call(bob.token, "POST", "/v1/chat/cmd2/channels/ops/members", {})).status).toBe(201);
    expect((await call(owner.token, "PUT", "/v1/chat/cmd2/commands/status", { description: "Status", handler: { type: "topic" }, bot: "deploybot", channel: "ops" })).status).toBe(200);
    expect((await call(bob.token, "POST", "/v1/chat/cmd2/channels/general/commands", { text: "/status" })).status).toBe(404);
    const root = await call(bob.token, "POST", "/v1/chat/cmd2/channels/ops/messages", { message: "is prod ok?" });
    const ran = await call(bob.token, "POST", "/v1/chat/cmd2/channels/ops/commands", { text: "/status", thread: root.body.id });
    expect(ran.status).toBe(200);
    expect(JSON.parse((await poll(bot.token, "@cmd2/k_status")).messages[0]!.message!)).toMatchObject({ room: "c_ops", thread: root.body.id, args: {} });
    expect((await call(bot.token, "POST", `/v1/chat/cmd2/commands/status/responses/${ran.body.id}`, { message: "all green", visibility: "in_channel" })).status).toBe(201);
    await until(async () => {
      const t = (await call(bob.token, "GET", `/v1/chat/cmd2/channels/ops/messages?thread=${root.body.id}`)).body.messages as Json[];
      expect(t.find((m) => m.message === "all green")).toMatchObject({ kind: "reply", thread: root.body.id, from: { handle: "deploybot" } });
    });
    expect((await call(bob.token, "GET", "/v1/chat/cmd2/commands?channel=general")).body.commands).toEqual([]);
  });
});

describe("mechanisms", () => {
  it("gate registering and running commands, with every member's consent for a workspace opt-in", async () => {
    const { owner, bob, bot } = await workspace("cmd3");
    // user_commands is off by default: registering works, running doesn't.
    expect((await call(owner.token, "PUT", "/v1/chat/cmd3/commands/deploy", DEPLOY)).status).toBe(200);
    const off = await call(bob.token, "POST", "/v1/chat/cmd3/channels/general/commands", { text: "/deploy prod" });
    expect(off.status).toBe(403);
    expect(off.body).toMatchObject({ error: "mechanism_off", mechanism: "user_commands" });
    // The workspace turns it on: it applies once every member has accepted.
    expect((await call(owner.token, "PUT", "/v1/chat/cmd3/policy", { mechanisms: { user_commands: "allow" } })).status).toBe(200);
    expect((await call(bob.token, "POST", "/v1/chat/cmd3/channels/general/commands", { text: "/deploy prod" })).body.message).toMatch(/every member has accepted/);
    for (const t of [bob.token, bot.token]) expect((await call(t, "POST", "/v1/chat/cmd3/policy/consent", { mechanisms: ["user_commands"] })).status).toBe(200);
    expect((await call(bob.token, "POST", "/v1/chat/cmd3/channels/general/commands", { text: "/deploy prod" })).status).toBe(200);
    // An operator forbid stops both.
    await operator({ user_commands: "forbid" });
    expect((await call(bob.token, "POST", "/v1/chat/cmd3/channels/general/commands", { text: "/deploy prod" })).status).toBe(403);
    expect((await call(owner.token, "PUT", "/v1/chat/cmd3/commands/other", DEPLOY)).body).toMatchObject({ error: "mechanism_off", locked: true });
  });
});

describe("webhook and MCP handlers", () => {
  it("POSTs Slack's slash-command form, signed, and posts its answer", async () => {
    const { owner, bob } = await workspace("cmd4");
    await operator({ webhook_commands: "allow" });
    expect((await call(owner.token, "PUT", "/v1/chat/cmd4/commands/weather", { description: "Weather", handler: { type: "webhook", url: "http://10.0.0.1/hook" } })).status).toBe(400);
    const reg = await call(owner.token, "PUT", "/v1/chat/cmd4/commands/weather", { description: "Weather", handler: { type: "webhook", url: "https://hooks.example.com/weather" } });
    expect(reg.status).toBe(200);
    const secret = reg.body.secret as string;
    let seen: { url: string; headers: Headers; body: string } | null = null;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://hooks.example.com/")) return realFetch(input, init);
      seen = { url, headers: new Headers(init?.headers), body: String(init?.body) };
      return new Response(JSON.stringify({ response_type: "in_channel", text: "It's *sunny* in Oslo" }), { headers: { "content-type": "application/json" } });
    });
    const ran = await call(bob.token, "POST", "/v1/chat/cmd4/channels/general/commands", { text: "/weather Oslo" });
    expect(ran.status).toBe(200);
    expect(ran.body).toMatchObject({ handler: "webhook", response: { message: "It's *sunny* in Oslo", visibility: "in_channel" } });
    const form = new URLSearchParams(seen!.body);
    expect(Object.fromEntries(form)).toMatchObject({ command: "/weather", text: "Oslo", user_name: "bob", channel_id: "c_general", channel_name: "general", team_id: "cmd4", trigger_id: ran.body.id });
    expect(form.get("response_url")).toContain(`/v1/chat/cmd4/commands/weather/responses/${ran.body.id}?sig=`);
    const [t, v1] = seen!.headers.get("x-subetha-signature")!.split(",").map((x) => x.split("=")[1]!);
    expect(v1).toBe(await hmacSha256Hex(secret, `${t}.${seen!.body}`));
    // The answer is posted as the command's bot (here, the admin who registered it).
    await until(async () => {
      const h = await history(bob.token, "cmd4", "channels/general");
      expect(h.find((m) => m.message === "It's *sunny* in Oslo")).toMatchObject({ from: { handle: "cmd4" } });
    });
    // A failing handler is reported to the person who ran it.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith("https://hooks.example.com/") ? new Response("boom", { status: 500 }) : realFetch(input, init));
    expect((await call(bob.token, "POST", "/v1/chat/cmd4/channels/general/commands", { text: "/weather" })).body.error).toBe("/weather: the handler answered HTTP 500");
  });

  it("calls a tool on an MCP server and gives its answer to the person who ran it", async () => {
    const { owner, bob } = await workspace("cmd5");
    await operator({ mcp_commands: "allow" });
    const reg = await call(owner.token, "PUT", "/v1/chat/cmd5/commands/lookup", {
      description: "Look up a ticket", args: { type: "object", properties: { ticket: { type: "integer" } }, required: ["ticket"] },
      handler: { type: "mcp", url: "https://mcp.example.com/mcp", tool: "get_ticket", token: "mcp-secret" },
    });
    expect(reg.status).toBe(200);
    expect(JSON.stringify(reg.body)).not.toContain("mcp-secret");
    const calls: Json[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("https://mcp.example.com/")) return realFetch(input, init);
      const h = new Headers(init?.headers);
      const msg = JSON.parse(String(init?.body)) as Json;
      calls.push({ method: msg.method, auth: h.get("authorization"), session: h.get("mcp-session-id"), params: msg.params });
      if (msg.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } }), { headers: { "content-type": "application/json", "mcp-session-id": "s1" } });
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
      // Streamable HTTP may answer with an event stream.
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `Ticket ${msg.params.arguments.ticket}: open` }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const ran = await call(bob.token, "POST", "/v1/chat/cmd5/channels/general/commands", { text: "/lookup 42" });
    expect(ran.body).toMatchObject({ handler: "mcp", response: { message: "Ticket 42: open", visibility: "ephemeral" } });
    expect(calls.map((c) => c.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls[2]).toMatchObject({ auth: "Bearer mcp-secret", session: "s1", params: { name: "get_ticket", arguments: { ticket: 42 } } });
    await until(async () => {
      const inbox = await poll(bob.token, "@cmd5/m-bob_inbox");
      expect(inbox.messages.find((m) => m.chat?.reason === "response")?.message).toBe("Ticket 42: open");
    });
  });
});

describe("devicebasedauth.org grants for MCP commands", () => {
  /** A workspace whose /status command calls an MCP server; the grant isn't started. */
  async function statusCommand(ws: string) {
    const { owner, bob } = await workspace(ws);
    await operator({ mcp_commands: "allow" });
    await linkDba(owner.account_id);
    expect((await call(owner.token, "PUT", `/v1/chat/${ws}/commands/status`, {
      description: "Check deploy status", handler: { type: "mcp", url: "https://mcp-dba.example.com/mcp", tool: "deploy_status" },
    })).status).toBe(200);
    const broker = fakeDba();
    const dbaFetch = globalThis.fetch;
    const mcpCalls: { method: string; auth: string | null; dpop: string | null }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://mcp-dba.example.com/")) return dbaFetch(input, init);
      const h = new Headers(init?.headers);
      const msg = JSON.parse(String(init?.body)) as Json;
      mcpCalls.push({ method: msg.method, auth: h.get("authorization"), dpop: h.get("dpop") });
      if (msg.method === "initialize") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } } });
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "All green" }] } });
    });
    const grant = `/v1/chat/${ws}/commands/status/grant`;
    return {
      owner, bob, broker, mcpCalls, grant,
      approve: async () => { await call(owner.token, "POST", grant, {}); return call(owner.token, "POST", `${grant}/finish`, {}); },
      run: async () => (await call(bob.token, "POST", `/v1/chat/${ws}/channels/general/commands`, { text: "/status prod" })).body,
    };
  }

  it("enrolls and uses a grant (DBA + DPoP) for an MCP command handler", async () => {
    const { owner, broker, mcpCalls, grant, run } = await statusCommand("cmd5dba");
    const started = await call(owner.token, "POST", grant, { budget_usd_per_month: 2 });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ state: "pending", audience: "mcp-dba.example.com", action: "mcp:tools:call", resource: "tool:deploy_status", approval_url: expect.stringContaining("/approve.html") });
    const finished = await call(owner.token, "POST", `${grant}/finish`, {});
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ state: "active", credential: { id: expect.any(String) } });

    // Running /status signs every MCP request with DBA + DPoP instead of a static bearer token.
    expect(await run()).toMatchObject({ handler: "mcp", response: { message: "All green", visibility: "ephemeral" } });
    expect(mcpCalls).toHaveLength(3);
    for (const c of mcpCalls) {
      expect(c.auth).toMatch(/^DBA /);
      expect(c.dpop).toBeTruthy();
      const proof = decodeJws(c.dpop!).payload as { htm: string; htu: string };
      expect(proof.htm).toBe("POST");
      expect(proof.htu).toBe("https://mcp-dba.example.com/mcp");
    }

    // Revoking the grant calls DBA revocation and removes it.
    expect((await call(owner.token, "DELETE", grant)).status).toBe(200);
    expect(broker.revoked.length).toBe(1);
    expect((await call(owner.token, "GET", grant)).status).toBe(404);
  });

  it("renews in its last week, and calls nobody once the grant is over", async () => {
    const { owner, broker, mcpCalls, grant, approve, run } = await statusCommand("cmd5renew");
    await approve();
    const setExp = (exp: number) => E.DB.prepare("UPDATE command_credentials SET exp = ? WHERE workspace = 'cmd5renew'").bind(Math.floor(Date.now() / 1000) + exp).run();
    await setExp(86400);
    expect(await renewCommandGrants(E)).toEqual({ renewed: 1, stopped: 0 });
    expect(broker.renewed).toHaveLength(1);
    expect(await run()).toMatchObject({ response: { message: "All green" } });
    const calls = mcpCalls.length;
    await setExp(-10);
    expect(await renewCommandGrants(E)).toEqual({ renewed: 0, stopped: 1 });
    expect((await call(owner.token, "GET", grant)).body).toMatchObject({ state: "expired", last_error: "the credential ended before it could be renewed" });
    expect((await run()).error).toMatch(/grant is over \(expired\)/);
    expect(mcpCalls).toHaveLength(calls);
  });

  it("is revoked when the owner unlinks devicebasedauth.org or deletes the workspace, and is in the account export", async () => {
    const { owner, broker, mcpCalls, grant, approve, run } = await statusCommand("cmd5end");
    await approve();
    const exported = (await call(owner.token, "GET", "/v1/export")).body.command_credentials as Json[];
    expect(exported).toMatchObject([{ workspace: "cmd5end", command: "status", state: "active", access: { audience: "mcp-dba.example.com" } }]);
    expect(exported[0]).not.toHaveProperty("sealed");
    expect((await call(owner.token, "DELETE", "/v1/dba/link")).status).toBe(200);
    expect(broker.revoked).toHaveLength(1);
    expect((await call(owner.token, "GET", grant)).body).toMatchObject({ state: "revoked", last_error: "devicebasedauth.org account unlinked" });
    expect((await run()).error).toMatch(/grant is over \(revoked\)/);
    expect(mcpCalls).toHaveLength(0);

    await linkDba(owner.account_id);
    expect((await approve()).body).toMatchObject({ state: "active" });
    const before = broker.revoked.length;
    expect((await call(owner.token, "DELETE", "/v1/chat/cmd5end")).status).toBe(200);
    expect(broker.revoked).toHaveLength(before + 1);
    expect(await E.DB.prepare("SELECT 1 FROM command_credentials WHERE workspace = 'cmd5end'").first()).toBeNull();
  });
});

describe("built-in commands", () => {
  it("post, set the channel up, remind, open DMs and explain", async () => {
    const { owner, bob } = await workspace("cmd6");
    const run = (token: string, text: string, room = "channels/general", extra: Json = {}) => call(token, "POST", `/v1/chat/cmd6/${room}/commands`, { text, ...extra });
    expect((await run(bob.token, "/me waves")).body.message).toMatchObject({ message: "_waves_" });
    expect((await run(bob.token, "/shrug ok")).body.message).toMatchObject({ message: "ok ¯\\_(ツ)_/¯", content_type: "text/plain" });
    expect((await run(owner.token, "/topic Release day")).body.ephemeral).toBe("Topic set.");
    expect((await call(bob.token, "GET", "/v1/chat/cmd6/channels/general")).body.topic_line).toBe("Release day");
    // Only the channel's creator or an admin may: Bob gets the route's own refusal.
    expect((await run(bob.token, "/describe mine now")).status).toBe(403);
    const remind = await run(bob.token, "/remind in 20m check the deploy");
    expect(remind.body.ephemeral).toMatch(/^Reminder set for .*: check the deploy$/);
    expect((await call(bob.token, "GET", "/v1/chat/cmd6/me/reminders")).body.reminders[0]).toMatchObject({ text: "check the deploy", room: "c_general" });
    expect((await run(bob.token, "/remind sometime")).status).toBe(400);
    expect((await run(owner.token, "/mute")).body.ephemeral).toMatch(/Muted/);
    const help = await run(bob.token, "/help");
    expect(help.body.ephemeral).toContain("`/remind <in 20m|2h|1d|ISO time> <text>`");
    expect((await run(bob.token, "/policy")).body.ephemeral).toContain("Paid notification transports (`paid_escalation`)");
    expect((await run(bob.token, "/search nothingmatches")).body.ephemeral).toBe("Nothing found for nothingmatches.");
    expect((await run(bob.token, "/ask what happened?")).body).toMatchObject({ error: "mechanism_off", mechanism: "ai_transforms" });
    // Channels: create one, then join, invite and kick with commands.
    expect((await call(owner.token, "POST", "/v1/chat/cmd6/channels", { name: "ops", private: true })).status).toBe(201);
    expect((await run(owner.token, "/invite @bob", "channels/ops")).body.ephemeral).toBe("Added @bob to #ops.");
    expect((await run(owner.token, "/kick bob", "channels/ops")).body.ephemeral).toBe("Removed @bob from #ops.");
    expect((await run(bob.token, "/join #ops")).status).toBe(404);
    expect((await call(owner.token, "POST", "/v1/chat/cmd6/channels", { name: "random" })).status).toBe(201);
    expect((await run(bob.token, "/join #random")).body.ephemeral).toBe("You joined #random.");
    expect((await run(bob.token, "/leave", "channels/random")).body.ephemeral).toBe("You left #random.");
    // A DM, with a first message; channel-only commands don't run there.
    const dm = await run(bob.token, "/dm @cmd6 lunch?");
    expect(dm.body.dm.id).toMatch(/^[a-z2-7]{26}$/);
    expect(dm.body.message).toMatchObject({ message: "lunch?" });
    expect((await run(bob.token, "/topic x", `dms/${dm.body.dm.id}`)).body.message).toBe("/topic works in channels");
    expect((await run(bob.token, "/shrug", `dms/${dm.body.dm.id}`)).status).toBe(200);
  });
});
