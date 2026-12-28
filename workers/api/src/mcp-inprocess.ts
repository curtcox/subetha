// How MCP tools call the relay's own HTTP API in-process as the caller, and the step-up challenge.
import { PROTOCOL_VERSIONS } from "@subetha/sdk/mcp";
import type { Env, Principal } from "./types.ts";
import { bindOuterAuthRequest } from "./dba-online.ts";
import { ALERT_TOOLS } from "./mcp-alert-tools.ts";
import { CHAT_TOOLS } from "./mcp-chat.ts";
import type { Call } from "./mcp-call.ts";
import { TOOLS } from "./mcp-tools.ts";
import type { App, C } from "./http.ts";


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
export function inProcess(app: App, c: C, preAuth: Principal | undefined, authz: string | undefined): Call {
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
    const subReq = new Request(`${origin}${path}`, { ...init, headers });
    if (preAuth?.kind === "device" && preAuth.dba) bindOuterAuthRequest(subReq, c.req.raw);
    try {
      return await app.fetch(subReq, c.env, c.executionCtx);
    } finally {
      if (reqId) pendingMcpPrincipals.delete(reqId);
    }
  };
}

/** Feature gate for RFC 6750 `insufficient_scope` HTTP 403 step-up on `tools/call` (MCP_PLAN.md item 3). */
export const isMcpStepUpEnabled = (env: Pick<Env, "MCP_STEP_UP_ENABLED">): boolean => env.MCP_STEP_UP_ENABLED === "true";

/** OAuth scopes offered by DBA for `/mcp` connectors (matches connector.ts `connectorScopes`). */
export const STEP_UP_SCOPES = new Set(["subetha:publish", "subetha:subscribe", "subetha:notify", "subetha:account:read", "subetha:topics:setup", "subetha:routing:read", "subetha:routing:write", "subetha:tokens:write", "subetha:reports:setup", "subetha:workspaces:setup", "subetha:workspaces:channels:write"]);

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
    tools: [...TOOLS, ...ALERT_TOOLS, ...CHAT_TOOLS].map((t) => t.name),
    docs: `${docs}/docs/agents.html`,
    llms_txt: `${docs}/llms.txt`,
  };
}

