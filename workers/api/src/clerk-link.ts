// Add and remove external sign-ins (Clerk by default, via signin-provider.ts) of an existing account.
// Adding needs both its current admin credential and a personal browser session; matching emails never link.
import type { Context, Hono } from "hono";
import { audit, invalidateAccount } from "./accounts.ts";
import { closeSigninStreams, holdsOwnToken, lastWayIn, MAX_SIGNINS, signinQueries, type SigninRow } from "./account-signins.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { getSignInProvider } from "./signin-provider.ts";
import { ApiError } from "./errors.ts";
import type { Env, Principal } from "./types.ts";
import type { Vars } from "./http.ts";

/** `clerk_id` is the oldest, from when an account had one. */
async function signinsView(env: Env, accountId: string, p: Principal) {
  const { results } = await signinQueries.forAccount(env.DB).bind(accountId).all<SigninRow>();
  const current = p.kind === "user" ? p.clerkId : null;
  return {
    linked: results.length > 0, clerk_id: results[0]?.signin_id ?? null,
    signins: results.map((r) => ({ id: r.signin_id, name: r.name, added_at: r.added_at, current: r.signin_id === current })),
  };
}

export function registerClerkLinkRoutes(app: Hono<Vars>, principal: (c: Context<Vars>) => Promise<Principal>) {
  app.get("/v1/clerk/link", async (c) => {
    const p = await principal(c);
    return c.json(await signinsView(c.env, requireAdmin(p), p), 200, { "cache-control": "no-store" });
  });

  app.post("/v1/clerk/link", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const body = await c.req.json().catch(() => ({})) as { clerk_session_token?: unknown; name?: unknown };
    if (typeof body.clerk_session_token !== "string" || body.clerk_session_token.length > 16_384) {
      throw new ApiError("bad_request", "clerk_session_token is required");
    }
    if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 200)) throw new ApiError("bad_request", "name must be at most 200 characters");
    const provider = getSignInProvider(c.env);
    const session = await provider.verifySession(body.clerk_session_token, c.env);
    if (!session || session.oauth) throw new ApiError("unauthorized", "a valid Clerk browser session is required");
    if (session.orgId) throw new ApiError("forbidden", "switch to your personal Clerk account before linking");
    // The primary key keeps a sign-in from opening two accounts, whoever is first. Existing accounts
    // are never merged.
    try {
      const added = await signinQueries.insertBelow(c.env.DB)
        .bind(session.subject, id, (body.name as string | undefined)?.trim() || session.email || null, Date.now(), MAX_SIGNINS).run();
      if (!added.meta.changes) throw new ApiError("conflict", `an account can have ${MAX_SIGNINS} sign-ins; remove one first`);
    } catch (e) {
      if (!String(e).includes("UNIQUE")) throw e;
      // Whoever holds this session can open that account, so naming it tells them nothing new.
      const other = await signinQueries.account(c.env.DB).bind(session.subject).first<{ id: string; handle: string | null }>();
      if (other?.id === id) return c.json(await signinsView(c.env, id, p));
      throw new ApiError("conflict", `that Google or GitHub sign-in already belongs to another SubEtha account${other ? ` (${other.handle ? `@${other.handle}` : other.id})` : ""}`);
    }
    await invalidateAccount(c.env, id);
    await audit(c.env, id, actorOf(p), "clerk.link", { clerk_id: session.subject, provider: provider.name });
    return c.json(await signinsView(c.env, id, p));
  });

  app.delete("/v1/clerk/link/:id", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p), signin = c.req.param("id");
    const { results } = await signinQueries.forAccount(c.env.DB).bind(id).all<SigninRow>();
    if (!results.some((r) => r.signin_id === signin)) throw new ApiError("not_found", "this account has no such sign-in");
    const r = await signinQueries.removeUnlessLast(c.env.DB).bind(signin, id, (await holdsOwnToken(c.env, p)) ? 1 : 0).run();
    if (!r.meta.changes) throw lastWayIn();
    await closeSigninStreams(c.env, id, signin);
    await invalidateAccount(c.env, id);
    await audit(c.env, id, actorOf(p), "clerk.unlink", { clerk_id: signin });
    return c.json(await signinsView(c.env, id, p));
  });
}
