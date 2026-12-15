import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { createConformanceDefinition, DEFAULT_SCENARIOS, handleConformanceHttpRequest, parseArgs } from "../../../scripts/mcp-conformance.mjs";

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};

function hdrs(method: string, name?: string, extra: Record<string, string> = {}) {
  return new Headers({
    host: "127.0.0.1:8787",
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(name !== undefined ? { "mcp-name": name } : {}),
    ...extra,
  });
}

describe("scripts/mcp-conformance.mjs", () => {
  it("parses CLI args and exposes curated 2026-07-28 scenarios", () => {
    expect(parseArgs(["--scenario", "server-stateless,caching", "--offline", "--port=9000"])).toEqual({
      scenario: "server-stateless,caching",
      offline: "1",
      port: "9000",
    });
    expect(DEFAULT_SCENARIOS).toContain("server-stateless");
    expect(DEFAULT_SCENARIOS).toContain("http-header-validation");
    expect(DEFAULT_SCENARIOS).toContain("input-required-result-tampered-state");
  });

  it("blocks non-localhost Host/Origin and streams SSE progress notifications", async () => {
    const def = createConformanceDefinition();

    const blocked = await handleConformanceHttpRequest(
      def,
      "POST",
      hdrs("tools/list", undefined, { host: "evil.example.com" }),
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
    );
    expect(blocked.status).toBe(403);

    const sse = await handleConformanceHttpRequest(
      def,
      "POST",
      hdrs("tools/call", "test_tool_with_progress", { accept: "application/json, text/event-stream" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "test_tool_with_progress", arguments: {}, _meta: { ...META, progressToken: "p-1" } },
      }),
    );
    expect(sse.status).toBe(200);
    expect(sse.headers["content-type"]).toContain("text/event-stream");
    expect(sse.body).toContain("notifications/progress");
    expect(sse.body).toContain("Progress completed.");
  });

  it("exercises MRTR requestState round-trip and tampered-state rejection", async () => {
    const def = createConformanceDefinition();
    const first = await handleConformanceHttpRequest(
      def,
      "POST",
      hdrs("tools/call", "test_input_required_result_tampered_state"),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "test_input_required_result_tampered_state", arguments: {}, _meta: META },
      }),
    );
    expect(first.status).toBe(200);
    const r1 = JSON.parse(first.body) as { result: { resultType: string; requestState: string } };
    expect(r1.result.resultType).toBe("input_required");
    expect(r1.result.requestState).toBeTruthy();

    // Tampered requestState -> HTTP 400 + -32602.
    const tampered = await handleConformanceHttpRequest(
      def,
      "POST",
      hdrs("tools/call", "test_input_required_result_tampered_state"),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "test_input_required_result_tampered_state",
          arguments: {},
          requestState: `${r1.result.requestState}x`,
          inputResponses: { confirm: { action: "accept", content: { ok: true } } },
          _meta: META,
        },
      }),
    );
    expect(tampered.status).toBe(400);
    expect(JSON.parse(tampered.body)).toMatchObject({ error: { code: -32602 } });

    // Valid requestState completes.
    const ok = await handleConformanceHttpRequest(
      def,
      "POST",
      hdrs("tools/call", "test_input_required_result_tampered_state"),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "test_input_required_result_tampered_state",
          arguments: {},
          requestState: r1.result.requestState,
          inputResponses: { confirm: { action: "accept", content: { ok: true } } },
          _meta: META,
        },
      }),
    );
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ result: { resultType: "complete", content: [{ text: "state-ok" }] } });
  });
});
