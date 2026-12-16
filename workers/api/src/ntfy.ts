// Parsing ntfy-compatible publish and subscribe requests (spec §8).
import { CONTENT_TYPES, isGlobalName, isTopic, parsePriority, type Envelope, type RouteMode, type Transport, TRANSPORTS, MAX_MESSAGE_BYTES, utf8 } from "@subetha/sdk/protocol";
import { ApiError } from "./errors.ts";
import type { SubscriptionFilter } from "./types.ts";

/** First path segments that are the site's, never topics. */
export const RESERVED = new Set(["v1", "console", "chat", "docs", "file", "mcp", "sdk", "sdk.js", "llms.txt", "llms-full.txt", "llms-docs.txt", "openapi.yaml", ".well-known", "favicon.ico", "static", "assets", "hooks", "robots.txt"]);
export const FORMATS = new Set(["json", "sse", "raw", "ws", "auth"]);

/** One global name and nothing else (`/doorbell`): it has the form of a page of the site, too. */
export const isBareName = (tp: TopicPath) => !tp.format && tp.topics.length === 1 && isGlobalName(tp.topics[0]);

export interface TopicPath { topics: string[]; format: string | null }

/** Parses `/@alice/doorbell/json`, `/t_xxx/sse`, `/t_a,t_b/json`, `/@alice/doorbell`. Returns null for non-topic paths. */
export function parseTopicPath(pathname: string): TopicPath | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new ApiError("bad_request", "invalid URL encoding");
  }
  const path = decoded.replace(/^\/+|\/+$/g, "");
  if (!path) return null;
  const first = path.split("/")[0]!;
  if (RESERVED.has(first)) return null;
  const all = path.split(",");
  const slash = path.lastIndexOf("/");
  const last = path.slice(slash + 1);
  // "@alice/ws" is a topic named "ws"; "@alice/x/ws" is topic "@alice/x" with format ws.
  if (slash > 0 && FORMATS.has(last)) {
    const rest = path.slice(0, slash).split(",");
    if (rest.every(isTopic)) return { topics: rest, format: last };
  }
  const topics = all;
  if (!topics.every(isTopic)) {
    // Not a topic: let the caller decide (404 / invalid_topic).
    if (first.startsWith("@") || first.startsWith("t_")) throw new ApiError("invalid_topic", `invalid topic: ${path}`);
    return null;
  }
  const format: string | null = null;
  return { topics, format };
}

function header(req: Request, url: URL, ...names: string[]): string | null {
  for (const n of names) {
    const v = req.headers.get(n) ?? url.searchParams.get(n.toLowerCase().replace(/^x-/, ""));
    if (v !== null && v !== "") return v;
  }
  return null;
}

function transports(v: string | null): Transport[] {
  if (!v) return [];
  const list = v.split(",").map((s) => s.trim()).filter(Boolean);
  for (const t of list) if (!(TRANSPORTS as readonly string[]).includes(t)) throw new ApiError("bad_request", `unknown transport: ${t}`);
  return list as Transport[];
}

/** RFC 2047 encoded-word decoding for non-ASCII header values (ntfy clients send these). */
function decodeHeader(v: string | null): string | null {
  if (!v) return v;
  return v.replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_m, enc: string, text: string) => {
    if (enc.toLowerCase() === "b") {
      try {
        return utf8.decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)));
      } catch {
        throw new ApiError("bad_request", "invalid base64 in RFC 2047 header");
      }
    }
    return text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_x, h: string) => String.fromCharCode(parseInt(h, 16)));
  });
}

export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const MAX_JSON_BODY_BYTES = 16 * 1024;

export interface ParsedPublish {
  file?: { name: string; bytes: Uint8Array; type: string };
  /** Chat uploads this message attaches (chat/media.ts): charged with it, bound to it after. */
  uploads?: { ids: string[]; bytes: number };
  envelope: Envelope;
  route: { mode: RouteMode; maxCost: number | null; deny: Transport[]; allow: Transport[] | null; deadlineS: number | null };
  dryRun: boolean;
  idempotencyKey: string | null;
}

function parseRoute(req: Request, url: URL, env: Envelope) {
  const modeRaw = header(req, url, "X-Route-Mode") ?? env.route?.mode ?? "any";
  if (!["any", "fast", "all", "cheap"].includes(modeRaw)) throw new ApiError("bad_request", "invalid X-Route-Mode");
  const maxCostHdr = header(req, url, "X-Max-Cost");
  let maxCost: number | null = env.route?.max_cost_usd_micros ?? null;
  if (maxCostHdr !== null) {
    const usd = Number(maxCostHdr);
    if (!Number.isFinite(usd) || usd < 0) throw new ApiError("bad_request", "invalid X-Max-Cost");
    maxCost = Math.floor(usd * 1e6);
  }
  const deadlineHdr = header(req, url, "X-Deadline");
  let deadlineS: number | null = env.route?.deadline_s ?? null;
  if (deadlineHdr !== null) {
    const s = Number(deadlineHdr);
    if (!Number.isSafeInteger(s) || s < 1) throw new ApiError("bad_request", "invalid X-Deadline");
    deadlineS = s;
  }
  const deny = [...transports(header(req, url, "X-Deny")), ...(env.route?.deny ?? [])];
  const allowHdr = header(req, url, "X-Allow");
  const allow = allowHdr ? transports(allowHdr) : env.route?.allow ?? null;
  return { mode: modeRaw as RouteMode, maxCost, deny, allow, deadlineS };
}

/** Publish via PUT/POST /<topic> with ntfy headers. */
export async function parseHeaderPublish(req: Request, topic: string): Promise<ParsedPublish> {
  const url = new URL(req.url);
  if (header(req, url, "X-Delay", "Delay", "X-At", "At", "X-In", "In")) throw new ApiError("unsupported", "scheduled delivery (X-Delay) is not supported in v0");
  const buf = new Uint8Array(await req.arrayBuffer());
  const env: Envelope = { topic };
  const attach = header(req, url, "X-Attach", "Attach", "a");
  const filename = header(req, url, "X-Filename", "Filename", "File", "f");
  const msgParam = header(req, url, "X-Message", "Message", "m");
  let file: ParsedPublish["file"];
  if (filename && !attach) {
    if (buf.length > MAX_ATTACHMENT_BYTES) throw new ApiError("message_too_large", `attachments are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
    if (!/^[^/\\\x00-\x1f]{1,200}$/.test(filename)) throw new ApiError("bad_request", "invalid X-Filename");
    file = { name: filename, bytes: buf, type: req.headers.get("content-type") ?? "application/octet-stream" };
    env.message = msgParam ?? `You received a file: ${filename}`;
  } else {
    const bodyText = utf8.decode(buf);
    if (buf.length > MAX_MESSAGE_BYTES) throw new ApiError("message_too_large");
    env.message = bodyText !== "" ? bodyText : msgParam ?? "triggered";
  }
  const title = decodeHeader(header(req, url, "X-Title", "Title", "t"));
  if (title) env.title = title;
  let prio: number | undefined;
  try {
    prio = parsePriority(header(req, url, "X-Priority", "Priority", "prio", "p"));
  } catch {
    throw new ApiError("invalid_message", "priority must be 1-5 or min|low|default|high|max|urgent");
  }
  if (prio !== undefined && prio !== 3) env.priority = prio;
  const tags = decodeHeader(header(req, url, "X-Tags", "Tags", "Tag", "ta"));
  if (tags) env.tags = tags.split(",").map((s) => s.trim()).filter(Boolean);
  const click = header(req, url, "X-Click", "Click");
  if (click) env.click = click;
  const icon = header(req, url, "X-Icon", "Icon");
  if (icon) env.icon = icon;
  if (attach) env.attachment = { name: filename ?? attach.split("/").pop() ?? "file", url: attach };
  const md = header(req, url, "X-Markdown", "Markdown", "md");
  const ctHdr = header(req, url, "X-Content-Type");
  if (md && ["1", "yes", "true"].includes(md.toLowerCase())) {
    env.content_type = "text/markdown";
  } else if (ctHdr) {
    const norm = ctHdr.split(";")[0]!.trim().toLowerCase();
    if (!(CONTENT_TYPES as readonly string[]).includes(norm)) throw new ApiError("invalid_message", "unsupported X-Content-Type");
    env.content_type = norm as Envelope["content_type"];
  } else if (!file) {
    const rawCt = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (rawCt && rawCt !== "text/plain" && (CONTENT_TYPES as readonly string[]).includes(rawCt)) {
      env.content_type = rawCt as Envelope["content_type"];
    }
  }
  const hopsHdr = header(req, url, "X-Hops");
  if (hopsHdr !== null) {
    const h = Number(hopsHdr);
    if (!Number.isSafeInteger(h) || h < 0 || h > 16) throw new ApiError("invalid_message", "X-Hops must be an integer 0..16");
    env.hops = h;
  }
  const actions = header(req, url, "X-Actions", "Actions", "Action");
  if (actions) env.actions = parseActions(actions);
  const sender = header(req, url, "X-Sender"), sig = header(req, url, "X-Signature"), id = header(req, url, "X-Message-Id"), time = header(req, url, "X-Time");
  if (sender) env.sender = sender;
  if (sig) env.sig = sig;
  if (id) env.id = id;
  if (time) env.time = Number(time);
  const expires = header(req, url, "X-Expires");
  if (expires) env.expires = Number(expires);
  const route = parseRoute(req, url, env);
  return { envelope: env, route, dryRun: ["1", "true", "yes"].includes((header(req, url, "X-Dry-Run") ?? url.searchParams.get("dry_run") ?? "").toLowerCase()), idempotencyKey: req.headers.get("idempotency-key"), file };
}

/** ntfy action header: "view, Open, https://…; http, Close, https://…, clear=true" or JSON. */
export function parseActions(s: string): NonNullable<Envelope["actions"]> {
  const t = s.trim();
  if (t.startsWith("[")) {
    try {
      return JSON.parse(t);
    } catch {
      throw new ApiError("invalid_message", "invalid X-Actions JSON");
    }
  }
  return t.split(";").map((part) => {
    const fields = part.split(",").map((f) => f.trim());
    const [action, label, url, ...rest] = fields;
    if (!action || !label || !["view", "http", "broadcast"].includes(action)) throw new ApiError("invalid_message", "invalid X-Actions");
    const a: Record<string, unknown> = { action, label };
    if (url) a.url = url;
    for (const kv of rest) {
      const eq = kv.indexOf("=");
      if (eq > 0) {
        const k = kv.slice(0, eq).trim();
        const v = kv.slice(eq + 1).trim();
        if (k) a[k] = v === "true" ? true : v === "false" ? false : v;
      }
    }
    return a as NonNullable<Envelope["actions"]>[number];
  });
}

/** Publish via POST / with a JSON body (ntfy JSON publishing, plus full envelopes). */
export async function parseJsonPublish(req: Request): Promise<ParsedPublish> {
  const url = new URL(req.url);
  if (header(req, url, "X-Delay", "Delay", "X-At", "At", "X-In", "In")) throw new ApiError("unsupported", "scheduled delivery (X-Delay) is not supported in v0");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > MAX_JSON_BODY_BYTES) throw new ApiError("message_too_large", `JSON publish body is limited to ${MAX_JSON_BODY_BYTES / 1024} KB`);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(utf8.decode(buf)) as Record<string, unknown>;
  } catch {
    throw new ApiError("bad_request", "body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ApiError("bad_request", "body must be a JSON object");
  // ntfy JSON uses string priority names sometimes, and "attach"/"filename".
  const env = { ...body } as Envelope;
  if (typeof body.priority === "string") {
    try {
      env.priority = parsePriority(body.priority as string);
    } catch {
      throw new ApiError("invalid_message", "priority must be 1-5 or min|low|default|high|max|urgent");
    }
  }
  if (env.priority === 3) delete env.priority;
  if (typeof body.attach === "string") {
    env.attachment = { name: (body.filename as string) ?? (body.attach as string).split("/").pop() ?? "file", url: body.attach as string };
    delete env.attach;
    delete env.filename;
  }
  if (typeof body.markdown === "boolean") {
    if (body.markdown) env.content_type = "text/markdown";
    delete env.markdown;
  }
  // PLAN §4 accepts decimal route.max_cost_usd in JSON requests; normalize to integer µ$ for the canonical envelope.
  if (typeof body.route === "object" && body.route !== null && !Array.isArray(body.route)) {
    const r = { ...(body.route as Record<string, unknown>) };
    if (r.max_cost_usd !== undefined) {
      const usd = Number(r.max_cost_usd);
      if (!Number.isFinite(usd) || usd < 0) throw new ApiError("bad_request", "invalid route.max_cost_usd");
      if (r.max_cost_usd_micros === undefined) r.max_cost_usd_micros = Math.floor(usd * 1e6);
      delete r.max_cost_usd;
      env.route = r as Envelope["route"];
    }
  }
  if (body.delay !== undefined) throw new ApiError("unsupported", "scheduled delivery is not supported in v0");
  return { envelope: env, route: parseRoute(req, url, env), dryRun: ["1", "true", "yes"].includes((header(req, url, "X-Dry-Run") ?? url.searchParams.get("dry_run") ?? "").toLowerCase()), idempotencyKey: req.headers.get("idempotency-key") };
}

export function parseFilter(url: URL): SubscriptionFilter {
  const f: SubscriptionFilter = {};
  const p = url.searchParams.get("priority") ?? url.searchParams.get("prio") ?? url.searchParams.get("p");
  if (p) {
    try {
      f.priority = p.split(",").map((x) => parsePriority(x)!).filter(Boolean);
    } catch {
      throw new ApiError("bad_request", "invalid priority filter");
    }
  }
  const t = url.searchParams.get("tags") ?? url.searchParams.get("tag") ?? url.searchParams.get("ta");
  if (t) f.tags = t.split(",").map((s) => s.trim()).filter(Boolean);
  const any = url.searchParams.get("tags_any") ?? url.searchParams.get("any_tags");
  if (any) f.tags_any = any.split(",").map((s) => s.trim()).filter(Boolean);
  if ((f.tags_any?.length ?? 0) > 32) throw new ApiError("bad_request", "tags_any takes at most 32 tags");
  return f;
}

export function isTopicName(s: string) {
  return isTopic(s);
}
