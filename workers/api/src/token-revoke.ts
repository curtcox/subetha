// Ending API tokens and sign-in sessions, for every reason one ends (PRINCIPLES.md §10.2): the row,
// the cached copy, and any stream it has open.
import { invalidateToken } from "./auth.ts";
import { topicStub } from "./durable/topic.ts";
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
}

/** False when the account has no such token, or it was revoked before. */
export async function revokeToken(env: Env, accountId: string, tokenId: string, reason?: string): Promise<boolean> {
  const r = await tokenQueries.revokeOwnedById(env.DB).bind(Date.now(), tokenId, accountId).run();
  if (!r.meta.changes) return false;
  await tokensRevoked(env, accountId, [tokenId], reason);
  return true;
}
