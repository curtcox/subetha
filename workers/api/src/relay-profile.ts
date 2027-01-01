// How a profile takes part in the relay outside its topics (CORE_BOUNDARY_PLAN.md §3.2): the names
// it gives out, who a caller is there, keys of its own that sign requests, and its HTTP routes.
// What it does inside a topic is in durable/topic/profile.ts.
import type { AccountProfile } from "./account-profile.ts";
import { callerOf } from "./auth.ts";
import type { DbaAction } from "./dba.ts";
import type { App } from "./http.ts";
import type { McpProfile } from "./mcp-profile.ts";
import { relayProfiles } from "./profiles.ts";
import type { Caller, Env, Principal } from "./types.ts";

export interface RelayProfile {
  /** When it gives out this topic name: why publishing can't create the topic, and why its owner can't change it here. */
  claim?(env: Env, topic: string): Promise<NameClaim | null>;
  /** The caller, with `actsAs` filled in if it may be somebody else on this topic. Asked only for devices and AI clients. */
  identify?(env: Env, p: Device, topic: string): Promise<Principal>;
  /** The caller a request signed with this key is from, or null when the key isn't the profile's. */
  signIn?(req: Request, env: Env, deviceId: string): Promise<Principal | null>;
  /** A grant that lets a device ask about a handle, because it can set something up under one. */
  handleGrant?: DbaAction;
  routes?(app: App): void;
  /** Apps that people sign in to through the console (app-sessions.ts). */
  apps?(env: Env): AppEntry[];
  /** What it brings to /mcp. */
  mcp?: McpProfile;
  accounts?: AccountProfile;
}

/** An app on this relay, its address (where sign-in codes go), and all that a session of it may do. */
export interface AppEntry { id: string; name: string; url: string; scopes: string[] }

export type Device = Extract<Principal, { kind: "device" }>;
interface NameClaim { missing: string; elsewhere: string }

/** What a profile says of a topic name that is its to give out, or null. */
export async function claimOn(env: Env, topic: string): Promise<NameClaim | null> {
  for (const p of relayProfiles()) {
    const claim = await p.claim?.(env, topic);
    if (claim) return claim;
  }
  return null;
}

/** The caller as these topics see it. Anything that acts on a topic for a caller uses this, not `callerOf`. */
export async function callerFor(env: Env, p: Principal, ...topics: string[]): Promise<Caller> {
  for (const topic of topics) {
    for (const profile of relayProfiles()) {
      if (p.kind === "device" && !p.actsAs && profile.identify) p = await profile.identify(env, p, topic);
    }
  }
  return callerOf(p);
}

/** The caller a request signed with a key that isn't an account's device is from, or null. */
export async function signInByProfile(req: Request, env: Env, deviceId: string): Promise<Principal | null> {
  for (const p of relayProfiles()) {
    const principal = await p.signIn?.(req, env, deviceId);
    if (principal) return principal;
  }
  return null;
}
