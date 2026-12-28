// WorkspaceDO operations: invitations (funded ones included), joining, and the member directory.
import { chatMemberQueries, chatWorkspaceQueries } from "../../chat-directory-queries.ts";
import {
  MENTION_KEYWORDS, WORKSPACE_RE, CHAT_MEMBER_KINDS, CHAT_ROLES, type ChatInvite, type ChatMember, type ChatMemberKind, type ChatRole,
} from "@subetha/sdk/chat";
import { ulid } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { randomBase32, sha256Hex } from "../../crypto.ts";
import { accountStub } from "../account.ts";
import { memberAccount } from "../../auth.ts";
import { inviteState, inviteUrl, parseCredit, type InvitePayer, type InvitePreview } from "../workspace-invites.ts";
import { WS_SCOPE, recordConsent, requireAccepted } from "../workspace-policy.ts";
import { chatLimits } from "../../chat/limits.ts";
import { ledgerRef } from "../../ledger-refs.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { MAX_MEMBERS, ADMIN, type MemberRow, type InviteRow, text, checkMemberHandle } from "./model.ts";
import * as commands from "./commands.ts";
import * as policy from "./policy.ts";
import * as profile from "./profile.ts";
import * as reminders from "./reminders.ts";

/**
 * Makes an invite. With `credit_usd`, each person who joins gets that much credit, and the whole
 * amount (credit × max_uses) is taken from the inviter now, within `payer`'s spend caps; what
 * isn't claimed goes back when the invite is revoked or expires. Only an admin-scoped credential
 * may fund one (the route passes `payer` only for those).
 */
export async function createInvite(wdo: WorkspaceDO, actor: string, o: { role?: unknown; kind?: unknown; max_uses?: unknown; expires_in_s?: unknown; credit_usd?: unknown }, payer?: InvitePayer, setupRequest?: string): Promise<RpcResult<ChatInvite & { code: string; url: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const role = (o.role ?? "member") as ChatRole;
    if (!CHAT_ROLES.includes(role) || role === "owner") throw rpcError("bad_request", "role must be admin, member, guest or bot");
    if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "guests and bots can't invite");
    if ((role === "admin" || role === "bot") && !ADMIN.has(me.role)) throw rpcError("forbidden", `only admins can invite a ${role}`);
    if (role === "guest") await policy.notLocked(wdo, "guests");
    const L = chatLimits(wdo.env);
    const now = Date.now();
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND created_at > ?", actor, now - 86_400_000).one().n >= L.invitesPerDay) {
      throw rpcError("rate_limited", `at most ${L.invitesPerDay} invites a day each`, { retry_after_s: 3600 });
    }
    const open = wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invites WHERE revoked = 0 AND (expires IS NULL OR expires > ?) AND (max_uses IS NULL OR uses < max_uses)", Math.floor(now / 1000)).one().n;
    if (open >= L.openInvites) throw rpcError("conflict", `this workspace has ${L.openInvites} open invites: revoke some first`);
    const kind = (o.kind ?? (role === "bot" ? "bot" : "human")) as ChatMemberKind;
    if (!CHAT_MEMBER_KINDS.includes(kind)) throw rpcError("bad_request", "kind must be human, bot or agent");
    const maxUses = o.max_uses === undefined || o.max_uses === null ? null : Number(o.max_uses);
    if (maxUses !== null && !(Number.isSafeInteger(maxUses) && maxUses >= 1 && maxUses <= 10_000)) throw rpcError("bad_request", "max_uses must be 1–10000");
    const ttl = o.expires_in_s === undefined || o.expires_in_s === null ? 7 * 86400 : Number(o.expires_in_s);
    if (!(Number.isSafeInteger(ttl) && ttl >= 60 && ttl <= 90 * 86400)) throw rpcError("bad_request", "expires_in_s must be 60 s to 90 days");
    const credit = parseCredit(o.credit_usd, maxUses);
    if (credit > 0 && !payer) throw rpcError("forbidden", "adding credit to an invite needs an admin-scoped token or a console sign-in");
    const code = `inv_${randomBase32(20)}`;
    const row: InviteRow = { id: `invite_${ulid()}`, hash: await sha256Hex(code), role, kind, max_uses: maxUses, uses: 0, expires: Math.floor(Date.now() / 1000) + ttl, created_by: actor, created_at: Date.now(), revoked: 0, fund_micros: credit, settled: credit > 0 ? 0 : 1 };
    if (credit > 0) {
      const total = credit * maxUses!;
      const r = await accountStub(wdo.env, memberAccount(actor)).charge(total, ledgerRef("invfund", row.id), payer!.tokenId, payer!.caps, false, `kind=invite_credit workspace=${wdo.info().workspace}`);
      if (!r.ok) {
        if (r.code === "insufficient_balance") throw rpcError("insufficient_balance", `this invite holds $${(total / 1e6).toFixed(2)} (${maxUses} × $${(credit / 1e6).toFixed(2)}); your balance is $${(r.available / 1e6).toFixed(2)}`, { required_usd_micros: total, shortfall_usd_micros: r.shortfall });
        if (r.cap === "account_paused") throw rpcError("forbidden", "your account is paused");
        throw rpcError("spend_cap_exceeded", `holding $${(total / 1e6).toFixed(2)} for this invite would pass your ${r.cap.replace("_", " ")} spend cap`, { cap: r.cap, remaining_usd_micros: r.remaining });
      }
    }
    wdo.storage.transactionSync(() => {
      if (setupRequest) {
        const key = `setup-invite:${setupRequest}`;
        const previous = wdo.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = ?", key).toArray()[0];
        if (previous) throw rpcError("conflict", "this request already created an invite; the code is shown only once", { invite: previous.v });
        wdo.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?)", key, row.id);
      }
      wdo.sql.exec("INSERT INTO invites (id, hash, role, kind, max_uses, uses, expires, created_by, created_at, fund_micros, settled) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)", row.id, row.hash, role, kind, maxUses, row.expires, actor, row.created_at, row.fund_micros, row.settled);
    });
    if (credit > 0) await reminders.rearm(wdo); // to give back what's unclaimed when it expires
    return { ...inviteView(wdo, row), code, url: inviteUrl(wdo.env.BASE_URL, wdo.info().workspace, code) };
  });
}

function inviteView(wdo: WorkspaceDO, r: InviteRow): ChatInvite {
  return { id: r.id, role: r.role, kind: r.kind, max_uses: r.max_uses, uses: r.uses, expires: r.expires, created_by: wdo.member(r.created_by)?.handle ?? null, created_at: r.created_at, revoked: !!r.revoked, state: inviteState(r), credit_usd_micros: r.fund_micros };
}

export async function listInvites(wdo: WorkspaceDO, actor: string): Promise<RpcResult<ChatInvite[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const rows = ADMIN.has(me.role)
      ? wdo.sql.exec<InviteRow>("SELECT * FROM invites ORDER BY created_at DESC").toArray()
      : wdo.sql.exec<InviteRow>("SELECT * FROM invites WHERE created_by = ? ORDER BY created_at DESC", actor).toArray();
    return rows.map((r) => inviteView(wdo, r));
  });
}

export async function revokeInvite(wdo: WorkspaceDO, actor: string, id: string): Promise<RpcResult<{ revoked: true; refunded_usd_micros: number }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = wdo.sql.exec<InviteRow>("SELECT * FROM invites WHERE id = ?", id).toArray()[0];
    if (!r || (r.created_by !== actor && !ADMIN.has(me.role))) throw rpcError("not_found", "no such invite");
    wdo.sql.exec("UPDATE invites SET revoked = 1 WHERE id = ?", id);
    return { revoked: true as const, refunded_usd_micros: await settleInvite(wdo, { ...r, revoked: 1 }) };
  });
}

/**
 * Gives the inviter back the credit nobody can claim any more (the invite is revoked, expired or
 * used up). Idempotent: the ledger ignores a second refund with the same ref.
 */
export async function settleInvite(wdo: WorkspaceDO, r: InviteRow): Promise<number> {
  if (r.fund_micros <= 0 || r.settled) return 0;
  if (inviteState(r) === "open") return 0;
  const unclaimed = Math.max(0, (r.max_uses ?? 0) - r.uses) * r.fund_micros;
  if (unclaimed > 0) await accountStub(wdo.env, memberAccount(r.created_by)).adjust(unclaimed, `invrefund:${r.id}`, `unclaimed invite credit returned (@${wdo.info().workspace})`);
  wdo.sql.exec("UPDATE invites SET settled = 1 WHERE id = ?", r.id);
  return unclaimed;
}

/** Pays the credit owed to members who joined with funded invites (idempotent per invite and member). */
export async function payGifts(wdo: WorkspaceDO): Promise<void> {
  const ws = wdo.info().workspace;
  for (const g of wdo.sql.exec<{ invite: string; account: string; amount: number }>("SELECT invite, account, amount FROM invite_gifts WHERE paid = 0 LIMIT 50").toArray()) {
    try {
      await accountStub(wdo.env, memberAccount(g.account)).adjust(g.amount, `invgift:${g.invite}:${g.account}`, `invite credit from @${ws}`);
      wdo.sql.exec("UPDATE invite_gifts SET paid = 1 WHERE invite = ? AND account = ?", g.invite, g.account);
    } catch (e) {
      console.error("chat invite gift", g.invite, g.account, e); // the alarm tries again
    }
  }
}

/** The invite a code names, if it can still be used. */
function openInvite(wdo: WorkspaceDO, code: string, hash: string): InviteRow {
  const inv = code.startsWith("inv_") ? wdo.sql.exec<InviteRow>("SELECT * FROM invites WHERE hash = ?", hash).toArray()[0] : undefined;
  if (!inv || inviteState(inv) !== "open") throw rpcError("not_found", "invite code is invalid, used up, revoked or expired");
  return inv;
}

/** What an invite offers, for anyone holding its code: the workspace, who invited, the credit. */
export async function previewInvite(wdo: WorkspaceDO, code: string): Promise<RpcResult<InvitePreview>> {
  return asResult(async () => {
    const info = wdo.info();
    await policy.opLayer(wdo);
    const inv = openInvite(wdo, String(code ?? ""), await sha256Hex(String(code ?? "")));
    return {
      workspace: info.workspace, name: info.name, description: info.description, invited_by: wdo.member(inv.created_by)?.handle ?? null,
      role: inv.role, kind: inv.kind, credit_usd_micros: inv.fund_micros, expires: inv.expires, uses_left: inv.max_uses === null ? null : inv.max_uses - inv.uses,
      member_count: wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n, opt_ins: policy.optIns(wdo, null),
    };
  });
}

/**
 * Redeems an invite code. `handle` defaults to the account's own handle. With `check`, only says
 * whether the join would succeed (the invite, the handle, opt-ins), changing nothing: the invite
 * link checks this before it creates an account for someone new.
 */
/** What someone new asks to be called, once there's room for them; `needHandle` is the refusal when they name no handle. */
function newcomer(wdo: WorkspaceDO, o: { handle?: unknown; name?: unknown; agent?: unknown }, needHandle: string): Pick<ChatMember, "handle" | "name" | "agent"> {
  if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n >= MAX_MEMBERS) throw rpcError("conflict", `this workspace has reached ${MAX_MEMBERS} members`);
  if (!o.handle) throw rpcError("bad_request", needHandle);
  const handle = checkMemberHandle(o.handle);
  if (wdo.sql.exec("SELECT 1 FROM members WHERE handle = ?", handle).toArray().length) throw rpcError("conflict", `@${handle} is taken in this workspace; pass another handle`);
  return {
    handle,
    name: o.name === undefined || o.name === null ? null : text("name", o.name),
    agent: o.agent === undefined || o.agent === null ? null : text("agent", o.agent),
  };
}

/**
 * Joins with an invite. `asAgent`: an AI client connected through devicebasedauth.org accepting
 * it as a member of its own (`account` is its key, `<owner>:<credential>`): it takes the
 * invite's role but is always labelled an agent, and its owner's account gets any credit.
 */
export async function join(wdo: WorkspaceDO, account: string, o: { code: string; handle?: string | null; name?: unknown; agent?: unknown; accept?: unknown; check?: boolean; asAgent?: boolean }): Promise<RpcResult<ChatMember & { credit_usd_micros: number }>> {
  return asResult(async () => {
    wdo.info();
    await policy.opLayer(wdo);
    const code = String(o.code ?? "");
    const inv = openInvite(wdo, code, await sha256Hex(code));
    if (o.asAgent && memberAccount(account) === account) throw rpcError("bad_request", "not an AI client's member key");
    if (wdo.member(account)) throw rpcError("conflict", o.asAgent ? "this AI client is already a member of this workspace" : "already a member of this workspace");
    const { handle, name, agent } = newcomer(wdo, o, o.asAgent ? "pick a handle of your own: {\"handle\": \"…\"}" : "pick a member handle (your account has none): {\"handle\": \"…\"}");
    // Joining a workspace whose policy has opt-ins means accepting them (spec/chat.md §6).
    const accepted = requireAccepted(policy.optIns(wdo, null), null, o.accept);
    const rec: ChatMember = { account, handle, name, role: inv.role, kind: o.asAgent ? "agent" : inv.kind, agent, joined_at: Date.now() };
    if (o.check) return { ...rec, credit_usd_micros: inv.fund_micros };
    wdo.storage.transactionSync(() => {
      for (const id of accepted) recordConsent(wdo.sql, account, WS_SCOPE, id, rec.joined_at);
      wdo.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", account, handle, name, rec.role, rec.kind, agent, rec.joined_at, inv.created_by);
      wdo.sql.exec("UPDATE invites SET uses = uses + 1 WHERE id = ?", inv.id);
      if (inv.fund_micros > 0) {
        wdo.sql.exec("INSERT OR IGNORE INTO invite_gifts (invite, account, amount, created_at) VALUES (?, ?, ?, ?)", inv.id, account, inv.fund_micros, rec.joined_at);
        // The last use claims the last of the credit: nothing is left to give back.
        if (inv.max_uses !== null && inv.uses + 1 >= inv.max_uses) wdo.sql.exec("UPDATE invites SET settled = 1 WHERE id = ?", inv.id);
      }
      // Everyone but guests joins #general.
      if (rec.role !== "guest" && wdo.room("c_general")) wdo.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", account, inv.created_by, rec.joined_at);
    });
    if (inv.fund_micros > 0) {
      await payGifts(wdo);
      await reminders.rearm(wdo); // retries a gift that didn't go through
    }
    await wdo.d1Member(rec);
    // A new member can end a workspace-wide unanimous opt-in, which every room's snapshot carries.
    await wdo.syncRoomsFor(policy.optIns(wdo, null).length ? null : account);
    return { ...rec, credit_usd_micros: inv.fund_micros };
  });
}

/**
 * An AI client connected through devicebasedauth.org joins as a member of its own (`agent`
 * kind, role member), brought by the person whose account connected it, so the workspace can
 * tell who is talking. `key` is `<owner>:<credential>` (auth.ts chatMember); the owner pays.
 */
export async function joinAsAgent(wdo: WorkspaceDO, owner: string, key: string, o: { handle?: unknown; name?: unknown; agent?: unknown; accept?: unknown }): Promise<RpcResult<ChatMember>> {
  return asResult(async () => {
    if (memberAccount(key) !== owner || key === owner) throw rpcError("bad_request", "not an AI client's member key");
    const me = wdo.member(owner);
    if (!me) throw rpcError("not_found", "no such workspace (or the person who connected you isn't a member): ask for an invite");
    if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "guests and bots can't bring an AI client in");
    await policy.opLayer(wdo);
    if (wdo.member(key)) throw rpcError("conflict", "this AI client is already a member of this workspace");
    const { handle, name, agent } = newcomer(wdo, o, `pick a handle of your own, not @${me.handle}'s: {"handle": "…"}`);
    const accepted = requireAccepted(policy.optIns(wdo, null), null, o.accept);
    const rec: ChatMember = { account: key, handle, name, role: "member", kind: "agent", agent, joined_at: Date.now() };
    wdo.storage.transactionSync(() => {
      for (const id of accepted) recordConsent(wdo.sql, key, WS_SCOPE, id, rec.joined_at);
      wdo.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", key, handle, name, rec.role, rec.kind, agent, rec.joined_at, owner);
      if (wdo.room("c_general")) wdo.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", key, owner, rec.joined_at);
    });
    await wdo.d1Member(rec);
    await wdo.syncRoomsFor(policy.optIns(wdo, null).length ? null : key);
    return rec;
  });
}

/**
 * Everyone in the workspace. `invited_by` is who vouched for each member, as a handle: the
 * invite's creator, or the person who brought an AI client in (null for the owner, or once
 * that member has left). The server records it; members can't set it.
 */
export async function members(wdo: WorkspaceDO, actor: string): Promise<RpcResult<(ChatMember & { invited_by: string | null })[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec<MemberRow & { invited_by: string | null }>("SELECT m.account, m.handle, m.name, m.role, m.kind, m.agent, m.joined_at, m.rate_per_min, m.burst, i.handle AS invited_by FROM members m LEFT JOIN members i ON i.account = m.invited_by AND i.account != m.account ORDER BY m.handle").toArray();
  });
}

/** Members change their own name and agent label; admins change roles, kinds, and per-member rate limits. */
export async function updateMember(wdo: WorkspaceDO, actor: string, handle: string, patch: { role?: unknown; kind?: unknown; name?: unknown; agent?: unknown; rate_per_min?: unknown; burst?: unknown }): Promise<RpcResult<ChatMember>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const m = wdo.memberByHandle(handle);
    const self = m.account === actor;
    if (!self && !ADMIN.has(me.role)) throw rpcError("forbidden", "you can only change your own profile");
    const next = { ...m };
    if (patch.name !== undefined) next.name = patch.name === null ? null : text("name", patch.name);
    if (patch.agent !== undefined) next.agent = patch.agent === null ? null : text("agent", patch.agent);
    if (patch.role !== undefined && patch.role !== m.role) {
      if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change roles");
      if (m.role === "owner" || patch.role === "owner") throw rpcError("forbidden", "the owner's role can't change");
      if (!CHAT_ROLES.includes(patch.role as ChatRole)) throw rpcError("bad_request", "role must be admin, member, guest or bot");
      if (patch.role === "guest") await policy.notLocked(wdo, "guests");
      next.role = patch.role as ChatRole;
    }
    if (patch.kind !== undefined && patch.kind !== m.kind) {
      if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change how a member is labelled");
      if (!CHAT_MEMBER_KINDS.includes(patch.kind as ChatMemberKind)) throw rpcError("bad_request", "kind must be human, bot or agent");
      next.kind = patch.kind as ChatMemberKind;
    }
    if (patch.rate_per_min !== undefined) {
      if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins set per-member rate limits");
      if (patch.rate_per_min === null) next.rate_per_min = null;
      else if (typeof patch.rate_per_min === "number" && Number.isInteger(patch.rate_per_min) && patch.rate_per_min >= 1 && patch.rate_per_min <= 600) next.rate_per_min = patch.rate_per_min;
      else throw rpcError("bad_request", "rate_per_min must be an integer 1–600 or null");
    }
    if (patch.burst !== undefined) {
      if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins set per-member rate limits");
      if (patch.burst === null) next.burst = null;
      else if (typeof patch.burst === "number" && Number.isInteger(patch.burst) && patch.burst >= 1 && patch.burst <= 120) next.burst = patch.burst;
      else throw rpcError("bad_request", "burst must be an integer 1–120 or null");
    }
    wdo.sql.exec("UPDATE members SET name = ?, agent = ?, role = ?, kind = ?, rate_per_min = ?, burst = ? WHERE account = ?", next.name, next.agent, next.role, next.kind, next.rate_per_min ?? null, next.burst ?? null, m.account);
    await wdo.d1Member(next);
    await wdo.syncRoomsFor(m.role === "guest" || next.role === "guest" ? null : m.account);
    return next;
  });
}

/** Registers a bot member backed by a DBA or enrolled device (admins only). Charges go to the admin's account. */
export async function addBotDevice(wdo: WorkspaceDO, actor: string, o: { handle?: unknown; device_id?: unknown; name?: unknown; rate_per_min?: unknown; burst?: unknown }): Promise<RpcResult<ChatMember>> {
  return asResult(async () => {
    const me = wdo.requireAdmin(actor);
    if (typeof o.handle !== "string" || !WORKSPACE_RE.test(o.handle) || (MENTION_KEYWORDS as readonly string[]).includes(o.handle) || o.handle === "chat") {
      throw rpcError("bad_request", "invalid bot handle");
    }
    if (typeof o.device_id !== "string" || !o.device_id.trim() || o.device_id.length > 128) {
      throw rpcError("bad_request", "device_id is required");
    }
    const ratePerMin = o.rate_per_min === undefined || o.rate_per_min === null ? null
      : typeof o.rate_per_min === "number" && Number.isInteger(o.rate_per_min) && o.rate_per_min >= 1 && o.rate_per_min <= 600 ? o.rate_per_min
      : (() => { throw rpcError("bad_request", "rate_per_min must be an integer 1–600"); })();
    const burst = o.burst === undefined || o.burst === null ? null
      : typeof o.burst === "number" && Number.isInteger(o.burst) && o.burst >= 1 && o.burst <= 120 ? o.burst
      : (() => { throw rpcError("bad_request", "burst must be an integer 1–120"); })();
    const name = o.name === undefined || o.name === null ? null : text("name", o.name);
    const botAccount = `${memberAccount(me.account)}:dev:${o.device_id.trim()}`;
    if (wdo.member(botAccount)) throw rpcError("conflict", "this device is already registered as a bot in this workspace");
    if (wdo.sql.exec("SELECT 1 FROM members WHERE handle = ?", o.handle).toArray().length) throw rpcError("conflict", `@${o.handle} is already taken in this workspace`);
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n >= MAX_MEMBERS) throw rpcError("conflict", `this workspace has reached ${MAX_MEMBERS} members`);
    const now = Date.now();
    wdo.storage.transactionSync(() => {
      wdo.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by, rate_per_min, burst) VALUES (?, ?, ?, 'bot', 'bot', NULL, ?, ?, ?, ?)", botAccount, o.handle, name, now, me.account, ratePerMin, burst);
      wdo.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", botAccount, me.account, now);
    });
    const rec = wdo.member(botAccount)!;
    await wdo.d1Member(rec);
    await wdo.syncRoomsFor(botAccount);
    return rec;
  });
}

/**
 * The workspace moves to another account of its owner's (account-move-handle.ts), which joins as
 * `handle` if it isn't a member. The old owner stays as an admin: its messages remain its own to
 * edit, and its devices can pass on the keys of encrypted rooms. Safe to repeat.
 */
export async function changeOwner(wdo: WorkspaceDO, from: string, to: string, handle: string): Promise<RpcResult<{ owner: string }>> {
  return asResult(async () => {
    const info = wdo.info(), now = Date.now();
    if (info.owner !== from && info.owner !== to) throw rpcError("conflict", `@${info.workspace} belongs to another account`);
    if (info.owner === from) {
      const taken = (h: string) => wdo.sql.exec("SELECT 1 FROM members WHERE handle = ?", h).toArray().length > 0;
      let name = handle;
      for (let n = 2; taken(name); n++) name = `${handle.slice(0, 34).replace(/-+$/, "")}-${n}`;
      const old = wdo.member(from);
      wdo.storage.transactionSync(() => {
        wdo.putInfo({ ...info, owner: to });
        wdo.sql.exec("UPDATE members SET role = 'admin' WHERE account = ?", from);
        if (wdo.member(to)) wdo.sql.exec("UPDATE members SET role = 'owner', kind = 'human' WHERE account = ?", to);
        else wdo.sql.exec("INSERT INTO members (account, handle, name, role, kind, joined_at) VALUES (?, ?, ?, 'owner', 'human', ?)", to, name, old?.name ?? null, now);
        // In every channel the old owner is in. A direct message belongs to who is in it.
        wdo.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) SELECT rm.room, ?, ?, ? FROM room_members rm JOIN rooms r ON r.room = rm.room WHERE rm.account = ? AND r.kind = 'channel'", to, from, now, from);
      });
    }
    await chatWorkspaceQueries.changeOwner(wdo.env.DB).bind(to, info.workspace).run();
    for (const account of [from, to]) { const m = wdo.member(account); if (m) await wdo.d1Member(m); }
    await wdo.syncRoomsFor(null);
    return { owner: to };
  });
}

/** Leave (yourself) or remove (admins). The owner can't leave; delete the workspace instead. */
export async function removeMember(wdo: WorkspaceDO, actor: string, handle: string): Promise<RpcResult<{ removed: true }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const m = wdo.memberByHandle(handle);
    if (m.account !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins remove members");
    if (m.role === "owner") throw rpcError("forbidden", "the owner can't leave; delete the workspace instead");
    await dropMember(wdo, m);
    // AI clients the member brought in as members of their own (joinAsAgent) leave with them.
    if (m.account === memberAccount(m.account)) {
      for (const a of wdo.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at FROM members WHERE substr(account, 1, ?) = ?", m.account.length + 1, `${m.account}:`).toArray()) await dropMember(wdo, a);
    }
    return { removed: true as const };
  });
}

export async function dropMember(wdo: WorkspaceDO, m: ChatMember) {
  {
    const rooms = wdo.sql.exec<{ room: string }>("SELECT room FROM rooms WHERE private = 0 UNION SELECT room FROM room_members WHERE account = ?", m.account).toArray();
    const inbox = wdo.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", m.account).toArray()[0]?.topic;
    wdo.storage.transactionSync(() => {
      wdo.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE encrypted = 1 AND room IN (SELECT room FROM room_members WHERE account = ?)", Date.now(), m.account);
      wdo.sql.exec("DELETE FROM members WHERE account = ?", m.account);
      wdo.sql.exec("DELETE FROM room_members WHERE account = ?", m.account);
      wdo.sql.exec("DELETE FROM room_keys WHERE account = ?", m.account);
      wdo.sql.exec("DELETE FROM chat_devices WHERE account = ?", m.account);
      for (const t of ["room_prefs", "read_cursors", "thread_follows", "notifications", "inboxes", "reminders", "scheduled", "saved_later", "consents"]) wdo.sql.exec(`DELETE FROM ${t} WHERE account = ?`, m.account);
    });
    await chatMemberQueries.delete(wdo.env.DB).bind(wdo.info().workspace, m.account).run();
    // Their inbox, and the endpoints they routed it to, go with them.
    if (inbox) await profile.dropTopic(wdo, inbox.slice(inbox.indexOf("/") + 1));
    if (wdo.sql.exec("SELECT 1 FROM policy WHERE scope = ? AND state = 'allow'", WS_SCOPE).toArray().length) await wdo.syncRoomsFor(null);
    else {
      for (const { room } of rooms) await wdo.syncRoom(room);
      for (const { name } of wdo.sql.exec<{ name: string }>("SELECT name FROM commands WHERE bot = ? OR created_by = ?", m.account, m.account).toArray()) await commands.syncCommand(wdo, name);
    }
  }
}
