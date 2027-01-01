// Proving again that an account is yours, for something its credentials alone must not do: moving to
// another account (ACCOUNT_MOVE_PLAN.md §2). A person signs in now, at devicebasedauth.org or with
// Google or GitHub, and gets a confirmation that works once, for that account and purpose.
import type { Hono } from "hono";
import { signinQueries } from "./account-signins.ts";
import { requireAdmin } from "./auth.ts";
import { randomBase32 } from "./crypto.ts";
import { beginDbaOidc, finishDbaOidc, readDbaOidcCallback } from "./dba.ts";
import { dbaLinkQueries } from "./dba-links.ts";
import { sha256Base64url } from "./dba-online.ts";
import { ApiError } from "./errors.ts";
import type { PrincipalFn, Vars } from "./http.ts";
import { getSignInProvider } from "./signin-provider.ts";
import type { Env } from "./types.ts";
import type { OidcState } from "./vendor/devicebasedauth/site.js";

const CONFIRM_MINUTES = 10;
const TTL_MS = CONFIRM_MINUTES * 60_000;
const MAX_PENDING = 10;

const signInAgain = () => new ApiError("forbidden", "confirm it's you: sign in to this account again first", { code: "confirmation_required" });

/** Uses up a confirmation, or refuses. */
export async function requireConfirmation(env: Env, accountId: string, purpose: string, confirmation: unknown): Promise<void> {
  if (typeof confirmation !== "string" || confirmation.length > 100) throw signInAgain();
  const row = await env.DB.prepare("DELETE FROM account_confirmations WHERE id = ? AND account_id = ? AND purpose = ? AND saved IS NULL RETURNING expires_at")
    .bind(await sha256Base64url(confirmation), accountId, purpose).first<{ expires_at: number }>();
  if (!row || row.expires_at < Date.now()) throw signInAgain();
}

async function confirmed(env: Env, accountId: string, purpose: string) {
  const confirmation = randomBase32(32);
  await env.DB.prepare("INSERT INTO account_confirmations (id, account_id, purpose, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Base64url(confirmation), accountId, purpose, Date.now() + TTL_MS).run();
  return { confirmation, expires_in: TTL_MS / 1000 };
}

/** A Google or GitHub session of this account, whose person signed in within the last 10 minutes. */
async function requireFreshSession(env: Env, accountId: string, token: string): Promise<void> {
  const provider = getSignInProvider(env);
  const session = await provider.verifySession(token, env);
  if (!session || session.oauth) throw new ApiError("unauthorized", "a valid Google or GitHub browser session is required");
  if (session.orgId && !provider.isOrgAdminRole(session.orgRole)) throw new ApiError("forbidden", "organization admin role required");
  const opens = await signinQueries.account(env.DB).bind(session.orgId ?? session.subject).first<{ id: string }>();
  if (opens?.id !== accountId) throw new ApiError("forbidden", "that sign-in doesn't open this account");
  if (session.signedInMinutesAgo === undefined || session.signedInMinutesAgo >= CONFIRM_MINUTES) throw signInAgain();
}

export function registerAccountConfirmRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const noStore = { "cache-control": "no-store" };

  /** With a Google or GitHub session, confirms at once; otherwise starts a devicebasedauth.org sign-in. */
  app.post("/v1/account/confirm", async (c) => {
    const id = requireAdmin(await principal(c));
    const body = (await c.req.json().catch(() => ({}))) as { purpose?: unknown; clerk_session_token?: unknown };
    if (typeof body.purpose !== "string" || !body.purpose || body.purpose.length > 100) throw new ApiError("bad_request", "purpose is required: the plan_hash of the move");
    const now = Date.now();
    if (body.clerk_session_token !== undefined) {
      if (typeof body.clerk_session_token !== "string" || body.clerk_session_token.length > 16_384) throw new ApiError("bad_request", "clerk_session_token must be a session token");
      await requireFreshSession(c.env, id, body.clerk_session_token);
      return c.json(await confirmed(c.env, id, body.purpose), 200, noStore);
    }
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(id).first<{ dba_account: string }>();
    if (!link) throw new ApiError("conflict", "this account has no devicebasedauth.org sign-in; confirm with its Google or GitHub sign-in, or add a sign-in under Devices");
    await c.env.DB.prepare("DELETE FROM account_confirmations WHERE expires_at < ?").bind(now).run();
    const pending = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM account_confirmations WHERE account_id = ?").bind(id).first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING) throw new ApiError("rate_limited", "too many confirmations in progress; finish one or wait 10 minutes");
    const begun = await beginDbaOidc(c.env, { account: link.dba_account, prompt: "login" });
    await c.env.DB.prepare("INSERT INTO account_confirmations (id, account_id, purpose, saved, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(begun.state.state, id, body.purpose, JSON.stringify(begun.state), now + TTL_MS).run();
    return c.json({ url: begun.url, expires_in: TTL_MS / 1000 }, 200, noStore);
  });

  app.post("/v1/account/confirm/finish", async (c) => {
    const id = requireAdmin(await principal(c));
    const callback = await readDbaOidcCallback(c.req);
    // Single use: the row is gone whatever happens next.
    const row = await c.env.DB.prepare("DELETE FROM account_confirmations WHERE id = ? AND account_id = ? AND saved IS NOT NULL RETURNING purpose, saved, expires_at")
      .bind(callback.state, id).first<{ purpose: string; saved: string; expires_at: number }>();
    if (!row || row.expires_at < Date.now()) throw new ApiError("bad_request", "unknown or expired confirmation; start again");
    // finish() refuses another account, and an ID token that doesn't say the person confirmed it.
    const { dbaAccount } = await finishDbaOidc(c.env, callback, JSON.parse(row.saved) as OidcState);
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(id).first<{ dba_account: string }>();
    if (link?.dba_account !== dbaAccount) throw new ApiError("forbidden", "that devicebasedauth.org account doesn't open this account");
    return c.json({ purpose: row.purpose, ...(await confirmed(c.env, id, row.purpose)) }, 200, noStore);
  });
}

/** Queries on account_confirmations used outside this module. */
export const confirmationQueries = {
  exists: (db: D1Database) => db.prepare("SELECT 1 AS x FROM account_confirmations WHERE id = ? AND saved IS NOT NULL"),
  deleteBefore: (db: D1Database) => db.prepare("DELETE FROM account_confirmations WHERE expires_at < ?"),
};
