// POST /v1/dba/leaked-keys (public): devicebasedauth.org forwards the subetha tokens GitHub's secret
// scanning found in public (device-based-auth STATUS B12 GH8, spec/leaked-keys.md). The body is a
// `leaked-keys+jwt` signed with DBA's issuer key for audience subetha.us. A `se_` token whose
// stored secret hash matches is revoked (free), its owner hears through a consented
// `credential.revoked` site event, and it is labelled `true_positive`; anything else
// `false_positive`. Tokens are never logged or stored; only their secret hashes are compared.
import type { Hono } from "hono";
import type { Env } from "./types.ts";
import { TOKEN_RE, invalidateToken } from "./auth.ts";
import { sha256Hex, timingSafeEqual } from "./crypto.ts";
import { dbaLeakedKeys } from "./dba.ts";
import { stageSiteEvent } from "./site-event-producer.ts";
import { LEAKED_KEYS_MAX_LENGTH, type LeakedKey } from "./vendor/devicebasedauth/leaked-keys.js";

type Label = "true_positive" | "false_positive";

async function judge(env: Env, entry: LeakedKey): Promise<Label> {
  const m = TOKEN_RE.exec(entry.token);
  if (!m) return "false_positive";
  const row = await env.DB.prepare("SELECT id, account_id, secret_hash, revoked_at FROM tokens WHERE id = ?").bind(m[1]).first<{ id: string; account_id: string; secret_hash: string; revoked_at: number | null }>();
  if (!row || !timingSafeEqual(row.secret_hash, await sha256Hex(m[2]!))) return "false_positive";
  if (row.revoked_at) return "true_positive";
  const changed = await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(Date.now(), row.id).run();
  await invalidateToken(env, row.id);
  if (changed.meta.changes > 0) {
    const url = typeof entry.url === "string" && entry.url.startsWith("https://github.com/") ? entry.url.slice(0, 300) : undefined;
    await stageSiteEvent(env, row.account_id, { type: "credential.revoked", id: `leaked${row.id}`, data: { token_id: row.id, reason: "leaked", ...(url ? { url } : {}) } });
  }
  return "true_positive";
}

export function registerLeakedKeyRoutes(app: Hono<{ Bindings: Env }>) {
  app.post("/v1/dba/leaked-keys", async (c) => {
    const body = (await c.req.text()).trim();
    if (body.length > LEAKED_KEYS_MAX_LENGTH) return c.json({ error: "notice too large", code: "bad_request" }, 413);
    let keys: LeakedKey[];
    try { keys = (await dbaLeakedKeys(c.env, body)).keys; }
    catch (e) {
      const code = (e as { code?: string })?.code ?? "invalid_notice";
      if (code === "jwks_unavailable") return c.json({ error: "devicebasedauth.org keys are unavailable", code }, 503);
      return c.json({ error: "not a valid leaked-key notice from devicebasedauth.org", code: "unauthorized", dba_code: code }, 401);
    }
    const results: Array<{ label: Label }> = [];
    for (const entry of keys) results.push({ label: await judge(c.env, entry) });
    c.header("Cache-Control", "no-store");
    return c.json({ results });
  });
}
