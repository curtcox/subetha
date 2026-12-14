// The shared MCP protocol layer (src/mcp/server.ts): both protocol eras, the 2026-07-28 header
// rules, result wrapping and errors.
import { describe, expect, it } from "vitest";
import { decodeMcpName, elicitationModes, handleMcp, inputRequired, inputResponse, isLocalhostRequest, McpError, MCP_ERRORS, openRequestState, resourceNotFound, sealRequestState, type McpContext, type McpServerDefinition } from "../src/mcp/server.ts";

const serverInfo = { name: "test", version: "1.2.3" };
const def: McpServerDefinition = {
  serverInfo,
  capabilities: { tools: { listChanged: false }, extensions: { "io.modelcontextprotocol/tasks": {} } },
  instructions: "Use the tools.",
  methods: {
    "tools/list": () => ({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }),
    "tools/call": (p, ctx) => ({ content: [{ type: "text", text: String((p.arguments as { s?: string })?.s) }], era: ctx.era, caps: ctx.clientCapabilities }),
    "resources/read": (p, ctx) => { throw resourceNotFound(ctx, String(p.uri)); },
    "boom/now": () => { throw new Error("kaput"); },
  },
  cache: { "tools/list": { ttlMs: 60_000, cacheScope: "private" }, "server/discover": { ttlMs: 3_600_000, cacheScope: "public" } },
};
const modernMeta = (caps: Record<string, unknown> = {}) => ({ "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": caps });
const req = (method: string, params: Record<string, unknown> = {}, id: number | string = 1) => ({ jsonrpc: "2.0", id, method, params });
const headers = (method: string, name?: string, version = "2026-07-28") => new Headers({ "mcp-protocol-version": version, "mcp-method": method, ...(name !== undefined ? { "mcp-name": name } : {}) });

describe("MCP protocol layer", () => {
  it("legacy: initialize negotiates a version, results carry no resultType, extensions stay modern-only", async () => {
    const init = await handleMcp(def, req("initialize", { protocolVersion: "2025-06-18", capabilities: {} }));
    expect(init.status).toBe(200);
    expect(init.body).toMatchObject({ result: { protocolVersion: "2025-06-18", serverInfo, instructions: "Use the tools.", capabilities: { tools: { listChanged: false } } } });
    expect((init.body as { result: Record<string, unknown> }).result.capabilities).not.toHaveProperty("extensions");
    expect((init.body as { result: Record<string, unknown> }).result).not.toHaveProperty("resultType");
    expect(((await handleMcp(def, req("initialize", { protocolVersion: "1999-01-01" }))).body as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-11-25");
    const list = await handleMcp(def, req("tools/list"));
    expect(list.body).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } });
    expect((await handleMcp(def, req("ping"))).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  it("modern: per-request version and capabilities, resultType, cache hints and serverInfo; server/discover", async () => {
    const list = await handleMcp(def, req("tools/list", { _meta: modernMeta() }), headers("tools/list"));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ result: { resultType: "complete", ttlMs: 60_000, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } } });
    const call = await handleMcp(def, req("tools/call", { name: "echo", arguments: { s: "hi" }, _meta: modernMeta({ elicitation: {} }) }), headers("tools/call", "echo"));
    expect(call.body).toMatchObject({ result: { resultType: "complete", era: "modern", caps: { elicitation: {} }, content: [{ text: "hi" }] } });
    expect((call.body as { result: Record<string, unknown> }).result).not.toHaveProperty("ttlMs");
    const discover = await handleMcp(def, req("server/discover", { _meta: modernMeta() }), headers("server/discover"));
    expect(discover.body).toMatchObject({ result: { resultType: "complete", supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"], capabilities: def.capabilities, instructions: "Use the tools.", ttlMs: 3_600_000, cacheScope: "public" } });
    // stdio: no headers to check.
    expect((await handleMcp(def, req("tools/list", { _meta: modernMeta() }))).status).toBe(200);
  });

  it("modern: header mismatches, unsupported versions and unknown methods are 400/404 errors", async () => {
    const body = req("tools/call", { name: "echo", _meta: modernMeta() });
    const code = async (h: Headers, b: unknown = body) => { const a = await handleMcp(def, b, h); return [a.status, (a.body as { error?: { code: number } }).error?.code]; };
    expect(await code(headers("tools/call", "other"))).toEqual([400, MCP_ERRORS.headerMismatch]);
    expect(await code(headers("tools/call"))).toEqual([400, MCP_ERRORS.headerMismatch]);
    expect(await code(headers("tools/list", "echo"))).toEqual([400, MCP_ERRORS.headerMismatch]);
    expect(await code(headers("tools/call", "echo", "2025-06-18"))).toEqual([400, MCP_ERRORS.headerMismatch]);
    expect(await code(headers("tools/call", "=?base64?ZWNobw==?="))).toEqual([200, undefined]);
    const v = await handleMcp(def, req("tools/list", { _meta: { ...modernMeta(), "io.modelcontextprotocol/protocolVersion": "2027-01-01" } }));
    expect(v.status).toBe(400);
    expect(v.body).toMatchObject({ error: { code: MCP_ERRORS.unsupportedProtocolVersion, data: { requested: "2027-01-01", supported: expect.arrayContaining(["2026-07-28"]) } } });
    const missing = await handleMcp(def, req("nope/x", { _meta: modernMeta() }));
    expect([missing.status, (missing.body as { error: { code: number } }).error.code]).toEqual([404, MCP_ERRORS.methodNotFound]);
    expect((await handleMcp(def, req("nope/x"))).status).toBe(200);
  });

  it("errors: resource not found per era, thrown errors become internal errors, notifications and batches", async () => {
    expect((await handleMcp(def, req("resources/read", { uri: "x://y" }))).body).toMatchObject({ error: { code: -32002 } });
    expect((await handleMcp(def, req("resources/read", { uri: "x://y", _meta: modernMeta() }))).body).toMatchObject({ error: { code: -32602, data: { uri: "x://y" } } });
    expect((await handleMcp(def, req("boom/now"))).body).toMatchObject({ error: { code: MCP_ERRORS.internal, message: "kaput" } });
    expect(await handleMcp(def, { jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({ status: 202, body: null });
    expect(await handleMcp(def, 42)).toEqual({ status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } } });
    const batch = await handleMcp(def, [req("ping", {}, "a"), { jsonrpc: "2.0", method: "notifications/x" }]);
    expect(batch).toEqual({ status: 200, body: [{ jsonrpc: "2.0", id: "a", result: {} }] });
    expect(new McpError(1, "m").http).toBe(200);
  });

  it("decodes the Mcp-Name base64 sentinel", () => {
    expect(decodeMcpName("plain")).toBe("plain");
    expect(decodeMcpName(`=?base64?${btoa(String.fromCharCode(...new TextEncoder().encode("café")))}?=`)).toBe("café");
  });

  it("MRTR: elicitation modes, input_required results and sealed request state", async () => {
    const ctx = (era: "modern" | "legacy", caps: Record<string, unknown>): McpContext => ({ era, protocolVersion: "2026-07-28", clientCapabilities: caps, id: 1, method: "tools/call" });
    expect(elicitationModes(ctx("modern", {}))).toEqual({ form: false, url: false });
    expect(elicitationModes(ctx("modern", { elicitation: {} }))).toEqual({ form: true, url: false });
    expect(elicitationModes(ctx("modern", { elicitation: { url: {} } }))).toEqual({ form: false, url: true });
    expect(elicitationModes(ctx("legacy", { elicitation: { form: {}, url: {} } }))).toEqual({ form: false, url: false });

    const ask = inputRequired({ go: { mode: "url", message: "m", url: "https://x", elicitationId: "e" } }, "st");
    expect(ask).toEqual({ resultType: "input_required", inputRequests: { go: { method: "elicitation/create", params: { mode: "url", message: "m", url: "https://x", elicitationId: "e" } } }, requestState: "st" });
    expect(inputResponse({ inputResponses: { go: { action: "accept", content: { a: 1 } } } }, "go")).toEqual({ action: "accept", content: { a: 1 } });
    expect(inputResponse({ inputResponses: { go: { action: "maybe" } } }, "go")).toBeNull();
    expect(inputResponse({}, "go")).toBeNull();

    const binding = { method: "tools/call", params: { name: "publish", arguments: { b: 2, a: 1 } }, principal: "t:1" };
    const state = await sealRequestState("k", binding, { asked: "publish" }, 1000, 5000);
    // Key order, _meta and the MRTR fields don't matter; anything else does.
    expect(await openRequestState("k", state, { ...binding, params: { arguments: { a: 1, b: 2 }, name: "publish", _meta: { x: 1 }, inputResponses: {}, requestState: state } }, 5500)).toEqual({ asked: "publish" });
    expect(await openRequestState("k", state, binding, 6001)).toBeNull();
    expect(await openRequestState("other", state, binding, 5500)).toBeNull();
    expect(await openRequestState("k", state, { ...binding, principal: "t:2" }, 5500)).toBeNull();
    expect(await openRequestState("k", state, { ...binding, params: { name: "publish", arguments: { a: 1, b: 3 } } }, 5500)).toBeNull();
    expect(await openRequestState("k", `${state.split(".")[0]}.AAAA`, binding, 5500)).toBeNull();
    expect(await openRequestState("k", undefined, binding, 5500)).toBeNull();
  });

  it("emits notifications/progress when _meta.progressToken and onNotification are provided", async () => {
    const notes: unknown[] = [];
    const progressDef: McpServerDefinition = {
      ...def,
      methods: {
        ...def.methods,
        "tools/call": (_p, ctx) => {
          ctx.notifyProgress?.(1, 2, "halfway");
          ctx.notifyProgress?.(2, 2, "done");
          return { content: [{ type: "text", text: String(ctx.progressToken ?? "none") }] };
        },
      },
    };
    const res = await handleMcp(
      progressDef,
      req("tools/call", { name: "echo", _meta: { ...modernMeta(), progressToken: "tok-1" } }),
      headers("tools/call", "echo"),
      { onNotification: (n) => notes.push(n) },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ result: { content: [{ text: "tok-1" }] } });
    expect(notes).toEqual([
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "tok-1", progress: 1, total: 2, message: "halfway" } },
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "tok-1", progress: 2, total: 2, message: "done" } },
    ]);
    // Without progressToken, notifyProgress is absent and nothing is emitted.
    notes.length = 0;
    const without = await handleMcp(
      progressDef,
      req("tools/call", { name: "echo", _meta: modernMeta() }),
      headers("tools/call", "echo"),
      { onNotification: (n) => notes.push(n) },
    );
    expect(without.body).toMatchObject({ result: { content: [{ text: "none" }] } });
    expect(notes).toEqual([]);
  });

  it("enforces 2026-07-28 _meta, header mismatch priority, removed legacy methods, and localhost DNS rebinding checks", async () => {
    // Missing _meta or required _meta fields when MCP-Protocol-Version: 2026-07-28 header is sent -> 400 -32602.
    const noMeta = await handleMcp(def, req("tools/list", {}), headers("tools/list"));
    expect([noMeta.status, (noMeta.body as { error: { code: number } }).error.code]).toEqual([400, MCP_ERRORS.invalidParams]);
    const noPv = await handleMcp(def, req("tools/list", { _meta: { "io.modelcontextprotocol/clientCapabilities": {} } }), headers("tools/list"));
    expect([noPv.status, (noPv.body as { error: { code: number } }).error.code]).toEqual([400, MCP_ERRORS.invalidParams]);
    const noCaps = await handleMcp(def, req("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }), headers("tools/list"));
    expect([noCaps.status, (noCaps.body as { error: { code: number } }).error.code]).toEqual([400, MCP_ERRORS.invalidParams]);

    // Header/body protocolVersion mismatch returns -32020 even when body has a legacy/unsupported version.
    const pvMismatch = await handleMcp(
      def,
      req("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25", "io.modelcontextprotocol/clientCapabilities": {} } }),
      headers("tools/list"),
    );
    expect([pvMismatch.status, (pvMismatch.body as { error: { code: number } }).error.code]).toEqual([400, MCP_ERRORS.headerMismatch]);

    // Removed legacy methods (initialize, ping) return 404 -32601 in modern 2026-07-28 era.
    const modInit = await handleMcp(def, req("initialize", { _meta: modernMeta() }), headers("initialize"));
    expect([modInit.status, (modInit.body as { error: { code: number } }).error.code]).toEqual([404, MCP_ERRORS.methodNotFound]);
    const modPing = await handleMcp(def, req("ping", { _meta: modernMeta() }), headers("ping"));
    expect([modPing.status, (modPing.body as { error: { code: number } }).error.code]).toEqual([404, MCP_ERRORS.methodNotFound]);

    // Localhost DNS rebinding check helper.
    expect(isLocalhostRequest(new Headers({ host: "127.0.0.1:8787" }))).toBe(true);
    expect(isLocalhostRequest(new Headers({ host: "localhost:3000", origin: "http://localhost:3000" }))).toBe(true);
    expect(isLocalhostRequest(new Headers({ host: "[::1]:8080", origin: "http://[::1]:8080" }))).toBe(true);
    expect(isLocalhostRequest(new Headers({ host: "evil.example.com" }))).toBe(false);
    expect(isLocalhostRequest(new Headers({ host: "127.0.0.1:8787", origin: "https://evil.example.com" }))).toBe(false);
    expect(isLocalhostRequest(new Headers({}))).toBe(false);
  });
});
