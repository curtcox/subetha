// "@me/…" in a topic a caller names: it stands for the handle of the caller's own account, as it
// does in devicebasedauth.org grants (spec §1.4). Routes resolve it as they read the request, before
// any scope, grant or ownership check, so everything after sees, stores and answers the real name.
// "me" is a reserved handle, so no account's topics can be meant by it.
import { ME_PREFIX, resolveMeResource, type Envelope } from "@subetha/sdk/protocol";
import { getAccount } from "./accounts.ts";
import { ApiError } from "./errors.ts";
import type { Env, Principal } from "./types.ts";

const namesMe = (value: unknown): value is string => typeof value === "string" && value.startsWith(ME_PREFIX);

/** `topic` with "@me/" resolved. Anything else, valid or not, comes back as it is for the route to check. */
export async function resolveMe<T>(env: Env, p: Principal, topic: T): Promise<T> {
  if (!namesMe(topic)) return topic;
  if (p.kind === "anonymous") throw new ApiError("unauthorized", "@me/ stands for your own handle: send a credential, or name the topic @handle/…");
  const handle = p.accountId ? ((await getAccount(env, p.accountId))?.handle ?? null) : null;
  const resolved = resolveMeResource(topic, handle);
  if (resolved === null) throw new ApiError("invalid_topic", "@me/ stands for your account's handle, and it has none yet");
  return resolved as T;
}

/** `resolveMe` for each item of a list; anything but a list comes back as it is. */
export async function resolveMeList<T>(env: Env, p: Principal, topics: T): Promise<T> {
  if (!Array.isArray(topics) || !topics.some(namesMe)) return topics;
  return (await Promise.all(topics.map((t) => resolveMe(env, p, t as unknown)))) as T;
}

/** Token scopes ("publish:@me/ops") with "@me/" resolved, so the stored scope names the real topic. */
export async function resolveMeScopes(env: Env, p: Principal, scopes: string[]): Promise<string[]> {
  return Promise.all(scopes.map(async (scope) => {
    const i = scope.indexOf(":") + 1;
    return i ? scope.slice(0, i) + (await resolveMe(env, p, scope.slice(i))) : scope;
  }));
}

/** Resolves a message's topic in place. A signature or encryption covers the topic, so those must name it in full. */
export async function resolveEnvelopeTopic(env: Env, p: Principal, envelope: Envelope): Promise<void> {
  if (!namesMe(envelope.topic)) return;
  if (envelope.sig || envelope.enc) throw new ApiError("invalid_topic", "a signed or encrypted message must name its topic in full (@handle/…, not @me/…)");
  envelope.topic = await resolveMe(env, p, envelope.topic);
}
