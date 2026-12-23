// The hosted MCP server's own tools (topics, publishing, account): their definitions and how each calls the HTTP API.
import { CONTENT_TYPES, isTopic } from "@subetha/sdk/protocol";
import { ALERT_TOOLS, isAlertTool, runAlertTool } from "./mcp-alert-tools.ts";
import { CHAT_TOOLS, isChatTool, runChatTool, waitOn } from "./mcp-chat.ts";
import { DOCS_SEARCH_TOOL } from "./mcp-docs.ts";

// Annotation hints, all four explicit (devicebasedauth.org STATUS B17 VX8): AI clients ask the user
// before anything that is not read-only. Publishing reaches SMS, email and other outside services.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const topicProp = { type: "string", description: "Topic name: @handle/name (@me/name is your own) or t_<26 base32 chars>" };
/** The policy fields a person is likely to ask for; docs/tokens.md has them all. */
const micros = (description: string) => ({ type: "integer", minimum: 0, description: `${description}, in millionths of a dollar` });
const topicPolicy = {
  type: "object",
  description: "The topic's policy (https://subetha.us/docs/tokens.html lists every field). Default: private, cached 12 hours, no caps.",
  properties: {
    public_read: { type: "boolean", description: "Anyone may read the topic" },
    retention_s: { type: "integer", minimum: 0, description: "How long messages are cached, in seconds" },
    daily_cap_micros: micros("The most the topic may spend in a UTC day"),
    monthly_cap_micros: micros("The most the topic may spend in a month"),
    max_cost_per_message_micros: micros("The most one message may cost"),
    rate_per_min: { type: "integer", minimum: 1 }, burst: { type: "integer", minimum: 1 },
    min_priority: { type: "object", description: "Lowest priority per transport, e.g. {\"sms\": 4}" },
    dead_letter: { type: "string", description: "Another topic of yours that hears about failed deliveries" },
    dead_letter_on: { type: "array", items: { enum: ["failed", "not_sent", "unacknowledged"] } },
    quiet_hours: { type: "object", description: "{start: \"22:00\", end: \"07:00\", tz: \"UTC\"}" },
    reports: { type: "object", description: "How it takes problem reports, as set_report_settings takes it" },
  },
};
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
    scope: "topics:setup",
    thirdParty: [],
    description: "List topics owned by the authenticated account, with their policies. Available to topics/admin API tokens and to DBA devices or connected clients holding subetha:topics:setup (filtered to their grant).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_topic",
    title: "Create topic",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    scope: "topics:setup",
    thirdParty: [],
    description: "Create a topic in your namespace (@handle/name) or a secret t_ topic, or replace the policy of one you have. With an API token the policy given replaces the whole old one, and a field left out is turned off (reports too): read it with list_topics first and send it back with your change. To change only problem reports use set_report_settings. A DBA device or connected client changes only the fields it may set. Available to topics/admin API tokens and to DBA devices or connected clients holding subetha:topics:setup on that topic.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp, policy: topicPolicy } },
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
    tools: [...TOOLS, ...ALERT_TOOLS, ...CHAT_TOOLS].map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, securitySchemes: [t.scope === null ? { type: "oauth2" } : { type: "oauth2", scopes: [`subetha:${t.scope}`] }], third_party_content: [...t.thirdParty], ...("dryRun" in t ? { dry_run: true } : {}) })),
    removed: [],
  };
}

/**
 * The J8 dry run over MCP (devicebasedauth.org spec/conventions.md, STATUS B17 VX8): a tools/call
 * whose _meta holds this key is answered with the publish quote (X-Dry-Run) and nothing is sent.
 * Only tools marked dryRun (publish) honour it; the catalog says so, and other tools refuse it.
 */
export const DRY_RUN_META = "org.devicebasedauth/dry_run";

export type Args = Record<string, unknown>;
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

export async function runTool(name: string, a: Args, call: Call, dryRun = false, opts: RunToolOpts = {}): Promise<unknown> {
  if (isAlertTool(name)) return await runAlertTool(name, a, call, asJson);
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
