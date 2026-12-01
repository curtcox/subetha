// Add Clerk sign-in to an existing account. Both its current admin credential and a personal
// Clerk session are required; matching email addresses never link accounts.
import type { Context, Hono } from "hono";
import { audit, invalidateAccount } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { isOAuthAccessToken, orgContext, verifyClerkJwt } from "./clerk.ts";
import { ApiError } from "./errors.ts";
import type { Env, Principal } from "./types.ts";

type Vars = { Bindings: Env; Variables: { principal: Principal } };

export function registerClerkLinkRoutes(app: Hono<Vars>, principal: (c: Context<Vars>) => Promise<Principal>) {
  app.get("/v1/clerk/link", async (c) => {
    const id = requireAdmin(await principal(c));
    const row = await c.env.DB.prepare("SELECT clerk_id FROM accounts WHERE id = ?").bind(id).first<{ clerk_id: string | null }>();
    if (!row) throw new ApiError("not_found");
    return c.json({ linked: !!row.clerk_id, clerk_id: row.clerk_id }, 200, { "cache-control": "no-store" });
  });

  app.post("/v1/clerk/link", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const body = await c.req.json().catch(() => ({})) as { clerk_session_token?: unknown };
    if (typeof body.clerk_session_token !== "string" || body.clerk_session_token.length > 16_384) {
      throw new ApiError("bad_request", "clerk_session_token is required");
    }
    const claims = await verifyClerkJwt(body.clerk_session_token, c.env);
    if (!claims || isOAuthAccessToken(claims)) throw new ApiError("unauthorized", "a valid Clerk browser session is required");
    if (orgContext(claims).orgId) throw new ApiError("forbidden", "switch to your personal Clerk account before linking");
    const row = await c.env.DB.prepare("SELECT clerk_id FROM accounts WHERE id = ?").bind(id).first<{ clerk_id: string | null }>();
    if (!row) throw new ApiError("not_found");
    if (row.clerk_id === claims.sub) return c.json({ linked: true, clerk_id: claims.sub });
    if (row.clerk_id) throw new ApiError("conflict", "this account already has a different Clerk sign-in");
    // Compare-and-set plus the unique clerk_id index prevents concurrent linking from
    // replacing a login or attaching it to two accounts. Existing accounts are never merged.
    let updated;
    try {
      updated = await c.env.DB.prepare("UPDATE accounts SET clerk_id = ? WHERE id = ? AND clerk_id IS NULL RETURNING id")
        .bind(claims.sub, id).first();
    } catch (e) {
      if (String(e).includes("UNIQUE")) throw new ApiError("conflict", "that Clerk sign-in already belongs to another SubEtha account");
      throw e;
    }
    if (!updated) throw new ApiError("conflict", "another sign-in was linked; reload your account");
    await invalidateAccount(c.env, id);
    await audit(c.env, id, actorOf(p), "clerk.link", { clerk_id: claims.sub });
    return c.json({ linked: true, clerk_id: claims.sub });
  });
}
