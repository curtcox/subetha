// docs_search and the docs-example prompts on /mcp (devicebasedauth.org DX10, ^docs-second): free,
// read-only, answered by the vendored docs kit from the published search index. Tests read the
// committed copy of the index (apps/site/docs-index/, drift-tested against the site build).
import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDocsLoader } from "../src/mcp-docs.ts";
import { auth, balance, BASE, bootstrap, expectConforms } from "./helpers.ts";
import { hasChat } from "./with-chat.ts";

// Vite's import.meta.glob (vitest transforms it at build time); declared here, not via vite/client types.
declare global { interface ImportMeta { glob(pattern: string, options: { eager: true; import: "default" }): Record<string, unknown> } }
const files = import.meta.glob("../../../apps/site/docs-index/**/*.json", { eager: true, import: "default" });
const load = async (path: string) => {
  const file = files[`../../../apps/site/docs-index/${path.replace(/^\/docs\//, "")}`];
  if (!file) throw new Error(`${path} missing`);
  return file;
};

const rpc = (token: string, method: string, params: Record<string, unknown> = {}) =>
  SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: { ...auth(token), "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json() as Promise<{ result?: any; error?: { code: number; message: string } }>);

describe("docs_search on /mcp", () => {
  beforeEach(() => setDocsLoader(load));
  afterEach(() => setDocsLoader(null));

  it("is listed as a free, read-only tool with no scope", async () => {
    const a = await bootstrap("docsmcp1", 1);
    const tools = (await rpc(a.token, "tools/list")).result.tools as { name: string; annotations: Record<string, boolean> }[];
    const tool = tools.find((t) => t.name === "docs_search")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });

  it("finds operations, error codes and concepts, with absolute URLs, and charges nothing", async () => {
    const a = await bootstrap("docsmcp2", 1);
    const before = await balance(a.token);
    const answer = (await rpc(a.token, "tools/call", { name: "docs_search", arguments: { query: "insufficient_balance" } })).result;
    expect(answer.isError).toBe(false);
    await expectConforms("docs_search", answer);
    expect(answer.structuredContent.results[0]).toMatchObject({ id: "subetha:error/insufficient_balance", kind: "error", url: "https://subetha.us/docs/api/errors.html#insufficient_balance" });
    const ops = (await rpc(a.token, "tools/call", { name: "docs_search", arguments: { query: "POST /v1/ask", kind: "operation", limit: 3 } })).result.structuredContent.results;
    expect(ops[0].id).toBe("subetha:op/askTopic");
    expect(ops.length).toBeLessThanOrEqual(3);
    const concepts = (await rpc(a.token, "tools/call", { name: "docs_search", arguments: { query: "topic", kind: "concept" } })).result.structuredContent.results;
    expect(concepts.every((r: { kind: string }) => r.kind === "concept")).toBe(true);
    expect(await balance(a.token)).toBe(before);
  });

  it("refuses a bad query, and says the docs are unavailable when the index can't be read", async () => {
    const a = await bootstrap("docsmcp3", 1);
    const bad = (await rpc(a.token, "tools/call", { name: "docs_search", arguments: { query: "" } })).result;
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ code: "invalid_arguments", http: 400 });
    setDocsLoader(async () => { throw new Error("gone"); });
    const down = (await rpc(a.token, "tools/call", { name: "docs_search", arguments: { query: "publish" } })).result;
    expect(down.isError).toBe(true);
    expect(down.structuredContent).toMatchObject({ code: "docs_unavailable", http: 503 });
  });

  it("offers each docs example as a prompt: its steps, cost and how to run it", async () => {
    const a = await bootstrap("docsmcp4", 1);
    const prompts = (await rpc(a.token, "prompts/list")).result.prompts as { name: string; description: string }[];
    expect(prompts.some((p) => p.name === "catch_up")).toBe(hasChat);
    const example = prompts.find((p) => p.name === "example_whoami_and_topic")!;
    expect(example.description).toContain("subetha:example/whoami-and-topic");
    const got = (await rpc(a.token, "prompts/get", { name: "example_whoami_and_topic" })).result;
    const text = got.messages[0].content.text as string;
    expect(text).toContain("subetha:op/whoami");
    expect(text).toContain("at most 1000 µ$");
    expect(text).toContain("https://subetha.us/docs/examples/whoami-and-topic.html");
    expect(text).toContain("Step 2: topic (http)");
    const unknown = await rpc(a.token, "prompts/get", { name: "example_nope" });
    expect(unknown.error?.code).toBe(-32602);
  });
});
