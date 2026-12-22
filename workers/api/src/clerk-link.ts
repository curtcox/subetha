// Add external sign-in (Clerk by default, via signin-provider.ts) to an existing account. Both its
// current admin credential and a personal browser session are required; matching emails never link.
import type { Context, Hono } from "hono";
import { accountQueries, audit, invalidateAccount } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { getSignInProvider } from "./signin-provider.ts";
import { ApiError } from "./errors.ts";
import type { Principal } from "./types.ts";
import type { Vars } from "./http.ts";


export function registerClerkLinkRoutes(app: Hono<Vars>, principal: (c: Context<Vars>) => Promise<Principal>) {
  app.get("/v1/clerk/link", async (c) => {
    const id = requireAdmin(await principal(c));
    const row = await accountQueries.clerkId(c.env.DB).bind(id).first<{ clerk_id: string | null }>();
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
    const provider = getSignInProvider(c.env);
    const session = await provider.verifySession(body.clerk_session_token, c.env);
    if (!session || session.oauth) throw new ApiError("unauthorized", "a valid Clerk browser session is required");
    if (session.orgId) throw new ApiError("forbidden", "switch to your personal Clerk account before linking");
    const row = await accountQueries.clerkId(c.env.DB).bind(id).first<{ clerk_id: string | null }>();
    if (!row) throw new ApiError("not_found");
    if (row.clerk_id === session.subject) return c.json({ linked: true, clerk_id: session.subject });
    if (row.clerk_id) throw new ApiError("conflict", "this account already has a different Clerk sign-in");
    // Compare-and-set plus the unique clerk_id index prevents concurrent linking from
    // replacing a login or attaching it to two accounts. Existing accounts are never merged.
    let updated;
    try {
      updated = await accountQueries.attachClerkId(c.env.DB)
        .bind(session.subject, id).first();
    } catch (e) {
      if (String(e).includes("UNIQUE")) {
        // Whoever holds this session can open that account, so naming it tells them nothing new.
        const other = await accountQueries.handleByClerkId(c.env.DB).bind(session.subject).first<{ id: string; handle: string | null }>();
        throw new ApiError("conflict", `that Google or GitHub sign-in already belongs to another SubEtha account${other ? ` (${other.handle ? `@${other.handle}` : other.id})` : ""}`);
      }
      throw e;
    }
    if (!updated) throw new ApiError("conflict", "another sign-in was linked; reload your account");
    await invalidateAccount(c.env, id);
    await audit(c.env, id, actorOf(p), "clerk.link", { clerk_id: session.subject, provider: provider.name });
    return c.json({ linked: true, clerk_id: session.subject });
  });
}
