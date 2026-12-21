// devicebasedauth.org ("DBA") as the authorization server for /mcp (DBA STATUS B17 VX6/AN2, DBA
// spec/credential.md §6d). /.well-known/oauth-protected-resource names DBA; an MCP client (Claude,
// ChatGPT, Claude Code, …) the owner connects there gets a connector token: a bearer JWT with
// header typ "at+jwt", svc "connector", one audience (subetha.us), one hour, a status-list entry,
// and only subetha's grant. It is verified offline like a DBA access token (dba.ts).
//
// A connector token acts like a DBA access token whose DBA account is linked to a subetha account:
// its grants decide publish/subscribe per topic exactly as they do for a DBA device, and a grant's
// monthly spend cap holds atomically per credential. It differs in what it never does: it works on
// /mcp only (the tools' in-process sub-requests reuse the principal, mcp-inprocess.ts), creates no device
// row (so no device rent and no console session), and, like Clerk OAuth clients (oauth.ts), it is
// held to the account's per-client daily cap (accounts.oauth_daily_cap_micros, migration 0007;
// default $1, 0 turns AI-client access off). DBA keeps one connector record (credential) per
// client per account, so the credential id is the per-client key for both caps.
import { accountQueries } from "./accounts.ts";
import { DBA_ACTIONS, DBA_AUDIENCE, DBA_NAMESPACE, dbaFetch, dbaGrant, dbaIssuer, grantChecker, linkedAccount, notLinkedError, verificationError } from "./dba.ts";
import { activeChatLinks } from "./chat/link-store.ts";
import { ApiError } from "./errors.ts";
import { markUnlinked } from "./mcp-unlinked.ts";
import { DEFAULT_OAUTH_DAILY_CAP_MICROS } from "./oauth.ts";
import type { Env, Principal } from "./types.ts";
import { createSiteAuth, type SiteAuth } from "./vendor/devicebasedauth/site.js";
import type { App } from "./http.ts";


/** OAuth scopes a client may ask DBA for on subetha's behalf: subetha's DBA actions, sign-in excluded. */
// A function, not a constant: auth.ts, dba.ts and this module import each other.
// Device-only setup/routing actions stay off MCP connectors until ^mcp-alert-setup wires their tools.
const NON_CONNECTOR_ACTIONS = new Set(["topics:setup", "routing:read", "routing:write", "tokens:write"]);
const connectorScopes = () => DBA_ACTIONS.filter((a) => !NON_CONNECTOR_ACTIONS.has(a)).map((a) => `${DBA_NAMESPACE}:${a}`);

/** True when the request carries what looks like a DBA connector token (the verifier decides). */
function hasConnectorToken(req: Request): boolean {
  const [scheme, value] = (req.headers.get("authorization") ?? "").split(/\s+/, 2);
  if (scheme?.toLowerCase() !== "bearer" || !value?.startsWith("eyJ")) return false;
  try {
    const part = (i: number) => JSON.parse(atob(value.split(".")[i]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    return part(0).typ === "at+jwt" && part(1).svc === "connector";
  } catch {
    return false;
  }
}

// Separate from dba.ts's verifier, which (rightly) refuses connector tokens everywhere else.
let site: { key: string; auth: SiteAuth } | null = null;
function connectorAuth(env: Env): SiteAuth {
  const key = `${dbaIssuer(env)}|${env.DBA_STATUS_TTL ?? ""}|${env.ENVIRONMENT}`;
  if (site?.key !== key) {
    const statusTtl = env.DBA_STATUS_TTL !== undefined ? Number(env.DBA_STATUS_TTL) : undefined;
    site = {
      key,
      auth: createSiteAuth({
        audience: DBA_AUDIENCE, namespace: DBA_NAMESPACE, scopes: [...DBA_ACTIONS], acceptConnectorTokens: true,
        linkedUser: async (dbaAccount) => dbaAccount, issuer: dbaIssuer(env), fetch: dbaFetch(env), replay: false,
        ...(statusTtl !== undefined && Number.isFinite(statusTtl) ? { statusTtl } : {}),
      }),
    };
  }
  return site.auth;
}

/** Apply a devicebasedauth.org revocation webhook to the connector verifier cache (PRINCIPLES.md §10.2). */
export async function connectorEvent(env: Env, body: string) {
  return connectorAuth(env).verifier.handleEvent(body);
}

/** The principal for a DBA connector token, or null when the request carries none. */
export async function authenticateConnector(req: Request, env: Env): Promise<Principal | null> {
  if (!hasConnectorToken(req)) return null;
  if (new URL(req.url).pathname !== "/mcp") {
    throw new ApiError("forbidden", "devicebasedauth.org connector tokens are accepted only on /mcp", { code: "connector_mcp_only" });
  }
  const auth = connectorAuth(env);
  const r = await auth.authenticate(req);
  if (!r) return null;
  if (!r.ok) throw verificationError(r);
  if (r.kind !== "connector" || r.payload.svc !== "connector") throw new ApiError("unauthorized", "not a devicebasedauth.org connector token");
  const accountId = await linkedAccount(env, r.dbaAccount);
  if (!accountId) {
    const e = notLinkedError(env, r.dbaAccount);
    // On a POST to /mcp the client still connects and lists tools, and each tool call answers
    // with how to link (mcp.ts): a 403 on every request reads as a broken connection in AI
    // clients, so the person never sees why. Other requests get the 403.
    if (req.method !== "POST") throw e;
    markUnlinked(req, e);
    return { kind: "anonymous" };
  }
  // The client refreshed while the account's devicebasedauth.org balance couldn't pay for it. DBA then
  // signs a short token marked `unpaid` (DBA spec/credential.md §6d) so the client stays connected,
  // and the site refuses to act on it: the next refresh after a top-up is paid and works.
  if (r.payload.unpaid === true) {
    const e = new ApiError("insufficient_balance", "Your devicebasedauth.org balance is empty, so this AI client's access couldn't be renewed. Add credit at devicebasedauth.org, then try again in a couple of minutes; there's no need to reconnect.", {
      code: "dba_balance_empty", links: { deposit: `${dbaIssuer(env)}/app.html#billing` },
    });
    if (req.method !== "POST") throw e;
    markUnlinked(req, e);
    return { kind: "anonymous" };
  }
  const row = await accountQueries.oauthDailyCap(env.DB).bind(accountId).first<{ oauth_daily_cap_micros: number | null }>();
  const daily = row?.oauth_daily_cap_micros ?? DEFAULT_OAUTH_DAILY_CAP_MICROS;
  if (daily <= 0) {
    const e = new ApiError("forbidden", "OAuth access (AI clients) is turned off for this SubEtha account. To turn it back on, set a daily cap for AI clients in the console's Billing tab.", {
      code: "oauth_disabled", links: { settings: `${env.BASE_URL || "https://subetha.us"}/console/#tab=billing` },
    });
    // As for an unlinked account: on a POST to /mcp the client stays connected and each call says
    // why (a 403 on every request makes AI clients drop the connection and ask for a reconnect).
    if (req.method !== "POST") throw e;
    markUnlinked(req, e);
    return { kind: "anonymous" };
  }
  const clientId = typeof r.payload.client_id === "string" ? r.payload.client_id : undefined;
  const chatLinks = await activeChatLinks(env, accountId, r.dbaAccount, r.credentialId, clientId);
  const checked = await grantChecker(env, auth, r, accountId);
  return {
    kind: "device", accountId, deviceId: `connector:${r.credentialId}`, transports: null, denyTransports: null,
    dba: {
      ...dbaGrant(r, checked), grants: checked.grants, service: "connector", dailySpendMicros: daily, ...clientName(r.payload.device?.name),
      ...(clientId ? { clientId } : {}), ...(chatLinks ? { chatLinks } : {}),
    },
  };
}

/**
 * Decides one action on one topic under grants a connection held (chat/bridges.ts keeps them for
 * the bridge it paired): the same evaluation as for the connector token itself, offline.
 */
export function grantsAllow(env: Env, grants: unknown, req: Request | undefined, action: string, topic?: string): boolean {
  try {
    // The vendored verifier's decide() (grant evaluation of an already-verified payload) isn't in its .d.ts.
    const v = connectorAuth(env).verifier as unknown as { decide(payload: unknown, check: unknown, ctx: unknown): { allow: boolean } };
    return v.decide({ svc: "connector", grants }, { action: `${DBA_NAMESPACE}:${action}`, resource: topic }, req ? { request: req } : {}).allow === true;
  } catch {
    return false;
  }
}

/** The client's name from the token's device name ("Claude (connector)" → "Claude"). */
function clientName(device: unknown): { clientName?: string } {
  if (typeof device !== "string") return {};
  const name = device.replace(/\s*\(connector\)\s*$/i, "").trim().slice(0, 64);
  return name ? { clientName: name } : {};
}

/** RFC 9728 protected-resource metadata for /mcp, naming DBA as the authorization server. */
export function registerConnectorRoutes(app: App) {
  // The resource is the URL the client used (subetha.us/mcp or mcp.subetha.us/mcp).
  const metadata = (origin: string, env: Env) => ({
    resource: `${origin}/mcp`,
    authorization_servers: [dbaIssuer(env)],
    scopes_supported: connectorScopes(),
    bearer_methods_supported: ["header"],
    resource_documentation: `${env.BASE_URL}/docs/agents.html`,
  });
  app.get("/.well-known/oauth-protected-resource", (c) => c.json(metadata(new URL(c.req.url).origin, c.env)));
  app.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(metadata(new URL(c.req.url).origin, c.env)));
}
