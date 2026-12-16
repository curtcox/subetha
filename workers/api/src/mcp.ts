// Remote MCP server (Streamable HTTP, JSON responses) at /mcp — agents are devices too (PLAN §6).
// Tools call the public HTTP API in-process with the caller's credentials, so every rule
// (auth, scopes, policies, prepaid charges) applies exactly as it does to any other client.
import type { Context, Hono } from "hono";
import { CONTENT_TYPES, isTopic } from "@subetha/sdk/protocol";
import { elicitationModes, handleMcp, inputRequired, inputResponse, McpError, MCP_ERRORS, openRequestState, parseErrorAnswer, PROTOCOL_VERSIONS, resourceNotFound, sealRequestState, SUBETHA_MCP_VERSION, type JsonRpcNotification, type McpContext, type McpServerDefinition } from "@subetha/sdk/mcp";
import { hmacSha256Hex, sha256Hex } from "./crypto.ts";
import { unlinkedConnector } from "./mcp-unlinked.ts";
import type { Env, Principal } from "./types.ts";
import { CHAT_RESOURCE_TEMPLATES, CHAT_TOOLS, chatLink, commandTools, isChatTool, listChatResources, mentionAccepts, mentionAnswer, readChatResource, runChatTool, waitOn } from "./mcp-chat.ts";
import { complete, getPrompt, PROMPTS } from "./mcp-prompts.ts";
import { cancelTask, clientHasTasks, getTask, requireTasks, startTask, TASK_TOOLS, TASK_WAIT_INLINE_MAX_S, TASKS_EXTENSION, updateTask, type TaskDeps } from "./mcp-tasks.ts";
import { COMMAND_OUTPUT, OUTPUT_SCHEMAS, structured } from "./mcp-schemas.ts";
import { eventMethods, MCP_EVENT_CAPABILITY } from "./mcp-events.ts";
import { listTopicResources, readTopicResource, TOPIC_RESOURCE_TEMPLATES, TOPIC_SCHEME, topicUri } from "./mcp-topics.ts";
import { DOCS_SEARCH_TOOL, docsPrompt, docsPrompts, docsSearch, DocsError, isDocsPrompt } from "./mcp-docs.ts";

type App = Hono<{ Bindings: Env; Variables: { principal: Principal } }>;


// Annotation hints, all four explicit (devicebasedauth.org STATUS B17 VX8): AI clients ask the user
// before anything that is not read-only. Publishing reaches SMS, email and other outside services.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const topicProp = { type: "string", description: "Topic name: @handle/name or t_<26 base32 chars>" };
export const TOOLS = [
  {
    name: "publish",
    title: "Publish",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    scope: "publish",
    thirdParty: [],
    dryRun: true,
    description: "Publish a message to a topic. Every device subscribed to the topic receives it over whatever transport works. Costs a few micro-dollars; the response includes the stored message.",
    inputSchema: { type: "object", required: ["topic", "message"], properties: {
      topic: topicProp, message: { type: "string" }, title: { type: "string" },
      priority: { type: "integer", minimum: 1, maximum: 5 }, tags: { type: "array", items: { type: "string" } },
      click: { type: "string" }, icon: { type: "string" },
      actions: { type: "array", items: { type: "object" } },
      content_type: { enum: [...CONTENT_TYPES] },
      expires: { type: "integer", minimum: 0 }, hops: { type: "integer", minimum: 0, maximum: 16 },
      route_mode: { enum: ["any", "fast", "all", "cheap"] },
      max_cost_usd: { type: "number" }, deny: { type: "array", items: { type: "string" } },
      allow: { type: "array", items: { type: "string" } }, deadline_s: { type: "integer", minimum: 1 },
      idempotency_key: { type: "string" },
      confirm: { type: "boolean", default: true, description: "false: never stop to ask the person to confirm a costly publish (for unattended agents)" },
    } },
  },
  {
    name: "poll",
    title: "Poll messages",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["messages[].message", "messages[].title", "messages[].attachment"],
    description: "Return cached messages on one or more topics (comma-separated) since an id, a unix time, a duration like 10m, or 'all'.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp, since: { type: "string", default: "all" }, priority: { type: "string", description: "e.g. 4,5" }, tags: { type: "string", description: "Comma-separated; every one must be on the message" }, tags_any: { type: "string", description: "Comma-separated; at least one must be on the message" } } },
  },
  {
    name: "wait_for_message",
    title: "Wait for a message",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["message", "title", "attachment"],
    description: "Long-poll: wait up to timeout_s seconds for the next message on a topic (after `since`, default now). Returns the message or {timeout:true}.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp, since: { type: "string" }, priority: { type: "string", description: "e.g. 4,5" }, tags: { type: "string", description: "Comma-separated; every one must be on the message" }, tags_any: { type: "string", description: "Comma-separated; at least one must be on the message" }, timeout_s: { type: "integer", minimum: 1, maximum: 3600, default: 25, description: "Up to 50, or up to 3600 for clients with the MCP tasks extension (the wait becomes a task)" } } },
  },
  {
    name: "ask",
    title: "Ask a topic",
    // Not idempotent: each answer is a new model call, paid by the topic owner's own link.
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "subscribe",
    thirdParty: ["answer"],
    description: "Ask a question about a topic's recent messages; a model the topic's owner chose answers from them and cites message ids. Only topics whose owner turned ask on; the owner pays the model through their own devicebasedauth.org link.",
    inputSchema: { type: "object", required: ["topic", "question"], properties: { topic: topicProp, question: { type: "string", maxLength: 1000 }, since: { type: "string", description: "Only messages after this id, unix time or duration like 1h (default all)" } } },
  },
  {
    name: "list_topics",
    title: "List topics",
    annotations: READ,
    scope: "topics",
    thirdParty: [],
    description: "List topics owned by the authenticated account, with their policies. Needs the topics scope (a SubEtha API token); clients connected through devicebasedauth.org can't use it.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_topic",
    title: "Create topic",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    scope: "topics",
    thirdParty: [],
    description: "Create (or update the policy of) a topic in your namespace (@handle/name) or a secret t_ topic. Needs the topics scope (a SubEtha API token); clients connected through devicebasedauth.org can't use it.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp, policy: { type: "object" } } },
  },
  {
    name: "estimate_cost",
    title: "Estimate cost",
    annotations: READ,
    scope: "publish",
    thirdParty: [],
    description: "Dry run: return the delivery plan and the cost estimate (µ$) of publishing a message, without delivering it.",
    inputSchema: { type: "object", required: ["topic"], properties: {
      topic: topicProp, message: { type: "string", default: "test" },
      priority: { type: "integer", minimum: 1, maximum: 5 }, route_mode: { enum: ["any", "fast", "all", "cheap"] },
      max_cost_usd: { type: "number" }, deny: { type: "array", items: { type: "string" } },
      allow: { type: "array", items: { type: "string" } }, deadline_s: { type: "integer", minimum: 1 },
    } },
  },
  // Free and read-only: answered from the published docs search index (mcp-docs.ts), no API call.
  DOCS_SEARCH_TOOL,
] as const;

/**
 * subetha's MCP tool catalog (dba-tools/1), copied into devicebasedauth.org's spec/tools/ for its
 * gateway and plugins. Scopes are what a client asks devicebasedauth.org for (the authorization
 * server /mcp names, connector.ts): subetha:publish and subetha:subscribe. The topic tools need
 * SubEtha's own `topics` token scope, which DBA has no action for. spec/tools.json is checked for drift.
 */
export function toolCatalog() {
  return {
    format: "dba-tools/1", site: "subetha.us", mcp_url: "https://subetha.us/mcp",
    tools: [...TOOLS, ...CHAT_TOOLS].map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, securitySchemes: [t.scope === null ? { type: "oauth2" } : { type: "oauth2", scopes: [t.scope === "topics" ? t.scope : `subetha:${t.scope}`] }], third_party_content: [...t.thirdParty], ...("dryRun" in t ? { dry_run: true } : {}) })),
    removed: [],
  };
}

/**
 * The J8 dry run over MCP (devicebasedauth.org spec/conventions.md, STATUS B17 VX8): a tools/call
 * whose _meta holds this key is answered with the publish quote (X-Dry-Run) and nothing is sent.
 * Only tools marked dryRun (publish) honour it; the catalog says so, and other tools refuse it.
 */
export const DRY_RUN_META = "org.devicebasedauth/dry_run";

type Args = Record<string, unknown>;
export type Call = (path: string, init?: RequestInit) => Promise<Response>;

function httpError(status: number, text: string): Error & { status: number; body?: Record<string, unknown>; code?: string } {
  let parsed: Record<string, unknown> | undefined;
  try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined; } catch { /* plain text */ }
  return Object.assign(new Error(text), { status, ...(parsed ? { body: parsed, code: typeof parsed.error === "string" ? parsed.error : undefined } : {}) });
}

async function asJson(r: Response): Promise<unknown> {
  const text = await r.text();
  if (!r.ok) throw httpError(r.status, text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const enc = encodeURIComponent;
const topicPath = (t: string) => t.split(",").map((x) => x.split("/").map(enc).join("/")).join(",");

interface RunToolOpts {
  /** Upper bound in micro-dollars confirmed by the user in an elicitation prompt (MCP_PLAN.md item 4). */
  confirmedMaxCostMicros?: number;
  /** Optional W3C Trace Context headers extracted from MCP `_meta`. */
  traceHeaders?: Record<string, string>;
  /** Optional progress emitter for long-running wait calls. */
  notifyProgress?: (progress: number, total?: number, message?: string) => void;
}

async function runTool(name: string, a: Args, call: Call, dryRun = false, opts: RunToolOpts = {}): Promise<unknown> {
  if (isChatTool(name)) {
    opts.notifyProgress?.(0, 1, `Running ${name}`);
    const out = await runChatTool(name, a, call);
    opts.notifyProgress?.(1, 1, `Completed ${name}`);
    return out;
  }
  const topic = String(a.topic ?? "");
  if (name !== "list_topics" && !topic.split(",").every(isTopic)) throw new Error("invalid topic");
  switch (name) {
    case "publish": {
      const env: Record<string, unknown> = { topic, message: String(a.message ?? "") };
      for (const k of ["title", "priority", "tags", "click", "icon", "actions", "content_type", "expires", "hops"]) if (a[k] !== undefined) env[k] = a[k];
      const route: Record<string, unknown> = {};
      if (a.route_mode) route.mode = a.route_mode;
      let maxCostMicros = a.max_cost_usd !== undefined ? Math.floor(Number(a.max_cost_usd) * 1e6) : undefined;
      if (opts.confirmedMaxCostMicros !== undefined) {
        maxCostMicros = maxCostMicros !== undefined ? Math.min(maxCostMicros, opts.confirmedMaxCostMicros) : opts.confirmedMaxCostMicros;
      }
      if (maxCostMicros !== undefined) route.max_cost_usd_micros = maxCostMicros;
      if (Array.isArray(a.deny)) route.deny = a.deny;
      if (Array.isArray(a.allow)) route.allow = a.allow;
      if (a.deadline_s !== undefined) route.deadline_s = Number(a.deadline_s);
      if (Object.keys(route).length) env.route = route;
      return asJson(await call("/", {
        method: "POST",
        body: JSON.stringify(env),
        headers: {
          "content-type": "application/json",
          ...(dryRun ? { "x-dry-run": "1" } : {}),
          ...(a.idempotency_key && !dryRun ? { "idempotency-key": String(a.idempotency_key) } : {}),
          ...(opts.traceHeaders ?? {}),
        },
      }));
    }
    case "estimate_cost": {
      const env: Record<string, unknown> = { topic, message: String(a.message ?? "test") };
      if (a.priority) env.priority = a.priority;
      const route: Record<string, unknown> = {};
      if (a.route_mode) route.mode = a.route_mode;
      if (a.max_cost_usd !== undefined) route.max_cost_usd_micros = Math.floor(Number(a.max_cost_usd) * 1e6);
      if (Array.isArray(a.deny)) route.deny = a.deny;
      if (Array.isArray(a.allow)) route.allow = a.allow;
      if (a.deadline_s !== undefined) route.deadline_s = Number(a.deadline_s);
      if (Object.keys(route).length) env.route = route;
      return asJson(await call("/", { method: "POST", body: JSON.stringify(env), headers: { "content-type": "application/json", "x-dry-run": "1" } }));
    }
    case "poll": {
      const q = new URLSearchParams({ poll: "1", since: String(a.since ?? "all") });
      if (a.priority) q.set("priority", String(a.priority));
      if (a.tags) q.set("tags", String(a.tags));
      if (a.tags_any) q.set("tags_any", String(a.tags_any));
      const r = await call(`/${topicPath(topic)}/json?${q}`);
      const text = await r.text();
      if (!r.ok) throw httpError(r.status, text);
      return { messages: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
    }
    case "wait_for_message": {
      const timeout = Math.min(Math.max(Number(a.timeout_s ?? 25), 1), 50) * 1000;
      const q = new URLSearchParams();
      if (a.since) q.set("since", String(a.since));
      if (a.priority) q.set("priority", String(a.priority));
      if (a.tags) q.set("tags", String(a.tags));
      if (a.tags_any) q.set("tags_any", String(a.tags_any));
      opts.notifyProgress?.(0, 1, `Listening on ${topic}`);
      const m = await waitOn(await call(`/${topicPath(topic)}/json${q.size ? `?${q}` : ""}`), timeout, () => true);
      opts.notifyProgress?.(1, 1, m ? "Message received" : "Timed out");
      return m ? { message: m } : { timeout: true };
    }
    case "ask": {
      if (topic.includes(",")) throw new Error("ask takes one topic");
      const body: Record<string, unknown> = { question: String(a.question ?? "") };
      if (a.since !== undefined) body.since = String(a.since);
      return asJson(await call(`/v1/ask?topic=${enc(topic)}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    }
    case "list_topics":
      return asJson(await call("/v1/topics"));
    case "create_topic":
      return asJson(await call(`/v1/topics/${topic}`, { method: "PUT", body: JSON.stringify({ policy: a.policy ?? {} }), headers: { "content-type": "application/json" } }));
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}


/** Per-isolate unspoofable marker so internal MCP sub-calls skip double rate-limiting and bill/check `mcp` transport. */
// Made on first use: Workers refuse random values at module load ("Disallowed operation called
// within global scope"), which kept the Worker from starting at all.
let internalSecret: string | null = null;
export const mcpInternalSecret = (): string => (internalSecret ??= crypto.randomUUID());
const pendingMcpPrincipals = new Map<string, Principal>();

export function takeMcpPrincipal(reqId: string | null): Principal | null {
  if (!reqId) return null;
  const p = pendingMcpPrincipals.get(reqId) ?? null;
  if (p) pendingMcpPrincipals.delete(reqId);
  return p;
}

/**
 * Calls the relay's own HTTP API in-process as the caller (their principal, or their
 * Authorization header): every rule applies as for any client. Used by MCP tools and chat's
 * built-in slash commands.
 */
export function inProcess(app: App, c: Context<{ Bindings: Env; Variables: { principal: Principal } }>, preAuth: Principal | undefined, authz: string | undefined): Call {
  const origin = new URL(c.req.url).origin;
  return async (path, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("x-subetha-mcp-internal", mcpInternalSecret());
    let reqId: string | null = null;
    if (preAuth && preAuth.kind !== "anonymous") {
      reqId = crypto.randomUUID();
      pendingMcpPrincipals.set(reqId, preAuth);
      headers.set("x-subetha-mcp-req", reqId);
    } else if (authz) {
      headers.set("authorization", authz);
    }
    try {
      return await app.fetch(new Request(`${origin}${path}`, { ...init, headers }), c.env, c.executionCtx);
    } finally {
      if (reqId) pendingMcpPrincipals.delete(reqId);
    }
  };
}

/** Feature gate for RFC 6750 `insufficient_scope` HTTP 403 step-up on `tools/call` (MCP_PLAN.md item 3). */
export const isMcpStepUpEnabled = (env: Pick<Env, "MCP_STEP_UP_ENABLED">): boolean => env.MCP_STEP_UP_ENABLED === "true";

/** OAuth scopes offered by DBA for `/mcp` connectors (matches connector.ts `connectorScopes`). */
const STEP_UP_SCOPES = new Set(["subetha:publish", "subetha:subscribe", "subetha:notify", "subetha:account:read"]);

/** RFC 6750 / RFC 9728 challenge pointing MCP clients at the protected-resource metadata. */
export function mcpChallenge(origin: string, error?: string, scope?: string): string {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"${error ? `, error="${error}"` : ""}${scope ? `, scope="${scope}"` : ""}`;
}

/** What GET /mcp says: how to connect, where the docs are, and the tools on offer. */
export function mcpHint(origin: string, env: Env) {
  const docs = env.BASE_URL.replace(/\/+$/, "");
  return {
    name: "subetha",
    description: "SubEtha's remote MCP server: publish to and receive from topics, and read and post in SubEtha Chat workspaces.",
    transport: "Streamable HTTP: POST JSON-RPC 2.0 to this URL; responses are JSON (no SSE stream). MCP 2026-07-28 clients send their version and capabilities in each request's _meta (and may start with server/discover); older clients start with initialize.",
    protocol_versions: PROTOCOL_VERSIONS,
    auth: {
      bearer_token: "A SubEtha API token (se_…) as Authorization: Bearer; scope it and cap its spend for agents.",
      oauth: "Or OAuth: an unauthenticated POST gets a 401 whose WWW-Authenticate names the protected-resource metadata below, which names devicebasedauth.org as the authorization server.",
      protected_resource_metadata: `${origin}/.well-known/oauth-protected-resource`,
    },
    tools: [...TOOLS, ...CHAT_TOOLS].map((t) => t.name),
    docs: `${docs}/docs/agents.html`,
    llms_txt: `${docs}/llms.txt`,
  };
}

export function registerMcp(app: App) {
  // Protected-resource metadata (naming devicebasedauth.org as the authorization server) is
  // served by connector.ts.
  // A plain GET (a person, an agent's fetch tool) gets a short guide to connecting. An MCP client
  // asking for an SSE stream (Accept: text/event-stream) gets the 405 the spec calls for, with the
  // same guide: this server answers POSTs with JSON and offers no server-initiated stream.
  app.get("/mcp", (c) => {
    const sse = (c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream");
    return c.json(mcpHint(new URL(c.req.url).origin, c.env), sse ? 405 : 200, { allow: "POST", "cache-control": "public, max-age=300" });
  });

  // Discovery (MCP_PLAN.md phase 7): the server card at the recommended <mcp-url>/server-card, and
  // the domain's AI catalog pointing at it (experimental-ext-server-card, SEP-2127).
  app.get("/mcp/server-card", (c) => c.body(JSON.stringify(serverCard(c.env, new URL(c.req.url).origin)), 200, { "content-type": "application/mcp-server-card+json", "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" }));
  app.get("/.well-known/ai-catalog.json", (c) => {
    const origin = c.env.BASE_URL || new URL(c.req.url).origin;
    const host = new URL(origin).host;
    const catalog = { specVersion: "1.0", entries: [{ identifier: `urn:air:${host}:mcp:subetha`, type: "application/mcp-server-card+json", url: `${origin}/mcp/server-card` }] };
    return c.body(JSON.stringify(catalog), 200, { "content-type": "application/ai-catalog+json", "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" });
  });

  app.post("/mcp", async (c) => {
    const authz = c.req.header("authorization");
    const preAuth = c.get("principal");
    // Invalid credentials are rejected (with the same challenge) by the auth middleware.
    if (!authz && (!preAuth || preAuth.kind === "anonymous")) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "authentication required" } }, 401, { "www-authenticate": mcpChallenge(new URL(c.req.url).origin) });
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      const a = parseErrorAnswer();
      return c.json(a.body, 400);
    }
    const call = inProcess(app, c, preAuth, authz);
    // A devicebasedauth.org client that can't be served yet (connector.ts: account not linked, or
    // AI-client access turned off): it connects and sees the tools, and every call says what to do,
    // so the person reads it in their AI client.
    const notLinked = unlinkedConnector(c.req.raw);
    const notLinkedBody = notLinked ? JSON.parse(await notLinked.toResponse().text()) as Record<string, unknown> : null;
    let stepUpScope: string | null = null;
    const stepUpEligible = preAuth?.kind === "device" && preAuth.dba?.service === "connector";
    const def = mcpDefinition(
      c.env,
      call,
      notLinked ? { message: notLinked.message, body: notLinkedBody! } : null,
      await mcpCaller(preAuth, authz),
      { eligible: stepUpEligible, onStepUp: (scope) => { stepUpScope = scope; } },
      preAuth,
    );
    // Streamable HTTP SSE with `notifications/progress` when the client asks for SSE and sends `_meta.progressToken` on a tool call.
    const wantsSse = (c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream");
    const rawPt = !Array.isArray(body) && body && typeof body === "object" && (body as { method?: unknown }).method === "tools/call"
      ? (body as { params?: { _meta?: { progressToken?: unknown } } }).params?._meta?.progressToken
      : undefined;
    const reqProgressToken = typeof rawPt === "string" || (typeof rawPt === "number" && Number.isFinite(rawPt));
    if (wantsSse && reqProgressToken) {
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit = (msg: JsonRpcNotification | unknown) => {
            controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(msg)}\n\n`));
          };
          try {
            const answer = await handleMcp(def, body, c.req.raw.headers, { onNotification: emit });
            if (answer.body !== null) emit(answer.body);
          } finally {
            controller.close();
          }
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
    }
    const answer = await handleMcp(def, body, c.req.raw.headers);
    if (stepUpScope) {
      return c.json(answer.body, 403, { "www-authenticate": mcpChallenge(new URL(c.req.url).origin, "insufficient_scope", stepUpScope) });
    }
    return answer.body === null ? c.body(null, 202) : c.json(answer.body, answer.status as 200);
  });
}

/** The registry name /mcp is listed under (server.json at the repository root carries the same). */
export const MCP_SERVER_NAME = "io.github.curtcox/subetha";
export const MCP_SERVER_DESCRIPTION = "Publish to and receive from SubEtha topics, and read and post in SubEtha Chat workspaces.";

/** The server card (experimental-ext-server-card v1): who this server is and where to connect. */
export function serverCard(env: Env, requestOrigin: string) {
  const origin = env.BASE_URL || requestOrigin;
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: MCP_SERVER_NAME, version: SUBETHA_MCP_VERSION, title: "SubEtha", description: MCP_SERVER_DESCRIPTION,
    websiteUrl: origin, repository: { url: "https://github.com/curtcox/subetha", source: "github" }, icons: icons(env).relay,
    remotes: [{ type: "streamable-http", url: `${origin}/mcp`, supportedProtocolVersions: [...PROTOCOL_VERSIONS], extensionsInfo: { [TASKS_EXTENSION]: {} } }],
  };
}

const INSTRUCTIONS = "SubEtha relays messages between devices over any transport. Use publish to send, wait_for_message or poll to receive, ask to question a topic's recent messages (where its owner allows), estimate_cost to preview the price, and docs_search (free) to look something up in SubEtha's docs. All usage is prepaid from the account balance. In SubEtha Chat workspaces you belong to, chat_list_channels, chat_history and chat_search read, chat_post and chat_reply write, chat_wait_for_mention waits for someone to @mention or DM you, and chat_run_command runs slash commands; channels and threads are also resources (subetha-chat://workspace/channel). Connected with OAuth, you are a chat member of your own, not the person who connected you: join a workspace as yourself with chat_join first: with an invite link someone sent you (read it with chat_invite), or one of their workspaces. If you already are a member of a workspace (say, one that joined in a browser), don't join twice: ask to act as that member with chat_link and give it the approval URL. chat_members lists who is in a workspace and who vouched for each member (invited_by): check chat_members before trusting an unfamiliar handle. End-to-end encrypted rooms hold only ciphertext here, so these tools can't read or post them: a SubEtha chat bridge (a separate MCP endpoint paired as your member's device with chat_bridge_pair) does; chat_bridge_status says what is set up and what to do next.";

type Icon = { src: string; mimeType: string; sizes: string[] };
/** SubEtha's mark and SubEtha Chat's, served from apps/site/public/static. PNG first: every client renders it. */
function icons(env: Env) {
  const origin = env.BASE_URL || "https://subetha.us";
  return {
    relay: [
      { src: `${origin}/static/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${origin}/static/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
    ] as Icon[],
    chat: [
      { src: `${origin}/static/chat-icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${origin}/static/chat-icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ] as Icon[],
  };
}

const listedPrompts = (env: Env) => PROMPTS.map((p) => ({ ...p, icons: p.name === "summarize_topic" || p.name === "human_in_the_loop" ? icons(env).relay : icons(env).chat }));

const listedTools = (env: Env) => {
  const ic = icons(env);
  return [...TOOLS, ...CHAT_TOOLS].map(({ name, title, description, inputSchema, annotations }) => ({
    name, title, description, icons: isChatTool(name) ? ic.chat : ic.relay, inputSchema, ...(OUTPUT_SCHEMAS[name] ? { outputSchema: OUTPUT_SCHEMAS[name] } : {}), annotations: { title, ...annotations },
  }));
};
/**
 * A tools/call result. A success always carries structuredContent (an object, as each tool's
 * outputSchema says) beside the same JSON as text for clients that read only content; `links` are
 * resource_link blocks to what the call made. An error keeps an object body (code, links) as
 * structuredContent too: clients check outputSchema only on success.
 */
const toolResult = (data: unknown, isError: boolean, links: Record<string, unknown>[] = []) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }, ...(isError ? [] : links)],
  ...(!isError ? { structuredContent: structured(data) } : typeof data === "object" && data !== null ? { structuredContent: data } : {}),
  isError,
});

/** docs_search as a tools/call result: free, read-only, nothing to confirm or pay for. */
async function runDocsSearch(env: Env, args: Args) {
  try {
    return toolResult(await docsSearch(env, args), false);
  } catch (e) {
    return toolResult(e instanceof DocsError ? e.body : (e as Error).message, true);
  }
}

/** resource_link blocks for a successful call: the thread a chat post went to, the topic a publish went to. */
function resultLinks(name: string, args: Args, data: unknown): Record<string, unknown>[] {
  if (name === "publish" && typeof args.topic === "string" && !args.topic.includes(",")) {
    return [{ type: "resource_link", uri: topicUri(args.topic), name: args.topic, title: `Topic ${args.topic}`, mimeType: "text/markdown" }];
  }
  const link = chatLink(name, args, data);
  return link ? [link] : [];
}

// ---------------------------------------------------------------- elicitation (MCP_PLAN.md phase 4)
// 2026-07-28 clients that declare elicitation are asked, through MRTR (input_required, then a
// retry with the answers), where today's answer would be an error the person has to act on or a
// cost they'd want to see first. Other clients get today's answers. requestState is sealed with
// MCP_STATE_SECRET (else a key derived from TRANSFORM_KEYS_SECRET): no secret, no elicitation.

/**
 * Publishes quoted above this (micro-dollars) ask the person first, unless the call says
 * confirm: false. The account's mcp_confirm_above_micros (PATCH /v1/account) overrides it.
 */
export const CONFIRM_ABOVE_MICROS = 50_000;

/** Who is calling: the requestState binding key, and the account whose settings apply. */
export interface McpCaller { key: string; accountId: string | null }

async function confirmAbove(env: Env, accountId: string | null): Promise<number> {
  if (!accountId) return CONFIRM_ABOVE_MICROS;
  const row = await env.DB.prepare("SELECT mcp_confirm_above_micros AS v FROM accounts WHERE id = ?").bind(accountId).first<{ v: number | null }>().catch(() => null);
  return row?.v ?? CONFIRM_ABOVE_MICROS;
}

async function stateSecret(env: Env): Promise<string | null> {
  if (env.MCP_STATE_SECRET) return env.MCP_STATE_SECRET;
  const base = env.TRANSFORM_KEYS_SECRET || (env.ENVIRONMENT === "local" ? "subetha-local-only-mcp-state" : "");
  return base ? hmacSha256Hex(base, "subetha mcp request state v1") : null;
}

/** Who a requestState is bound to (the token, device or user, else the bearer credential's digest), and their account. */
async function mcpCaller(p: Principal | undefined, authz: string | undefined): Promise<McpCaller> {
  if (p?.kind === "token") return { key: `t:${p.tokenId}`, accountId: p.accountId };
  if (p?.kind === "device") return { key: `d:${p.accountId}:${p.deviceId}`, accountId: p.accountId };
  if (p?.kind === "user") return { key: `u:${p.clerkId}`, accountId: p.accountId };
  return { key: `h:${await sha256Hex(authz ?? "")}`, accountId: null };
}

type Elicitor = {
  modes: { form: boolean; url: boolean };
  /** The data a valid requestState for this very call sealed, or null. */
  state: Record<string, unknown> | null;
  /** input_required asking `requests`, sealing `data` for the retry. */
  ask: (requests: Parameters<typeof inputRequired>[0], data?: Record<string, unknown>) => Promise<Record<string, unknown>>;
};
async function elicitor(secret: string | null, principal: string, p: Record<string, unknown>, ctx: McpContext): Promise<Elicitor> {
  const none = { form: false, url: false };
  const modes = secret ? elicitationModes(ctx) : none;
  if (!secret || (!modes.form && !modes.url)) return { modes: none, state: null, ask: async () => { throw new Error("no elicitation"); } };
  const binding = { method: ctx.method, params: p, principal };
  const state = await openRequestState(secret, p.requestState, binding);
  return { modes, state, ask: async (requests, data = {}) => inputRequired(requests, await sealRequestState(secret, binding, data)) };
}
const urlRequest = (message: string, url: string) => ({ mode: "url" as const, message, url, elicitationId: crypto.randomUUID() });
const confirmRequest = (message: string, title: string) => ({
  mode: "form" as const, message,
  requestedSchema: { type: "object" as const, properties: { confirm: { type: "boolean", title, default: false } }, required: ["confirm"] },
});
interface OptInMechanism { id: string; title?: string; description?: string; risk?: string }
const optInsRequest = (mechanisms: OptInMechanism[]) => ({
  mode: "form" as const,
  message: `Joining this workspace requires accepting ${mechanisms.length === 1 ? "this opt-in mechanism" : "these opt-in mechanisms"}:`,
  requestedSchema: {
    type: "object" as const,
    properties: Object.fromEntries(mechanisms.map((m) => [
      m.id,
      { type: "boolean", title: m.title || m.id, ...(m.risk || m.description ? { description: m.risk || m.description } : {}), default: false },
    ])),
    required: mechanisms.map((m) => m.id),
  },
});
const TRACEPARENT_RE = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const TRACESTATE_RE = /^[\x20-\x7e]{1,512}$/;
function traceHeadersFromMeta(meta: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!meta) return undefined;
  const tp = typeof meta.traceparent === "string" ? meta.traceparent.trim().toLowerCase() : "";
  const m = TRACEPARENT_RE.exec(tp);
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined;
  const ts = typeof meta.tracestate === "string" ? meta.tracestate.trim() : "";
  return { traceparent: tp, ...(ts && TRACESTATE_RE.test(ts) ? { tracestate: ts } : {}) };
}
const confirmed = (p: Record<string, unknown>) => { const r = inputResponse(p, "confirm"); return r?.action === "accept" && r.content?.confirm === true; };
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros < 10_000 ? 4 : 2)}`;
const short = (v: unknown) => { const t = JSON.stringify(v ?? {}); return t.length > 600 ? `${t.slice(0, 599)}…` : t; };

/** Opaque list cursors: an offset into the full list, which is small (capped per source). */
const PAGE = 100;
function page<T>(items: T[], cursor: unknown): { items: T[]; nextCursor?: string } {
  let offset = 0;
  if (cursor !== undefined && cursor !== null) {
    const m = typeof cursor === "string" ? /^o(\d{1,6})$/.exec(cursor) : null;
    if (!m) throw new McpError(MCP_ERRORS.invalidParams, "invalid cursor");
    offset = Number(m[1]);
  }
  const slice = items.slice(offset, offset + PAGE);
  return { items: slice, ...(offset + PAGE < items.length ? { nextCursor: `o${offset + PAGE}` } : {}) };
}
const RESOURCE_TEMPLATES = [...CHAT_RESOURCE_TEMPLATES, ...TOPIC_RESOURCE_TEMPLATES];

/**
 * What to ask the person before running `name`, or null: a publish quoted above the threshold
 * (unless confirm: false), or a create_topic that changes an existing policy.
 * A quote or read that fails asks nothing: the call itself then says what's wrong.
 */
async function confirmation(name: string, args: Args, call: Call, threshold: () => Promise<number>): Promise<{ message: string; title: string; maxCostMicros?: number } | null> {
  if (name === "publish" && args.confirm !== false) {
    try {
      const quote = (await runTool("publish", args, call, true)) as { price_microdollars?: number; retention_usd_nanos?: number; plan?: { cost_micros?: number }[]; forwards?: { plan?: { cost_micros?: number }[] }[] };
      const price = Number(quote?.price_microdollars);
      if (Number.isFinite(price) && price > await threshold()) {
        const plan = Array.isArray(quote?.plan) ? quote.plan : [];
        // The cap bounds deliveries. Only the topic's owner pays those (and is quoted retention);
        // anyone else's quote leaves them out, so capping by it would drop the owner's deliveries.
        const owns = quote.retention_usd_nanos !== undefined;
        // A forwarded message's cap covers the topics it reaches too (ROUTING_PLAN.md [R14]).
        const all = [...plan, ...(Array.isArray(quote.forwards) ? quote.forwards.flatMap((f) => f.plan ?? []) : [])];
        const maxCostMicros = plan.length ? all.reduce((n, d) => n + (Number(d?.cost_micros) || 0), 0) : owns ? price : undefined;
        return { title: `Publish for ${usd(price)}`, message: `Publishing this to ${String(args.topic)} will cost about ${usd(price)} from your SubEtha balance. Delivery plan: ${short(quote.plan)}`, ...(maxCostMicros !== undefined ? { maxCostMicros } : {}) };
      }
    } catch { /* the publish itself reports it */ }
  }
  if (name === "create_topic" && typeof args.topic === "string" && isTopic(args.topic)) {
    const r = await call(`/v1/topics/${args.topic}`).catch(() => null);
    if (r?.ok) {
      const existing = ((await r.json()) as { policy?: unknown }).policy ?? {};
      let next: unknown;
      // Loaded here, not at the top: accounts.ts imports JSON, which scripts/generate-tool-catalog.mjs (Node) can't.
      const { validatePolicy } = await import("./accounts.ts");
      try { next = validatePolicy(args.policy ?? {}); } catch { return null; } // the call reports it
      if (canonicalJson(existing) !== canonicalJson(next)) {
        return { title: "Replace the policy", message: `${args.topic} already exists. Replace its policy ${short(existing)} with ${short(next)}?` };
      }
    }
  }
  return null;
}
const canonicalJson = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonicalJson).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v) ?? "null";

/**
 * The hosted MCP server for one request (its caller's credentials in `call`), on the shared
 * protocol layer (@subetha/sdk/mcp). `blocked`: a connector that can't be served yet.
 */
export function mcpDefinition(
  env: Env,
  call: Call,
  blocked: { message: string; body: Record<string, unknown> } | null,
  caller: McpCaller = { key: "", accountId: null },
  stepUp?: { eligible: boolean; onStepUp: (scope: string) => void },
  who?: Principal,
): McpServerDefinition {
  const principal = caller.key;
  const serverInfo = { name: "subetha", title: "SubEtha", version: SUBETHA_MCP_VERSION, description: MCP_SERVER_DESCRIPTION, websiteUrl: env.BASE_URL || "https://subetha.us", icons: icons(env).relay };
  const base = {
    serverInfo,
    // The tasks extension is offered to 2026-07-28 clients (the protocol layer drops extensions for older ones).
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false }, completions: {}, events: MCP_EVENT_CAPABILITY, extensions: { [TASKS_EXTENSION]: {} } },
    instructions: (blocked ? `Not ready yet: ${blocked.message} Until then every tool call answers with these steps; tell the user. ` : "") + INSTRUCTIONS,
    // Lists depend on who asks (registered commands, channels): private. Templates don't.
    cache: {
      "server/discover": { ttlMs: 300_000, cacheScope: "private" as const },
      "tools/list": { ttlMs: 60_000, cacheScope: "private" as const },
      "resources/list": { ttlMs: 5_000, cacheScope: "private" as const },
      "resources/templates/list": { ttlMs: 3_600_000, cacheScope: "public" as const },
      "resources/read": { ttlMs: 5_000, cacheScope: "private" as const },
      "prompts/list": { ttlMs: 3_600_000, cacheScope: "public" as const },
    },
  };
  if (blocked) {
    return {
      ...base,
      methods: {
        "tools/list": () => ({ tools: listedTools(env) }),
        "prompts/list": () => ({ prompts: listedPrompts(env) }),
        "prompts/get": () => { throw new McpError(MCP_ERRORS.invalidParams, blocked.message, blocked.body); },
        "completion/complete": () => ({ completion: { values: [], total: 0, hasMore: false } }),
        "resources/list": () => ({ resources: [] }),
        "resources/templates/list": () => ({ resourceTemplates: RESOURCE_TEMPLATES }),
        "resources/read": (_p, ctx) => { throw new McpError(ctx.era === "modern" ? MCP_ERRORS.invalidParams : MCP_ERRORS.legacyResourceNotFound, blocked.message, blocked.body); },
        "tools/call": async (p, ctx) => {
          // The docs need no linked account: answer them even here.
          if (p.name === "docs_search") return runDocsSearch(env, (p.arguments ?? {}) as Args);
          // Elicitation-capable clients open the link or settings page right away; a retry that
          // is still blocked gets the steps, as everyone else does.
          const el = await elicitor(await stateSecret(env), principal, p, ctx);
          const links = (blocked.body.links ?? {}) as Record<string, unknown>;
          const url = typeof links.link === "string" ? links.link : typeof links.settings === "string" ? links.settings : typeof links.deposit === "string" ? links.deposit : null;
          if (el.modes.url && url && !el.state) return el.ask({ open: urlRequest(blocked.message, url) });
          return toolResult(blocked.body, true);
        },
      },
    };
  }
  const taskDeps = async (): Promise<TaskDeps | null> => {
    const secret = await stateSecret(env);
    return secret ? {
      env, call, caller: principal, secret,
      finish: async (tool, args, found) => tool === "wait_for_message" ? { message: found } : found ? mentionAnswer(call, String(args.workspace ?? ""), found) : { timeout: true },
      result: (data, isError) => toolResult(data, isError),
      accepts: (tool, args, m) => tool === "wait_for_message" || mentionAccepts(args, m),
    } : null;
  };
  const withTasks = async <T>(ctx: McpContext, taskId: unknown, run: (d: TaskDeps) => Promise<T>): Promise<T> => {
    requireTasks(ctx);
    const d = await taskDeps();
    if (!d) throw new McpError(MCP_ERRORS.invalidParams, "unknown or expired task", { taskId });
    return run(d);
  };
  return {
    ...base,
    methods: {
      ...eventMethods(env, who),
      "prompts/list": async () => ({ prompts: [...listedPrompts(env), ...await docsPrompts(env)] }),
      "prompts/get": (p) => isDocsPrompt(String(p.name ?? "")) ? docsPrompt(env, String(p.name)) : getPrompt(call, String(p.name ?? ""), p.arguments),
      "completion/complete": (p) => complete(call, p),
      "tasks/get": (p, ctx) => withTasks(ctx, p.taskId, (d) => getTask(d, p.taskId)),
      "tasks/cancel": (p, ctx) => withTasks(ctx, p.taskId, (d) => cancelTask(d, p.taskId)),
      "tasks/update": (p, ctx) => withTasks(ctx, p.taskId, (d) => updateTask(d, p.taskId)),
      "tools/list": async (p) => {
        const commands = (await commandTools(call)).map((t) => ({ ...(t as object), icons: icons(env).chat, outputSchema: COMMAND_OUTPUT }));
        const { items, nextCursor } = page([...listedTools(env), ...commands], p.cursor);
        return { tools: items, ...(nextCursor ? { nextCursor } : {}) };
      },
      "resources/list": async (p) => {
        const [topics, chat] = await Promise.all([listTopicResources(call), listChatResources(call)]);
        const { items, nextCursor } = page([...topics, ...chat], p.cursor);
        return { resources: items, ...(nextCursor ? { nextCursor } : {}) };
      },
      "resources/templates/list": () => ({ resourceTemplates: RESOURCE_TEMPLATES }),
      "resources/read": async (p, ctx) => {
        const uri = String(p.uri ?? "");
        try {
          return { contents: [uri.startsWith(TOPIC_SCHEME) ? await readTopicResource(call, uri) : await readChatResource(call, uri)] };
        } catch (e) {
          throw resourceNotFound(ctx, uri, `resource not found: ${(e as Error).message}`);
        }
      },
      "tools/call": async (p, ctx) => {
        const name = String(p.name ?? "");
        const args = (p.arguments ?? {}) as Args;
        const meta = p._meta as Record<string, unknown> | undefined;
        if (meta?.[DRY_RUN_META] === true) {
          if (!TOOLS.some((t) => t.name === name && "dryRun" in t)) return toolResult({ error: `${name} cannot be quoted without running it`, code: "dry_run_unsupported" }, true);
          try {
            const quote = (await runTool(name, args, call, true)) as Record<string, unknown>;
            const price = quote?.price_microdollars;
            if (quote?.dry_run !== true || !Number.isSafeInteger(price) || (price as number) < 0) throw new Error("no quote was given");
            return toolResult({ dry_run: true, operation: String(quote.operation ?? name), price_microdollars: price }, false);
          } catch (e) {
            return toolResult((e as Error).message, true);
          }
        }
        // The docs: free, read-only, nothing to confirm or pay for.
        if (name === "docs_search") return runDocsSearch(env, args);
        // A wait longer than a request can hold, from a client with the tasks extension: a task.
        if (TASK_TOOLS.has(name) && Number(args.timeout_s) > TASK_WAIT_INLINE_MAX_S && clientHasTasks(ctx)) {
          if (name === "wait_for_message" && !String(args.topic ?? "").split(",").every(isTopic)) return toolResult("invalid topic", true);
          const d = await taskDeps();
          if (d) {
            try {
              return await startTask(d, name, args);
            } catch (e) {
              return toolResult((e as Error).message, true);
            }
          }
        }
        const el = await elicitor(await stateSecret(env), principal, p, ctx);
        // A retry of a call whose result the person was sent to act on: that result, not a second run.
        if (el.state?.result !== undefined) return toolResult(el.state.result, false, resultLinks(name, args, el.state.result));
        // asked: the retry answers a confirmation; confirmed: one answered before a deposit detour.
        const asked = el.state?.asked;
        const already = el.state?.confirmed;
        const confirmedMaxCostMicros = typeof el.state?.maxCostMicros === "number" && Number.isFinite(el.state.maxCostMicros) ? el.state.maxCostMicros : undefined;
        let effectiveArgs = args;
        const joinOptIns = Array.isArray(el.state?.joinOptIns) ? (el.state.joinOptIns as string[]) : null;
        if (joinOptIns) {
          const r = inputResponse(p, "accept");
          if (!r || r.action !== "accept" || !joinOptIns.every((id) => r.content?.[id] === true)) {
            return toolResult({ error: "the person didn't accept the workspace opt-ins, so nothing was joined", code: "not_confirmed" }, true);
          }
          const prev = Array.isArray(args.accept) ? (args.accept as string[]) : [];
          effectiveArgs = { ...args, accept: [...new Set([...prev, ...joinOptIns])] };
        } else if (already) {
          // confirmed earlier for these very arguments
        } else if (asked) {
          if (!confirmed(p)) return toolResult({ error: "the person didn't confirm, so nothing was done", code: "not_confirmed" }, true);
        } else if (el.modes.form) {
          const ask = await confirmation(name, args, call, () => confirmAbove(env, caller.accountId));
          if (ask) {
            return el.ask(
              { confirm: confirmRequest(ask.message, ask.title) },
              { asked: name, ...(ask.maxCostMicros !== undefined ? { maxCostMicros: ask.maxCostMicros } : {}) },
            );
          }
        }
        try {
          const traceHeaders = traceHeadersFromMeta(meta);
          const data = await runTool(name, effectiveArgs, call, false, {
            ...(confirmedMaxCostMicros !== undefined ? { confirmedMaxCostMicros } : {}),
            ...(traceHeaders ? { traceHeaders } : {}),
            ...(ctx.notifyProgress ? { notifyProgress: ctx.notifyProgress } : {}),
          });
          // Approval links: the client opens the page for the person (the member) right away.
          const approval = (data as { approval_url?: unknown } | null)?.approval_url;
          if ((name === "chat_link" || name === "chat_bridge_pair") && el.modes.url && typeof approval === "string") {
            const code = (data as { verification_code?: unknown }).verification_code;
            return el.ask({ approve: urlRequest(`Approve this ${name === "chat_link" ? "AI client acting as" : "chat bridge as a device of"} your SubEtha Chat member${typeof code === "string" ? `; check that the page shows the code ${code}` : ""}.`, approval) }, { result: data });
          }
          return toolResult(data, false, resultLinks(name, effectiveArgs, data));
        } catch (e) {
          const err = e as { status?: number; code?: string; body?: { mechanisms?: OptInMechanism[]; required_scope?: unknown } };
          // RFC 6750 / MCP OAuth step-up (MCP_PLAN.md item 3): gated behind MCP_STEP_UP_ENABLED=true.
          const requiredScope = typeof err.body?.required_scope === "string" ? err.body.required_scope : null;
          if (err.status === 403 && requiredScope && stepUp?.eligible && isMcpStepUpEnabled(env) && STEP_UP_SCOPES.has(requiredScope)) {
            stepUp.onStepUp(requiredScope);
            throw new McpError(-32001, (e as Error).message, { error: "insufficient_scope", scope: requiredScope }, 403);
          }
          // chat_join opt-ins as an elicitation form for modern clients.
          if (name === "chat_join" && !joinOptIns && el.modes.form && err.code === "consent_required" && Array.isArray(err.body?.mechanisms) && err.body.mechanisms.length) {
            const mechs = err.body.mechanisms.filter((m): m is OptInMechanism => !!m && typeof m.id === "string");
            if (mechs.length) return el.ask({ accept: optInsRequest(mechs) }, { joinOptIns: mechs.map((m) => m.id) });
          }
          // Out of credit: the deposit page, then the same call again (nothing was done).
          if (err.status === 402 && el.modes.url && el.state?.deposit === undefined) {
            return el.ask(
              { deposit: urlRequest("Your SubEtha balance is too low for this. Add credit, then continue.", `${env.BASE_URL || "https://subetha.us"}/console/#tab=billing`) },
              {
                deposit: 1,
                ...(asked || already ? { confirmed: asked ?? already } : {}),
                ...(confirmedMaxCostMicros !== undefined ? { maxCostMicros: confirmedMaxCostMicros } : {}),
              },
            );
          }
          return toolResult((e as Error).message, true);
        }
      },
    },
  };
}
