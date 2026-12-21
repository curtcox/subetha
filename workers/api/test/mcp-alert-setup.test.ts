// MCP alert-setup tools (^mcp-alert-setup): topics, traces, endpoints, subscriptions, and sealed
// tokens for both DBA devices and connected MCP clients, reusing REST checks and offering each
// tool in tools/list only when the caller's grant holds its action.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import { generateSealingKey, openSealed } from "@subetha/sdk/protocol";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, dbaConnector, dbaDevice, linkDba, type DbaDevice } from "./dba.ts";
import { auth, BASE, bootstrap, expectConforms } from "./helpers.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;

afterEach(() => vi.unstubAllGlobals());

type ToolResult = { isError: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };

const fakeCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

async function mcpReq(headers: Record<string, string>, method: string, params: Record<string, unknown> = {}, extraEnv: Partial<Env> = {}) {
  const r = await app.request(`${BASE}/mcp`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, { ...E, ...extraEnv } as Env, fakeCtx);
  return { status: r.status, body: (await r.json()) as { result?: Record<string, unknown>; error?: Record<string, unknown> } };
}

async function listToolNames(headers: Record<string, string>): Promise<string[]> {
  const { status, body } = await mcpReq(headers, "tools/list");
  expect(status).toBe(200);
  return ((body.result as { tools: { name: string }[] }).tools).map((t) => t.name);
}

async function callTool(headers: Record<string, string>, name: string, args: Record<string, unknown>, extraEnv: Partial<Env> = {}): Promise<ToolResult> {
  const { status, body } = await mcpReq(headers, "tools/call", { name, arguments: args }, extraEnv);
  expect(status).toBe(200);
  const res = body.result as ToolResult;
  await expectConforms(name, res);
  return res;
}

interface AuthorizeCall {
  auth: string | null;
  body: {
    audience: string;
    action: string;
    resource?: string;
    credential: string;
    proof?: string;
    request?: { method?: string; url?: string; body_sha256?: string };
  };
}

function stubDbaAuthorize(handler: (call: AuthorizeCall) => Response = () => Response.json({ allow: true })) {
  const calls: AuthorizeCall[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${DBA_ISSUER}/api/v1/authorize`) {
      const headers = new Headers(init.headers);
      const call: AuthorizeCall = { auth: headers.get("authorization"), body: JSON.parse(String(init.body ?? "{}")) as AuthorizeCall["body"] };
      calls.push(call);
      return handler(call);
    }
    return realFetch(input, init);
  });
  return calls;
}

describe("MCP alert setup tools (^mcp-alert-setup)", () => {
  it("offers alert-setup tools in tools/list only when the grant holds their actions", async () => {
    const a = await bootstrap("mcpgate", 5);
    const dbaAccount = await linkDba(a.account_id);

    const basic = await dbaConnector(dbaAccount, { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@me/ops"] }] });
    const basicNames = await listToolNames(auth(basic.token));
    expect(basicNames).toContain("publish");
    expect(basicNames).toContain("poll");
    expect(basicNames).toContain("get_trace");
    expect(basicNames).toContain("docs_search");
    for (const absent of ["list_topics", "create_topic", "list_endpoints", "create_endpoint", "list_subscriptions", "create_subscription", "list_tokens", "create_token", "revoke_token"]) {
      expect(basicNames, absent).not.toContain(absent);
    }

    const setupOnly = await dbaConnector(dbaAccount, { grants: [{ actions: ["subetha:topics:setup"], resources: ["@me/ops"] }] });
    const setupNames = await listToolNames(auth(setupOnly.token));
    expect(setupNames).toContain("list_topics");
    expect(setupNames).toContain("create_topic");
    expect(setupNames).toContain("docs_search");
    expect(setupNames).not.toContain("publish");
    expect(setupNames).not.toContain("list_endpoints");
    expect(setupNames).not.toContain("create_token");

    const routingRead = await dbaConnector(dbaAccount, { grants: [{ actions: ["subetha:routing:read"], resources: ["@me/ops"] }] });
    const rrNames = await listToolNames(auth(routingRead.token));
    expect(rrNames).toContain("list_endpoints");
    expect(rrNames).toContain("list_subscriptions");
    expect(rrNames).not.toContain("create_endpoint");
    expect(rrNames).not.toContain("create_subscription");

    const tokGated = await dbaConnector(dbaAccount, {
      grants: [{ actions: ["subetha:tokens:write"], resources: ["@me/ops"], require: { step_up: true } }],
    });
    const tokNames = await listToolNames(auth(tokGated.token));
    expect(tokNames).toContain("list_tokens");
    expect(tokNames).toContain("create_token");
    expect(tokNames).toContain("revoke_token");
    expect(tokNames).not.toContain("create_endpoint");

    // Non-admin publish API token does not see admin-only routing/token/topic tools.
    const pubTok = (await (await app.request(`${BASE}/v1/tokens`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ scopes: ["publish:@mcpgate/ops"] }),
    }, E)).json()) as { token: string };
    const pubNames = await listToolNames(auth(pubTok.token));
    expect(pubNames).toContain("publish");
    expect(pubNames).not.toContain("create_endpoint");
    expect(pubNames).not.toContain("create_token");
    expect(pubNames).not.toContain("create_topic");
  });

  it("runs topic setup, endpoints, subscriptions, traces, and sealed tokens for a connected DBA client", async () => {
    const a = await bootstrap("mcpconn", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@mcpconn/ops", dlq = "@mcpconn/ops_dlq", billing = "@mcpconn/billing";

    // Admin creates an out-of-grant billing topic and endpoint to verify isolation.
    expect((await app.request(`${BASE}/v1/topics/${encodeURIComponent(billing)}`, { method: "PUT", headers: auth(a.token), body: "{}" }, E)).status).toBe(201);
    expect((await app.request(`${BASE}/v1/endpoints`, {
      method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/bill", topics: [billing] }),
    }, E)).status).toBe(201);

    const conn = await dbaConnector(dbaAccount, {
      grants: [
        { actions: ["subetha:publish", "subetha:subscribe", "subetha:topics:setup", "subetha:routing:read", "subetha:routing:write"], resources: ["@me/ops*"] },
        { actions: ["subetha:tokens:write"], resources: ["@me/ops*"], limits: { spend_usd_per_month: 2 }, require: { step_up: true } },
      ],
    });
    const h = auth(conn.token);
    const calls = stubDbaAuthorize();

    // Create topics inside grant; list_topics shows only ops* (never billing).
    const createdDlq = await callTool(h, "create_topic", { topic: dlq, policy: { retention_s: 3600 } });
    expect(createdDlq.isError, createdDlq.content[0]!.text).toBe(false);
    const createdOps = await callTool(h, "create_topic", {
      topic: ops,
      policy: { min_priority: { sms: 4 }, dead_letter: dlq, dead_letter_on: ["failed"], quiet_hours: { start: "22:00", end: "07:00", tz: "UTC" } },
    });
    expect(createdOps.isError, createdOps.content[0]!.text).toBe(false);
    expect((await callTool(h, "create_topic", { topic: billing, policy: {} })).isError).toBe(true);

    const listedTopics = await callTool(h, "list_topics", {});
    expect(listedTopics.isError).toBe(false);
    expect(((listedTopics.structuredContent!.topics) as { name: string }[]).map((t) => t.name).sort()).toEqual([ops, dlq].sort());

    // Create webhook endpoint via MCP -> triggers DBA online authorize with connector token + body_sha256.
    const epRes = await callTool(h, "create_endpoint", { kind: "webhook", address: "https://hooks.example.com/ops", name: "Ops hook", topics: [ops] }, { DBA_API_KEY: "dba_k_mcp" });
    expect(epRes.isError).toBe(false);
    const epId = epRes.structuredContent!.id as string;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ audience: "subetha.us", action: "subetha:routing:write", resource: "@me/ops", credential: conn.token });
    expect(calls[0]!.body.request?.body_sha256).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // List endpoints & subscriptions (hiding billing), update endpoint & subscription, create a second subscription.
    const eps = await callTool(h, "list_endpoints", {});
    expect(((eps.structuredContent!.endpoints) as { id: string }[]).map((e) => e.id)).toEqual([epId]);

    expect((await callTool(h, "update_endpoint", { id: epId, name: "Ops primary" })).isError).toBe(false);

    const subRes = await callTool(h, "create_subscription", { topic: ops, endpoint_id: epId, after_s: 120, min_priority: 4 }, { DBA_API_KEY: "dba_k_mcp" });
    expect(subRes.isError).toBe(false);
    const subId = subRes.structuredContent!.id as string;
    expect(calls).toHaveLength(2);

    const subs = await callTool(h, "list_subscriptions", {});
    expect(((subs.structuredContent!.subscriptions) as { topic: string }[]).every((s) => s.topic === ops)).toBe(true);
    expect((await callTool(h, "update_subscription", { id: subId, paused: true })).isError).toBe(false);
    expect((await callTool(h, "delete_subscription", { id: subId })).isError).toBe(false);

    // Publish and inspect trace via get_trace (redacted for non-admin connector).
    const pub = await callTool(h, "publish", { topic: ops, message: "disk 95%" });
    expect(pub.isError).toBe(false);
    const msgId = pub.structuredContent!.id as string;
    const trace = await callTool(h, "get_trace", { topic: ops, id: msgId });
    expect(trace.isError).toBe(false);
    expect(trace.structuredContent).toMatchObject({ id: msgId });
    expect(JSON.stringify(trace.structuredContent)).not.toContain("hooks.example.com/ops");

    // Create sealed token via MCP (always requires seal_to, never plaintext), list & revoke offline.
    const seal = await generateSealingKey();
    expect((await callTool(h, "create_token", { scopes: [`publish:${ops}`], daily_cap_usd: 0.25, expires_in_s: 600 }, { DBA_API_KEY: "dba_k_mcp" })).isError).toBe(true);
    const tokRes = await callTool(h, "create_token", {
      name: "CI sender", scopes: [`publish:${ops}`], daily_cap_usd: 0.25, expires_in_s: 600, seal_to: seal.publicJwk,
    }, { DBA_API_KEY: "dba_k_mcp" });
    expect(tokRes.isError).toBe(false);
    expect(tokRes.structuredContent!.token).toBeUndefined();
    const secret = await openSealed(seal.privateJwk, tokRes.structuredContent!.sealed_token as string);
    expect(secret).toMatch(/^se_[a-z2-7]{16}_[a-z2-7]{32}$/);
    const tokId = tokRes.structuredContent!.id as string;
    expect(calls).toHaveLength(3);
    expect(calls[2]!.body).toMatchObject({ action: "subetha:tokens:write", resource: "@me/ops" });

    const toks = await callTool(h, "list_tokens", {});
    expect(((toks.structuredContent!.tokens) as { id: string }[]).map((t) => t.id)).toEqual([tokId]);
    expect((await callTool(h, "revoke_token", { id: tokId })).isError).toBe(false);
    expect(calls).toHaveLength(3); // revoke needs no online DBA call

    // Delete endpoint via MCP.
    expect((await callTool(h, "delete_endpoint", { id: epId })).isError).toBe(false);
  });

  it("forwards DBA device DPoP proof and outer /mcp URL to DBA authorize during MCP calls", async () => {
    const a = await bootstrap("mcpdev", 5);
    const dbaAccount = await linkDba(a.account_id);
    const ops = "@mcpdev/ops";
    expect((await app.request(`${BASE}/v1/topics/${encodeURIComponent(ops)}`, { method: "PUT", headers: auth(a.token), body: "{}" }, E)).status).toBe(201);

    const device: DbaDevice = await dbaDevice(dbaAccount, {
      grants: [{ actions: ["subetha:routing:write"], resources: [ops] }],
    });
    const calls = stubDbaAuthorize();
    const devHeaders = await device.headers("POST", `${BASE}/mcp`);
    const res = await callTool(devHeaders, "create_endpoint", { kind: "webhook", address: "https://hooks.example.com/dev", topics: [ops] }, { DBA_API_KEY: "dba_k_dev" });
    expect(res.isError, res.content[0]!.text).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({
      audience: "subetha.us",
      action: "subetha:routing:write",
      resource: ops,
      credential: device.credential,
      proof: devHeaders.dpop,
      request: { method: "POST", url: `${BASE}/mcp` },
    });
  });
});
