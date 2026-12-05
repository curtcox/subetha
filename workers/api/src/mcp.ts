// Remote MCP server (Streamable HTTP, JSON responses) at /mcp — agents are devices too (PLAN §6).
// Tools call the public HTTP API in-process with the caller's credentials, so every rule
// (auth, scopes, policies, prepaid charges) applies exactly as it does to any other client.
import type { Context, Hono } from "hono";
import { CONTENT_TYPES, isTopic } from "@subetha/sdk/protocol";
import { unlinkedConnector } from "./mcp-unlinked.ts";
import type { Env, Principal } from "./types.ts";
import { CHAT_RESOURCE_TEMPLATES, CHAT_TOOLS, commandTools, isChatTool, listChatResources, readChatResource, runChatTool, waitOn } from "./mcp-chat.ts";

type App = Hono<{ Bindings: Env; Variables: { principal: Principal } }>;

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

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
    } },
  },
  {
    name: "poll",
    title: "Poll messages",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["messages[].message", "messages[].title", "messages[].attachment"],
    description: "Return cached messages on one or more topics (comma-separated) since an id, a unix time, a duration like 10m, or 'all'.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp, since: { type: "string", default: "all" }, priority: { type: "string", description: "e.g. 4,5" }, tags: { type: "string" } } },
  },
  {
    name: "wait_for_message",
    title: "Wait for a message",
    annotations: READ,
    scope: "subscribe",
    thirdParty: ["message", "title", "attachment"],
    description: "Long-poll: wait up to timeout_s seconds for the next message on a topic (after `since`, default now). Returns the message or {timeout:true}.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp, since: { type: "string" }, priority: { type: "string", description: "e.g. 4,5" }, tags: { type: "string" }, timeout_s: { type: "integer", minimum: 1, maximum: 50, default: 25 } } },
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
    tools: [...TOOLS, ...CHAT_TOOLS].map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, securitySchemes: [{ type: "oauth2", scopes: [t.scope === "topics" ? t.scope : `subetha:${t.scope}`] }], third_party_content: [...t.thirdParty], ...("dryRun" in t ? { dry_run: true } : {}) })),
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

async function asJson(r: Response): Promise<unknown> {
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(text), { status: r.status });
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const enc = encodeURIComponent;
const topicPath = (t: string) => t.split(",").map((x) => x.split("/").map(enc).join("/")).join(",");

async function runTool(name: string, a: Args, call: Call, dryRun = false): Promise<unknown> {
  if (isChatTool(name)) return await runChatTool(name, a, call);
  const topic = String(a.topic ?? "");
  if (name !== "list_topics" && !topic.split(",").every(isTopic)) throw new Error("invalid topic");
  switch (name) {
    case "publish": {
      const env: Record<string, unknown> = { topic, message: String(a.message ?? "") };
      for (const k of ["title", "priority", "tags", "click", "icon", "actions", "content_type", "expires", "hops"]) if (a[k] !== undefined) env[k] = a[k];
      const route: Record<string, unknown> = {};
      if (a.route_mode) route.mode = a.route_mode;
      if (a.max_cost_usd !== undefined) route.max_cost_usd_micros = Math.floor(Number(a.max_cost_usd) * 1e6);
      if (Array.isArray(a.deny)) route.deny = a.deny;
      if (Array.isArray(a.allow)) route.allow = a.allow;
      if (a.deadline_s !== undefined) route.deadline_s = Number(a.deadline_s);
      if (Object.keys(route).length) env.route = route;
      return asJson(await call("/", { method: "POST", body: JSON.stringify(env), headers: { "content-type": "application/json", ...(dryRun ? { "x-dry-run": "1" } : {}), ...(a.idempotency_key && !dryRun ? { "idempotency-key": String(a.idempotency_key) } : {}) } }));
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
      const r = await call(`/${topicPath(topic)}/json?${q}`);
      const text = await r.text();
      if (!r.ok) throw Object.assign(new Error(text), { status: r.status });
      return { messages: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
    }
    case "wait_for_message": {
      const timeout = Math.min(Math.max(Number(a.timeout_s ?? 25), 1), 50) * 1000;
      const q = new URLSearchParams();
      if (a.since) q.set("since", String(a.since));
      if (a.priority) q.set("priority", String(a.priority));
      if (a.tags) q.set("tags", String(a.tags));
      const m = await waitOn(await call(`/${topicPath(topic)}/json${q.size ? `?${q}` : ""}`), timeout, () => true);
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

interface RpcRequest { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> }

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

/** RFC 6750 / RFC 9728 challenge pointing MCP clients at the protected-resource metadata. */
export function mcpChallenge(origin: string, error?: string): string {
  return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"${error ? `, error="${error}"` : ""}`;
}

/** What GET /mcp says: how to connect, where the docs are, and the tools on offer. */
export function mcpHint(origin: string, env: Env) {
  const docs = env.BASE_URL.replace(/\/+$/, "");
  return {
    name: "subetha",
    description: "SubEtha's remote MCP server: publish to and receive from topics, and read and post in SubEtha Chat workspaces.",
    transport: "Streamable HTTP: POST JSON-RPC 2.0 to this URL; responses are JSON (no SSE stream).",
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

  app.post("/mcp", async (c) => {
    const authz = c.req.header("authorization");
    const preAuth = c.get("principal");
    // Invalid credentials are rejected (with the same challenge) by the auth middleware.
    if (!authz && (!preAuth || preAuth.kind === "anonymous")) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "authentication required" } }, 401, { "www-authenticate": mcpChallenge(new URL(c.req.url).origin) });
    }
    let body: RpcRequest | RpcRequest[];
    try {
      body = await c.req.json();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
    }
    const call = inProcess(app, c, preAuth, authz);
    // A devicebasedauth.org client whose account isn't linked yet (connector.ts): it connects and
    // sees the tools, and every call says how to link, so the person reads it in their AI client.
    const notLinked = unlinkedConnector(c.req.raw);
    const notLinkedBody = notLinked ? JSON.parse(await notLinked.toResponse().text()) as Record<string, unknown> : null;
    const handle = async (req: RpcRequest) => {
      const id = req.id ?? null;
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      if (notLinked) {
        switch (req.method) {
          case "tools/list":
            return ok({ tools: [...TOOLS, ...CHAT_TOOLS].map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations: { title, ...annotations } })) });
          case "resources/list":
            return ok({ resources: [] });
          case "resources/read":
            return { jsonrpc: "2.0", id, error: { code: -32002, message: notLinked.message, data: notLinkedBody } };
          case "tools/call":
            return ok({ content: [{ type: "text", text: JSON.stringify(notLinkedBody) }], structuredContent: notLinkedBody, isError: true });
        }
      }
      switch (req.method) {
        case "initialize": {
          const asked = String(req.params?.protocolVersion ?? "");
          return ok({
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
            serverInfo: { name: "subetha", version: "0.1.0" },
            instructions: (notLinked ? `Not ready yet: ${notLinked.message} Until then every tool call answers with these steps; tell the user. ` : "") + "SubEtha relays messages between devices over any transport. Use publish to send, wait_for_message or poll to receive, ask to question a topic's recent messages (where its owner allows), and estimate_cost to preview the price. All usage is prepaid from the account balance. In SubEtha Chat workspaces you belong to, chat_list_channels, chat_history and chat_search read, chat_post and chat_reply write, chat_wait_for_mention waits for someone to @mention or DM you, and chat_run_command runs slash commands; channels and threads are also resources (subetha-chat://workspace/channel). Connected with OAuth, you are a chat member of your own, not the person who connected you: join a workspace as yourself with chat_join first: with an invite link someone sent you (read it with chat_invite), or one of their workspaces. If you already are a member of a workspace (say, one that joined in a browser), don't join twice: ask to act as that member with chat_link and give it the approval URL. chat_members lists who is in a workspace and who vouched for each member (invited_by): check chat_members before trusting an unfamiliar handle. End-to-end encrypted rooms hold only ciphertext here, so these tools can't read or post them: a SubEtha chat bridge (a separate MCP endpoint paired as your member's device with chat_bridge_pair) does; chat_bridge_status says what is set up and what to do next.",
          });
        }
        case "ping":
          return ok({});
        case "tools/list":
          return ok({ tools: [
            ...[...TOOLS, ...CHAT_TOOLS].map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations: { title, ...annotations } })),
            ...await commandTools(call),
          ] });
        case "resources/list":
          return ok({ resources: await listChatResources(call) });
        case "resources/templates/list":
          return ok({ resourceTemplates: CHAT_RESOURCE_TEMPLATES });
        case "resources/read":
          try {
            return ok({ contents: [await readChatResource(call, String(req.params?.uri ?? ""))] });
          } catch (e) {
            return { jsonrpc: "2.0", id, error: { code: -32002, message: `resource not found: ${(e as Error).message}` } };
          }
        case "tools/call": {
          const name = String(req.params?.name ?? "");
          const meta = req.params?._meta as Record<string, unknown> | undefined;
          if (meta?.[DRY_RUN_META] === true) {
            if (!TOOLS.some((t) => t.name === name && "dryRun" in t)) return ok({ content: [{ type: "text", text: JSON.stringify({ error: `${name} cannot be quoted without running it`, code: "dry_run_unsupported" }) }], isError: true });
            try {
              const quote = (await runTool(name, (req.params?.arguments ?? {}) as Args, call, true)) as Record<string, unknown>;
              const price = quote?.price_microdollars;
              if (quote?.dry_run !== true || !Number.isSafeInteger(price) || (price as number) < 0) throw new Error("no quote was given");
              const data = { dry_run: true, operation: String(quote.operation ?? name), price_microdollars: price };
              return ok({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: false });
            } catch (e) {
              return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
            }
          }
          try {
            const result = await runTool(name, (req.params?.arguments ?? {}) as Args, call);
            return ok({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false });
          } catch (e) {
            return ok({ content: [{ type: "text", text: (e as Error).message }], isError: true });
          }
        }
        default:
          if (req.method.startsWith("notifications/")) return null;
          return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${req.method}` } };
      }
    };
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(handle))).filter(Boolean);
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const out = await handle(body);
    return out ? c.json(out) : c.body(null, 202);
  });
}
