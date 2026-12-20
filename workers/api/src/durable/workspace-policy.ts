// The workspace and channel layers of chat policy, members' consent and the policy audit log, kept
// in each WorkspaceDO (spec/chat.md §6, CHAT_PLAN.md §7). A layer row keeps a version that moves
// whenever its state changes, and a consent counts only for the version it was given at, so
// turning a mechanism off and on again asks everyone afresh.
import { validateLayer, type LayerPolicy, type MechanismState, type Effective } from "@subetha/sdk/chat";
import { rpcError } from "../errors.ts";
import { REGISTRY, effectiveOf, isState, layersOf, verdict, type ChatPolicySnapshot, type ConsentScope } from "../chat/policy.ts";

export const POLICY_SCHEMA = `CREATE TABLE IF NOT EXISTS policy (scope TEXT NOT NULL, mechanism TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL, set_by TEXT NOT NULL, set_at INTEGER NOT NULL, PRIMARY KEY (scope, mechanism));
  CREATE TABLE IF NOT EXISTS consents (account TEXT NOT NULL, scope TEXT NOT NULL, mechanism TEXT NOT NULL, version INTEGER NOT NULL, time INTEGER NOT NULL, PRIMARY KEY (account, scope, mechanism));
  CREATE TABLE IF NOT EXISTS policy_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, scope TEXT NOT NULL, mechanism TEXT, detail TEXT);`;
export const POLICY_TABLES = ["policy", "consents", "policy_audit"];
/** The workspace layer's scope key; a channel's is its room (`c_<name>`). */
export const WS_SCOPE = "workspace";
export const MAX_AUDIT_PAGE = 200;

export interface PolicyChange { mechanism: string; from: MechanismState; to: MechanismState }
export interface PolicyAuditEntry { id: number; time: number; actor: string | null; action: string; scope: string; mechanism: string | null; detail: Record<string, unknown> | null }

/** One layer's settings (missing = inherit). */
export function layerOf(sql: SqlStorage, scope: string): LayerPolicy {
  const p: LayerPolicy = {};
  for (const r of sql.exec<{ mechanism: string; state: MechanismState }>("SELECT mechanism, state FROM policy WHERE scope = ? AND state != 'inherit'", scope)) p[r.mechanism] = r.state;
  return p;
}

/** Accounts whose consent at `scope` is for the current version of an `allow` there. */
export function consentsAt(sql: SqlStorage, scope: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of sql.exec<{ mechanism: string; account: string }>(
    "SELECT c.mechanism, c.account FROM consents c JOIN policy p ON p.scope = c.scope AND p.mechanism = c.mechanism AND p.version = c.version WHERE c.scope = ? AND p.state = 'allow' ORDER BY c.time",
    scope,
  )) (out[r.mechanism] ??= []).push(r.account);
  return out;
}

/** Mechanisms every one of `members` has accepted (none when there are no members). */
export function unanimousOf(consent: Record<string, string[]>, members: readonly string[]): string[] {
  if (!members.length) return [];
  return Object.entries(consent).filter(([, accts]) => { const s = new Set(accts); return members.every((m) => s.has(m)); }).map(([id]) => id);
}

export function snapshotOf(sql: SqlStorage, room: string | null, wsMembers: readonly string[], roomMembers: readonly string[]): ChatPolicySnapshot {
  const wc = consentsAt(sql, WS_SCOPE);
  const cc = room ? consentsAt(sql, room) : {};
  return {
    workspace: layerOf(sql, WS_SCOPE),
    channel: room ? layerOf(sql, room) : {},
    consent: { workspace: wc, channel: cc },
    unanimous: { workspace: unanimousOf(wc, wsMembers), channel: room ? unanimousOf(cc, roomMembers) : [] },
  };
}

/** Checks a `{ mechanism: state }` patch for one layer (`null` or `inherit` clears a setting). */
export function checkPatch(kind: ConsentScope, patch: unknown): Record<string, MechanismState> {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw rpcError("bad_request", "mechanisms must be an object of { mechanism: state }");
  const out: Record<string, MechanismState> = {};
  for (const [id, v] of Object.entries(patch)) {
    const st = v === null ? "inherit" : v;
    if (!isState(st)) throw rpcError("bad_request", `${id}: state must be forbid, deny, allow or inherit`);
    out[id] = st;
  }
  if (!Object.keys(out).length) throw rpcError("bad_request", "mechanisms is empty");
  const errs = validateLayer(REGISTRY, kind, out);
  if (errs.length) throw rpcError("bad_request", errs.join("; "));
  return out;
}

/** Writes a patch to one layer; returns what changed (versions move only on change). */
export function applyPatch(sql: SqlStorage, scope: string, patch: Record<string, MechanismState>, actor: string, now: number): PolicyChange[] {
  const changes: PolicyChange[] = [];
  for (const [id, to] of Object.entries(patch)) {
    const row = sql.exec<{ state: MechanismState; version: number }>("SELECT state, version FROM policy WHERE scope = ? AND mechanism = ?", scope, id).toArray()[0];
    const from = row?.state ?? "inherit";
    if (from === to) continue;
    sql.exec("INSERT OR REPLACE INTO policy (scope, mechanism, state, version, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)", scope, id, to, (row?.version ?? 0) + 1, actor, now);
    changes.push({ mechanism: id, from, to });
    audit(sql, actor, "policy.set", scope, id, { from, to }, now);
  }
  return changes;
}

/** The current version of an `allow` at `scope`, or null. */
export function allowVersion(sql: SqlStorage, scope: string, id: string): number | null {
  return sql.exec<{ version: number }>("SELECT version FROM policy WHERE scope = ? AND mechanism = ? AND state = 'allow'", scope, id).toArray()[0]?.version ?? null;
}

export function recordConsent(sql: SqlStorage, account: string, scope: string, id: string, now: number): boolean {
  const v = allowVersion(sql, scope, id);
  if (v === null) return false;
  const had = sql.exec("SELECT 1 FROM consents WHERE account = ? AND scope = ? AND mechanism = ? AND version = ?", account, scope, id, v).toArray().length > 0;
  if (had) return false;
  sql.exec("INSERT OR REPLACE INTO consents (account, scope, mechanism, version, time) VALUES (?, ?, ?, ?, ?)", account, scope, id, v, now);
  audit(sql, account, "consent.accept", scope, id, { version: v }, now);
  return true;
}

export function withdrawConsent(sql: SqlStorage, account: string, scope: string, id: string, now: number): boolean {
  const had = sql.exec("SELECT 1 FROM consents WHERE account = ? AND scope = ? AND mechanism = ?", account, scope, id).toArray().length > 0;
  if (!had) return false;
  sql.exec("DELETE FROM consents WHERE account = ? AND scope = ? AND mechanism = ?", account, scope, id);
  audit(sql, account, "consent.withdraw", scope, id, null, now);
  return true;
}

export function audit(sql: SqlStorage, actor: string | null, action: string, scope: string, mechanism: string | null, detail: Record<string, unknown> | null, now = Date.now()) {
  sql.exec("INSERT INTO policy_audit (time, actor, action, scope, mechanism, detail) VALUES (?, ?, ?, ?, ?, ?)", now, actor, action, scope, mechanism, detail ? JSON.stringify(detail) : null);
}

/** Newest first; `before` is an entry id. */
export function auditPage(sql: SqlStorage, limit: number, before?: number | null, scope?: string | null): { entries: PolicyAuditEntry[]; has_more: boolean } {
  const n = Math.max(1, Math.min(limit, MAX_AUDIT_PAGE));
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (before) { where.push("id < ?"); args.push(before); }
  if (scope) { where.push("scope = ?"); args.push(scope); }
  const rows = sql.exec<{ id: number; time: number; actor: string | null; action: string; scope: string; mechanism: string | null; detail: string | null }>(
    `SELECT * FROM policy_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`, ...args, n + 1,
  ).toArray();
  return { entries: rows.slice(0, n).map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })), has_more: rows.length > n };
}

/** One mechanism as a member sees it in a workspace or channel (GET …/policy). */
export interface MechanismView {
  id: string; title: string; description: string; risk: string; default: MechanismState; consent: "member" | "unanimous";
  operator: MechanismState | null; workspace: MechanismState | null; channel?: MechanismState | null;
  effective: Effective;
  /** Whether it applies to you here; `reason` says why not. */
  applies: boolean; reason?: string;
  /** When it needs consent: whether you accepted, and how many of the scope's members have. */
  accepted?: boolean; accepted_count?: number; of?: number;
}
export interface PolicyView { workspace: string; channel: string | null; can_edit: boolean; mechanisms: MechanismView[] }
/** A mechanism to accept when joining. */
export interface OptIn { id: string; title: string; description: string; risk: string; consent: "member" | "unanimous" }

export function policyOptIns(operator: LayerPolicy, snapshot: ChatPolicySnapshot, scope: ConsentScope): OptIn[] {
  const layers = layersOf(operator, snapshot);
  if (scope === "workspace") layers.channel = {};
  return REGISTRY.mechanisms.filter((m) => effectiveOf(m.id, layers).consent_scope === scope)
    .map((m) => ({ id: m.id, title: m.title, description: m.description, risk: m.risk, consent: m.consent }));
}

/** Checks that a joiner accepted every opt-in at the scope; returns them to record. */
export function requireAccepted(list: OptIn[], room: string | null, accept: unknown): string[] {
  if (!list.length) return [];
  const got = Array.isArray(accept) ? new Set(accept.filter((x) => typeof x === "string")) : new Set<string>();
  const missing = list.filter((o) => !got.has(o.id));
  if (missing.length) {
    throw rpcError("consent_required", `joining ${room ? `#${room.slice(2)}` : "this workspace"} means accepting: ${missing.map((o) => o.id).join(", ")} (pass "accept": [...])`, { mechanisms: list });
  }
  return list.map((o) => o.id);
}

export function memberPolicyView(operator: LayerPolicy, snap: ChatPolicySnapshot, account: string, scope: {
  workspace: string; channel: string | null; inChannel: boolean; canEdit: boolean; members: Record<ConsentScope, string[]>;
}): PolicyView {
  const layers = layersOf(operator, snap);
  if (!scope.inChannel) layers.channel = {};
  const mechanisms = REGISTRY.mechanisms.map((def): MechanismView => {
    const v = verdict(def.id, layers, snap, account);
    const s = v.effective.consent_scope;
    const view: MechanismView = {
      id: def.id, title: def.title, description: def.description, risk: def.risk, default: def.default, consent: def.consent,
      operator: operator[def.id] ?? null, workspace: snap.workspace[def.id] ?? null,
      ...(scope.inChannel ? { channel: snap.channel[def.id] ?? null } : {}),
      effective: v.effective, applies: v.ok, ...(v.ok ? {} : { reason: v.reason }),
    };
    if (s) {
      const accepted = new Set(snap.consent[s][def.id] ?? []);
      view.accepted = accepted.has(account);
      view.accepted_count = scope.members[s].filter((a) => accepted.has(a)).length;
      view.of = scope.members[s].length;
    }
    return view;
  });
  return { workspace: scope.workspace, channel: scope.channel, can_edit: scope.canEdit, mechanisms };
}
