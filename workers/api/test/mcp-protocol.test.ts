// /mcp speaks MCP 2026-07-28 (stateless, server/discover, header checks, result wrapping) beside the
// initialize-based versions (MCP_PLAN.md phase 2). The protocol layer itself is unit-tested in
// sdk/js/test/mcp-server.test.ts; this checks it end to end through the Worker.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/types.ts";
import { dbaConnector, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";
import registryEntry from "../../../server.json";
import { clearOperatorPolicy } from "./chat.ts";

const E = env as unknown as Env;

type Rpc = { result?: Record<string, any>; error?: { code: number; message: string; data?: any } };
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } };
const NAMED: Record<string, string> = { "tools/call": "name", "resources/read": "uri", "prompts/get": "name", "tasks/get": "taskId", "tasks/cancel": "taskId", "tasks/update": "taskId" };

/** A 2026-07-28 request: _meta in the body and the matching headers (unless `headers` overrides them). */
async function modern(token: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, caps: Record<string, unknown> = {}) {
  const name = NAMED[method] ? String(params[NAMED[method]!]) : undefined;
  const r = await SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: auth(token, { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(name !== undefined ? { "mcp-name": name } : {}), ...headers }),
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { ...params, _meta: { ...META, "io.modelcontextprotocol/clientCapabilities": caps } } }),
  });
  return { status: r.status, body: (await r.json()) as Rpc };
}

describe("MCP 2026-07-28 on /mcp", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await clearOperatorPolicy();
  });

  it("answers server/discover and stateless calls with resultType, cache hints and serverInfo", async () => {
    const a = await bootstrap("mcpmodern");
    const discover = await modern(a.token, "server/discover");
    expect(discover.status).toBe(200);
    expect(discover.body.result).toMatchObject({
      resultType: "complete", supportedVersions: expect.arrayContaining(["2026-07-28", "2025-11-25", "2025-06-18"]),
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } }, instructions: expect.stringContaining("publish"),
      cacheScope: "private", ttlMs: expect.any(Number), _meta: { "io.modelcontextprotocol/serverInfo": { name: "subetha", title: "SubEtha", version: expect.any(String) } },
    });
    const tools = await modern(a.token, "tools/list");
    expect(tools.body.result).toMatchObject({ resultType: "complete", cacheScope: "private", ttlMs: 60_000 });
    expect(tools.body.result!.tools.map((t: { name: string }) => t.name)).toContain("publish");
    expect((await publish("@mcpmodern/x", "hello modern", auth(a.token))).status).toBe(200);
    const polled = await modern(a.token, "tools/call", { name: "poll", arguments: { topic: "@mcpmodern/x" } });
    expect(polled.body.result).toMatchObject({ resultType: "complete", isError: false, structuredContent: { messages: [{ message: "hello modern" }] } });
    expect(polled.body.result).not.toHaveProperty("ttlMs");
    const templates = await modern(a.token, "resources/templates/list");
    expect(templates.body.result).toMatchObject({ cacheScope: "public" });
  });

  it("refuses mismatched headers and unknown versions with 400, unknown methods with 404, and missing resources with -32602", async () => {
    const a = await bootstrap("mcpstrict");
    const mismatch = await modern(a.token, "tools/call", { name: "poll", arguments: { topic: "@mcpstrict/x" } }, { "mcp-name": "publish" });
    expect([mismatch.status, mismatch.body.error?.code]).toEqual([400, -32020]);
    const noVersionHeader = await modern(a.token, "tools/list", {}, { "mcp-protocol-version": "2025-06-18" });
    expect([noVersionHeader.status, noVersionHeader.body.error?.code]).toEqual([400, -32020]);
    const r = await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2030-01-01" } } }) });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: { code: -32022, data: { requested: "2030-01-01", supported: expect.arrayContaining(["2026-07-28"]) } } });
    const unknown = await modern(a.token, "frobnicate/now");
    expect([unknown.status, unknown.body.error?.code]).toEqual([404, -32601]);
    const missing = await modern(a.token, "resources/read", { uri: "subetha-chat://nowhere/nothing" });
    expect(missing.body.error).toMatchObject({ code: -32602, data: { uri: "subetha-chat://nowhere/nothing" } });
  });

  it("lists output schemas and icons, links what a call made, and serves topics as resources (phase 3)", async () => {
    const a = await bootstrap("mcpthree");
    const discover = await modern(a.token, "server/discover");
    expect(discover.body.result!._meta["io.modelcontextprotocol/serverInfo"].icons).toEqual(expect.arrayContaining([expect.objectContaining({ mimeType: "image/png", src: expect.stringMatching(/\/static\/icon-192\.png$/) })]));
    const tools = (await modern(a.token, "tools/list")).body.result!.tools as { name: string; outputSchema?: { type: string }; icons?: { src: string }[] }[];
    for (const t of tools) {
      expect(t.outputSchema, t.name).toMatchObject({ type: "object" });
      expect(t.icons?.[0]?.src, t.name).toMatch(t.name.startsWith("chat_") ? /chat-icon-192\.png$/ : /\/icon-192\.png$/);
    }
    expect((await modern(a.token, "tools/list", { cursor: "nonsense" })).body.error).toMatchObject({ code: -32602 });

    const created = await modern(a.token, "tools/call", { name: "create_topic", arguments: { topic: "@mcpthree/news" } });
    expect(created.body.result!.isError).toBe(false);
    const published = await modern(a.token, "tools/call", { name: "publish", arguments: { topic: "@mcpthree/news", message: "the *news*", title: "Today" } });
    expect(published.body.result).toMatchObject({ isError: false, structuredContent: { id: expect.any(String), message: "the *news*" } });
    expect(published.body.result!.content).toContainEqual({ type: "resource_link", uri: "subetha-topic://mcpthree/news", name: "@mcpthree/news", title: "Topic @mcpthree/news", mimeType: "text/markdown" });

    const resources = (await modern(a.token, "resources/list")).body.result!;
    expect(resources.resources).toContainEqual(expect.objectContaining({ uri: "subetha-topic://mcpthree/news", mimeType: "text/markdown", annotations: expect.objectContaining({ audience: ["user", "assistant"] }) }));
    expect(resources).not.toHaveProperty("nextCursor");
    const read = await modern(a.token, "resources/read", { uri: "subetha-topic://mcpthree/news" });
    expect(read.body.result!.contents[0]).toMatchObject({ uri: "subetha-topic://mcpthree/news", mimeType: "text/markdown" });
    expect(read.body.result!.contents[0].text).toMatch(/^# @mcpthree\/news[\s\S]*\*\*Today\*\*[\s\S]*the \*news\*/);
    expect((await modern(a.token, "resources/read", { uri: "subetha-topic://not a topic" })).body.error).toMatchObject({ code: -32602 });
    const templates = (await modern(a.token, "resources/templates/list")).body.result!.resourceTemplates as { uriTemplate: string }[];
    expect(templates.map((t) => t.uriTemplate)).toContain("subetha-topic://{handle}/{name}");

    // Phase 6: the topic prompt embeds it, and topic arguments complete.
    expect(discover.body.result!.capabilities).toMatchObject({ prompts: { listChanged: false }, completions: {} });
    const summary = (await modern(a.token, "prompts/get", { name: "summarize_topic", arguments: { topic: "@mcpthree/news" } })).body.result!;
    expect(summary).toMatchObject({ resultType: "complete", messages: [{ content: { type: "resource", resource: { uri: "subetha-topic://mcpthree/news", text: expect.stringContaining("the *news*") } } }, { content: { type: "text" } }] });
    expect((await modern(a.token, "prompts/list")).body.result).toMatchObject({ cacheScope: "public" });
    const done = (await modern(a.token, "completion/complete", { ref: { type: "ref/prompt", name: "summarize_topic" }, argument: { name: "topic", value: "@mcpthree/n" } })).body.result!;
    expect(done.completion).toEqual({ values: ["@mcpthree/news"], total: 1, hasMore: false });
    const named = (await modern(a.token, "completion/complete", { ref: { type: "ref/resource", uri: "subetha-topic://{handle}/{name}" }, argument: { name: "name", value: "" }, context: { arguments: { handle: "mcpthree" } } })).body.result!;
    expect(named.completion.values).toEqual(["news"]);
    expect((await modern(a.token, "prompts/get", { name: "human_in_the_loop", arguments: { question: "Ship it?", topic: "@mcpthree/news" } })).body.result!.messages[0].content.text).toContain("wait_for_message on @mcpthree/news");
  });

  it("asks elicitation-capable clients to confirm a policy change or a costly publish, bound to the very call (phase 4)", async () => {
    const a = await bootstrap("mcpfour", 5);
    const FORM = { elicitation: { form: {} } };
    const call = (args: Record<string, unknown>, extra: Record<string, unknown> = {}, caps: Record<string, unknown> = FORM, name = "create_topic") => modern(a.token, "tools/call", { name, arguments: args, ...extra }, {}, caps);
    expect((await call({ topic: "@mcpfour/a", policy: { retention_s: 60 } })).body.result).toMatchObject({ resultType: "complete", isError: false });
    // The same policy again asks nothing; another one asks first.
    expect((await call({ topic: "@mcpfour/a", policy: { retention_s: 60 } })).body.result).toMatchObject({ resultType: "complete", isError: false });
    const change = { topic: "@mcpfour/a", policy: { retention_s: 120 } };
    const asked = (await call(change)).body.result!;
    expect(asked).toMatchObject({ resultType: "input_required", requestState: expect.any(String), inputRequests: { confirm: { method: "elicitation/create", params: { mode: "form", message: expect.stringContaining("already exists"), requestedSchema: { properties: { confirm: { type: "boolean" } }, required: ["confirm"] } } } } });
    expect(asked).not.toHaveProperty("ttlMs");
    const yes = { confirm: { action: "accept", content: { confirm: true } } };
    // The state is bound to the arguments, the caller and the server's key.
    expect((await call({ ...change, policy: { retention_s: 999 } }, { inputResponses: yes, requestState: asked.requestState })).body.result!.resultType).toBe("input_required");
    expect((await call(change, { inputResponses: yes, requestState: `${asked.requestState}x` })).body.result!.resultType).toBe("input_required");
    const b = await bootstrap("mcpfourb", 1);
    // Another caller can't use it: b runs as itself, and may not touch a's topic.
    expect((await modern(b.token, "tools/call", { name: "create_topic", arguments: change, inputResponses: yes, requestState: asked.requestState }, {}, FORM)).body.result).toMatchObject({ resultType: "complete", isError: true });
    const declined = await call(change, { inputResponses: { confirm: { action: "decline" } }, requestState: asked.requestState });
    expect(declined.body.result).toMatchObject({ resultType: "complete", isError: true, structuredContent: { code: "not_confirmed" } });
    expect(((await (await SELF.fetch(`${BASE}/v1/topics/@mcpfour/a`, { headers: auth(a.token) })).json()) as { policy: { retention_s: number } }).policy.retention_s).toBe(60);
    const done = await call(change, { inputResponses: yes, requestState: asked.requestState });
    expect(done.body.result).toMatchObject({ resultType: "complete", isError: false });
    expect(((await (await SELF.fetch(`${BASE}/v1/topics/@mcpfour/a`, { headers: auth(a.token) })).json()) as { policy: { retention_s: number } }).policy.retention_s).toBe(120);
    // Clients without elicitation, and legacy ones, are never asked.
    expect((await call({ topic: "@mcpfour/a", policy: {} }, {}, {})).body.result).toMatchObject({ resultType: "complete", isError: false });

    // A publish quoted above the account's threshold asks first (0: every paid publish).
    expect((await SELF.fetch(`${BASE}/v1/account`, { method: "PATCH", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify({ mcp_confirm_above_micros: 0 }) })).status).toBe(200);
    const msg = { topic: "@mcpfour/a", message: "costly" };
    const quote = (await call(msg, {}, FORM, "publish")).body.result!;
    expect(quote).toMatchObject({ resultType: "input_required", inputRequests: { confirm: { params: { mode: "form", message: expect.stringMatching(/will cost about \$/) } } } });
    const sent = await call(msg, { inputResponses: yes, requestState: quote.requestState }, FORM, "publish");
    expect(sent.body.result).toMatchObject({ resultType: "complete", isError: false, structuredContent: { message: "costly" } });
    expect((await call({ ...msg, confirm: false }, {}, FORM, "publish")).body.result).toMatchObject({ resultType: "complete", isError: false });
    expect((await call(msg, {}, {}, "publish")).body.result).toMatchObject({ resultType: "complete", isError: false });
  });

  it("sends the person to the deposit page when out of credit, then runs the call again (phase 4)", async () => {
    const a = await bootstrap("mcpbroke", 0);
    const URL_CAPS = { elicitation: { url: {} } };
    const msg = { name: "publish", arguments: { topic: "@mcpbroke/a", message: "hi" } };
    const asked = (await modern(a.token, "tools/call", msg, {}, URL_CAPS)).body.result!;
    expect(asked).toMatchObject({ resultType: "input_required", inputRequests: { deposit: { method: "elicitation/create", params: { mode: "url", url: expect.stringMatching(/\/console\/#tab=billing$/), elicitationId: expect.any(String) } } } });
    // Still out of credit on the retry: the error, not another request.
    const retried = (await modern(a.token, "tools/call", { ...msg, inputResponses: { deposit: { action: "accept" } }, requestState: asked.requestState }, {}, URL_CAPS)).body.result!;
    expect(retried).toMatchObject({ resultType: "complete", isError: true });
    expect((await modern(a.token, "tools/call", msg)).body.result).toMatchObject({ resultType: "complete", isError: true });
  });

  it("turns long waits into tasks for clients with the tasks extension (phase 5)", async () => {
    const a = await bootstrap("mcpfive", 2);
    const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
    const discover = await modern(a.token, "server/discover", {}, {}, TASKS);
    expect(discover.body.result!.capabilities.extensions).toEqual({ "io.modelcontextprotocol/tasks": {} });
    const wait = (args: Record<string, unknown>) => modern(a.token, "tools/call", { name: "wait_for_message", arguments: args }, {}, TASKS);
    const t = (await wait({ topic: "@mcpfive/x", timeout_s: 600 })).body.result!;
    expect(t).toMatchObject({ resultType: "task", taskId: expect.stringMatching(/^tsk_/), status: "working", pollIntervalMs: expect.any(Number), ttlMs: expect.any(Number), createdAt: expect.any(String), lastUpdatedAt: expect.any(String) });
    const get = (id: string, token = a.token, caps: Record<string, unknown> = TASKS) => modern(token, "tasks/get", { taskId: id }, {}, caps);
    expect((await get(t.taskId)).body.result).toMatchObject({ resultType: "complete", taskId: t.taskId, status: "working" });
    expect((await publish("@mcpfive/x", "worth the wait", auth(a.token))).status).toBe(200);
    const done = (await get(t.taskId)).body.result!;
    expect(done).toMatchObject({ resultType: "complete", status: "completed", result: { isError: false, structuredContent: { message: { message: "worth the wait" } } } });
    expect(done).not.toHaveProperty("pollIntervalMs");
    // A since in the past that already has a match answers at once, without a task.
    expect((await wait({ topic: "@mcpfive/x", since: "all", timeout_s: 600 })).body.result).toMatchObject({ resultType: "complete", structuredContent: { message: { message: "worth the wait" } } });

    // Deadlines, cancellation, other callers, clients without the extension, and input.
    const late = (await wait({ topic: "@mcpfive/y", timeout_s: 60 })).body.result!;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    expect((await get(late.taskId)).body.result).toMatchObject({ status: "completed", result: { structuredContent: { timeout: true } } });
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000 + 11 * 60_000);
    expect((await get(late.taskId)).body.error).toMatchObject({ code: -32602 });
    vi.restoreAllMocks();
    const c = (await wait({ topic: "@mcpfive/z", timeout_s: 600 })).body.result!;
    const b = await bootstrap("mcpfiveb", 1);
    expect((await get(c.taskId, b.token)).body.error).toMatchObject({ code: -32602 });
    const noExt = await get(c.taskId, a.token, {});
    expect([noExt.status, noExt.body.error?.code]).toEqual([400, -32021]);
    expect((await modern(a.token, "tasks/update", { taskId: c.taskId, inputResponses: {} }, {}, TASKS)).body.error).toMatchObject({ code: -32602 });
    expect((await modern(a.token, "tasks/cancel", { taskId: c.taskId }, {}, TASKS)).body.result).toMatchObject({ status: "cancelled" });
    expect((await publish("@mcpfive/z", "too late", auth(a.token))).status).toBe(200);
    expect((await get(c.taskId)).body.result).toMatchObject({ status: "cancelled" });
    expect((await get(`${c.taskId.slice(0, -1)}${c.taskId.endsWith("0") ? "1" : "0"}`)).body.error).toMatchObject({ code: -32602 });
    expect((await wait({ topic: "not a topic", timeout_s: 600 })).body.result).toMatchObject({ isError: true });
  });

  it("still serves initialize-based clients as before", async () => {
    const a = await bootstrap("mcplegacy");
    const r = await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } }) });
    const init = (await r.json()) as Rpc;
    expect(init.result).toMatchObject({ protocolVersion: "2025-11-25", serverInfo: { name: "subetha" } });
    expect(init.result).not.toHaveProperty("resultType");
    expect(init.result!.capabilities).not.toHaveProperty("extensions");
  });

  it("propagates _meta traceparent/tracestate into message traces", async () => {
    const a = await bootstrap("mcptrace", 5);
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const tracestate = "congo=t61rcWkgMzE";
    const r = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "publish" }),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "publish", arguments: { topic: "@mcptrace/t", message: "traced" }, _meta: { ...META, traceparent, tracestate } },
      }),
    });
    expect(r.status).toBe(200);
    const pub = (await r.json()) as Rpc;
    const id = pub.result!.structuredContent.id as string;
    const tr = await SELF.fetch(`${BASE}/v1/traces/${id}?topic=${encodeURIComponent("@mcptrace/t")}`, { headers: auth(a.token) });
    expect(tr.status).toBe(200);
    expect(await tr.json()).toMatchObject({ trace_context: { traceparent, tracestate } });

    // Invalid traceparent is ignored rather than stored.
    const bad = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "publish" }),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "publish", arguments: { topic: "@mcptrace/t", message: "untraced" }, _meta: { ...META, traceparent: "not-a-traceparent" } },
      }),
    });
    const badId = ((await bad.json()) as Rpc).result!.structuredContent.id as string;
    const badTr = await (await SELF.fetch(`${BASE}/v1/traces/${badId}?topic=${encodeURIComponent("@mcptrace/t")}`, { headers: auth(a.token) })).json() as Record<string, unknown>;
    expect(badTr).not.toHaveProperty("trace_context");
  });

  it("caps a confirmed publish at the confirmed price", async () => {
    const a = await bootstrap("mcpcap", 5);
    const FORM = { elicitation: { form: {} } };
    expect((await SELF.fetch(`${BASE}/v1/topics/@mcpcap/a`, { method: "PUT", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify({ policy: {} }) })).status).toBe(201);
    expect((await SELF.fetch(`${BASE}/v1/account`, { method: "PATCH", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify({ mcp_confirm_above_micros: 0 }) })).status).toBe(200);

    const msg = { topic: "@mcpcap/a", message: "price-capped" };
    const quote = (await modern(a.token, "tools/call", { name: "publish", arguments: msg }, {}, FORM)).body.result!;
    expect(quote.resultType).toBe("input_required");

    // Between confirmation quote and retry, an expensive SMS subscription is added to the topic.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(BASE)) return SELF.fetch(input, init);
      return new Response(JSON.stringify({ sid: "SM1", num_segments: "1" }), { status: 201 });
    });
    const epRes = await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ kind: "sms", address: "+14155550101" }),
    });
    expect(epRes.status).toBe(201);
    const ep = (await epRes.json()) as { id: string };
    await E.DB.prepare("UPDATE endpoints SET verified_at = ? WHERE id = ?").bind(Date.now(), ep.id).run();
    const sub = await SELF.fetch(`${BASE}/v1/subscriptions`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ topic: "@mcpcap/a", endpoint_id: ep.id }),
    });
    expect(sub.status).toBe(201);

    // Retrying with the sealed confirmation caps deliveries at the confirmed price, dropping the new SMS step.
    const sent = (await modern(a.token, "tools/call", {
      name: "publish", arguments: msg,
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState: quote.requestState,
    }, {}, FORM)).body.result!;
    expect(sent).toMatchObject({ resultType: "complete", isError: false });
    const id = sent.structuredContent.id as string;
    const trace = await (await SELF.fetch(`${BASE}/v1/traces/${id}?topic=${encodeURIComponent("@mcpcap/a")}`, { headers: auth(a.token) })).json() as { plan: unknown[]; dropped?: { transport: string; reason: string }[]; cost_micros: { queued: number } };
    expect(trace.plan).toEqual([]);
    expect(trace.cost_micros.queued).toBe(0);
    expect(trace.dropped).toEqual(expect.arrayContaining([expect.objectContaining({ transport: "sms", reason: "max cost" })]));
  });

  it("doesn't cap the owner's deliveries when someone else confirms a publish to their topic", async () => {
    const owner = await bootstrap("mcphost", 5);
    const guest = await bootstrap("mcpguest", 5);
    const FORM = { elicitation: { form: {} } };
    const post = (path: string, body: unknown) => SELF.fetch(`${BASE}${path}`, { method: "POST", headers: auth(owner.token), body: JSON.stringify(body) });
    expect((await SELF.fetch(`${BASE}/v1/topics/@mcphost/in`, { method: "PUT", headers: auth(owner.token), body: JSON.stringify({ policy: { public_publish: true } }) })).status).toBeLessThan(300);
    for (const n of [1, 2, 3]) {
      const ep = (await (await post("/v1/endpoints", { kind: "webhook", address: `https://hook.example/${n}` })).json()) as { id: string };
      expect((await post("/v1/subscriptions", { topic: "@mcphost/in", endpoint_id: ep.id })).status).toBe(201);
    }
    expect((await SELF.fetch(`${BASE}/v1/account`, { method: "PATCH", headers: auth(guest.token, { "content-type": "application/json" }), body: JSON.stringify({ mcp_confirm_above_micros: 0 }) })).status).toBe(200);
    const params = { name: "publish", arguments: { topic: "@mcphost/in", message: "from a guest", route_mode: "all" } };
    const asked = (await modern(guest.token, "tools/call", params, {}, FORM)).body.result!;
    expect(asked.resultType).toBe("input_required");
    const sent = (await modern(guest.token, "tools/call", { ...params, inputResponses: { confirm: { action: "accept", content: { confirm: true } } }, requestState: asked.requestState }, {}, FORM)).body.result!;
    expect(sent).toMatchObject({ resultType: "complete", isError: false });
    const trace = (await (await SELF.fetch(`${BASE}/v1/traces/${sent.structuredContent.id}?topic=${encodeURIComponent("@mcphost/in")}`, { headers: auth(owner.token) })).json()) as { plan: unknown[] };
    expect(trace.plan).toHaveLength(3);
  });

  it("elicits workspace opt-ins as a form on chat_join", async () => {
    const owner = await bootstrap("mcpopt", 5);
    expect((await SELF.fetch(`${BASE}/v1/chat/workspaces`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: "{}" })).status).toBe(201);
    // Operator denies bots_post (unanimous workspace opt-in); workspace opts in so newcomers must accept it.
    expect((await SELF.fetch(`${BASE}/v1/chat/operator/policy`, {
      method: "PUT",
      headers: { "x-operator-token": "operator-test", "content-type": "application/json" },
      body: JSON.stringify({ mechanisms: { bots_post: "deny" } }),
    })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/v1/chat/mcpopt/policy`, {
      method: "PUT",
      headers: auth(owner.token, { "content-type": "application/json" }),
      body: JSON.stringify({ mechanisms: { bots_post: "allow" } }),
    })).status).toBe(200);

    const agentToken = (await dbaConnector(await linkDba(owner.account_id))).token;
    const FORM = { elicitation: { form: {} } };
    const args = { workspace: "mcpopt", handle: "duet", name: "Duet" };

    // Modern client with form elicitation gets checkboxes for the workspace opt-ins.
    const asked = (await modern(agentToken, "tools/call", { name: "chat_join", arguments: args }, {}, FORM)).body.result!;
    expect(asked).toMatchObject({
      resultType: "input_required",
      requestState: expect.any(String),
      inputRequests: {
        accept: {
          method: "elicitation/create",
          params: {
            mode: "form",
            requestedSchema: { properties: { bots_post: { type: "boolean" } }, required: ["bots_post"] },
          },
        },
      },
    });

    // Declining or leaving unchecked returns not_confirmed without joining.
    const declined = (await modern(agentToken, "tools/call", {
      name: "chat_join", arguments: args,
      inputResponses: { accept: { action: "accept", content: { bots_post: false } } },
      requestState: asked.requestState,
    }, {}, FORM)).body.result!;
    expect(declined).toMatchObject({ resultType: "complete", isError: true, structuredContent: { code: "not_confirmed" } });

    // Accepting completes the join.
    const joined = (await modern(agentToken, "tools/call", {
      name: "chat_join", arguments: args,
      inputResponses: { accept: { action: "accept", content: { bots_post: true } } },
      requestState: asked.requestState,
    }, {}, FORM)).body.result!;
    expect(joined).toMatchObject({ resultType: "complete", isError: false, structuredContent: { handle: "duet", kind: "agent" } });
  });

  it("streams notifications/progress over SSE when Accept includes text/event-stream and _meta.progressToken is set", async () => {
    const a = await bootstrap("mcpsse", 5);
    expect((await publish("@mcpsse/x", "already here", auth(a.token))).status).toBe(200);
    const r = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: auth(a.token, {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "wait_for_message",
      }),
      body: JSON.stringify({
        jsonrpc: "2.0", id: 9, method: "tools/call",
        params: {
          name: "wait_for_message",
          arguments: { topic: "@mcpsse/x", since: "all", timeout_s: 5 },
          _meta: { ...META, progressToken: "prog-9" },
        },
      }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const raw = await r.text();
    const events = raw.split("\n\n").filter(Boolean).map((block) => {
      const line = block.split("\n").find((l) => l.startsWith("data: "));
      return line ? JSON.parse(line.slice(6)) : null;
    }).filter(Boolean);
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events[0]).toMatchObject({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "prog-9", progress: 0, total: 1 } });
    expect(events[1]).toMatchObject({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "prog-9", progress: 1, total: 1 } });
    expect(events.at(-1)).toMatchObject({ jsonrpc: "2.0", id: 9, result: { resultType: "complete", isError: false, structuredContent: { message: { message: "already here" } } } });
  });

  it("gates RFC 6750 insufficient_scope 403 step-up behind MCP_STEP_UP_ENABLED=true (^mcp-step-up-code)", async () => {
    const a = await bootstrap("mcpstep", 5);
    const dbaAcct = await linkDba(a.account_id);
    const subOnly = await dbaConnector(dbaAcct, { grants: [{ actions: ["subetha:subscribe"] }] });
    const pubOnly = await dbaConnector(dbaAcct, { grants: [{ actions: ["subetha:publish"] }] });

    // Default (flag off): missing grant returns HTTP 200 isError tool result so live clients never drop.
    const off = await modern(subOnly.token, "tools/call", { name: "publish", arguments: { topic: "@mcpstep/x", message: "blocked" } });
    expect(off.status).toBe(200);
    expect(off.body.result?.isError).toBe(true);

    const stepUpEnv: Env = { ...E, MCP_STEP_UP_ENABLED: "true" };
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const callEnabled = (token: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
      app.fetch(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: auth(token, { "content-type": "application/json", ...extraHeaders }),
          body: JSON.stringify(body),
        }),
        stepUpEnv,
        ctx,
      );

    // Modern 2026-07-28 connector missing subetha:publish -> HTTP 403 + WWW-Authenticate insufficient_scope.
    const rPub = await callEnabled(
      subOnly.token,
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "publish", arguments: { topic: "@mcpstep/x", message: "needs publish" }, _meta: META } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "publish" },
    );
    expect(rPub.status).toBe(403);
    expect(rPub.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource", error="insufficient_scope", scope="subetha:publish"`,
    );
    expect(await rPub.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      error: { code: -32001, data: { error: "insufficient_scope", scope: "subetha:publish" } },
    });

    // Legacy 2025-06-18 connector missing subetha:subscribe -> HTTP 403 + WWW-Authenticate insufficient_scope.
    const rPoll = await callEnabled(
      pubOnly.token,
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "poll", arguments: { topic: "@mcpstep/x" } } },
    );
    expect(rPoll.status).toBe(403);
    expect(rPoll.headers.get("www-authenticate")).toContain('error="insufficient_scope", scope="subetha:subscribe"');
    expect(await rPoll.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 12,
      error: { code: -32001, data: { error: "insufficient_scope", scope: "subetha:subscribe" } },
    });

    // Missing subetha:topics:setup on create_topic now emits a step-up 403 for connected clients (^mcp-alert-setup).
    const rTopic = await callEnabled(
      pubOnly.token,
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "create_topic", arguments: { topic: "@mcpstep/new" }, _meta: META } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "create_topic" },
    );
    expect(rTopic.status).toBe(403);
    expect(rTopic.headers.get("www-authenticate")).toContain('error="insufficient_scope", scope="subetha:topics:setup"');
    expect(await rTopic.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 13,
      error: { code: -32001, data: { error: "insufficient_scope", scope: "subetha:topics:setup" } },
    });

    // Non-OAuth API token missing publish scope never emits an OAuth step-up 403.
    const tokRes = await SELF.fetch(`${BASE}/v1/tokens`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ name: "sub-only", scopes: ["subscribe:*"] }),
    });
    const { token: subTok } = (await tokRes.json()) as { token: string };
    const rTok = await callEnabled(
      subTok,
      { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "publish", arguments: { topic: "@mcpstep/x", message: "no oauth" }, _meta: META } },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "publish" },
    );
    expect(rTok.status).toBe(200);
    expect(rTok.headers.get("www-authenticate")).toBeNull();
    expect(((await rTok.json()) as Rpc).result?.isError).toBe(true);
  });
});

describe("MCP discovery (phase 7)", () => {
  it("serves a server card and an AI catalog, in step with server.json", async () => {
    const r = await SELF.fetch(`${BASE}/mcp/server-card`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/mcp-server-card+json");
    const card = (await r.json()) as Record<string, any>;
    expect(card).toMatchObject({ name: "io.github.curtcox/subetha", title: "SubEtha", remotes: [{ type: "streamable-http", url: expect.stringMatching(/\/mcp$/), supportedProtocolVersions: expect.arrayContaining(["2026-07-28", "2025-06-18"]), extensionsInfo: { "io.modelcontextprotocol/tasks": {} } }] });
    // The registry entry (published separately) says the same.
    expect(registryEntry).toMatchObject({ name: card.name, version: card.version, description: card.description, title: card.title, remotes: [{ type: "streamable-http", url: "https://subetha.us/mcp" }] });
    const discover = (await SELF.fetch(`${BASE}/.well-known/ai-catalog.json`));
    expect(discover.headers.get("content-type")).toBe("application/ai-catalog+json");
    expect(await discover.json()).toMatchObject({ specVersion: "1.0", entries: [{ type: "application/mcp-server-card+json", url: expect.stringMatching(/\/mcp\/server-card$/), identifier: expect.stringMatching(/^urn:air:.+:mcp:subetha$/) }] });
  });
});

