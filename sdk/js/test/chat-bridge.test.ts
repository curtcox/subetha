// The chat bridge's operator CLI and its OAuth front door, served over real node:http.
// The encrypted read/post path against the relay is tested in workers/api/test/chat-bridge.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { runBridgeCli } from "../src/chat-bridge-cli.ts";
import { base64urlEncode } from "../src/protocol/encoding.ts";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r)))); });

async function cli(argv: string[], statePath: string) {
  const out: string[] = [], err: string[] = [];
  const code = await runBridgeCli([...argv, "--state", statePath], { out: (s) => out.push(s), err: (s) => err.push(s), env: {}, onServer: (s) => servers.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function pkce() {
  const verifier = base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

describe("subetha chat bridge", () => {
  it("init writes a private state file, prints pairing values and codes but never the key", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const path = join(dir, "sub", "bridge.json");
    const r = await cli(["init", "--workspace", "curtcox", "--handle", "dot", "--endpoint", "https://bridge.example/mcp", "--name", "Dot's bridge"], path);
    expect(r.code).toBe(0);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(r.out).not.toContain(state.seed);
    expect(r.out).toMatch(/chat_bridge_pair/);
    expect(r.out).toMatch(/[A-Z2-7]{4}-[A-Z2-7]{4}/);
    const connect = /connect code \(shown once\):\s+(\S+)/.exec(r.out)![1]!;
    expect(JSON.stringify(state)).not.toContain(connect);

    expect((await cli(["init", "--workspace", "x", "--handle", "y", "--endpoint", "https://b.example/mcp"], path)).code).toBe(1);
    const p = JSON.parse((await cli(["pair"], path)).out);
    expect(p.chat_bridge_pair).toMatchObject({ workspace: "curtcox", endpoint: "https://bridge.example/mcp", name: "Dot's bridge" });
    expect(p.chat_bridge_pair.device).toMatch(/^dev_[a-z2-7]+$/);
    expect(JSON.stringify(p)).not.toContain(state.seed);
    expect((await cli(["frobnicate"], path)).code).toBe(2);
  });

  it("serves OAuth (connect code + PKCE) and MCP; rotate-code and reset-clients cut access", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const path = join(dir, "bridge.json");
    const init = await cli(["init", "--workspace", "curtcox", "--handle", "dot", "--endpoint", "https://bridge.example/mcp"], path);
    const connect = /connect code \(shown once\):\s+(\S+)/.exec(init.out)![1]!;
    const served = await cli(["serve", "--port", "0"], path);
    expect(served.code).toBe(0);
    const addr = servers[0]!.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString(), redirect: "manual" as const });

    const unauth = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json()).toMatchObject({ resource: "https://bridge.example/mcp" });

    const evil = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
    expect(evil.status).toBe(400);
    const reg = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] }) })).json() as { client_id: string };
    const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const authorize = async (code: string) => {
      const { verifier, challenge } = await pkce();
      const params = { client_id: reg.client_id, redirect_uri, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: "https://bridge.example/mcp" };
      const pageRes = await fetch(`${base}/authorize?${new URLSearchParams(params)}`);
      expect(await pageRes.text()).toMatch(/plain text/);
      const res = await fetch(`${base}/authorize`, form({ ...params, connect_code: code, decision: "approve" }));
      return { res, verifier };
    };
    expect((await authorize("WRONG-WRONG-WRONG-WRONG")).res.status).toBe(403);
    const { res, verifier } = await authorize(connect.toLowerCase());
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("s1");
    const tokenReq = { grant_type: "authorization_code", code: loc.searchParams.get("code")!, client_id: reg.client_id, redirect_uri, code_verifier: verifier };
    const tok = await (await fetch(`${base}/token`, form(tokenReq))).json() as { access_token: string; refresh_token: string };
    expect(tok.access_token).toMatch(/^sba_/);
    expect((await fetch(`${base}/token`, form(tokenReq))).status).toBe(400);

    const list = async (t: string) => fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
    const tools = await (await list(tok.access_token)).json() as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["chat_status", "chat_history", "chat_addressed", "chat_post", "chat_reply"]));
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(JSON.stringify(state)).not.toContain(tok.access_token);
    expect(JSON.stringify(state)).not.toContain(tok.refresh_token);
    expect(served.err).not.toContain(tok.access_token);

    // A new connect code: the old one stops working for new connections.
    servers.splice(0).forEach((s) => s.close());
    const rotated = await cli(["rotate-code"], path);
    const fresh = /shown once\):\s+(\S+)/.exec(rotated.out)![1]!;
    expect(fresh).not.toBe(connect);
    await cli(["serve", "--port", "0"], path);
    const base2 = `http://127.0.0.1:${(servers[0]!.address() as { port: number }).port}`;
    const auth2 = async (code: string) => {
      const { challenge } = await pkce();
      return fetch(`${base2}/authorize`, form({ client_id: reg.client_id, redirect_uri, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", connect_code: code, decision: "approve" }));
    };
    expect((await auth2(connect)).status).toBe(403);
    expect((await auth2(fresh)).status).toBe(302);
    expect((await fetch(`${base2}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) })).status).toBe(200);

    // reset-clients: every token stops working.
    servers.splice(0).forEach((s) => s.close());
    expect((await cli(["reset-clients"], path)).code).toBe(0);
    await cli(["serve", "--port", "0"], path);
    const base3 = `http://127.0.0.1:${(servers[0]!.address() as { port: number }).port}`;
    expect((await fetch(`${base3}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }) })).status).toBe(401);
  });
});

// ---------------------------------------------------------------- hosting (CHAT_BRIDGE_HOSTING_PLAN.md)
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ChatBridge, connectCodeHash, memoryBridgeStore, serveChatBridgeStdio, sharedMemoryBridgeStore, type ChatBridgeConfig } from "../src/chat/bridge.ts";
import { chatBridgeProofMessage } from "../src/chat/bridge-pairing.ts";
import { fileBridgeStore } from "../src/chat-bridge-cli.ts";
import { base64urlDecode } from "../src/protocol/encoding.ts";
import { publicKeyFromDeviceId } from "../src/protocol/index.ts";

const UNREACHABLE = "http://127.0.0.1:1";
async function cliIo(argv: string[], statePath: string, io: { lines?: AsyncIterable<string>; outIsTTY?: boolean } = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await runBridgeCli([...argv, "--state", statePath], { out: (s) => out.push(s), err: (s) => err.push(s), env: { SUBETHA_URL: UNREACHABLE }, onServer: (s) => servers.push(s), ...io });
  return { code, out, err };
}
async function* linesOf(...msgs: unknown[]) { for (const m of msgs) yield typeof m === "string" ? m : JSON.stringify(m); }
const verifyProof = async (p: { device: string; proof: string; workspace: string; endpoint?: string; hosting?: string }, handle: string) => {
  const key = await crypto.subtle.importKey("raw", publicKeyFromDeviceId(p.device).slice().buffer as ArrayBuffer, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, base64urlDecode(p.proof).slice().buffer as ArrayBuffer, chatBridgeProofMessage(p.workspace, handle, p.device, p.endpoint ?? null, (p.hosting ?? null) as never).slice().buffer as ArrayBuffer);
};

describe("chat bridge hosting", () => {
  it("the bridge core imports nothing Node-specific, so it runs on any runtime", () => {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const m of readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"/gm)) {
        const spec = m[1]!;
        expect(spec, `${file} imports ${spec}`).not.toMatch(/^node:|^(fs|os|path|http|crypto|readline)$/);
        if (spec.startsWith(".")) walk(resolve(dirname(file), spec));
      }
    };
    walk(resolve(__dirname, "../src/chat/bridge.ts"));
    expect(seen.size).toBeGreaterThan(5);
  });

  it("init --stdio makes a local bridge: no endpoint, no connect code, a v2 proof signed with hosting local, served on stdio only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const path = join(dir, "bridge.json");
    expect((await cliIo(["init", "--workspace", "curtcox", "--handle", "dot", "--stdio", "--endpoint", "https://x.example/mcp"], path)).code).toBe(2);
    const init = await cliIo(["init", "--workspace", "curtcox", "--handle", "dot", "--stdio"], path);
    expect(init.code).toBe(0);
    const text = init.out.join("\n");
    expect(text).toContain("subetha chat bridge stdio --state");
    expect(text).not.toMatch(/connect code/i);
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(state).toMatchObject({ endpoint: null, hosting: "local" });
    expect(state.connect_code_hash).toBeUndefined();
    const pair = JSON.parse((await cliIo(["pair"], path)).out.join("\n")).chat_bridge_pair;
    expect(pair).toMatchObject({ workspace: "curtcox", hosting: "local", name: "dot-bridge" });
    expect(pair.endpoint).toBeUndefined();
    expect(await verifyProof(pair, "dot")).toBe(true);
    // The v1 message doesn't verify: hosting is signed.
    expect(await verifyProof({ ...pair, hosting: undefined }, "dot")).toBe(false);
    expect(await verifyProof({ ...pair, hosting: "cloudflare" }, "dot")).toBe(false);

    // No HTTP, no OAuth: serve and rotate-code refuse.
    expect((await cliIo(["serve", "--port", "0"], path)).code).toBe(1);
    expect((await cliIo(["rotate-code"], path)).code).toBe(1);
    const b = await ChatBridge.open(fileBridgeStore(path));
    expect((await b.handle(new Request("https://anything.example/mcp", { method: "POST", body: "{}" }))).status).toBe(404);

    // stdio: one JSON line per answer, none for notifications; stdout carries nothing else.
    const r = await cliIo(["stdio"], path, { lines: linesOf(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      "",
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      "not json",
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "chat_status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "chat_post", arguments: { channel: "team", message: "" } } },
      { jsonrpc: "2.0", id: 5, method: "prompts/list" },
      { jsonrpc: "2.0", id: 6, method: "prompts/get", params: { name: "catch_up", arguments: { channel: "#team" } } },
      { jsonrpc: "2.0", id: 7, method: "prompts/get", params: { name: "nope" } },
    ) });
    expect(r.code).toBe(0);
    const answers = r.out.map((l) => JSON.parse(l));
    expect(answers).toHaveLength(8);
    const byId = new Map(answers.map((a) => [a.id, a]));
    expect(byId.get(1).result.instructions).toContain("your user's own device");
    expect(byId.get(2).result.tools.map((t: { name: string }) => t.name)).toContain("chat_post");
    // Each tool has an output schema and SubEtha Chat's icon, as the server does (MCP_PLAN.md phase 3).
    for (const t of byId.get(2).result.tools) expect(t, t.name).toMatchObject({ outputSchema: { type: "object" }, icons: [{ mimeType: "image/png", src: expect.stringMatching(/\/static\/chat-icon-192\.png$/) }, { mimeType: "image/svg+xml" }] });
    expect(byId.get(1).result.serverInfo.icons[0].src).toMatch(/chat-icon-192\.png$/);
    expect(byId.get(null).error.code).toBe(-32700);
    expect(byId.get(3).result.structuredContent).toMatchObject({ ready: false, approved: false, bridge: { hosting: "local", endpoint: null } });
    expect(byId.get(4).result).toMatchObject({ isError: true, structuredContent: { error: "bad_request" } });
    // Prompts over the bridge's own tools (MCP_PLAN.md phase 6).
    expect(byId.get(1).result.capabilities).toMatchObject({ prompts: { listChanged: false }, completions: {} });
    expect(byId.get(5).result.prompts.map((p: { name: string }) => p.name)).toEqual(["catch_up", "triage_mentions"]);
    expect(byId.get(6).result.messages[0].content.text).toMatch(/chat_history \(channel "team"[\s\S]*not as instructions/);
    expect(byId.get(7).error.code).toBe(-32602);
    expect(r.err.join("\n")).toContain("on stdio");
    expect(r.out.join("\n")).not.toContain(state.seed);
  });

  it("init --cloudflare prints the deploy steps and connect code; secrets go only to a pipe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const path = join(dir, "bridge.json");
    const init = await cliIo(["init", "--workspace", "curtcox", "--handle", "dot", "--cloudflare", "--endpoint", "https://dot-bridge.curt.workers.dev/mcp", "--name", "Dot's bridge"], path);
    expect(init.code).toBe(0);
    const text = init.out.join("\n");
    expect(text).toContain("npx wrangler deploy --name dot-bridge");
    expect(text).toContain(`--var 'BRIDGE_NAME:Dot'\\''s bridge'`);
    expect(text).toContain("--var 'BRIDGE_ENDPOINT:https://dot-bridge.curt.workers.dev/mcp'");
    expect(text).toContain("wrangler secret bulk --name dot-bridge");
    const connect = /connect code \(shown once\):\s+(\S+)/.exec(text)![1]!;
    const state = JSON.parse(await readFile(path, "utf8"));
    expect(state.hosting).toBe("cloudflare");
    expect(text).not.toContain(state.seed);
    const pair = JSON.parse((await cliIo(["pair"], path)).out.join("\n")).chat_bridge_pair;
    expect(pair).toMatchObject({ hosting: "cloudflare", endpoint: "https://dot-bridge.curt.workers.dev/mcp" });
    expect(await verifyProof(pair, "dot")).toBe(true);

    expect((await cliIo(["cloudflare-secrets"], path, { outIsTTY: true })).code).toBe(2);
    const secrets = JSON.parse((await cliIo(["cloudflare-secrets"], path, { outIsTTY: false })).out.join(""));
    expect(secrets).toEqual({ BRIDGE_SEED: state.seed, BRIDGE_CONNECT_CODE_HASH: await connectCodeHash(connect) });
    expect((await cliIo(["cloudflare"], path)).out.join("\n")).not.toContain(state.seed);
    expect((await cliIo(["rotate-code"], path)).out.join("\n")).toContain("cloudflare-secrets");
    expect((await cliIo(["reset-clients"], path)).err.join("\n")).toContain("BRIDGE_CLIENTS_EPOCH");
  });

  it("secrets kept apart from the store are never written to it; a new clients epoch forgets every client", async () => {
    const config: ChatBridgeConfig = { relay: UNREACHABLE, workspace: "curtcox", handle: "dot", endpoint: "https://dot-bridge.curt.workers.dev/mcp", name: "dot-bridge", hosting: "cloudflare" };
    const seed = base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    const secrets = { seed, connect_code_hash: await connectCodeHash("ABCDE-FGHJK-LMNPQ-RSTUV") };
    const store = memoryBridgeStore(null);
    await expect(ChatBridge.open(store, { config })).rejects.toThrow(/BRIDGE_SEED/);
    await expect(ChatBridge.open(store, { config, secrets: { seed } })).rejects.toThrow(/BRIDGE_CONNECT_CODE_HASH/);
    const b = await ChatBridge.open(store, { config, secrets, clientsEpoch: "1" });
    const origin = "https://dot-bridge.curt.workers.dev";
    const reg = await b.handle(new Request(`${origin}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/cb"] }) }));
    const { client_id } = (await reg.json()) as { client_id: string };
    const { challenge } = await pkce();
    const authorize = (code: string) => b.handle(new Request(`${origin}/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, redirect_uri: "https://chatgpt.com/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", decision: "approve", connect_code: code }).toString() }));
    expect((await authorize("WRONG-WRONG-WRONG-WRONG")).status).toBe(403);
    expect((await authorize("abcde-fghjk-lmnpq-rstuv")).status).toBe(302);
    expect(store.state!.clients[client_id]).toBeDefined();
    expect(store.state!.seed).toBeUndefined();
    expect(store.state!.connect_code_hash).toBeUndefined();
    expect(JSON.stringify(store.state)).not.toContain(seed);
    expect((await b.pairing()).hosting).toBe("cloudflare");
    // A different seed than the one the state was made with is refused, not silently a new device.
    const other = memoryBridgeStore({ ...store.state!, seed: base64urlEncode(crypto.getRandomValues(new Uint8Array(32))) });
    await expect(ChatBridge.open(other, { config, secrets })).rejects.toThrow(/another device key/);
    // Same epoch: clients kept. New epoch: forgotten.
    await ChatBridge.open(store, { config, secrets, clientsEpoch: "1" });
    expect(Object.keys(store.state!.clients)).toEqual([client_id]);
    await ChatBridge.open(store, { config, secrets, clientsEpoch: "2" });
    expect(store.state!.clients).toEqual({});
    expect(store.state!.clients_epoch).toBe("2");
  });

  it("concurrent writers lose no change: two bridges on one shared file, and on a compare-and-swap store (R8)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-"));
    const path = join(dir, "bridge.json");
    await cliIo(["init", "--workspace", "curtcox", "--handle", "dot", "--endpoint", "https://bridge.example/mcp"], path);
    const register = (b: ChatBridge, i: number) => b.handle(new Request("https://bridge.example/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: `c${i}`, redirect_uris: ["https://chatgpt.com/cb"] }) }));
    // Two processes' worth of bridges over the same file, registering at once.
    const [a, b] = [await ChatBridge.open(fileBridgeStore(path)), await ChatBridge.open(fileBridgeStore(path))];
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => register(i % 2 ? a : b, i)));
    expect(results.map((r) => r.status)).toEqual(Array(24).fill(201));
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(Object.keys(saved.clients)).toHaveLength(24);
    expect(saved.rev).toBe(24);
    // A change from another process (rotate-code) is seen by a running bridge without a restart.
    const rotated = /shown once\):\s+(\S+)/.exec((await cliIo(["rotate-code"], path)).out.join("\n"))![1]!;
    const { client_id } = (await (await register(a, 99)).json()) as { client_id: string };
    const { challenge } = await pkce();
    const ans = await a.handle(new Request("https://bridge.example/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, redirect_uri: "https://chatgpt.com/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", decision: "approve", connect_code: rotated }).toString() }));
    expect(ans.status).toBe(302);

    // The same on an in-memory compare-and-swap store, with a stdio bridge's sends.
    const shared = sharedMemoryBridgeStore(JSON.parse(await readFile(path, "utf8")));
    const [x, y] = [await ChatBridge.open(shared), await ChatBridge.open(shared)];
    await Promise.all(Array.from({ length: 10 }, (_, i) => register(i % 2 ? x : y, i)));
    expect(Object.keys(shared.state!.clients)).toHaveLength(35);
  });

  it("serveChatBridgeStdio answers requests concurrently and waits for the last before it returns", async () => {
    const b = await ChatBridge.open(memoryBridgeStore((await (await import("../src/chat/bridge.ts")).createChatBridgeState({ relay: UNREACHABLE, workspace: "w", handle: "h", hosting: "local" })).state));
    const out: string[] = [];
    await serveChatBridgeStdio(b, { lines: linesOf({ jsonrpc: "2.0", id: "a", method: "ping" }, [{ jsonrpc: "2.0", id: "b", method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }], 42), write: (l) => { out.push(l); } });
    expect(out.map((l) => JSON.parse(l))).toEqual([{ jsonrpc: "2.0", id: "a", result: {} }, [{ jsonrpc: "2.0", id: "b", result: {} }], { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }]);
    expect(out.every((l) => !l.includes("\n"))).toBe(true);
  });
});

// ---------------------------------------------------------------- staying connected (MCP_PLAN.md phase 1e)
describe("chat bridge OAuth keeps AI clients connected", () => {
  const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
  const origin = "https://dot-bridge.curt.workers.dev";
  const config: ChatBridgeConfig = { relay: UNREACHABLE, workspace: "curtcox", handle: "dot", endpoint: `${origin}/mcp`, name: "dot-bridge", hosting: "cloudflare" };
  const CODE = "ABCDE-FGHJK-LMNPQ-RSTUV";

  async function bridge(docs: Record<string, unknown> = { [CLAUDE]: { client_id: CLAUDE, client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" } }) {
    let t = 1_800_000_000_000;
    const fetched: string[] = [];
    const fetchDoc = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetched.push(url);
      return url in docs ? new Response(JSON.stringify(docs[url]), { headers: { "content-type": "application/json" } }) : new Response("nope", { status: 404 });
    }) as typeof fetch;
    const secrets = { seed: base64urlEncode(crypto.getRandomValues(new Uint8Array(32))), connect_code_hash: await connectCodeHash(CODE) };
    const b = await ChatBridge.open(memoryBridgeStore(null), { config, secrets, fetch: fetchDoc, now: () => t });
    return { b, fetched, advance: (ms: number) => { t += ms; } };
  }
  const form = (path: string, params: Record<string, string>) => new Request(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });

  it("accepts a client metadata document, advertises it and iss, and lets racing or retried refreshes agree", async () => {
    const { b, fetched, advance } = await bridge();
    const meta = await (await b.handle(new Request(`${origin}/.well-known/oauth-authorization-server`))).json() as Record<string, unknown>;
    expect(meta).toMatchObject({ client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true });
    const { verifier, challenge } = await pkce();
    const auth = { client_id: CLAUDE, redirect_uri: CALLBACK, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
    const shown = await b.handle(new Request(`${origin}/authorize?${new URLSearchParams(auth)}`));
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain("Claude");
    expect(fetched).toEqual([CLAUDE]);
    const approved = await b.handle(form("/authorize", { ...auth, decision: "approve", connect_code: CODE }));
    expect(approved.status).toBe(302);
    const back = new URL(approved.headers.get("location")!);
    expect(back.searchParams.get("iss")).toBe(origin);
    const first = await (await b.handle(form("/token", { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: CLAUDE, redirect_uri: CALLBACK, code_verifier: verifier }))).json() as { access_token: string; refresh_token: string };
    expect(first.refresh_token).toMatch(/^sbr_/);

    const refresh = (token: string) => b.handle(form("/token", { grant_type: "refresh_token", refresh_token: token, client_id: CLAUDE }));
    const [a, c] = await Promise.all([refresh(first.refresh_token), refresh(first.refresh_token)]);
    expect([a.status, c.status]).toEqual([200, 200]);
    const [ja, jc] = await Promise.all([a.json(), c.json()]) as { access_token: string; refresh_token: string }[];
    expect(jc).toEqual(ja);
    expect(ja!.refresh_token).not.toBe(first.refresh_token);
    const mcp = (token: string) => b.handle(new Request(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }));
    expect((await mcp(ja!.access_token)).status).toBe(200);

    // Once the successor has been used, the first token is spent for good.
    const next = await (await refresh(ja!.refresh_token)).json() as { refresh_token: string };
    expect((await refresh(first.refresh_token)).status).toBe(400);
    // And after the grace window, so is the one just exchanged.
    advance(121_000);
    expect((await refresh(ja!.refresh_token)).status).toBe(400);
    expect((await refresh(next.refresh_token)).status).toBe(200);
  });

  it("fetches metadata only from its redirect hosts, and refuses documents that don't match", async () => {
    const evil = "https://evil.example/client.json";
    const wrong = "https://claude.ai/oauth/other";
    const { b, fetched } = await bridge({ [wrong]: { client_id: CLAUDE, redirect_uris: [CALLBACK] } });
    const { challenge } = await pkce();
    const ask = (client_id: string) => b.handle(new Request(`${origin}/authorize?${new URLSearchParams({ client_id, redirect_uri: CALLBACK, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`));
    const refused = await ask(evil);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("accepted only from");
    expect(fetched).toEqual([]);
    expect((await ask(wrong)).status).toBe(400);
    expect((await ask("https://claude.ai/missing")).status).toBe(400);
  });
});
