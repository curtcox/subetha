// The bridge Worker (src/index.ts): one Durable Object per bridge running ChatBridge.handle, its
// state in that object's storage, its seed and connect-code hash in Worker secrets. The encrypted
// read and post path against a real relay is in workers/api/test/chat-bridge.test.ts ("where they run").
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { missingSettings, type Env } from "../src/index.ts";

const E = env as unknown as Env & { TEST_CONNECT_CODE: string };
const ORIGIN = "https://dot-bridge.curt.workers.dev";
const CB = "https://chatgpt.com/connector_platform_oauth_redirect";
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString(), redirect: "manual" as const });
const register = (name: string) => SELF.fetch(`${ORIGIN}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: [CB] }) });
const stored = () => runInDurableObject(E.BRIDGE.get(E.BRIDGE.idFromName("bridge")), (_o, state) => state.storage.get<Record<string, any>>("bridge"));

async function connect(): Promise<string> {
  const { client_id } = (await (await register("ChatGPT")).json()) as { client_id: string };
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const params = { client_id, redirect_uri: CB, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s", resource: `${ORIGIN}/mcp` };
  const page = await SELF.fetch(`${ORIGIN}/authorize?${new URLSearchParams(params)}`);
  expect(await page.text()).toContain("plain text");
  expect((await SELF.fetch(`${ORIGIN}/authorize`, form({ ...params, decision: "approve", connect_code: "WRONG-WRONG-WRONG-WRONG" }))).status).toBe(403);
  const ok = await SELF.fetch(`${ORIGIN}/authorize`, form({ ...params, decision: "approve", connect_code: E.TEST_CONNECT_CODE.toLowerCase() }));
  expect(ok.status).toBe(302);
  const code = new URL(ok.headers.get("location")!).searchParams.get("code")!;
  const tok = await SELF.fetch(`${ORIGIN}/token`, form({ grant_type: "authorization_code", code, client_id, redirect_uri: CB, code_verifier: verifier }));
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { access_token: string }).access_token;
}

const mcp = (token: string | null, body: unknown) => SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

describe("chat bridge Worker", () => {
  it("serves the bridge's OAuth metadata for the configured endpoint", async () => {
    expect(await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
    expect(await (await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json()).toMatchObject({ issuer: ORIGIN, token_endpoint: `${ORIGIN}/token` });
    const anon = await mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain(`${ORIGIN}/.well-known/oauth-protected-resource`);
  });

  it("connects an AI client with the connect code from the secret, and answers MCP as a Cloudflare-hosted bridge", async () => {
    const token = await connect();
    const tools = (await (await mcp(token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["chat_status", "chat_history", "chat_post", "chat_reply"]));
    // Not paired with a relay here: chat_status says so, and how to pair (with the signed hosting).
    const status = (await (await mcp(token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "chat_status", arguments: {} } })).json()) as { result: { structuredContent: Record<string, any> } };
    expect(status.result.structuredContent).toMatchObject({ ready: false, approved: false, bridge: { hosting: "cloudflare", endpoint: `${ORIGIN}/mcp`, workspace: "curtcox", member: "dot" } });
    expect(status.result.structuredContent.next).toContain('"hosting":"cloudflare"');
    // What the object stored: no seed, no connect-code hash, no token in the clear.
    const s = (await stored())!;
    const text = JSON.stringify(s);
    expect(s.seed).toBeUndefined();
    expect(s.connect_code_hash).toBeUndefined();
    expect(text).not.toContain(E.BRIDGE_SEED!);
    expect(text).not.toContain(E.BRIDGE_CONNECT_CODE_HASH!);
    expect(text).not.toContain(token);
    expect(s).toMatchObject({ hosting: "cloudflare", workspace: "curtcox", handle: "dot" });
  });

  it("R8: requests that run at once in the one object lose no write", async () => {
    const before = Object.keys((await stored())?.clients ?? {}).length;
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => register(`client ${i}`)));
    expect(res.map((r) => r.status)).toEqual(Array(30).fill(201));
    const ids = await Promise.all(res.map(async (r) => ((await r.json()) as { client_id: string }).client_id));
    const s = (await stored())!;
    expect(Object.keys(s.clients)).toHaveLength(before + 30);
    for (const id of ids) expect(s.clients[id]).toBeDefined();
    // Tokens issued at once, too.
    const tokens = await Promise.all(Array.from({ length: 5 }, () => connect()));
    const after = (await stored())!;
    expect(Object.values(after.tokens).filter((t: any) => t.kind === "access").length).toBeGreaterThanOrEqual(5);
    for (const t of tokens) expect((await mcp(t, { jsonrpc: "2.0", id: 9, method: "ping" })).status).toBe(200);
  });

  it("names the settings a deploy is missing, and never their values", () => {
    expect(missingSettings({ BRIDGE_RELAY: "https://subetha.us", BRIDGE_WORKSPACE: "w", BRIDGE_HANDLE: "h", BRIDGE_ENDPOINT: "https://x.workers.dev/mcp" })).toEqual(["BRIDGE_SEED", "BRIDGE_CONNECT_CODE_HASH"]);
    expect(missingSettings(E)).toEqual([]);
  });
});
