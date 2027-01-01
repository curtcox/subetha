// Sign in with devicebasedauth.org (PLAN D5): the console signs people in through DBA's OpenID
// Connect, with no Clerk. The DBA account names the subetha account through dba_links (the same
// link that makes its devices this account's devices). A DBA account seen for the first time gets
// nothing until the person says it is new: it may be a second DBA account of someone who has an
// account here. The finish call answers with a ticket, and /create turns it into a new account,
// linked to it, with no handle yet (PATCH /v1/account sets one).
//
// The console's session is an ordinary API token with the admin scope that expires in 30 days,
// listed under Tokens like any other, so it can be seen and revoked.
import type { Hono } from "hono";
import { audit, createAccount } from "./accounts.ts";
import { browserName } from "@subetha/sdk/protocol";
import { actorOf, newTokenSecret, requireAccount, type TokenRow } from "./auth.ts";
import { randomBase32 } from "./crypto.ts";
import { tokenQueries } from "./token-queries.ts";
import { endAppSessions, revokeToken, tokensRevoked } from "./token-revoke.ts";
import { dbaLinkQueries } from "./dba-links.ts";
import { beginDbaOidc, dropLinkCache, finishDbaOidc, linkedAccount, readDbaOidcCallback } from "./dba.ts";
import { sha256Base64url } from "./dba-online.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import type { C, PrincipalFn, Vars } from "./http.ts";
import type { Env } from "./types.ts";

const SIGNIN_TTL_MS = 10 * 60_000;
const CHOICE_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 30 * 86_400_000;
// Pending sign-ins are anonymous, so cap them: the per-IP rate limit already applies.
const MAX_PENDING = 10_000;

export function registerDbaSigninRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.post("/v1/dba/signin/start", async (c) => {
    const now = Date.now();
    await c.env.DB.prepare("DELETE FROM dba_signin_states WHERE expires_at < ?").bind(now).run();
    const pending = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM dba_signin_states").first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING) throw new ApiError("rate_limited", "too many sign-ins in progress; try again in a few minutes");
    const begun = await beginDbaOidc(c.env);
    await c.env.DB.prepare("INSERT INTO dba_signin_states (state, nonce, verifier, expires_at) VALUES (?, ?, ?, ?)")
      .bind(begun.state.state, begun.state.nonce, begun.state.verifier, now + SIGNIN_TTL_MS).run();
    return c.json({ url: begun.url, expires_in: SIGNIN_TTL_MS / 1000 }, 200, { "cache-control": "no-store" });
  });

  app.post("/v1/dba/signin/finish", async (c) => {
    const callback = await readDbaOidcCallback(c.req);
    // Single use: the state row is gone whatever happens next.
    const saved = await c.env.DB.prepare("DELETE FROM dba_signin_states WHERE state = ? RETURNING nonce, verifier, expires_at").bind(callback.state).first<{ nonce: string; verifier: string; expires_at: number }>();
    if (!saved || saved.expires_at < Date.now()) throw new ApiError("bad_request", "unknown or expired sign-in; start again");
    const signedIn = await finishDbaOidc(c.env, callback, saved), { dbaAccount } = signedIn;
    const accountId = await linkedAccount(c.env, dbaAccount);
    if (accountId) return c.json(await openSession(c, accountId, signedIn, false), 200, { "cache-control": "no-store" });
    const ticket = randomBase32(32);
    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM dba_signin_choices WHERE expires_at < ?").bind(now),
      c.env.DB.prepare("INSERT INTO dba_signin_choices (ticket_hash, dba_account, dba_sid, expires_at) VALUES (?, ?, ?, ?)").bind(await sha256Base64url(ticket), dbaAccount, signedIn.sid, now + CHOICE_TTL_MS),
    ]);
    return c.json({ choice_required: true, dba_account: dbaAccount, ticket, expires_at: now + CHOICE_TTL_MS }, 200, { "cache-control": "no-store" });
  });

  app.post("/v1/dba/signin/create", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { ticket?: unknown };
    if (typeof body.ticket !== "string" || body.ticket.length > 100) throw new ApiError("bad_request", "ticket is required");
    // Single use, like the sign-in it finishes: a repeated press can't make a second account.
    const choice = await c.env.DB.prepare("DELETE FROM dba_signin_choices WHERE ticket_hash = ? RETURNING dba_account, dba_sid, expires_at").bind(await sha256Base64url(body.ticket)).first<{ dba_account: string; dba_sid: string | null; expires_at: number }>();
    if (!choice || choice.expires_at < Date.now()) throw new ApiError("bad_request", "unknown or expired sign-in; start again");
    const { accountId, created } = await accountFor(c.env, choice.dba_account);
    return c.json(await openSession(c, accountId, { dbaAccount: choice.dba_account, sid: choice.dba_sid }, created), 200, { "cache-control": "no-store" });
  });

  // Signing out. Only a session ends: an API token somebody pasted into the console is theirs to keep. An
  // app's session and the console session it came from end together. What came from a Google or GitHub
  // sign-in ends with that browser's session, which the console then ends at the provider.
  app.post("/v1/dba/signin/end", async (c) => {
    const p = await principal(c);
    const accountId = requireAccount(p);
    const isSession = (id: string) => tokenQueries.isSession(c.env.DB).bind(id).first();
    let ended = false;
    if (p.kind === "user") ended = !!p.session && (await endAppSessions(c.env, { session: p.session }, "signed out")) > 0;
    else if (p.kind === "token" && await isSession(p.tokenId)) {
      const parent = (await tokenQueries.byId(c.env.DB).bind(p.tokenId).first<TokenRow>())?.parent_token;
      for (const id of [parent, p.tokenId]) if (id && await isSession(id) && await revokeToken(c.env, accountId, id, "signed out")) ended = true;
    }
    if (ended) await audit(c.env, accountId, actorOf(p), "account.signout", p.kind === "token" ? { token: p.tokenId } : {});
    return c.json({ ended });
  });
}

/** The account a DBA account is linked to, or a new one: another tab may have linked or created it since. */
async function accountFor(env: Env, dbaAccount: string): Promise<{ accountId: string; created: boolean }> {
  const linked = await linkedAccount(env, dbaAccount);
  if (linked) return { accountId: linked, created: false };
  const actor = `dba:${dbaAccount}`;
  const acct = await createAccount(env, { handle: null, clerkId: null });
  await accountStub(env, acct.id).setAccountId(acct.id);
  // INSERT OR IGNORE: if two first sign-ins race, the second account stays unlinked and unused.
  await dbaLinkQueries.insertIgnore(env.DB).bind(dbaAccount, acct.id, Date.now()).run();
  await dropLinkCache(env, dbaAccount);
  await accountStub(env, acct.id).payerChanged();
  const accountId = await linkedAccount(env, dbaAccount);
  if (!accountId) throw new ApiError("conflict", "sign-in raced another; try again");
  const created = accountId === acct.id;
  if (created) {
    await audit(env, acct.id, actor, "account.create", { via: "devicebasedauth.org" });
    await audit(env, acct.id, actor, "dba.link", { dba_account: dbaAccount, replaced: null });
  }
  return { accountId, created };
}

/** A 30-day console session for the account, named after its browser so a lost one can be picked out. */
async function openSession(c: C, accountId: string, { dbaAccount, sid }: { dbaAccount: string; sid: string | null }, created: boolean) {
  const { env } = c;
  const t = await newTokenSecret();
  const browser = browserName(c.req.header("user-agent"));
  const now = Date.now();
  await tokenQueries.insertSession(env.DB)
    .bind(t.id, accountId, t.hash, `Console sign-in${browser ? `: ${browser}` : ""}`, JSON.stringify(["admin"]), now + SESSION_TTL_MS, now, dbaAccount, sid).run();
  await audit(env, accountId, `dba:${dbaAccount}`, "account.signin", { via: "devicebasedauth.org", token: t.id });
  return { token: t.token, expires_at: now + SESSION_TTL_MS, account_id: accountId, dba_account: dbaAccount, created };
}

/**
 * Ends the console sessions of devices devicebasedauth.org revoked (its spec/events.md §5b), and
 * sign-ins of theirs still waiting for a choice. A sid names one device here, so it is enough alone.
 */
export async function endRevokedSignins(env: Env, sessions: readonly { sid: string }[]): Promise<void> {
  const sids = JSON.stringify(sessions.map((s) => s.sid));
  await env.DB.prepare("DELETE FROM dba_signin_choices WHERE dba_sid IN (SELECT value FROM json_each(?))").bind(sids).run();
  const ended = await tokenQueries.revokeBySidsReturning(env.DB).bind(Date.now(), sids).all<{ id: string; account_id: string }>();
  for (const t of ended.results) {
    await tokensRevoked(env, t.account_id, [t.id], "device revoked at devicebasedauth.org");
    await audit(env, t.account_id, "devicebasedauth.org", "account.signout", { token: t.id, reason: "device revoked" });
  }
}

/** Queries on dba_signin_states used outside this module. */
export const signinStateQueries = {
  exists: (db: D1Database) => db.prepare("SELECT 1 AS x FROM dba_signin_states WHERE state = ?"),
};
