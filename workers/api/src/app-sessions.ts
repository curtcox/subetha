// Signing in to an app that runs on this relay (CHAT_ORIGIN_PLAN.md §3). The app sends the person to the
// console, which signs them in and asks for a one-time code; the app turns the code into a session of its
// own, which is limited to the scopes the relay's configuration gives the app:
//
//   1. app      makes a random `state` and `verifier`, and opens
//               /console/#app=<id>&state=<state>&challenge=<base64url(SHA-256(verifier))>
//   2. console  signs in if need be, then POST /v1/app-sessions/code { app, challenge }
//   3. console  goes to the app's configured address with #session=1&code=…&state=…
//   4. app      checks `state`, then POST /v1/app-sessions { code, verifier }
//
// A link names an app only by its id, so a code goes nowhere but to an address in the configuration. The
// session is a token, listed under Tokens with the app's name, for at most 30 days. It can't make tokens
// or devices or change the account, and it ends with the sign-in it came from (token-revoke.ts).
import { browserName } from "@subetha/sdk/protocol";
import { audit, getAccount, heldHandles } from "./accounts.ts";
import { appSessionCodeQueries, type AppSessionCode } from "./app-session-codes.ts";
import { newTokenSecret, requireAccount, requireAdmin, type TokenRow } from "./auth.ts";
import { randomBase32 } from "./crypto.ts";
import { sha256Base64url } from "./dba-online.ts";
import { ApiError } from "./errors.ts";
import type { App, PrincipalFn } from "./http.ts";
import { relayProfiles } from "./profiles.ts";
import type { AppEntry } from "./relay-profile.ts";
import { tokenQueries } from "./token-queries.ts";
import type { Env } from "./types.ts";

const CODE_TTL_MS = 60_000;
const SESSION_TTL_MS = 30 * 86_400_000;
const PRIVATE = { "cache-control": "no-store" };

const appsOf = (env: Env): AppEntry[] => relayProfiles().flatMap((p) => p.apps?.(env) ?? []);
/** The apps people can sign in to, as /v1/config tells anyone. */
export const publicApps = (env: Env) => appsOf(env).map(({ id, name, url }) => ({ id, name, url }));

/** What a session shows of its account: who it is, and nothing of its money or settings. */
async function accountSeen(env: Env, id: string) {
  const a = await getAccount(env, id);
  if (!a) throw new ApiError("not_found");
  return { id, handle: a.handle, former_handle: a.former_handle ?? null, other_handles: heldHandles(a).filter((h) => h !== a.handle) };
}

export function registerAppSessionRoutes(app: App, principal: PrincipalFn) {
  app.post("/v1/app-sessions/code", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const body = (await c.req.json().catch(() => ({}))) as { app?: unknown; challenge?: unknown };
    const entry = appsOf(c.env).find((a) => a.id === body.app);
    if (!entry) throw new ApiError("bad_request", "no app of this relay has that id");
    if (typeof body.challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.challenge)) throw new ApiError("bad_request", "challenge must be the base64url SHA-256 of the app's verifier");
    let from: Pick<AppSessionCode, "parent_token" | "signin_id" | "signin_session">;
    if (p.kind === "user") {
      // Nothing tells the relay that someone has left an organization, so a session would outlast it.
      if (p.orgId) throw new ApiError("forbidden", "an organization's account can't sign in to apps yet; switch to your personal account");
      if (!p.session) throw new ApiError("unauthorized", "this sign-in names no session; sign in again");
      from = { parent_token: null, signin_id: p.clerkId, signin_session: p.session };
    } else {
      // An AI client signed in with OAuth also comes as a token, but has no row: it isn't a person at the console.
      const row = p.kind === "token" ? await tokenQueries.byId(c.env.DB).bind(p.tokenId).first<TokenRow>() : null;
      if (!row) throw new ApiError("forbidden", "sign in to the console first");
      from = { parent_token: row.id, signin_id: null, signin_session: null };
    }
    const code = randomBase32(32), { id } = await newTokenSecret(), expiresAt = Date.now() + CODE_TTL_MS;
    await c.env.DB.batch([
      appSessionCodeQueries.deleteExpired(c.env.DB).bind(Date.now()),
      appSessionCodeQueries.insert(c.env.DB).bind(await sha256Base64url(code), id, entry.id, accountId, body.challenge, from.parent_token, from.signin_id, from.signin_session, expiresAt),
    ]);
    return c.json({ code, session: id, url: entry.url, expires_at: expiresAt }, 200, PRIVATE);
  });

  app.post("/v1/app-sessions", async (c) => {
    const { env } = c;
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown; verifier?: unknown };
    if (typeof body.code !== "string" || body.code.length > 100 || typeof body.verifier !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(body.verifier)) throw new ApiError("bad_request", "code and verifier are required");
    const refused = () => new ApiError("bad_request", "unknown, used or expired sign-in; start again");
    const saved = await appSessionCodeQueries.take(env.DB).bind(await sha256Base64url(body.code)).first<AppSessionCode>();
    const entry = saved && appsOf(env).find((a) => a.id === saved.app), now = Date.now();
    if (!saved || !entry || saved.expires_at < now || saved.challenge !== await sha256Base64url(body.verifier)) throw refused();
    const t = await newTokenSecret(saved.token_id), browser = browserName(c.req.header("user-agent"));
    // No row when the sign-in it came from has ended since.
    const made = await tokenQueries.insertAppSession(env.DB)
      .bind(t.id, saved.account_id, t.hash, `${entry.name}${browser ? `: ${browser}` : ""}`, JSON.stringify(entry.scopes), now + SESSION_TTL_MS, now, entry.id, saved.parent_token, saved.signin_id, saved.signin_session)
      .first<{ expires_at: number }>();
    if (!made) throw refused();
    await audit(env, saved.account_id, `token:${t.id}`, "account.signin", { via: "app", app: entry.id, token: t.id });
    return c.json({ token: t.token, id: t.id, app: entry.id, scopes: entry.scopes, expires_at: made.expires_at, account: await accountSeen(env, saved.account_id) }, 201, PRIVATE);
  });

  app.get("/v1/app-sessions", async (c) => {
    const p = await principal(c);
    const accountId = requireAccount(p);
    const row = p.kind === "token" ? await tokenQueries.byId(c.env.DB).bind(p.tokenId).first<TokenRow>() : null;
    if (!row?.app) throw new ApiError("forbidden", "this credential isn't an app's session");
    return c.json({ id: row.id, app: row.app, scopes: JSON.parse(row.scopes) as string[], expires_at: row.expires_at, account: await accountSeen(c.env, accountId) }, 200, PRIVATE);
  });
}
