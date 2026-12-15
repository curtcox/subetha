// The MCP protocol layer SubEtha's servers share (MCP_PLAN.md phase 2): the hosted /mcp
// (workers/api/src/mcp.ts) and the chat bridge (chat/bridge.ts). A server supplies its methods;
// this module does JSON-RPC, protocol eras and versions, the 2026-07-28 HTTP header checks, result
// wrapping (resultType, cache hints, serverInfo) and errors. It uses no platform API, so it runs in
// Workers, Node and browsers alike.
//
// Two eras on one endpoint (2026-07-28 "Versioning and Compatibility"):
// - modern (2026-07-28): stateless. Every request carries its protocol version and the client's
//   capabilities in _meta; `server/discover` describes the server; over HTTP the MCP-Protocol-Version,
//   Mcp-Method and Mcp-Name headers must match the body.
// - legacy (2024-11-05 to 2025-11-25): `initialize` negotiates a version. These servers keep no
//   sessions, so later legacy requests carry no client capabilities: features that need one
//   (elicitation, tasks) are offered to modern clients only.

/** The version SubEtha's MCP servers report in serverInfo and server.json; bump it when the MCP surface changes. */
export const SUBETHA_MCP_VERSION = "0.7.0";

export const MODERN_VERSIONS = ["2026-07-28"] as const;
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const PROTOCOL_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** JSON-RPC and MCP error codes this layer and its servers use. */
export const MCP_ERRORS = {
  parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603,
  headerMismatch: -32020, missingClientCapability: -32021, unsupportedProtocolVersion: -32022,
  /** Resource not found before 2026-07-28 (now invalidParams). */
  legacyResourceNotFound: -32002,
} as const;

export interface Icon { src: string; mimeType?: string; sizes?: string[]; theme?: "light" | "dark" }
export interface Implementation { name: string; version: string; title?: string; description?: string; websiteUrl?: string; icons?: Icon[] }
export interface ServerCapabilities {
  tools?: { listChanged?: boolean };
  resources?: { subscribe?: boolean; listChanged?: boolean };
  prompts?: { listChanged?: boolean };
  completions?: Record<string, never>;
  /** MCP Events (draft): events/list, events/subscribe, events/refresh, events/unsubscribe. */
  events?: { subscribe?: boolean; refresh?: boolean };
  extensions?: Record<string, Record<string, unknown>>;
}
export type JsonRpcId = string | number | null;
type Obj = Record<string, unknown>;

/** A JSON-RPC error a method throws. `http` is the status a modern HTTP answer carries. */
export class McpError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly http: number;
  constructor(code: number, message: string, data?: unknown, http = 200) {
    super(message);
    this.code = code;
    this.data = data;
    this.http = http;
  }
}

/** A JSON-RPC notification emitted while answering a request (e.g. `notifications/progress`). */
export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params: Obj;
}

/** What a method knows about the request it is answering. */
export interface McpContext {
  era: "modern" | "legacy";
  /** The request's protocol version (legacy: the one initialize negotiated, or what the HTTP header says). */
  protocolVersion: string;
  /** The client's capabilities for this request ({} for legacy requests after initialize). */
  clientCapabilities: Obj;
  clientInfo?: Obj;
  id: JsonRpcId;
  method: string;
  /** Client-supplied `_meta.progressToken`, if any. */
  progressToken?: string | number;
  /** Emits a `notifications/progress` notification when the client gave a progressToken and transport streams. */
  notifyProgress?: (progress: number, total?: number, message?: string) => void;
}

/** A method: returns the result's fields (resultType defaults to "complete"). */
export type McpMethod = (params: Obj, ctx: McpContext) => Promise<Obj> | Obj;

export interface CacheHint { ttlMs: number; cacheScope: "public" | "private" }

export interface McpServerDefinition {
  serverInfo: Implementation;
  capabilities: ServerCapabilities;
  instructions?: string;
  /** Every method but initialize, server/discover and ping, which this layer answers. */
  methods: Record<string, McpMethod>;
  /** Cache hints for the methods whose complete results carry them (2026-07-28 CacheableResult). */
  cache?: Partial<Record<string, CacheHint>>;
}

export interface McpAnswer {
  /** HTTP status for the answer (stdio ignores it). */
  status: number;
  /** The JSON-RPC response (or batch); null when there is nothing to send (notifications: 202). */
  body: unknown;
}

const CACHEABLE = new Set(["server/discover", "tools/list", "prompts/list", "resources/list", "resources/templates/list", "resources/read"]);
/** Where Mcp-Name comes from, per method (2026-07-28 Streamable HTTP). */
const NAME_SOURCE: Record<string, string> = {
  "tools/call": "name", "prompts/get": "name", "resources/read": "uri",
  "tasks/get": "taskId", "tasks/update": "taskId", "tasks/cancel": "taskId",
};

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Decodes an Mcp-Name header value (plain, or the `=?base64?…?=` sentinel form). */
export function decodeMcpName(value: string): string {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value);
  if (!m) return value;
  try {
    const bin = atob(m[1]!);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return "\u0000invalid";
  }
}

const LOCALHOST_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/**
 * Checks Host and Origin headers for DNS rebinding on localhost HTTP MCP servers (GHSA-w48q-cv73-mx4w).
 * Returns false when Host is missing/non-localhost or Origin is present and non-localhost.
 */
export function isLocalhostRequest(headers: Headers): boolean {
  const host = headers.get("host")?.trim();
  if (!host || !LOCALHOST_HOST_RE.test(host)) return false;
  const origin = headers.get("origin")?.trim();
  if (origin) {
    try {
      const u = new URL(origin);
      if (!LOCALHOST_HOST_RE.test(u.host)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** The modern era's header checks; throws HeaderMismatch. */
function checkHeaders(headers: Headers, method: string, params: Obj, version: string) {
  const mismatch = (what: string) => new McpError(MCP_ERRORS.headerMismatch, `Header mismatch: ${what}`, undefined, 400);
  const pv = headers.get("mcp-protocol-version");
  if (pv !== version) throw mismatch(pv === null ? "MCP-Protocol-Version header is missing" : `MCP-Protocol-Version header value '${pv}' does not match body value '${version}'`);
  const mm = headers.get("mcp-method");
  if (mm !== method) throw mismatch(mm === null ? "Mcp-Method header is missing" : `Mcp-Method header value '${mm}' does not match body value '${method}'`);
  const source = NAME_SOURCE[method];
  if (source) {
    const raw = headers.get("mcp-name");
    if (raw === null) throw mismatch("Mcp-Name header is missing");
    const want = String(params[source] ?? "");
    if (decodeMcpName(raw) !== want) throw mismatch(`Mcp-Name header value '${raw.slice(0, 200)}' does not match body value '${want.slice(0, 200)}'`);
  }
}

function errorBody(id: JsonRpcId, e: McpError) {
  return { jsonrpc: "2.0", id, error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) } };
}

export interface HandleMcpOptions {
  /** Called synchronously when a method emits a server-to-client notification (e.g. `notifications/progress`). */
  onNotification?: (notification: JsonRpcNotification) => void;
}

/** One request or notification: its JSON-RPC response (or null) and the HTTP status it calls for. */
async function one(def: McpServerDefinition, msg: unknown, headers: Headers | null, opts?: HandleMcpOptions): Promise<{ status: number; body: unknown }> {
  if (!isObj(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { status: 400, body: errorBody(isObj(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null, new McpError(MCP_ERRORS.invalidRequest, "invalid request")) };
  }
  const method = msg.method;
  // A notifications/* method is a notification even when a lax client gives it an id.
  if (!("id" in msg) || method.startsWith("notifications/")) return { status: 202, body: null };
  const id = (msg.id ?? null) as JsonRpcId;
  const params = isObj(msg.params) ? msg.params : {};
  const hasMeta = isObj(params._meta);
  const meta = hasMeta ? (params._meta as Obj) : {};
  const modernVersion = typeof meta[META_PROTOCOL_VERSION] === "string" ? (meta[META_PROTOCOL_VERSION] as string) : null;
  const headerVersion = headers?.get("mcp-protocol-version")?.trim() ?? null;
  const headerIsModern = headerVersion !== null && (MODERN_VERSIONS as readonly string[]).includes(headerVersion);
  const era: McpContext["era"] = modernVersion !== null || headerIsModern ? "modern" : "legacy";
  try {
    let protocolVersion: string;
    let clientCapabilities: Obj = {};
    let clientInfo: Obj | undefined;
    if (era === "modern") {
      if (!hasMeta || modernVersion === null) {
        throw new McpError(MCP_ERRORS.invalidParams, "Missing required _meta.io.modelcontextprotocol/protocolVersion", undefined, 400);
      }
      if (headerVersion !== null && headerVersion !== modernVersion) {
        throw new McpError(MCP_ERRORS.headerMismatch, `Header mismatch: MCP-Protocol-Version header value '${headerVersion}' does not match body value '${modernVersion}'`, undefined, 400);
      }
      if (!(MODERN_VERSIONS as readonly string[]).includes(modernVersion)) {
        throw new McpError(MCP_ERRORS.unsupportedProtocolVersion, `Unsupported protocol version: ${modernVersion}`, { supported: [...PROTOCOL_VERSIONS], requested: modernVersion }, 400);
      }
      if (!isObj(meta[META_CLIENT_CAPABILITIES])) {
        throw new McpError(MCP_ERRORS.invalidParams, "Missing required _meta.io.modelcontextprotocol/clientCapabilities", undefined, 400);
      }
      protocolVersion = modernVersion;
      if (headers) checkHeaders(headers, method, params, protocolVersion);
      clientCapabilities = meta[META_CLIENT_CAPABILITIES] as Obj;
      clientInfo = isObj(meta[META_CLIENT_INFO]) ? (meta[META_CLIENT_INFO] as Obj) : undefined;
    } else {
      const header = headerVersion;
      protocolVersion = header && (LEGACY_VERSIONS as readonly string[]).includes(header) ? header : "2025-03-26";
      if (method === "initialize") {
        clientCapabilities = isObj(params.capabilities) ? params.capabilities : {};
        clientInfo = isObj(params.clientInfo) ? params.clientInfo : undefined;
      }
    }
    const rawToken = meta.progressToken;
    const progressToken = typeof rawToken === "string" || (typeof rawToken === "number" && Number.isFinite(rawToken)) ? rawToken : undefined;
    const notifyProgress = progressToken !== undefined && opts?.onNotification
      ? (progress: number, total?: number, message?: string) => {
          opts.onNotification!({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progressToken, progress, ...(total !== undefined ? { total } : {}), ...(message !== undefined ? { message } : {}) },
          });
        }
      : undefined;
    const ctx: McpContext = {
      era, protocolVersion, clientCapabilities,
      ...(clientInfo ? { clientInfo } : {}),
      id, method,
      ...(progressToken !== undefined ? { progressToken } : {}),
      ...(notifyProgress ? { notifyProgress } : {}),
    };
    let result: Obj;
    if (era === "legacy" && method === "initialize") {
      const asked = String(params.protocolVersion ?? "");
      const { extensions: _modernOnly, ...capabilities } = def.capabilities;
      result = {
        protocolVersion: (LEGACY_VERSIONS as readonly string[]).includes(asked) ? asked : LEGACY_VERSIONS[0],
        capabilities, serverInfo: def.serverInfo, ...(def.instructions ? { instructions: def.instructions } : {}),
      };
    } else if (method === "server/discover") {
      result = { supportedVersions: [...PROTOCOL_VERSIONS], capabilities: def.capabilities, ...(def.instructions ? { instructions: def.instructions } : {}) };
    } else if (era === "legacy" && method === "ping") {
      result = {};
    } else {
      const fn = Object.hasOwn(def.methods, method) ? def.methods[method] : undefined;
      if (!fn) throw new McpError(MCP_ERRORS.methodNotFound, `method not found: ${method}`, undefined, era === "modern" ? 404 : 200);
      result = { ...(await fn(params, ctx)) };
    }
    if (era === "legacy") {
      delete result.resultType;
    } else {
      result.resultType ??= "complete";
      const hint = def.cache?.[method];
      const retry = "inputResponses" in params || "requestState" in params;
      if (hint && result.resultType === "complete" && CACHEABLE.has(method) && !retry) {
        result.ttlMs ??= hint.ttlMs;
        result.cacheScope ??= hint.cacheScope;
      }
      result._meta = { ...(isObj(result._meta) ? result._meta : {}), [META_SERVER_INFO]: def.serverInfo };
    }
    return { status: 200, body: { jsonrpc: "2.0", id, result } };
  } catch (e) {
    const err = e instanceof McpError ? e : new McpError(MCP_ERRORS.internal, (e as Error)?.message ?? "internal error");
    return { status: era === "modern" ? err.http : 200, body: errorBody(id, err) };
  }
}

/**
 * Answers one JSON-RPC message or batch. `headers` are the HTTP request's (null on stdio), for the
 * modern era's header checks. Batches (legacy clients only; 2025-06-18 dropped them) answer 200.
 */
export async function handleMcp(def: McpServerDefinition, body: unknown, headers: Headers | null = null, opts?: HandleMcpOptions): Promise<McpAnswer> {
  if (Array.isArray(body)) {
    if (!body.length) return { status: 400, body: errorBody(null, new McpError(MCP_ERRORS.invalidRequest, "invalid request")) };
    const out = (await Promise.all(body.map((m) => one(def, m, headers, opts)))).map((r) => r.body).filter((b) => b !== null);
    return out.length ? { status: 200, body: out } : { status: 202, body: null };
  }
  return one(def, body, headers, opts);
}

/** The answer to a body that isn't JSON. */
export const parseErrorAnswer = (): McpAnswer => ({ status: 400, body: errorBody(null, new McpError(MCP_ERRORS.parse, "parse error")) });

/** A resource-not-found error in the request's era (2026-07-28: -32602 with the uri; before: -32002). */
export function resourceNotFound(ctx: McpContext, uri: string, message = `resource not found: ${uri}`): McpError {
  return ctx.era === "modern" ? new McpError(MCP_ERRORS.invalidParams, message, { uri }) : new McpError(MCP_ERRORS.legacyResourceNotFound, message);
}

// ---------------------------------------------------------------- multi round-trip requests
// 2026-07-28 MRTR: a tools/call (or prompts/get, resources/read) that needs the person answers
// resultType "input_required" with elicitation requests and an opaque requestState; the client asks
// the person and calls again with the same params plus inputResponses and the requestState. The
// server stays stateless: requestState is HMAC-sealed, bound to the method, its params and the
// caller, and expires. It is readable by the client, so it never holds secrets.

/** Which elicitation modes the client declared for this request (none for legacy requests). */
export function elicitationModes(ctx: McpContext): { form: boolean; url: boolean } {
  const e = ctx.era === "modern" ? ctx.clientCapabilities.elicitation : undefined;
  if (!isObj(e)) return { form: false, url: false };
  // {} means form only (the capability predates modes).
  return { form: "form" in e || Object.keys(e).length === 0, url: "url" in e };
}

export type ElicitRequest =
  | { mode: "form"; message: string; requestedSchema: { type: "object"; properties: Record<string, Obj>; required?: string[] } }
  | { mode: "url"; message: string; url: string; elicitationId: string };

export interface ElicitResult { action: "accept" | "decline" | "cancel"; content?: Obj }

/** An input_required result asking for each of `requests` (keyed), carrying `requestState`. */
export function inputRequired(requests: Record<string, ElicitRequest>, requestState: string): Obj {
  return {
    resultType: "input_required",
    inputRequests: Object.fromEntries(Object.entries(requests).map(([key, params]) => [key, { method: "elicitation/create", params }])),
    requestState,
  };
}

/** The client's answer to the input request `key`, or null. */
export function inputResponse(params: Obj, key: string): ElicitResult | null {
  const r = isObj(params.inputResponses) ? params.inputResponses[key] : undefined;
  if (!isObj(r) || !["accept", "decline", "cancel"].includes(String(r.action))) return null;
  return { action: r.action as ElicitResult["action"], ...(isObj(r.content) ? { content: r.content } : {}) };
}

/** What a requestState is bound to: the method, its params (minus _meta and the MRTR fields) and the caller. */
export interface StateBinding { method: string; params: Obj; principal: string }

const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v) ?? "null";
const te = new TextEncoder();
const b64u = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function bindingDigest(b: StateBinding): Promise<string> {
  const { _meta, inputResponses, requestState, ...params } = b.params;
  void _meta; void inputResponses; void requestState;
  return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(canonical({ m: b.method, p: params, u: b.principal })))));
}
async function mac(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(`mcp-request-state|${body}`))));
}

/** Seals `data` (small, not secret) into a requestState bound to `binding`, good for `ttlMs`. */
export async function sealRequestState(secret: string, binding: StateBinding, data: Obj = {}, ttlMs = 600_000, now = Date.now()): Promise<string> {
  const body = b64u(te.encode(JSON.stringify({ b: await bindingDigest(binding), e: now + ttlMs, d: data })));
  return `${body}.${await mac(secret, body)}`;
}

/**
 * The data a requestState sealed, if it is this server's, unexpired and bound to this very request;
 * otherwise null (absent, altered, replayed against other params or another caller, or stale).
 */
export async function openRequestState(secret: string, state: unknown, binding: StateBinding, now = Date.now()): Promise<Obj | null> {
  if (typeof state !== "string" || state.length > 8192) return null;
  const [body, sig, extra] = state.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const want = await mac(secret, body);
  if (want.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(unb64u(body))) as { b?: string; e?: number; d?: Obj };
    if (typeof v.e !== "number" || v.e < now || v.b !== await bindingDigest(binding)) return null;
    return isObj(v.d) ? v.d : {};
  } catch {
    return null;
  }
}
