// Chat policies on the relay (spec/chat.md §6, CHAT_PLAN.md §7). Four layers set each mechanism:
// the operator's (D1, cached a few seconds per isolate so a kill switch spreads within seconds),
// the workspace's and the channel's (each WorkspaceDO, pushed to the room's topic with its access
// snapshot), and the message's own `chat.deny`. Every check runs on the relay: TopicDO.publish for
// anything a message does (REST, MCP, webhooks, signed or gateway-relayed envelopes and scheduled
// posts all pass through it), the WorkspaceDO for directory actions and notification fan-out.
import registryJson from "../../../../spec/chat-mechanisms.json";
import { appliesTo, evaluate, MECHANISM_STATES, type Effective, type Layer, type LayerPolicy, type MechanismDef, type MechanismState, type Policies, type Registry } from "@subetha/sdk/chat";
import { rpcError } from "../errors.ts";
import type { Env } from "../types.ts";

export const REGISTRY = registryJson as unknown as Registry;
const DEFS = new Map(REGISTRY.mechanisms.map((m) => [m.id, m]));
export const mechanismDef = (id: string): MechanismDef | null => DEFS.get(id) ?? null;

export type ConsentScope = "workspace" | "channel";

/** What a workspace tells a room's topic about policy, with its access snapshot. */
export interface ChatPolicySnapshot {
  workspace: LayerPolicy;
  channel: LayerPolicy;
  /** Accounts whose consent is current, per scope and mechanism (only mechanisms allowed at that scope). */
  consent: Record<ConsentScope, Record<string, string[]>>;
  /** Mechanisms every current member of the scope has accepted (the `unanimous` rule). */
  unanimous: Record<ConsentScope, string[]>;
}

export const EMPTY_POLICY: ChatPolicySnapshot = { workspace: {}, channel: {}, consent: { workspace: {}, channel: {} }, unanimous: { workspace: [], channel: [] } };

// ---------- the operator layer ----------
let cached: { at: number; policy: LayerPolicy } | null = null;

/**
 * The operator's layer: D1 overrides of registry defaults, plus `link_unfurl: forbid` while the
 * relay isn't set up to fetch previews. Cached per isolate for CHAT_POLICY_TTL_S (default 10 s).
 * If D1 can't be read, the last value is kept (or registry defaults, with that switch).
 */
export async function operatorPolicy(env: Env): Promise<LayerPolicy> {
  const ttl = Number(env.CHAT_POLICY_TTL_S ?? "10") * 1000;
  const now = Date.now();
  if (cached && now - cached.at < ttl) return cached.policy;
  const p: LayerPolicy = {};
  try {
    const { results } = await env.DB.prepare("SELECT mechanism, state FROM chat_operator_policy").all<{ mechanism: string; state: MechanismState }>();
    for (const r of results) if (DEFS.has(r.mechanism)) p[r.mechanism] = r.state;
  } catch (e) {
    console.error("chat operator policy", e);
    if (cached) return cached.policy;
  }
  if (env.CHAT_LINK_UNFURL !== "on") p.link_unfurl = "forbid";
  cached = { at: now, policy: p };
  return p;
}

/** Drops this isolate's cached operator layer (after the operator changes it here). */
export function forgetOperatorPolicy() {
  cached = null;
}

// ---------- evaluation ----------
/** The layers for one room (or the workspace alone when `snap` has no channel layer). */
export function layersOf(operator: LayerPolicy, snap: ChatPolicySnapshot | null | undefined, messageDeny?: readonly string[]): Policies {
  const message: LayerPolicy = {};
  for (const id of messageDeny ?? []) if (DEFS.has(id)) message[id] = "deny";
  return { operator, workspace: snap?.workspace ?? {}, channel: snap?.channel ?? {}, message };
}

export function effectiveOf(id: string, layers: Policies): Effective {
  const def = DEFS.get(id);
  if (!def) throw new Error(`unknown mechanism ${id}`);
  return evaluate(def, layers);
}

const WHERE: Record<Layer, string> = { operator: "on this relay", workspace: "in this workspace", channel: "in this channel", message: "by this message" };

export interface Verdict { ok: boolean; effective: Effective; reason: string }

/** Does mechanism `id` apply to `account` here? `reason` explains a refusal (for errors and the UI). */
export function verdict(id: string, layers: Policies, snap: ChatPolicySnapshot | null | undefined, account: string | null): Verdict {
  const def = DEFS.get(id)!;
  const e = effectiveOf(id, layers);
  const name = `${def.title} (${id})`;
  if (e.locked) return { ok: false, effective: e, reason: `${name} is forbidden ${WHERE[e.decided_by]}` };
  if (!e.enabled) return { ok: false, effective: e, reason: `${name} is off ${WHERE[e.decided_by]}` };
  if (!e.consent_scope) return { ok: true, effective: e, reason: "" };
  const s = e.consent_scope;
  const consented = account && snap?.consent[s][id]?.includes(account) ? [s] : [];
  const all = !!snap?.unanimous[s].includes(id);
  if (appliesTo(e, consented, all)) return { ok: true, effective: e, reason: "" };
  return {
    ok: false, effective: e,
    reason: e.consent_rule === "unanimous"
      ? `${name} is on ${WHERE[s]} only once every member has accepted it`
      : `${name} is on ${WHERE[s]} only for members who accept it`,
  };
}

/** Throws `mechanism_off` unless the mechanism applies to `account`. */
export function requireMechanism(id: string, layers: Policies, snap: ChatPolicySnapshot | null | undefined, account: string | null) {
  const v = verdict(id, layers, snap, account);
  if (!v.ok) throw rpcError("mechanism_off", v.reason, { mechanism: id, decided_by: v.effective.decided_by, locked: v.effective.locked, consent: v.effective.consent_scope });
}

export const isState = (v: unknown): v is MechanismState => typeof v === "string" && (MECHANISM_STATES as readonly string[]).includes(v);

// ---------- what each feature needs ----------
/** Mention keywords → mechanism. */
export function mentionMechanisms(mentions: readonly string[] | undefined): string[] {
  const out = new Set<string>();
  for (const m of mentions ?? []) {
    if (m === "here") out.add("mention_here");
    else if (m === "channel" || m === "everyone") out.add("mention_channel");
  }
  return [...out];
}

/** Files above this size need `large_media`. */
export const LARGE_MEDIA_BYTES = 5 * 1024 * 1024;

/** Mechanisms a message's attachments need (`video_upload`, `large_media`). */
export function mediaMechanisms(atts: readonly { type?: unknown; size?: unknown }[]): string[] {
  const out = new Set<string>();
  for (const a of atts) {
    if (typeof a.type === "string" && a.type.startsWith("video/")) out.add("video_upload");
    if (typeof a.size === "number" && a.size > LARGE_MEDIA_BYTES) out.add("large_media");
  }
  return [...out];
}

/** Queries on chat_operator_policy used outside this module. */
export const operatorPolicyQueries = {
  listWithReasons: (db: D1Database) => db.prepare("SELECT mechanism, state, reason, set_at FROM chat_operator_policy"),
  delete: (db: D1Database) => db.prepare("DELETE FROM chat_operator_policy WHERE mechanism = ?"),
  upsert: (db: D1Database) => db.prepare("INSERT INTO chat_operator_policy (mechanism, state, reason, set_at) VALUES (?, ?, ?, ?) ON CONFLICT(mechanism) DO UPDATE SET state = excluded.state, reason = excluded.reason, set_at = excluded.set_at"),
};
