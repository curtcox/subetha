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
