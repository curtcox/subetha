// The Google and GitHub sign-ins that open an account (Clerk by default, signin-provider.ts). One
// opens one account; an account has as many as its owner adds. Its devicebasedauth.org account is
// in dba_links.
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { tokenQueries } from "./token-queries.ts";
import { endAppSessions } from "./token-revoke.ts";
import { topicQueries } from "./topic-queries.ts";
import type { Env, Principal } from "./types.ts";

export const MAX_SIGNINS = 10;

export interface SigninRow { signin_id: string; name: string | null; added_at: number }

export const signinQueries = {
  insert: (db: D1Database) => db.prepare("INSERT INTO account_signins (signin_id, account_id, name, added_at) VALUES (?, ?, ?, ?)"),
  /** As insert, unless the account has that many already. */
  insertBelow: (db: D1Database) => db.prepare(
    "INSERT INTO account_signins (signin_id, account_id, name, added_at) SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM account_signins WHERE account_id = ?2) < ?5"
  ),
  forAccount: (db: D1Database) => db.prepare("SELECT signin_id, name, added_at FROM account_signins WHERE account_id = ? ORDER BY added_at, signin_id"),
  account: (db: D1Database) => db.prepare(
    "SELECT a.id, a.handle, a.oauth_daily_cap_micros FROM account_signins s JOIN accounts a ON a.id = s.account_id WHERE s.signin_id = ?"
  ),
  /** For the provider's webhook; `oldest` is 1 for the account's first sign-in, whose email address is the account's. */
  billing: (db: D1Database) => db.prepare(
    `SELECT a.id, a.email, a.daily_cap_micros, a.monthly_cap_micros,
    NOT EXISTS (SELECT 1 FROM account_signins o WHERE o.account_id = s.account_id AND (o.added_at, o.signin_id) < (s.added_at, s.signin_id)) AS oldest
    FROM account_signins s JOIN accounts a ON a.id = s.account_id WHERE s.signin_id = ?`
  ),
  /** All of them, to an account this one joins. They come after its own: the oldest one's email address is the account's. */
  changeAccount: (db: D1Database) => db.prepare("UPDATE account_signins SET account_id = ?2, added_at = MAX(added_at, ?3) WHERE account_id = ?1"),
  /** Removes one unless it is the last way in: ?3 is 1 when the caller holds another (holdsOwnToken). */
  removeUnlessLast: (db: D1Database) => db.prepare(
    `DELETE FROM account_signins WHERE signin_id = ?1 AND account_id = ?2 AND (?3 = 1
    OR EXISTS (SELECT 1 FROM account_signins o WHERE o.account_id = ?2 AND o.signin_id != ?1)
    OR EXISTS (SELECT 1 FROM dba_links WHERE account_id = ?2))`
  ),
};

/**
 * Whether the caller uses an API token of their own that doesn't expire. The console opens with one,
 * so it is a way in; a token they aren't using might be lost, so that one doesn't count.
 */
export async function holdsOwnToken(env: Env, p: Principal): Promise<boolean> {
  return p.kind === "token" && !p.expiresAt && !(await tokenQueries.isSession(env.DB).bind(p.tokenId).first());
}

export const lastWayIn = () => new ApiError("conflict", "that is the last way to sign in to this account. Add another first, under Devices");

/** Ends what a removed sign-in has open (PRINCIPLES.md §10.2). */
export async function closeSigninStreams(env: Env, accountId: string, signinId: string): Promise<void> {
  const topics = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const t of topics.results) await topicStub(env, t.name).closeSignin(signinId);
  await endAppSessions(env, { signin: signinId }, "sign-in removed");
}
