// Ending what an account has: its access (its last sign-in is gone, or it became part of another
// account) and what it pays rent for (unpaid too long, or closed).
import { accountQueries, invalidateAccount, syncAccountPaused, type AccountRow } from "./accounts.ts";
import { accountProfiles } from "./account-profile.ts";
import { dropAccountCredentials } from "./as-me.ts";
import { deleteAccountAttachments } from "./attachments.ts";
import { deviceQueries } from "./device-queries.ts";
import { accountStub } from "./durable/account.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { dropAccountVoiceCredentials } from "./guarded-voice-creds.ts";
import { ingestSourceQueries } from "./ingest.ts";
import { ledgerRef } from "./ledger-refs.ts";
import { slackQueries } from "./slack-routes.ts";
import { tokenQueries } from "./token-queries.ts";
import { tokensRevoked } from "./token-revoke.ts";
import type { Env } from "./types.ts";

/** What holds the rent of an account's devices and endpoints until it is due. */
export const RENT_HOLD_REF = ledgerRef("rent_hold", "acct");

/** Ends every token, session and signing key, and pauses the account. Returns how many tokens ended. */
export async function endAccess(env: Env, acct: Pick<AccountRow, "id" | "daily_cap_micros" | "monthly_cap_micros">, now = Date.now()): Promise<number> {
  const { results: tokens } = await tokenQueries.activeIdsForAccount(env.DB).bind(acct.id).all<{ id: string }>();
  await env.DB.batch([
    accountQueries.pauseAndDisableRecharge(env.DB).bind(acct.id),
    tokenQueries.revokeForAccount(env.DB).bind(now, acct.id),
    deviceQueries.revokeForAccount(env.DB).bind(now, acct.id),
  ]);
  await tokensRevoked(env, acct.id, tokens.map((t) => t.id));
  await accountStub(env, acct.id).setControls({ paused: true, dailyCapMicros: acct.daily_cap_micros, monthlyCapMicros: acct.monthly_cap_micros });
  await syncAccountPaused(env, acct.id, true);
  await invalidateAccount(env, acct.id);
  return tokens.length;
}

/** Deletes the endpoints, attachments, sources and credentials an account pays rent for, and revokes its devices. */
export async function deleteAccountResources(env: Env, id: string, now = Date.now()): Promise<void> {
  await accountStub(env, id).releaseRentHold(RENT_HOLD_REF);
  await deleteAccountAttachments(env, id);
  await dropAccountCredentials(env, id);
  await dropAccountVoiceCredentials(env, id, "cancelled");
  for (const p of accountProfiles()) await p.close(env, id);
  await env.DB.batch([
    endpointQueries.deleteSubscriptionsForAccount(env.DB).bind(id),
    slackQueries.deleteBindingsForAccount(env.DB).bind(id),
    ingestSourceQueries.deleteForAccount(env.DB).bind(id),
    endpointQueries.deleteForAccount(env.DB).bind(id),
    deviceQueries.revokeForAccount(env.DB).bind(now, id),
    accountQueries.clearFreeze(env.DB).bind(id),
  ]);
  await invalidateAccount(env, id);
}
