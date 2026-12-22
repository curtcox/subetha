// HTTP routes for API tokens: listing, minting and revoking them.
//
// Admins may mint any token (narrowed by the creator token when called with a token).
// A devicebasedauth.org device with `subetha:tokens:write` (^device-token-approval) may:
// - list non-admin tokens whose scopes fall within its grant (`GET /v1/tokens`, offline);
// - mint a scoped, daily-capped, expiring `publish`/`subscribe` token (never `admin`/`*`/`topics`,
//   never wider than its grant) after an online DBA gate-approved decision (`POST /v1/tokens`),
//   returning the secret sealed to the caller's P-256 public key (`seal_to`, compact JWE);
// - revoke non-admin tokens within its grant without gate approval (`DELETE /v1/tokens/:id`, offline).
import { audit } from "./accounts.ts";
import { actorOf, invalidateToken, isPublishableScope, newTokenSecret, requireAdmin, scopeAllows, validateScopes, validateTransports } from "./auth.ts";
import { authorizeDbaOnline, parseRawJson, sha256Base64url } from "./dba-online.ts";
import { parseCidr } from "./ip.ts";
import { topicStub } from "./durable/topic.ts";
import { dbaDevicePrincipal, type DbaDevicePrincipal } from "./notify.ts";
import { checkSealingKey, sealTo, type SealingPublicJwk } from "@subetha/sdk/protocol";
import { topicQueries } from "./topic-queries.ts";
import { tokenQueries } from "./token-queries.ts";
import { ApiError } from "./errors.ts";
import { principal, type App } from "./http.ts";
import { resolveMeScopes } from "./me-topic.ts";

function parseDeviceTokenScope(scope: string): { action: "publish" | "subscribe"; resource?: string } | null {
  if (scope === "publish" || scope === "subscribe") return { action: scope };
  const m = /^(publish|subscribe):(.+)$/.exec(scope);
  return m ? { action: m[1] as "publish" | "subscribe", resource: m[2]! } : null;
}

function scopesCoveredByDevice(
  device: DbaDevicePrincipal,
  scopes: string[],
  requireActionGrant: boolean,
): { ok: true; resources: (string | undefined)[] } | { ok: false; reason: string } {
  if (!scopes.length) return { ok: false, reason: "scopes must be non-empty" };
  const resources: (string | undefined)[] = [];
  for (const s of scopes) {
    const parsed = parseDeviceTokenScope(s);
    if (!parsed) return { ok: false, reason: "a devicebasedauth.org device can only manage publish or subscribe tokens, never admin or topics" };
    if (!device.dba.canRequestOnline("tokens:write", parsed.resource)) {
      return { ok: false, reason: `this devicebasedauth.org credential has no grant for subetha:tokens:write on ${parsed.resource ?? "*"}` };
    }
    if (requireActionGrant && !device.dba.canRequestOnline(parsed.action, parsed.resource)) {
      return { ok: false, reason: `token scope ${s} is wider than this devicebasedauth.org credential's subetha:${parsed.action} grant` };
    }
    resources.push(parsed.resource);
  }
  return { ok: true, resources };
}

export function registerTokenRoutes(app: App) {
  app.get("/v1/tokens", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device && !device.dba.holdsAny(["tokens:write"])) {
      throw new ApiError("forbidden", "this devicebasedauth.org credential has no grant for subetha:tokens:write", { required_scope: "subetha:tokens:write" });
    }
    const id = device ? device.accountId : requireAdmin(p);
    const { results } = await tokenQueries.listForAccount(c.env.DB).bind(id).all();
    const mapped = results.map((r) => ({ ...r, scopes: JSON.parse(r.scopes as string) as string[], transports: r.transports ? JSON.parse(r.transports as string) : null, deny_transports: r.deny_transports ? JSON.parse(r.deny_transports as string) : null, origins: r.origins ? JSON.parse(r.origins as string) : null, ips: r.ips ? JSON.parse(r.ips as string) : null }));
    const visible = device ? mapped.filter((r) => scopesCoveredByDevice(device, r.scopes, false).ok) : mapped;
    return c.json({ tokens: visible });
  });

  app.post("/v1/tokens", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device && !device.dba.holdsAny(["tokens:write"])) {
      throw new ApiError("forbidden", "this devicebasedauth.org credential has no grant for subetha:tokens:write", { required_scope: "subetha:tokens:write" });
    }
    const id = device ? device.accountId : requireAdmin(p);
    const rawBody = await c.req.text();
    const body = parseRawJson<{ name?: unknown; scopes?: unknown; transports?: unknown; deny_transports?: unknown; daily_cap_usd?: unknown; total_cap_usd?: unknown; origins?: string[]; ips?: string[]; expires_in_s?: unknown; seal_to?: unknown }>(rawBody);
    if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 120)) throw new ApiError("bad_request", "name must be a string up to 120 chars");
    const parseCapUsd = (v: unknown, field: string): number | null => {
      if (v === undefined || v === null) return null;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new ApiError("bad_request", `${field} must be a non-negative number`);
      return Math.round(v * 1e6);
    };
    const dailyCapMicros = parseCapUsd(body.daily_cap_usd, "daily_cap_usd");
    const totalCapMicros = parseCapUsd(body.total_cap_usd, "total_cap_usd");
    let expiresAt: number | null = null;
    if (body.expires_in_s !== undefined && body.expires_in_s !== null) {
      if (typeof body.expires_in_s !== "number" || !Number.isSafeInteger(body.expires_in_s) || body.expires_in_s <= 0) {
        throw new ApiError("bad_request", "expires_in_s must be a positive integer");
      }
      expiresAt = Date.now() + body.expires_in_s * 1000;
    }
    const scopes = await resolveMeScopes(c.env, p, validateScopes(body.scopes));
    const transports = validateTransports(body.transports);
    const denyTransports = validateTransports(body.deny_transports);
    if (body.origins && (!Array.isArray(body.origins) || !body.origins.every((o) => /^https?:\/\/[^/]+$/.test(o)))) throw new ApiError("bad_request", "origins must be like https://example.com");
    if (body.origins?.length && (scopes.length !== 1 || !isPublishableScope(scopes[0]!))) throw new ApiError("bad_request", "publishable (origin-bound) tokens must have exactly one topic or namespace (@handle/<prefix>_*) scope");
    if (body.ips !== undefined && (!Array.isArray(body.ips) || body.ips.length > 32 || !body.ips.every((e) => typeof e === "string" && parseCidr(e)))) {
      throw new ApiError("bad_request", "ips must be up to 32 IPv4/IPv6 addresses or CIDR ranges, like 203.0.113.0/24");
    }
    if (body.origins?.length && dailyCapMicros === null) throw new ApiError("bad_request", "publishable tokens need a daily_cap_usd");
    let sealToJwk: SealingPublicJwk | null = null;
    if (device || body.seal_to !== undefined) {
      try { sealToJwk = await checkSealingKey(body.seal_to); }
      catch (e) { throw new ApiError("bad_request", `seal_to must be a P-256 public JWK: ${(e as Error).message}`); }
    }
    // A token can't grant more than its creator has (scopes, spend caps, expiry, transports, origins, IPs).
    if (p.kind === "token") {
      if (!scopeAllows(p.scopes, "admin")) throw new ApiError("forbidden");
      if (p.caps.daily !== null && (dailyCapMicros === null || dailyCapMicros > p.caps.daily)) {
        throw new ApiError("forbidden", "token cannot exceed its creator's daily_cap_usd");
      }
      if (p.caps.total !== null && (totalCapMicros === null || totalCapMicros > p.caps.total)) {
        throw new ApiError("forbidden", "token cannot exceed its creator's total_cap_usd");
      }
      if (p.expiresAt != null && (expiresAt === null || expiresAt > p.expiresAt)) {
        throw new ApiError("forbidden", "token cannot outlive its creator");
      }
      if (p.transports && (!transports || !transports.every((x) => p.transports!.includes(x)))) {
        throw new ApiError("forbidden", "token transports must be a subset of its creator's transports");
      }
      if (p.denyTransports?.length) {
        const childDenied = new Set(denyTransports ?? []);
        if (!p.denyTransports.every((x) => childDenied.has(x))) {
          throw new ApiError("forbidden", "token must inherit its creator's deny_transports");
        }
      }
      if (p.origins?.length && (!body.origins?.length || !body.origins.every((o) => p.origins!.includes(o)))) {
        throw new ApiError("forbidden", "token origins must be a subset of its creator's origins");
      }
      if (p.ips?.length && (!body.ips?.length || !body.ips.every((ip) => p.ips!.includes(ip.trim())))) {
        throw new ApiError("forbidden", "token ips must be a subset of its creator's ips");
      }
    }
    let decisionCost = 0;
    if (device) {
      if (dailyCapMicros === null) throw new ApiError("bad_request", "a devicebasedauth.org device must set daily_cap_usd on tokens it creates");
      if (expiresAt === null) throw new ApiError("bad_request", "a devicebasedauth.org device must set expires_in_s on tokens it creates");
      if (expiresAt > device.dba.expiresAt) throw new ApiError("forbidden", "token cannot outlive this devicebasedauth.org credential");
      if (device.dba.dailySpendMicros != null && dailyCapMicros > device.dba.dailySpendMicros) {
        throw new ApiError("forbidden", "token daily_cap_usd cannot exceed this credential's daily spend cap");
      }
      if (device.dba.monthlySpendMicros != null) {
        if (dailyCapMicros > device.dba.monthlySpendMicros) throw new ApiError("forbidden", "token daily_cap_usd cannot exceed this credential's monthly spend cap");
        if (totalCapMicros !== null && totalCapMicros > device.dba.monthlySpendMicros) throw new ApiError("forbidden", "token total_cap_usd cannot exceed this credential's monthly spend cap");
      }
      if (device.transports && (!transports || !transports.every((x) => device.transports!.includes(x)))) {
        throw new ApiError("forbidden", "token transports must be a subset of this device's transports");
      }
      if (device.denyTransports?.length) {
        const childDenied = new Set(denyTransports ?? []);
        if (!device.denyTransports.every((x) => childDenied.has(x))) {
          throw new ApiError("forbidden", "token must inherit this device's deny_transports");
        }
      }
      const checked = scopesCoveredByDevice(device, scopes, true);
      if (!checked.ok) throw new ApiError("forbidden", checked.reason, { required_scope: "subetha:tokens:write" });
      const uniqueResources = [...new Set(checked.resources)];
      if (uniqueResources.length !== 1) {
        throw new ApiError("bad_request", "a devicebasedauth.org device creating a token must target one topic or topic pattern");
      }
      decisionCost = await authorizeDbaOnline(c, device, "tokens:write", uniqueResources[0], await sha256Base64url(rawBody));
    }
    const t = await newTokenSecret();
    await tokenQueries.insertFull(c.env.DB)
      .bind(t.id, id, t.hash, (body.name as string | undefined) ?? "", JSON.stringify(scopes), transports ? JSON.stringify(transports) : null, denyTransports ? JSON.stringify(denyTransports) : null, dailyCapMicros, totalCapMicros, body.origins?.length ? JSON.stringify(body.origins) : null, body.ips?.length ? JSON.stringify(body.ips.map((e) => e.trim())) : null, expiresAt, Date.now()).run();
    await audit(c.env, id, actorOf(p), "token.create", { id: t.id, scopes, ...(sealToJwk ? { sealed: true } : {}) });
    const costHeaders = decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined;
    if (sealToJwk) {
      const sealed_token = await sealTo(sealToJwk, t.token);
      return c.json({ id: t.id, sealed_token, scopes, note: "The token secret is sealed to your seal_to public key (JWE ECDH-ES/A256GCM). Shown once." }, 201, costHeaders);
    }
    return c.json({ id: t.id, token: t.token, scopes, note: "The token is shown once. Store it securely." }, 201, costHeaders);
  });

  app.delete("/v1/tokens/:id", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    const tokenId = c.req.param("id");
    if (device) {
      if (!device.dba.holdsAny(["tokens:write"])) {
        throw new ApiError("forbidden", "this devicebasedauth.org credential has no grant for subetha:tokens:write", { required_scope: "subetha:tokens:write" });
      }
      const existing = await tokenQueries.ownedScopesById(c.env.DB).bind(tokenId, device.accountId).first<{ scopes: string; revoked_at: number | null }>();
      if (!existing || existing.revoked_at !== null) throw new ApiError("not_found");
      const checked = scopesCoveredByDevice(device, JSON.parse(existing.scopes) as string[], false);
      if (!checked.ok) throw new ApiError("forbidden", checked.reason, { required_scope: "subetha:tokens:write" });
    }
    const id = device ? device.accountId : requireAdmin(p);
    const r = await tokenQueries.revokeOwnedById(c.env.DB).bind(Date.now(), tokenId, id).run();
    if (!r.meta.changes) throw new ApiError("not_found");
    await invalidateToken(c.env, tokenId);
    // Promptly close any live WebSocket/SSE streams opened with this token (PRINCIPLES.md §10.2).
    const topics = await topicQueries.namesByOwner(c.env.DB).bind(id).all<{ name: string }>();
    for (const t of topics.results) await topicStub(c.env, t.name).closeToken(tokenId, 4403, "token revoked");
    await audit(c.env, id, actorOf(p), "token.revoke", { id: tokenId });
    return c.json({ revoked: true });
  });
}
