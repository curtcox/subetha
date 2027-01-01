// Policies in the demo: the layers are evaluated by the SDK's own rules; this only looks them up
// and words what they decide (workers/api/src/chat/policy.ts does it on a real relay).
import { appliesTo, evaluate, type ChatOptIn, type ChatMember, type ChatMechanismView, type ChatPolicy, type ChatPolicyChange, type Effective, type MechanismDef, type MechanismState, type Registry } from "@subetha/sdk/chat";
import registry from "../../../../spec/chat-mechanisms.json";
import { bareName, isAdmin, isChannel, RelayError, type DemoRoom, type DemoWorkspace, type Scope } from "./state.ts";

const MECHANISMS = (registry as unknown as Registry).mechanisms;
const WHERE = { operator: "on this relay", workspace: "in this workspace", channel: "in this channel", message: "by this message" } as const;

/** Who a scope's consent is counted over, and who has given it. */
const membersOf = (ws: DemoWorkspace, room: DemoRoom | null, scope: Scope) => (scope === "channel" ? Object.keys(room?.members ?? {}) : ws.members.map((m) => m.account));
const consentOf = (ws: DemoWorkspace, room: DemoRoom | null, scope: Scope, id: string) => (scope === "channel" ? room?.consent[id] : ws.consent[id]) ?? [];

function verdict(ws: DemoWorkspace, room: DemoRoom | null, def: MechanismDef, account: string): { ok: boolean; effective: Effective; reason: string } {
  const e = evaluate(def, { workspace: ws.policy, channel: room?.policy ?? {} });
  const no = (why: string) => ({ ok: false, effective: e, reason: `${def.title} (${def.id}) is ${why}` });
  if (!e.enabled) return no(`${e.locked ? "forbidden" : "off"} ${WHERE[e.decided_by]}`);
  const scope = e.consent_scope;
  if (!scope) return { ok: true, effective: e, reason: "" };
  const given = consentOf(ws, room, scope, def.id);
  if (appliesTo(e, given.includes(account) ? [scope] : [], membersOf(ws, room, scope).every((a) => given.includes(a)))) return { ok: true, effective: e, reason: "" };
  return no(`on ${WHERE[scope]} only ${e.consent_rule === "unanimous" ? "once every member has accepted it" : "for members who accept it"}`);
}

const definition = (id: string): MechanismDef => {
  const def = MECHANISMS.find((m) => m.id === id);
  if (!def) throw new RelayError("bad_request", `unknown mechanism ${id}`);
  return def;
};

/** Refuses (`mechanism_off`) unless the mechanism applies to the member here. */
export function requireMechanism(ws: DemoWorkspace, room: DemoRoom | null, id: string, account: string) {
  const v = verdict(ws, room, definition(id), account);
  if (!v.ok) throw new RelayError("mechanism_off", v.reason, { mechanism: id, decided_by: v.effective.decided_by, locked: v.effective.locked, consent: v.effective.consent_scope });
}

/** The workspace's policy, or a channel's, as a member sees it. */
export function policyView(ws: DemoWorkspace, room: DemoRoom | null, you: ChatMember): ChatPolicy {
  const mechanisms = MECHANISMS.map((def): ChatMechanismView => {
    const v = verdict(ws, room, def, you.account), scope = v.effective.consent_scope;
    const given = scope ? consentOf(ws, room, scope, def.id) : [];
    const of = scope ? membersOf(ws, room, scope) : [];
    return {
      ...def, operator: null, workspace: ws.policy[def.id] ?? null, ...(room ? { channel: room.policy[def.id] ?? null } : {}),
      effective: v.effective, applies: v.ok, ...(v.ok ? {} : { reason: v.reason }),
      ...(scope ? { accepted: given.includes(you.account), accepted_count: of.filter((a) => given.includes(a)).length, of: of.length } : {}),
    };
  });
  return { workspace: ws.name, channel: room && isChannel(room) ? bareName(room.id) : null, can_edit: canEdit(room, you), mechanisms };
}

const canEdit = (room: DemoRoom | null, you: ChatMember) => isAdmin(you) || (!!room && room.created_by === you.handle);

function audit(ws: DemoWorkspace, room: DemoRoom | null, you: ChatMember, action: string, mechanism: string, detail: Record<string, unknown> | null) {
  ws.audit.unshift({ id: (ws.audit[0]?.id ?? 0) + 1, time: Date.now(), actor: you.account, actor_handle: you.handle, action, scope: room?.id ?? "workspace", mechanism, detail });
}

/** Changes a layer; answers what changed and, for a room, the notice its members see. */
export function setPolicy(ws: DemoWorkspace, room: DemoRoom | null, you: ChatMember, mechanisms: Record<string, MechanismState | null>): { changes: ChatPolicyChange[]; notices: string[] } {
  if (!canEdit(room, you)) throw new RelayError("forbidden", room ? "only the channel's creator or an admin can change its policy" : "only admins can change the workspace's policy");
  const layer = room?.policy ?? ws.policy;
  const changes: ChatPolicyChange[] = [], notices: string[] = [];
  for (const [id, state] of Object.entries(mechanisms)) {
    const def = definition(id), from = layer[id] ?? "inherit", to = state ?? "inherit";
    if (from === to) continue;
    if (to === "allow" && evaluate(def, { workspace: room ? ws.policy : {} }).locked) throw new RelayError("mechanism_off", `${def.title} (${id}) is forbidden above; no lower layer can enable it`, { mechanism: id, locked: true });
    if (to === "inherit") delete layer[id]; else layer[id] = to;
    const e = evaluate(def, { workspace: ws.policy, channel: room?.policy ?? {} });
    const asks = to === "allow" && e.consent_scope === (room ? "channel" : "workspace");
    // Earlier consent was to an earlier setting; whoever turns an opt-in on accepts it by doing so.
    (room?.consent ?? ws.consent)[id] = asks ? [you.account] : [];
    changes.push({ mechanism: id, from, to });
    audit(ws, room, you, "policy.set", id, { from, to });
    notices.push(`@${you.handle} set ${def.title} (${id}) to ${to} ${room ? "in this channel" : "for the workspace"}.${asks ? ` It ${def.consent === "unanimous" ? "takes effect once every member accepts it" : "applies only to members who accept it"}. Risk: ${def.risk}` : ""}`);
  }
  return { changes, notices };
}

export function consent(ws: DemoWorkspace, room: DemoRoom | null, you: ChatMember, ids: string[], on: boolean) {
  const all = room?.consent ?? ws.consent;
  for (const id of ids) {
    definition(id);
    const given = all[id] ?? [];
    all[id] = on ? [...new Set([...given, you.account])] : given.filter((a) => a !== you.account);
    audit(ws, room, you, on ? "consent.accept" : "consent.withdraw", id, null);
  }
}

/** What joining a scope means accepting. */
export function optIns(ws: DemoWorkspace, room: DemoRoom | null): ChatOptIn[] {
  return MECHANISMS.filter((d) => evaluate(d, { workspace: ws.policy, channel: room?.policy ?? {} }).consent_scope === (room ? "channel" : "workspace"))
    .map(({ id, title, description, risk, consent: rule }) => ({ id, title, description, risk, consent: rule }));
}

/** Refuses to let someone join until they accept the scope's opt-ins; records the ones they accept. */
export function acceptToJoin(ws: DemoWorkspace, room: DemoRoom | null, account: string, accept: string[] | undefined) {
  const list = optIns(ws, room);
  const missing = list.filter((o) => !accept?.includes(o.id));
  if (missing.length) throw new RelayError("consent_required", `joining ${room ? `#${bareName(room.id)}` : "this workspace"} means accepting: ${missing.map((o) => o.id).join(", ")}`, { mechanisms: list });
  const all = room?.consent ?? ws.consent;
  for (const o of list) all[o.id] = [...new Set([...(all[o.id] ?? []), account])];
}
