// Moving money between two accounts of one person (ACCOUNT_MOVE_PLAN.md §5). SubEtha holds none: the
// linked devicebasedauth.org account does, in tally. So either that link moves to the account that has
// none, as the last step of a move, or the person transfers the money in tally themselves.
import { dbaLinkQueries } from "./dba-links.ts";
import { endDbaAuthority } from "./dba-unlink.ts";
import { accountStub } from "./durable/account.ts";
import { moveConsent, stageSiteEvent } from "./site-event-producer.ts";
import type { Env } from "./types.ts";

/** The devicebasedauth.org account linked to an account, which pays for it. */
export const linkOf = async (env: Env, account: string): Promise<string | null> =>
  (await dbaLinkQueries.dbaAccountByAccountId(env.DB).bind(account).first<{ dba_account: string }>())?.dba_account ?? null;

/**
 * Moves the link, which can be repeated. What the old account used is settled first: afterwards both
 * accounts would spend from the same allowance. What it still has reserved goes back there when it ends.
 */
export async function moveMoney(env: Env, move: { id: string; from: string; to: string }, dbaAccount: string): Promise<void> {
  const { from, to } = move, giver = accountStub(env, from);
  if ((await linkOf(env, from)) === dbaAccount) {
    await stageSiteEvent(env, from, { type: "account.link_removed", id: `${dbaAccount}${move.id}`, dbaAccount, data: {} });
    if (!(await giver.payerChanged(true))) throw new Error("what the account used isn't settled with tally yet");
    await dbaLinkQueries.changeAccount(env.DB).bind(dbaAccount, from, to, Date.now()).run();
  }
  if ((await linkOf(env, to)) !== dbaAccount) return; // linked elsewhere since the move was accepted
  await moveConsent(env.DB).bind(dbaAccount, from, to).run();
  await endDbaAuthority(env, from, dbaAccount, "system", to);
  if (!(await giver.payerChanged())) throw new Error("what the account used while its link moved isn't settled with tally yet");
  await accountStub(env, to).payerChanged();
}
