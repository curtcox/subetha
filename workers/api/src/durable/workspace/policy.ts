// WorkspaceDO operations for policies (spec/chat.md §6, CHAT_PLAN.md §7): layers, consent,
// the audit log, and the mechanism checks other operations ask for.
import type { ChatRelay } from "../../chat/types.ts";
import { MENTION_KEYWORDS, type ChatPolicy, type ChatPolicyChange, type ChatOptIn, type ChatMember, type ChatPolicyAuditEntry } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { topicStub } from "../topic.ts";
import type { Caller } from "../../types.ts";
import { effectiveOf, layersOf, mechanismDef, operatorPolicy, requireMechanism, verdict, type ChatPolicySnapshot, type ConsentScope } from "../../chat/policy.ts";
import type { LayerPolicy } from "@subetha/sdk/chat";
import { WS_SCOPE, applyPatch, auditPage, checkPatch, layerOf, recordConsent, snapshotOf, withdrawConsent as withdrawConsentRow, memberPolicyView, policyOptIns } from "../workspace-policy.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { ADMIN, type RoomRow } from "./model.ts";

export async function opLayer(wdo: WorkspaceDO): Promise<LayerPolicy> {
  wdo.op = await operatorPolicy(wdo.env);
  return wdo.op;
}

function allAccounts(wdo: WorkspaceDO): string[] {
  return wdo.sql.exec<{ account: string }>("SELECT account FROM members").toArray().map((r) => r.account);
}

function joinedAccounts(wdo: WorkspaceDO, room: string): string[] {
  return wdo.sql.exec<{ account: string }>("SELECT account FROM room_members WHERE room = ?", room).toArray().map((r) => r.account);
}

/** The workspace and (for a channel) channel layers with current consent, as a room's topic gets them. */
export function policySnap(wdo: WorkspaceDO, room: string | null): ChatPolicySnapshot {
  const channel = room?.startsWith("c_") ? room : null;
  return snapshotOf(wdo.sql, channel, allAccounts(wdo), channel ? joinedAccounts(wdo, channel) : []);
}

/** Throws mechanism_off unless `id` applies to `account` (in `room`, or workspace-wide). */
export async function need(wdo: WorkspaceDO, id: string, account: string | null, room: string | null) {
  const snap = policySnap(wdo, room);
  requireMechanism(id, layersOf(await opLayer(wdo), snap), snap, account);
}

/** Throws mechanism_off if `id` is forbidden above the workspace's members (operator or workspace). */
export async function notLocked(wdo: WorkspaceDO, id: string) {
  const e = effectiveOf(id, { operator: await opLayer(wdo), workspace: layerOf(wdo.sql, WS_SCOPE) });
  if (e.locked) throw rpcError("mechanism_off", `${mechanismDef(id)!.title} (${id}) is forbidden ${e.decided_by === "operator" ? "on this relay" : "in this workspace"}`, { mechanism: id, decided_by: e.decided_by, locked: true, consent: null });
}

/** Does paid_escalation apply to `account` for notices about `room` (or the workspace)? */
export async function paidFor(wdo: WorkspaceDO, account: string, room: string | null): Promise<boolean> {
  const snap = policySnap(wdo, room);
  return verdict("paid_escalation", layersOf(await opLayer(wdo), snap), snap, account).ok;
}

export function optIns(wdo: WorkspaceDO, room: string | null): ChatOptIn[] {
  return policyOptIns(wdo.op, policySnap(wdo, room), room ? "channel" : "workspace");
}

/** Re-pushes snapshots after consent at a scope changed. */
async function syncScope(wdo: WorkspaceDO, room: string | null) {
  if (room) await wdo.syncRoom(room);
  else await wdo.syncRoomsFor(null);
}

/** Posts a relay `system` event in a channel (policy changes), paid by the owner. */
export async function announce(wdo: WorkspaceDO, room: string, message: string, tags: string[] = ["chat", "policy"]) {
  if (!wdo.room(room)) return;
  const owner = wdo.info().owner;
  const caller: Caller = { accountId: owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
  const topic = wdo.topicOf(room);
  const r = await topicStub(wdo.env, topic).publish({
    envelope: { topic, message, content_type: "text/plain", tags, chat: { v: 1, kind: "system" } } as Envelope,
    caller, autoCreateOwner: null, relay: { as: "system" } satisfies ChatRelay, idempotencyKey: null, bodyHash: "", dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
  });
  if (!r.ok) console.error("chat announce", topic, r.error);
}

function policyScope(wdo: WorkspaceDO, me: ChatMember, channel: string | null | undefined): { r: RoomRow | null; scope: string; kind: ConsentScope } {
  const r = channel ? wdo.visibleChannel(me, channel) : null;
  return { r, scope: r?.room ?? WS_SCOPE, kind: r ? "channel" : "workspace" };
}

function policyView(wdo: WorkspaceDO, me: ChatMember, r: RoomRow | null): ChatPolicy {
  return memberPolicyView(wdo.op, policySnap(wdo, r?.room ?? null), me.account, {
    workspace: wdo.info().workspace, channel: r?.name ?? null, inChannel: !!r,
    canEdit: ADMIN.has(me.role) || (!!r && r.created_by === me.account),
    members: { workspace: allAccounts(wdo), channel: r ? joinedAccounts(wdo, r.room) : [] },
  });
}

/** The workspace's (or a channel's) policy as the member sees it. */
export async function policy(wdo: WorkspaceDO, actor: string, channel?: string | null): Promise<RpcResult<ChatPolicy>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const { r } = policyScope(wdo, me, channel);
    await opLayer(wdo);
    return policyView(wdo, me, r);
  });
}

/**
 * Changes the workspace's layer (admins) or a channel's (its creator or an admin). Enabling a
 * mechanism denied above asks members for consent, and the one enabling it accepts it. The
 * change is announced in the channel (#general for the workspace) and audited.
 */
export async function setPolicy(wdo: WorkspaceDO, actor: string, channel: string | null, mechanisms: unknown): Promise<RpcResult<{ changes: ChatPolicyChange[]; policy: ChatPolicy }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const { r, scope, kind } = policyScope(wdo, me, channel);
    if (!r && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change the workspace's policy");
    if (r && r.created_by !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only the channel's creator or an admin can change its policy");
    const patch = checkPatch(kind, mechanisms);
    const op = await opLayer(wdo);
    const above = r ? { operator: op, workspace: layerOf(wdo.sql, WS_SCOPE) } : { operator: op };
    for (const [id, st] of Object.entries(patch)) {
      if (st !== "allow") continue;
      const e = effectiveOf(id, above);
      if (e.locked) {
        throw rpcError("mechanism_off", `${mechanismDef(id)!.title} (${id}) is forbidden ${e.decided_by === "operator" ? "on this relay" : "in this workspace"}; no lower layer can enable it`, { mechanism: id, decided_by: e.decided_by, locked: true, consent: null });
      }
    }
    const now = Date.now();
    const changes = wdo.storage.transactionSync(() => applyPatch(wdo.sql, scope, patch, actor, now));
    if (changes.length) {
      const layers = layersOf(op, policySnap(wdo, r?.room ?? null));
      if (!r) layers.channel = {};
      const lines: string[] = [];
      for (const c of changes) {
        const def = mechanismDef(c.mechanism)!;
        const e = effectiveOf(c.mechanism, layers);
        let line = `@${me.handle} set ${def.title} (${c.mechanism}) to ${c.to} ${r ? "in this channel" : "for the workspace"}.`;
        if (c.to === "allow" && e.consent_scope === kind) {
          recordConsent(wdo.sql, actor, scope, c.mechanism, now);
          line += def.consent === "unanimous" ? " It takes effect once every member accepts it." : " It applies only to members who accept it.";
          line += ` Risk: ${def.risk}`;
        }
        lines.push(line);
      }
      await syncScope(wdo, r?.room ?? null);
      await announce(wdo, r?.room ?? "c_general", lines.join("\n"));
    }
    return { changes, policy: policyView(wdo, me, r) };
  });
}

/** Accepts mechanisms that ask for consent at the workspace or a channel. */
export async function consent(wdo: WorkspaceDO, actor: string, channel: string | null, mechanisms: unknown): Promise<RpcResult<ChatPolicy>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const { r, scope, kind } = policyScope(wdo, me, channel);
    if (!Array.isArray(mechanisms) || !mechanisms.length || !mechanisms.every((x) => typeof x === "string")) throw rpcError("bad_request", "mechanisms must be a non-empty list of mechanism ids");
    await opLayer(wdo);
    const asks = new Set(optIns(wdo, r?.room ?? null).map((o) => o.id));
    for (const id of mechanisms as string[]) {
      if (!mechanismDef(id)) throw rpcError("bad_request", `${id}: unknown mechanism`);
      if (!asks.has(id)) throw rpcError("bad_request", `${id} doesn't ask for consent ${r ? "in this channel" : "in this workspace"}`);
    }
    const now = Date.now();
    let changed = false;
    for (const id of mechanisms as string[]) changed = recordConsent(wdo.sql, actor, scope, id, now) || changed;
    if (changed) await syncScope(wdo, r?.room ?? null);
    void kind;
    return policyView(wdo, me, r);
  });
}

/** Withdraws consent; it takes effect at once. */
export async function withdrawConsent(wdo: WorkspaceDO, actor: string, channel: string | null, mechanism: string): Promise<RpcResult<ChatPolicy>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const { r, scope } = policyScope(wdo, me, channel);
    if (!mechanismDef(mechanism)) throw rpcError("not_found", `no mechanism ${mechanism}`);
    await opLayer(wdo);
    if (withdrawConsentRow(wdo.sql, actor, scope, mechanism, Date.now())) await syncScope(wdo, r?.room ?? null);
    return policyView(wdo, me, r);
  });
}

/** Policy changes and consents, newest first (admins). */
export async function policyAudit(wdo: WorkspaceDO, actor: string, o: { limit?: number; before?: number | null; channel?: string | null }): Promise<RpcResult<{ entries: ChatPolicyAuditEntry[]; has_more: boolean }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const { r } = policyScope(wdo, me, o.channel);
    if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins read the policy audit log");
    const page = auditPage(wdo.sql, o.limit ?? 50, o.before ?? null, r?.room ?? null);
    return { entries: page.entries.map((e) => ({ ...e, actor_handle: e.actor ? wdo.member(e.actor)?.handle ?? null : null })), has_more: page.has_more };
  });
}

/** Whether mechanisms apply to the actor (in a channel, or workspace-wide), for checks made outside a publish. */
export async function mechanisms(wdo: WorkspaceDO, actor: string, ids: string[], channel?: string | null): Promise<RpcResult<Record<string, { applies: boolean; reason?: string }>>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const { r } = policyScope(wdo, me, channel);
    const snap = policySnap(wdo, r?.room ?? null);
    const layers = layersOf(await opLayer(wdo), snap);
    const out: Record<string, { applies: boolean; reason?: string }> = {};
    for (const id of ids) {
      if (!mechanismDef(id)) throw rpcError("bad_request", `${id}: unknown mechanism`);
      const v = verdict(id, layers, snap, actor);
      out[id] = v.ok ? { applies: true } : { applies: false, reason: v.reason };
    }
    return out;
  });
}

export interface SearchScopeQuery { in: string[]; from: string[]; with?: string[]; mentions?: string[]; toMe?: boolean; kinds?: ("channel" | "dm")[]; lenient?: boolean }
export interface SearchScope {
  owner: string; rooms: { room: string; kind: "channel" | "dm"; channel?: string }[]; from: string[]; off: string[]; unknown: string[];
  /** mentions: as handles and keywords. */
  mentions: string[];
  /** to:me: the member's handle, and the rooms where @here/@channel/@everyone count (the ones they're in). */
  to?: { handle: string; rooms: string[] };
}

/**
 * What a member's search covers (spec/chat.md §10.2): the channels they can see and DMs they're
 * in where search is on, narrowed to `in` (channel names) when given, to channels or DMs by
 * `kinds`, and to DMs that include every `with` member; `from` handles resolved (`me` is them).
 * Unknown channels and members are errors, like in the search box; with `lenient` (a search
 * across workspaces) they're listed in `unknown` instead and narrow the search here: an unknown
 * `in:` channel or `from:` member is left out (nothing is left when all are), and any unknown
 * `with:` member leaves no rooms.
 */
export async function searchScope(wdo: WorkspaceDO, actor: string, o: SearchScopeQuery): Promise<RpcResult<SearchScope>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const layers = await opLayer(wdo);
    const unknown: string[] = [];
    const missing = (what: string, message: string) => {
      if (!o.lenient) throw rpcError("bad_request", `${what}: ${message}`);
      unknown.push(what);
      return null;
    };
    const member = (key: string, h: string) => {
      if (h === "me") return me;
      return wdo.sql.exec<{ account: string; handle: string }>("SELECT account, handle FROM members WHERE handle = ?", h).toArray()[0] ?? missing(`${key}:@${h}`, "no such member");
    };
    const handles = o.from.map((h) => member("from", h)?.handle).filter((h): h is string => !!h);
    const withMembers = (o.with ?? []).map((h) => member("with", h));
    const withAccounts = [...new Set(withMembers.filter((m) => !!m).map((m) => m.account))];
    const mentioned = [...new Set((o.mentions ?? []).map((h) => ((MENTION_KEYWORDS as readonly string[]).includes(h) ? h : member("mentions", h)?.handle)).filter((h): h is string => !!h))];
    const inNames = o.in;
    let rows: RoomRow[];
    if (inNames.length) {
      rows = inNames.map((n) => {
        const r = wdo.room(`c_${n}`);
        return r && wdo.canSee(me, r) ? r : missing(`in:#${n}`, "no such channel");
      }).filter((r): r is RoomRow => !!r);
    } else {
      rows = [
        ...wdo.sql.exec<RoomRow>("SELECT * FROM rooms WHERE kind = 'channel' ORDER BY name").toArray().filter((r) => wdo.canSee(me, r)),
        ...wdo.sql.exec<RoomRow>("SELECT r.* FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE r.kind = 'dm' AND rm.account = ?", actor).toArray(),
      ];
    }
    // Lenient: when every from: member is unknown here, or any with: member, nothing here matches.
    if ((o.from.length && !handles.length) || withMembers.some((m) => !m) || (o.mentions?.length && !mentioned.length)) rows = [];
    const kinds = new Set(o.kinds?.length ? o.kinds : ["channel", "dm"]);
    if (withAccounts.length) kinds.delete("channel");
    rows = rows.filter((r) => kinds.has(r.kind) && withAccounts.every((a) => wdo.inRoom(r.room, a)));
    const rooms: { room: string; kind: "channel" | "dm"; channel?: string }[] = [];
    const off: string[] = [];
    for (const r of rows) {
      const snap = policySnap(wdo, r.kind === "channel" ? r.room : null);
      if (!verdict("search", layersOf(layers, snap), snap, null).ok) { if (r.kind === "channel") off.push(r.name!); continue; }
      rooms.push({ room: r.room, kind: r.kind, ...(r.kind === "channel" ? { channel: r.name! } : {}) });
    }
    const to = o.toMe ? { handle: me.handle, rooms: rooms.filter((r) => wdo.inRoom(r.room, actor)).map((r) => r.room) } : undefined;
    return { owner: wdo.info().owner, rooms, from: [...new Set(handles)], off, unknown, mentions: mentioned, ...(to ? { to } : {}) };
  });
}

/**
 * The rooms whose messages may be embedded for searching by meaning: none unless the owner turned
 * it on; never encrypted rooms, nor those where search is off or AI features are forbidden.
 */
export async function semanticRooms(wdo: WorkspaceDO): Promise<RpcResult<string[]>> {
  return asResult(async () => {
    if (!wdo.info().semantic_search) return [];
    const layers = await opLayer(wdo);
    return wdo.sql.exec<RoomRow>("SELECT * FROM rooms").toArray().filter((r) => {
      if (r.encrypted) return false;
      const snap = policySnap(wdo, r.kind === "channel" ? r.room : null);
      const on = layersOf(layers, snap);
      return verdict("search", on, snap, null).ok && !effectiveOf("ai_transforms", on).locked;
    }).map((r) => r.room);
  });
}
