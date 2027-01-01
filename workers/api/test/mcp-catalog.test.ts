// devicebasedauth.org STATUS B17 VX8: titles, explicit annotation hints, and the checked-in catalog
// (node scripts/generate-tool-catalog.mjs).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { toolCatalog } from "../src/mcp-tools.ts";
import checkedIn from "../../../spec/tools.json";
import { auth, BASE, bootstrap } from "./helpers.ts";
import { hasChat } from "./with-chat.ts";

describe("MCP tool catalog", () => {
  it("matches spec/tools.json and sets every hint", () => {
    const catalog = toolCatalog();
    // A relay without chat has the same tools but for chat's.
    const tools = checkedIn.tools.filter((t) => hasChat || !t.name.startsWith("chat_"));
    expect({ ...checkedIn, tools }).toEqual(JSON.parse(JSON.stringify(catalog)));
    expect(catalog.tools.filter((t) => "dry_run" in t).map((t) => t.name)).toEqual(["publish"]);
    for (const t of catalog.tools) expect(t.outputSchema, t.name).toMatchObject({ type: "object" });
    for (const t of catalog.tools) for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) expect(typeof t.annotations[hint], `${t.name} ${hint}`).toBe("boolean");
  });
  it("tools/list serves titles and annotations, not internal fields", async () => {
    const a = await bootstrap("mcpcat", 1);
    const r = await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: { ...auth(a.token), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const body = (await r.json()) as { result: { tools: Record<string, unknown>[] } };
    const publish = body.result.tools.find((t) => t.name === "publish")!;
    expect(publish.annotations).toEqual({ title: "Publish", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(publish.scope).toBeUndefined();
    expect(publish.thirdParty).toBeUndefined();
  });
  it("GET /mcp says how to connect; an SSE request still gets 405", async () => {
    const r = await SELF.fetch(`${BASE}/mcp`);
    expect(r.status).toBe(200);
    const hint = (await r.json()) as { tools: string[]; docs: string; llms_txt: string; auth: { protected_resource_metadata: string } };
    expect(hint.tools).toEqual(toolCatalog().tools.map((t) => t.name));
    expect(hint.docs).toMatch(/\/docs\/agents\.html$/);
    expect(hint.llms_txt).toMatch(/\/llms\.txt$/);
    expect(hint.auth.protected_resource_metadata).toMatch(/\/\.well-known\/oauth-protected-resource$/);
    const sse = await SELF.fetch(`${BASE}/mcp`, { headers: { accept: "text/event-stream" } });
    expect(sse.status).toBe(405);
    expect(sse.headers.get("allow")).toBe("POST");
  });
});
