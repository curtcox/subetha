// Request authentication: device signatures, devicebasedauth.org credentials (dba.ts) and MCP
// connector tokens (connector.ts), API tokens, Clerk session JWTs, anonymous (PLAN §9).
import { signinQueries } from "./account-signins.ts";
import { chatMemberQueries } from "./chat-directory-queries.ts";
import {  } from "./accounts.ts";
import { isTopic, isTopicPattern, TOPIC_WILDCARD_RE, topicPatternMatches, TRANSPORTS, type Transport } from "@subetha/sdk/protocol";
import "./clerk.ts";
import { getSignInProvider } from "./signin-provider.ts";
import { fromSession, introspect, introspectionConfigured, oauthPrincipal } from "./oauth.ts";
import { authenticateDevice } from "./devices.ts";
import { authenticateDba } from "./dba.ts";
import { authenticateConnector } from "./connector.ts";
import { randomBase32, sha256Hex, timingSafeEqual } from "./crypto.ts";
import { ApiError } from "./errors.ts";
import { ipAllowed } from "./ip.ts";
import { tokenQueries } from "./token-queries.ts";
import type { Caller, Env, Principal } from "./types.ts";

export const TOKEN_RE = /^se_([a-z2-7]{16})_([a-z2-7]{32})$/;

export interface TokenRow {
  id: string;
  account_id: string;
  secret_hash: string;
  name: string;
  scopes: string;
  transports: string | null;
  deny_transports?: string | null;
  daily_cap_micros: number | null;
  total_cap_micros: number | null;
  origins: string | null;
  ips?: string | null;
  expires_at: number | null;
  revoked_at: number | null;
}

export async function newTokenSecret(): Promise<{ id: string; token: string; hash: string }> {
  const id = randomBase32(10);
  const secret = randomBase32(20);
  return { id, token: `se_${id}_${secret}`, hash: await sha256Hex(secret) };
}

/** Extracts a bearer credential: Authorization header (Bearer or Basic), or ntfy's ?auth= parameter. */
function extractCredential(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (h) {
    const [scheme, value] = h.split(/\s+/, 2);
    if (scheme?.toLowerCase() === "bearer" && value) return value;
    if (scheme?.toLowerCase() === "basic" && value) {
      try {
        const decoded = atob(value);
        const pw = decoded.slice(decoded.indexOf(":") + 1);
        return pw || null;
      } catch {
        return null;
      }
    }
  }
  const auth = new URL(req.url).searchParams.get("auth");
  if (auth) {
    try {
      const decoded = atob(auth.replace(/-/g, "+").replace(/_/g, "/"));
      return extractCredential(new Request("http://x/", { headers: { authorization: decoded } }));
    } catch {
      return null;
    }
  }
  return null;
}

async function loadToken(env: Env, id: string): Promise<TokenRow | null> {
  const cacheKey = `tok:${id}`;
  const cached = await env.CACHE.get<TokenRow>(cacheKey, "json");
  if (cached) return cached;
  const row = await tokenQueries.byId(env.DB).bind(id).first<TokenRow>();
  if (row) await env.CACHE.put(cacheKey, JSON.stringify(row), { expirationTtl: 60 });
  return row;
}

export async function invalidateToken(env: Env, id: string) {
  await env.CACHE.delete(`tok:${id}`);
}

async function attachDeviceBots(p: Principal, env: Env): Promise<Principal> {
  if (p.kind !== "device" || isConnector(p)) return p;
  const botKey = `${p.accountId}:dev:${p.deviceId}`;
  const { results } = await chatMemberQueries.workspacesForAccount(env.DB).bind(botKey).all<{ workspace: string }>();
  if (!results.length) return p;
  const botWorkspaces: Record<string, string> = {};
  for (const r of results) botWorkspaces[r.workspace] = botKey;
  return { ...p, botWorkspaces };
}

export async function authenticate(req: Request, env: Env): Promise<Principal> {
  const device = await authenticateDevice(req, env);
  if (device) return attachDeviceBots(device, env);
  const dba = await authenticateDba(req, env);
  if (dba) return attachDeviceBots(dba, env);
  // An MCP client connected through devicebasedauth.org (connector.ts): on /mcp only.
  const connector = await authenticateConnector(req, env);
  if (connector) return connector;
  const cred = extractCredential(req);
  if (!cred) {
    // An Authorization header we can't parse is an error, not an anonymous request.
    if (req.headers.get("authorization")) throw new ApiError("unauthorized", "unsupported Authorization scheme (use Bearer or Basic)");
    return { kind: "anonymous" };
  }
  const m = TOKEN_RE.exec(cred);
  if (m) {
    const row = await loadToken(env, m[1]!);
    if (!row || row.revoked_at) throw new ApiError("unauthorized", "unknown or revoked token");
    if (!timingSafeEqual(row.secret_hash, await sha256Hex(m[2]!))) throw new ApiError("unauthorized", "unknown or revoked token");
    if (row.expires_at && row.expires_at < Date.now()) throw new ApiError("unauthorized", "token expired");
    const parsedOrigins = row.origins ? (JSON.parse(row.origins) as string[]) : null;
    const parsedIps = row.ips ? (JSON.parse(row.ips) as string[]) : null;
    if (parsedOrigins) {
      const origin = req.headers.get("origin");
      if (!origin || !parsedOrigins.includes(origin)) throw new ApiError("forbidden", "token not valid for this origin");
    }
    if (parsedIps && !ipAllowed(req.headers.get("cf-connecting-ip"), parsedIps)) {
      throw new ApiError("forbidden", "token not valid from this IP address");
    }
    return {
      kind: "token",
      accountId: row.account_id,
      tokenId: row.id,
      scopes: JSON.parse(row.scopes),
      caps: { daily: row.daily_cap_micros, total: row.total_cap_micros },
      transports: row.transports ? (JSON.parse(row.transports) as Transport[]) : null,
      denyTransports: row.deny_transports ? (JSON.parse(row.deny_transports) as Transport[]) : null,
      origins: parsedOrigins,
      ips: parsedIps,
      expiresAt: row.expires_at ?? null,
    };
  }
  if (cred.startsWith("eyJ")) {
    const provider = getSignInProvider(env);
    const session = await provider.verifySession(cred, env);
    if (!session) throw new ApiError("unauthorized", "invalid session");
    const oauth = fromSession(session);
    if (oauth) return await oauthPrincipal(env, oauth, new URL(req.url).origin);
    const clerkId = session.orgId ?? session.subject;
    const row = await signinQueries.account(env.DB).bind(clerkId).first<{ id: string }>();
    return {
      kind: "user",
      accountId: row?.id ?? null,
      clerkId,
      ...(session.orgId ? { orgId: session.orgId, orgRole: session.orgRole, orgAdmin: provider.isOrgAdminRole(session.orgRole) } : {}),
    };
  }
  // Anything else may be an opaque OAuth access token from the authorization server.
  if (introspectionConfigured(env) && /^[\x21-\x7e]{16,4096}$/.test(cred)) {
    const t = await introspect(env, cred);
    if (!t) throw new ApiError("unauthorized", "invalid or expired access token");
    return await oauthPrincipal(env, t, new URL(req.url).origin);
  }
  throw new ApiError("unauthorized", "unrecognized credential");
}

/**
 * Scope grammar: "<action>[:<pattern>]" where action is publish|subscribe|topics|admin and pattern is
 * a topic pattern (spec §1.4): "*", an exact topic, "@handle/*" or a namespace "@handle/<prefix>_*".
 */
export function scopeAllows(scopes: string[], action: "publish" | "subscribe" | "admin" | "topics", topic?: string): boolean {
  for (const s of scopes) {
    if (s === "*" || s === "admin") return true;
    const i = s.indexOf(":");
    const a = i < 0 ? s : s.slice(0, i);
    const pat = i < 0 ? "*" : s.slice(i + 1);
    if (a !== action) continue;
    if (!topic || topicPatternMatches(pat, topic)) return true;
  }
  return false;
}

export function validateScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) throw new ApiError("bad_request", "scopes must be a non-empty array");
  for (const s of scopes) {
    const m = typeof s === "string" ? /^(publish|subscribe):(.+)$/.exec(s) : null;
    const ok = typeof s === "string" && (/^(\*|admin|topics|publish|subscribe)$/.test(s) || (!!m && isTopicPattern(m[2])));
    if (!ok) throw new ApiError("bad_request", `invalid scope: ${String(s)}`);
  }
  return scopes as string[];
}

/**
 * Publishable (origin-bound) tokens get exactly one topic scope: one topic, or one namespace
 * ("@handle/<prefix>_*"), never "*" or a whole handle.
 */
export function isPublishableScope(scope: string): boolean {
  const m = /^(publish|subscribe):(.+)$/.exec(scope);
  return !!m && (isTopic(m[2]) || (TOPIC_WILDCARD_RE.test(m[2]!) && !m[2]!.endsWith("/*")));
}

export function validateTransports(t: unknown): Transport[] | null {
  if (t === undefined || t === null) return null;
  if (!Array.isArray(t) || !t.every((x) => (TRANSPORTS as readonly string[]).includes(x))) throw new ApiError("bad_request", "invalid transports");
  return t as Transport[];
}

/** Is this an AI client connected through devicebasedauth.org (connector.ts)? */
export function isConnector(p: Principal): p is Extract<Principal, { kind: "device" }> & { dba: NonNullable<Extract<Principal, { kind: "device" }>["dba"]> } {
  return p.kind === "device" && p.dba?.service === "connector";
}

/**
 * The chat member a principal acts as. Normally its account; an AI client connected through
 * devicebasedauth.org is a member of its own, `<account>:<credential>`, so a workspace can tell
 * it from the person who connected it. Charges still go to the account (memberAccount).
 *
 * With `workspace`: where the client's connection is linked to an existing member (chat/links.ts),
 * that member's account. Charges still go to the principal's account (keys.ts meterApiRequest).
 */
export function chatMember(p: Principal, accountId: string, workspace?: string): string {
  if (p.kind === "device" && !isConnector(p) && workspace && p.botWorkspaces?.[workspace]) {
    return p.botWorkspaces[workspace]!;
  }
  if (!isConnector(p)) return accountId;
  const linked = workspace ? p.dba.chatLinks?.[workspace] : undefined;
  return linked ?? `${accountId}:${p.dba.credentialId}`;
}

/** The existing member this connector is linked to in `workspace` (chat/links.ts), if any. */
export function linkedMember(p: Principal, workspace: string): string | null {
  return isConnector(p) ? p.dba.chatLinks?.[workspace] ?? null : null;
}

export { memberAccount } from "./member.ts";

export function callerOf(p: Principal): Caller {
  const dbaBudget = p.kind === "device" ? p.dba ?? p.dbaSpend : undefined;
  switch (p.kind) {
    case "anonymous": return { accountId: null, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    case "token": return { accountId: p.accountId, tokenId: p.tokenId, deviceId: null, caps: p.caps, transports: p.transports, denyTransports: p.denyTransports ?? null, ...(p.signin ? { signin: p.signin } : {}) };
    case "user": return { accountId: p.accountId, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null, signin: p.clerkId };
    // Credential/month identities reuse the ledger's atomic token cap across topics,
    // reservations and leases; renewals and access tokens share the same credential id.
    case "device": return { accountId: p.accountId,
      tokenId: dbaBudget ? `dba:${dbaBudget.credentialId}:${new Date().toISOString().slice(0, 7)}` : null,
      deviceId: p.deviceId, caps: { daily: p.dba?.dailySpendMicros ?? null, total: dbaBudget?.monthlySpendMicros ?? null }, transports: p.transports, denyTransports: p.denyTransports,
      ...(isConnector(p)
        ? { member: chatMember(p, p.accountId), ...(p.dba.chatLinks && Object.keys(p.dba.chatLinks).length ? { chatLinks: p.dba.chatLinks } : {}) }
        : p.botWorkspaces && Object.keys(p.botWorkspaces).length
          ? { chatLinks: p.botWorkspaces }
          : {}) };
  }
}

export function requireAccount(p: Principal): string {
  if (p.kind === "anonymous") throw new ApiError("unauthorized");
  if (!p.accountId) throw new ApiError("not_found", "no account yet: POST /v1/account first");
  return p.accountId;
}

/** True when the principal has account-admin authority (same rule as requireAdmin). */
export function isAdmin(p: Principal): boolean {
  if (p.kind === "anonymous" || !p.accountId) return false;
  if (p.kind === "device") return false;
  if (p.kind === "token") return scopeAllows(p.scopes, "admin");
  return !(p.orgId && !p.orgAdmin);
}

export function requireAdmin(p: Principal): string {
  const id = requireAccount(p);
  if (p.kind === "device") throw new ApiError("forbidden", "devices can publish and subscribe but not manage the account");
  if (p.kind === "token" && !scopeAllows(p.scopes, "admin")) throw new ApiError("forbidden", "token lacks admin scope");
  if (p.kind === "user" && p.orgId && !p.orgAdmin) throw new ApiError("forbidden", "organization admin role required");
  return id;
}

/** Topic listing/creation: allowed for admins and OAuth/MCP tokens with the `topics` scope (PLAN §6). */
export function requireTopics(p: Principal): string {
  const id = requireAccount(p);
  if (p.kind === "device") throw new ApiError("forbidden", "devices can publish and subscribe but not manage topics");
  if (p.kind === "token" && !scopeAllows(p.scopes, "admin") && !scopeAllows(p.scopes, "topics")) throw new ApiError("forbidden", "token lacks topics or admin scope");
  if (p.kind === "user" && p.orgId && !p.orgAdmin) throw new ApiError("forbidden", "organization admin role required");
  return id;
}

export function actorOf(p: Principal): string {
  return p.kind === "token" ? `token:${p.tokenId}` : p.kind === "user" ? `user:${p.clerkId}` : p.kind === "device" ? `device:${p.deviceId}` : "anonymous";
}
