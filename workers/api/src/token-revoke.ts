// Ending API tokens and sign-in sessions, for every reason one ends (PRINCIPLES.md §10.2): the row,
// the cached copy, any stream it has open, its own push endpoints, and the sessions of apps made from it.
import { invalidateToken } from "./auth.ts";
import { appSessionCodeQueries } from "./app-session-codes.ts";
import { topicStub } from "./durable/topic.ts";
import { deleteDeviceEndpoints, tokenOwner } from "./notify.ts";
import { tokenQueries } from "./token-queries.ts";
import { topicQueries } from "./topic-queries.ts";
import type { Env } from "./types.ts";

/** For tokens whose rows are marked revoked already: drops the cached copies and closes their streams. */
export async function tokensRevoked(env: Env, accountId: string, tokenIds: string[], reason = "token revoked", code = 4403): Promise<void> {
  if (!tokenIds.length) return;
  for (const id of tokenIds) await invalidateToken(env, id);
  const topics = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const t of topics.results) {
    const stub = topicStub(env, t.name);
    for (const id of tokenIds) await stub.closeToken(id, code, reason);
  }
  for (const id of tokenIds) await deleteDeviceEndpoints(env, accountId, tokenOwner(id), reason);
}

/** False when the account has no such token, or it was revoked before. */
export async function revokeToken(env: Env, accountId: string, tokenId: string, reason?: string): Promise<boolean> {
  const r = await tokenQueries.revokeOwnedById(env.DB).bind(Date.now(), tokenId, accountId).run();
  if (!r.meta.changes) return false;
  await tokensRevoked(env, accountId, [tokenId], reason);
  await endAppSessions(env, { token: tokenId }, reason);
  return true;
}

/** The sign-in an app's session came from: a token, all of a Google or GitHub sign-in, or one browser session of it. */
export interface AppSignin { token?: string; signin?: string; session?: string }

/** Ends the sessions of apps that came from a sign-in, and the codes for one not used yet. */
export async function endAppSessions(env: Env, from: AppSignin, reason?: string): Promise<number> {
  const keys = [from.token ?? null, from.signin ?? null, from.session ?? null];
  await appSessionCodeQueries.deleteFrom(env.DB).bind(...keys).run();
  const { results } = await tokenQueries.revokeAppSessionsReturning(env.DB).bind(Date.now(), ...keys).all<{ id: string; account_id: string }>();
  for (const t of results) await tokensRevoked(env, t.account_id, [t.id], reason);
  return results.length;
}
