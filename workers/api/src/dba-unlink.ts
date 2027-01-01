// What ends when an account's devicebasedauth.org account goes: unlinked, replaced by another
// (dba-link-terminal.ts) or moved to another SubEtha account (account-move-money.ts).
import { accountProfiles } from "./account-profile.ts";
import { endpointCredentialQueries } from "./as-me.ts";
import { dropLinkCache } from "./dba.ts";
import { deviceQueries } from "./device-queries.ts";
import { topicStub } from "./durable/topic.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { dropAccountVoiceCredentials } from "./guarded-voice-creds.ts";
import { deleteDeviceEndpoints } from "./notify.ts";
import { tokenQueries } from "./token-queries.ts";
import { tokensRevoked } from "./token-revoke.ts";
import { topicQueries } from "./topic-queries.ts";
import { transformQueries } from "./transform-queries.ts";
import type { Env } from "./types.ts";

/**
 * Immediately revokes active DBA-backed authority when a DBA account is unlinked, replaced or moved
 * (PRINCIPLES.md §10.2): close open DBA device streams (including enrolled DBA-attached keys)
 * and stop active transforms, as-me endpoint credentials and profiles' grants belonging to the old DBA account. The
 * signing keys its devices attached end, or go with it to `movedTo`. The
 * sessions it signed in end too, but for the one that asks: that person is still here.
 */
export async function endDbaAuthority(env: Env, accountId: string, oldDbaAccount: string, actor: string, movedTo?: string): Promise<void> {
  await dropLinkCache(env, oldDbaAccount);
  await deleteDeviceEndpoints(env, accountId, null, "devicebasedauth.org account unlinked");
  await dropAccountVoiceCredentials(env, accountId, "credential_revoked");
  for (const p of accountProfiles()) await p.unlinked(env, accountId, oldDbaAccount);
  const [topics, dbaDevices, transforms, asMeRows] = await Promise.all([
    topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>(),
    deviceQueries.activeDbaIdsForAccount(env.DB).bind(accountId).all<{ id: string }>(),
    transformQueries.activeTopicsForDbaAccount(env.DB).bind(accountId, oldDbaAccount).all<{ topic: string }>(),
    endpointCredentialQueries.activeIdsForDbaAccount(env.DB).bind(accountId, oldDbaAccount).all<{ endpoint_id: string }>(),
  ]);
  for (const t of topics.results) {
    const stub = topicStub(env, t.name);
    await stub.closeDbaDevices(4403, "devicebasedauth.org account unlinked");
    for (const d of dbaDevices.results) await stub.closeDevice(d.id, 4403, "devicebasedauth.org account unlinked");
  }
  const now = Date.now();
  // A signing key acts by itself, so without this it would go on for an account its device has left.
  await (movedTo ? deviceQueries.changeDbaAccount(env.DB).bind(accountId, movedTo) : deviceQueries.revokeAttachedKeys(env.DB).bind(now, accountId)).run();
  const sessions = await tokenQueries.revokeSessionsReturning(env.DB).bind(now, accountId, actor.replace(/^token:/, "")).all<{ id: string }>();
  await tokensRevoked(env, accountId, sessions.results.map((s) => s.id), "devicebasedauth.org account unlinked");
  for (const tr of transforms.results) {
    await transformQueries.revokeForUnlinkedDba(env.DB).bind(now, tr.topic, oldDbaAccount).run();
    await topicStub(env, tr.topic).setTransform(null);
  }
  for (const ep of asMeRows.results) {
    await endpointCredentialQueries.revokeForUnlinkedDba(env.DB).bind(now, ep.endpoint_id, oldDbaAccount).run();
    await endpointQueries.unverifyOwned(env.DB).bind(ep.endpoint_id, accountId).run();
  }
}
