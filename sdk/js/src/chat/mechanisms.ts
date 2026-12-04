// Layered chat policies (spec/chat.md §6). Every chat capability with abuse or cost potential is
// a named mechanism (spec/chat-mechanisms.json). Each layer sets it to forbid | deny | allow |
// inherit; spec/vectors/chat/mechanisms.json pins the evaluation.

export const MECHANISM_STATES = ["forbid", "deny", "allow", "inherit"] as const;
export type MechanismState = (typeof MECHANISM_STATES)[number];
/** Layers from the top. A message can only narrow. */
export const LAYERS = ["operator", "workspace", "channel", "message"] as const;
export type Layer = (typeof LAYERS)[number];
/** How consent works for an opted-in mechanism: per member, or every current member. */
export type ConsentRule = "member" | "unanimous";

export interface MechanismDef {
  id: string;
  title: string;
  description: string;
  risk: string;
  /** The operator's state when it sets none (never `inherit`). */
  default: Exclude<MechanismState, "inherit">;
  consent: ConsentRule;
}

export interface Registry { version: number; mechanisms: MechanismDef[] }

/** One layer's settings. Missing mechanisms inherit. */
export type LayerPolicy = Partial<Record<string, MechanismState>>;
export type Policies = Partial<Record<Layer, LayerPolicy>>;

export interface Effective {
  /** On for members it applies to (see `consent`). */
  enabled: boolean;
  /** Forbidden above: no lower layer can enable it. */
  locked: boolean;
  /** The layer whose setting decided the outcome. */
  decided_by: Layer;
  /** Where consent was collected when a lower layer enabled a denied mechanism, else null. */
  consent_scope: "workspace" | "channel" | null;
  consent_rule: ConsentRule | null;
  /** Lower layers whose setting was ignored because the mechanism was forbidden above them. */
  ignored: Layer[];
}

export const MECHANISM_ID_RE = /^[a-z][a-z0-9_]{1,47}$/;

/** Checks a registry (ids, states, consent rules). Returns problems (empty = valid). */
export function validateRegistry(r: Registry): string[] {
  const errs: string[] = [];
  const seen = new Set<string>();
  for (const m of r.mechanisms) {
    if (!MECHANISM_ID_RE.test(m.id)) errs.push(`${m.id}: invalid id`);
    if (seen.has(m.id)) errs.push(`${m.id}: duplicate`);
    seen.add(m.id);
    if (!["forbid", "deny", "allow"].includes(m.default)) errs.push(`${m.id}: invalid default`);
    if (!["member", "unanimous"].includes(m.consent)) errs.push(`${m.id}: invalid consent rule`);
    if (!m.title || !m.description || !m.risk) errs.push(`${m.id}: needs title, description and risk`);
  }
  return errs;
}

/** Problems with one layer's settings (unknown mechanisms or states, widening from a message). */
export function validateLayer(r: Registry, layer: Layer, p: LayerPolicy): string[] {
  const ids = new Set(r.mechanisms.map((m) => m.id));
  const errs: string[] = [];
  for (const [id, st] of Object.entries(p)) {
    if (!ids.has(id)) errs.push(`${layer}.${id}: unknown mechanism`);
    else if (!(MECHANISM_STATES as readonly string[]).includes(st as string)) errs.push(`${layer}.${id}: invalid state`);
    else if (layer === "operator" && st === "inherit") errs.push(`${layer}.${id}: the operator layer can't inherit`);
    else if (layer === "message" && st === "allow") errs.push(`${layer}.${id}: a message can only narrow`);
  }
  return errs;
}

/** The effective state of one mechanism, top-down through the layers. */
export function evaluate(def: MechanismDef, p: Policies): Effective {
  let state: "forbid" | "deny" | "allow" = (p.operator?.[def.id] as "forbid" | "deny" | "allow" | undefined) ?? def.default;
  let decided: Layer = "operator";
  let scope: Effective["consent_scope"] = null;
  const ignored: Layer[] = [];
  for (const layer of ["workspace", "channel", "message"] as const) {
    const v = p[layer]?.[def.id];
    if (v === undefined || v === "inherit") continue;
    if (state === "forbid") { ignored.push(layer); continue; }
    if (v === "forbid" || v === "deny") { state = v; decided = layer; scope = null; continue; }
    // allow: a message can't widen; otherwise enabling something denied above needs consent here.
    if (layer === "message") continue;
    if (state === "deny") { scope = layer; decided = layer; }
    state = "allow";
  }
  return { enabled: state === "allow", locked: state === "forbid", decided_by: decided, consent_scope: scope, consent_rule: scope ? def.consent : null, ignored };
}

/** Evaluates every mechanism in the registry. */
export function evaluateAll(r: Registry, p: Policies): Record<string, Effective> {
  return Object.fromEntries(r.mechanisms.map((m) => [m.id, evaluate(m, p)]));
}

/**
 * Whether a mechanism applies to one member. `consented` lists the scopes where this member has
 * accepted it; `allConsented` says whether every current member of the scope has (for
 * `unanimous` mechanisms).
 */
export function appliesTo(e: Effective, consented: readonly ("workspace" | "channel")[], allConsented = false): boolean {
  if (!e.enabled) return false;
  if (!e.consent_scope) return true;
  return e.consent_rule === "unanimous" ? allConsented : consented.includes(e.consent_scope);
}
