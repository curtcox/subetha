// HTTP routes for API tokens: listing, minting and revoking them.
import { audit } from "./accounts.ts";
import { actorOf, invalidateToken, isPublishableScope, newTokenSecret, requireAdmin, scopeAllows, validateScopes, validateTransports } from "./auth.ts";
import { parseCidr } from "./ip.ts";
import { topicStub } from "./durable/topic.ts";
import { topicQueries } from "./topic-queries.ts";
import { ApiError } from "./errors.ts";
import { principal, type App } from "./http.ts";

export function registerTokenRoutes(app: App) {
  app.get("/v1/tokens", async (c) => {
    const id = requireAdmin(await principal(c));
    const { results } = await c.env.DB.prepare("SELECT id, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at, revoked_at FROM tokens WHERE account_id = ? ORDER BY created_at DESC").bind(id).all();
    return c.json({ tokens: results.map((r) => ({ ...r, scopes: JSON.parse(r.scopes as string), transports: r.transports ? JSON.parse(r.transports as string) : null, deny_transports: r.deny_transports ? JSON.parse(r.deny_transports as string) : null, origins: r.origins ? JSON.parse(r.origins as string) : null, ips: r.ips ? JSON.parse(r.ips as string) : null })) });
  });

  app.post("/v1/tokens", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const body = (await c.req.json()) as { name?: unknown; scopes?: unknown; transports?: unknown; deny_transports?: unknown; daily_cap_usd?: unknown; total_cap_usd?: unknown; origins?: string[]; ips?: string[]; expires_in_s?: unknown };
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
    const scopes = validateScopes(body.scopes);
    const transports = validateTransports(body.transports);
    const denyTransports = validateTransports(body.deny_transports);
    if (body.origins && (!Array.isArray(body.origins) || !body.origins.every((o) => /^https?:\/\/[^/]+$/.test(o)))) throw new ApiError("bad_request", "origins must be like https://example.com");
    if (body.origins?.length && (scopes.length !== 1 || !isPublishableScope(scopes[0]!))) throw new ApiError("bad_request", "publishable (origin-bound) tokens must have exactly one topic or namespace (@handle/<prefix>_*) scope");
    if (body.ips !== undefined && (!Array.isArray(body.ips) || body.ips.length > 32 || !body.ips.every((e) => typeof e === "string" && parseCidr(e)))) {
      throw new ApiError("bad_request", "ips must be up to 32 IPv4/IPv6 addresses or CIDR ranges, like 203.0.113.0/24");
    }
    if (body.origins?.length && dailyCapMicros === null) throw new ApiError("bad_request", "publishable tokens need a daily_cap_usd");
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
    const t = await newTokenSecret();
    await c.env.DB.prepare("INSERT INTO tokens (id, account_id, secret_hash, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(t.id, id, t.hash, (body.name as string | undefined) ?? "", JSON.stringify(scopes), transports ? JSON.stringify(transports) : null, denyTransports ? JSON.stringify(denyTransports) : null, dailyCapMicros, totalCapMicros, body.origins?.length ? JSON.stringify(body.origins) : null, body.ips?.length ? JSON.stringify(body.ips.map((e) => e.trim())) : null, expiresAt, Date.now()).run();
    await audit(c.env, id, actorOf(p), "token.create", { id: t.id, scopes });
    return c.json({ id: t.id, token: t.token, scopes, note: "The token is shown once. Store it securely." }, 201);
  });

  app.delete("/v1/tokens/:id", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const tokenId = c.req.param("id");
    const r = await c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL").bind(Date.now(), tokenId, id).run();
    if (!r.meta.changes) throw new ApiError("not_found");
    await invalidateToken(c.env, tokenId);
    // Promptly close any live WebSocket/SSE streams opened with this token (PRINCIPLES.md §10.2).
    const topics = await topicQueries.namesByOwner(c.env.DB).bind(id).all<{ name: string }>();
    for (const t of topics.results) await topicStub(c.env, t.name).closeToken(tokenId, 4403, "token revoked");
    await audit(c.env, id, actorOf(p), "token.revoke", { id: tokenId });
    return c.json({ revoked: true });
  });
}
