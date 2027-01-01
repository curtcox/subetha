// Who a caller is in SubEtha Chat: its account, an AI client or bot that is a member of its own, or
// the existing member an AI client is linked to in one workspace (links.ts).
import { callerKey, isConnector } from "../auth.ts";
import { chatMemberQueries } from "../chat-directory-queries.ts";
import { principal, type C } from "../http.ts";
import type { Device } from "../relay-profile.ts";
import type { Env, Principal } from "../types.ts";
import { activeChatLinks } from "./link-store.ts";

/** The caller with `actsAs`: the workspaces where this device is a bot, or this AI client is linked to a member. */
export async function identify(env: Env, p: Device): Promise<Device> {
  if (isConnector(p)) return { ...p, actsAs: await activeChatLinks(env, p.accountId, p.dba.dbaAccount, p.dba.credentialId, p.dba.clientId) };
  const bot = `${p.accountId}:dev:${p.deviceId}`;
  const { results } = await chatMemberQueries.workspacesForAccount(env.DB).bind(bot).all<{ workspace: string }>();
  return { ...p, actsAs: Object.fromEntries(results.map((r) => [r.workspace, bot])) };
}

/** The request's principal as chat's routes see it. */
export async function chatPrincipal(c: C): Promise<Principal> {
  let p = await principal(c);
  if (p.kind === "device" && !p.actsAs) c.set("principal", p = await identify(c.env, p));
  return p;
}

/**
 * The chat member a principal acts as. Normally its account; an AI client connected through
 * devicebasedauth.org is a member of its own (auth.ts callerKey), so a workspace can tell it from
 * the person who connected it. With `workspace`: the member it acts as there, if it is a bot or
 * linked. Charges go to the account either way (keys.ts meterApiRequest).
 */
export function chatMember(p: Principal, accountId: string, workspace?: string): string {
  return (workspace && p.kind === "device" && p.actsAs?.[workspace]) || callerKey(p, accountId);
}

/** The existing member this connector is linked to in `workspace` (links.ts), if any. */
export function linkedMember(p: Principal, workspace: string): string | null {
  return isConnector(p) ? p.actsAs?.[workspace] ?? null : null;
}
