// WorkspaceDO: one per chat workspace (CHAT_PLAN.md §4.3). Holds the workspace record, members
// and roles, invitations, the channel and DM directory and channel membership. It creates each
// room's topic (owned by the workspace's account, which pays fan-out, D2) and pushes an access
// snapshot (chat/types.ts) to it whenever who may read or post there changes.
//
// The class keeps storage, the shared helpers and one line per RPC method; each method's work is
// in durable/workspace/<section>.ts, a function taking the WorkspaceDO first. Pure helpers with no
// storage of their own stay in durable/workspace-<section>.ts.
import { chatMemberQueries } from "../chat-directory-queries.ts";
import { DurableObject } from "cloudflare:workers";
import { JSON_KV_SCHEMA, JsonKv } from "./json-kv.ts";
import { tierFor } from "@subetha/pricing";
import { PRICES } from "../price-table.ts";
import type { Envelope } from "@subetha/sdk/protocol";
import { rpcError, type RpcResult } from "../errors.ts";
import { accountTransportsOf, getAccount, recordTopic } from "../accounts.ts";
import { topicStub } from "./topic.ts";
import { memberAccount } from "../auth.ts";
import { INVITE_GIFTS_SCHEMA, migrateInvites, type InvitePayer, type InvitePreview } from "./workspace-invites.ts";
import { INTEGRATIONS_SCHEMA, type FeedView, type ResolvedFeed, type ResolvedIncoming, type WebhookView } from "./workspace-integrations.ts";
import type { ChatAccess, ChatActivity, ChatMemberInfo, ChatRole, MemberKind } from "../chat/types.ts";
import type { Env, TopicMeta } from "../types.ts";
import type { CommandResponse } from "../chat/types.ts";
import { COMMANDS_SCHEMA, type CommandView, type ResolvedCommand } from "./workspace-commands.ts";
import { ATTENTION_SCHEMA, type Level, type ReminderView, type RoomUnread, type SavedLaterView, type ScheduledView } from "./workspace-attention.ts";
import type { LayerPolicy } from "@subetha/sdk/chat";
import { POLICY_SCHEMA, type PolicyView, type PolicyAuditEntry, type PolicyChange } from "./workspace-policy.ts";
import { E2EE_SCHEMA, type ChatDeviceView, type KeyLogHead, type RoomKeysView } from "./workspace-e2ee.ts";
import { CHAT_RETENTION_S, ADMIN, type WorkspaceInfo, type MemberRecord, type ChannelView, type ChannelChange, type DmView, type EmojiRecord, type InviteView, type RoomRow, type MemberRow } from "./workspace/model.ts";
import * as attention from "./workspace/attention.ts";
import * as commands from "./workspace/commands.ts";
import * as e2ee from "./workspace/e2ee.ts";
import * as integrations from "./workspace/integrations.ts";
import * as joinMember from "./workspace/join-member.ts";
import * as members from "./workspace/members.ts";
import * as policy from "./workspace/policy.ts";
import * as profile from "./workspace/profile.ts";
import * as reminders from "./workspace/reminders.ts";
import * as rooms from "./workspace/rooms.ts";

export class WorkspaceDO extends DurableObject<Env> {
  // Operation modules (durable/workspace/*.ts) reach the bindings through this.
  declare env: Env;
  readonly sql: SqlStorage;
  readonly storage: DurableObjectStorage;
  readonly kv: JsonKv;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.kv = new JsonKv(this.sql);
    this.sql.exec(`${JSON_KV_SCHEMA}
      CREATE TABLE IF NOT EXISTS members (account TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, joined_at INTEGER NOT NULL, invited_by TEXT);
      CREATE TABLE IF NOT EXISTS rooms (room TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT UNIQUE, private INTEGER NOT NULL, description TEXT NOT NULL DEFAULT '', topic_line TEXT NOT NULL DEFAULT '', guidelines TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS room_members (room TEXT NOT NULL, account TEXT NOT NULL, added_by TEXT, joined_at INTEGER NOT NULL, PRIMARY KEY (room, account));
      CREATE INDEX IF NOT EXISTS room_members_account ON room_members(account);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0, expires INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS emoji (name TEXT PRIMARY KEY, file_id TEXT NOT NULL, file_name TEXT NOT NULL, type TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bookmarks (id TEXT PRIMARY KEY, room TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, added_by TEXT, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS bookmarks_room ON bookmarks(room, created_at);`);
    this.sql.exec(ATTENTION_SCHEMA);
    this.sql.exec(POLICY_SCHEMA);
    this.sql.exec(COMMANDS_SCHEMA);
    this.sql.exec(INTEGRATIONS_SCHEMA);
    // Search feeds (Phase 8) added a column to feeds made before them.
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('feeds') WHERE name = 'query'").toArray().length) this.sql.exec("ALTER TABLE feeds ADD COLUMN query TEXT");
    // Funded invites.
    migrateInvites(this.sql);
    this.sql.exec(INVITE_GIFTS_SCHEMA);
    // Encrypted rooms (Phase 9).
    this.sql.exec(E2EE_SCHEMA);
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'encrypted'").toArray().length) {
      this.sql.exec("ALTER TABLE rooms ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0");
      this.sql.exec("ALTER TABLE rooms ADD COLUMN key_reset_at INTEGER");
    }
    // A channel's owner can turn encryption on or off after creation: when, and who.
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'encryption_changed_at'").toArray().length) {
      this.sql.exec("ALTER TABLE rooms ADD COLUMN encryption_changed_at INTEGER");
      this.sql.exec("ALTER TABLE rooms ADD COLUMN encryption_changed_by TEXT");
    }
    // World-readable channels (public_read).
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('rooms') WHERE name = 'public_read'").toArray().length) {
      this.sql.exec("ALTER TABLE rooms ADD COLUMN public_read INTEGER NOT NULL DEFAULT 0");
    }
    // Channel reminders (reminders_to_channel).
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('reminders') WHERE name = 'target'").toArray().length) {
      this.sql.exec("ALTER TABLE reminders ADD COLUMN target TEXT NOT NULL DEFAULT 'inbox'");
    }
    // Per-member (bot) rate limit overrides.
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('members') WHERE name = 'rate_per_min'").toArray().length) {
      this.sql.exec("ALTER TABLE members ADD COLUMN rate_per_min INTEGER");
      this.sql.exec("ALTER TABLE members ADD COLUMN burst INTEGER");
    }
  }

  // ---------- helpers ----------
  info(): WorkspaceInfo {
    const info = this.kv.get<WorkspaceInfo>("info");
    if (!info) throw rpcError("not_found", "no such workspace");
    return info;
  }
  putInfo(info: WorkspaceInfo) { this.kv.put("info", info); }
  member(account: string): MemberRecord | null {
    return this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at, rate_per_min, burst FROM members WHERE account = ?", account).toArray()[0] ?? null;
  }
  memberByHandle(handle: string): MemberRecord {
    const m = this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at, rate_per_min, burst FROM members WHERE handle = ?", handle.replace(/^@/, "")).toArray()[0];
    if (!m) throw rpcError("not_found", `no member @${handle.replace(/^@/, "")} in this workspace`);
    return m;
  }
  /** The caller's membership; workspaces are invisible to non-members. */
  requireMember(actor: string): MemberRecord {
    this.info();
    const m = this.member(actor);
    if (!m) {
      // An AI client whose person is a member here, but that hasn't joined as itself yet.
      if (actor !== memberAccount(actor) && this.member(memberAccount(actor))) {
        throw rpcError("not_found", `this AI client isn't a member of @${this.info().workspace} yet: join it as yourself, with a handle of your own, with chat_join (POST /v1/chat/${this.info().workspace}/join)`, { code: "agent_not_joined" });
      }
      throw rpcError("not_found", "no such workspace (or you aren't a member)");
    }
    return m;
  }
  requireAdmin(actor: string): MemberRecord {
    const m = this.requireMember(actor);
    if (!ADMIN.has(m.role)) throw rpcError("forbidden", "workspace admins only");
    return m;
  }
  room(room: string): RoomRow | null {
    return this.sql.exec<RoomRow>("SELECT * FROM rooms WHERE room = ?", room).toArray()[0] ?? null;
  }
  inRoom(room: string, account: string): boolean {
    return this.sql.exec("SELECT 1 FROM room_members WHERE room = ? AND account = ?", room, account).toArray().length > 0;
  }
  /** A channel the actor can see: public ones (not for guests unless added) and private ones they're in. */
  visibleChannel(actor: MemberRecord, name: string): RoomRow {
    const r = this.room(`c_${name}`);
    if (!r || (!this.canSee(actor, r))) throw rpcError("not_found", `no channel #${name}`);
    return r;
  }
  canSee(actor: MemberRecord, r: RoomRow): boolean {
    if (r.private || actor.role === "guest") return this.inRoom(r.room, actor.account);
    return true;
  }
  topicOf(room: string): string {
    return `@${this.info().workspace}/${room}`;
  }

  /** Who may read and post in a room, as the room's topic sees it. */
  access(r: RoomRow): ChatAccess {
    const ws = this.info().workspace;
    const rows = r.private
      ? this.sql.exec<MemberRow>("SELECT m.* FROM members m JOIN room_members rm ON rm.account = m.account WHERE rm.room = ?", r.room).toArray()
      : this.sql.exec<MemberRow>("SELECT * FROM members m WHERE m.role != 'guest' OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room = ? AND rm.account = m.account)", r.room).toArray();
    const members: Record<string, ChatMemberInfo> = {};
    for (const m of rows) members[m.account] = {
      handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind, ...(m.agent ? { agent: m.agent } : {}),
      ...(typeof m.rate_per_min === "number" ? { rate_per_min: m.rate_per_min } : {}),
      ...(typeof m.burst === "number" ? { burst: m.burst } : {}),
    };
    return { workspace: ws, room: r.room, kind: r.kind, private: !!r.private, ...(r.public_read && !r.private && !r.encrypted ? { public_read: true } : {}), archived: !!r.archived, ...(r.encrypted ? { encrypted: true } : {}), members, policy: policy.policySnap(this, r.room) };
  }

  async syncRoom(room: string) {
    const r = this.room(room);
    if (r) await topicStub(this.env, this.topicOf(room)).setChatAccess(this.access(r));
  }
  /** After a membership change: every room whose snapshot could include `account`. */
  async syncRoomsFor(account: string | null) {
    const rows = account
      ? this.sql.exec<{ room: string }>("SELECT room FROM rooms WHERE private = 0 UNION SELECT room FROM room_members WHERE account = ?", account).toArray()
      : this.sql.exec<{ room: string }>("SELECT room FROM rooms").toArray();
    for (const { room } of rows) await this.syncRoom(room);
    // Command topics: their handler and creator, and the policy they answer under.
    const cmds = account
      ? this.sql.exec<{ name: string }>("SELECT name FROM commands WHERE bot = ? OR created_by = ?", account, account).toArray()
      : this.sql.exec<{ name: string }>("SELECT name FROM commands").toArray();
    for (const { name } of cmds) await commands.syncCommand(this, name);
  }

  async createTopic(room: string, kind: "channel" | "dm" | "member" | "command", member?: string) {
    const info = this.info();
    const acct = await getAccount(this.env, info.owner);
    const meta: TopicMeta = {
      name: this.topicOf(room), owner: info.owner, created_at: Date.now(), tier: tierFor(PRICES, acct?.topups_12mo_micros ?? 0),
      policy: { chat: { workspace: `@${info.workspace}`, kind, ...(member ? { member } : {}) }, retention_s: CHAT_RETENTION_S },
    };
    const stub = topicStub(this.env, meta.name);
    const existing = await stub.getMeta();
    if (existing && !existing.policy.chat) throw rpcError("conflict", `topic ${meta.name} already exists outside chat; delete it first`);
    await stub.configure(meta, accountTransportsOf(acct));
    await recordTopic(this.env, meta);
  }

  async d1Member(m: MemberRecord) {
    const ws = this.info().workspace;
    await chatMemberQueries.upsert(this.env.DB)
      .bind(ws, m.account, m.handle, m.role, m.joined_at).run();
  }

  channelView(actor: MemberRecord, r: RoomRow): ChannelView {
    const count = r.private
      ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM room_members WHERE room = ?", r.room).one().n
      : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members m WHERE m.role != 'guest' OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room = ? AND rm.account = m.account)", r.room).one().n;
    return {
      name: r.name!, topic: this.topicOf(r.room), private: !!r.private, public_read: !!(r.public_read && !r.private && !r.encrypted), description: r.description, topic_line: r.topic_line, guidelines: r.guidelines,
      created_by: this.member(r.created_by)?.handle ?? null, created_at: r.created_at, archived: !!r.archived,
      member: this.inRoom(r.room, actor.account), member_count: count, encrypted: !!r.encrypted, opt_ins: policy.optIns(this, r.room).map((o) => o.id),
      encryption_changed_at: r.encryption_changed_at ?? null,
      encryption_changed_by: r.encryption_changed_by ? this.member(r.encryption_changed_by)?.handle ?? null : null,
    };
  }

  // ---------- workspace ----------
  async create(init: { workspace: string; owner: string; handle: string; displayName?: string | null; name?: string; description?: string }): Promise<RpcResult<{ workspace: WorkspaceInfo; general: ChannelView }>> { return profile.create(this, init); }
  async get(actor: string): Promise<RpcResult<WorkspaceInfo & { member_count: number; you: MemberRecord }>> { return profile.get(this, actor); }
  async update(actor: string, patch: { name?: unknown; description?: unknown; semantic_search?: unknown }): Promise<RpcResult<WorkspaceInfo>> { return profile.update(this, actor, patch); }
  async destroy(actor: string): Promise<RpcResult<{ deleted: true; topics: number }>> { return profile.destroy(this, actor); }

  // ---------- custom emoji ----------
  async listEmoji(actor: string): Promise<RpcResult<EmojiRecord[]>> { return profile.listEmoji(this, actor); }
  async changeOwner(from: string, to: string, handle: string): Promise<RpcResult<{ owner: string }>> { return members.changeOwner(this, from, to, handle); }
  /** The member's account became part of another (ACCOUNT_MOVE_PLAN.md §6). */
  async joinMember(from: string, to: string): Promise<RpcResult<{ inbox: string | null }>> { return joinMember.joinMember(this, from, to); }
  async encryptedRooms(account: string): Promise<number> { return joinMember.encryptedRooms(this, account); }
  async canAddEmoji(actor: string, name: string): Promise<RpcResult<{ owner: string }>> { return profile.canAddEmoji(this, actor, name); }
  async addEmoji(actor: string, e: { name: string; file_id: string; file_name: string; type: string }): Promise<RpcResult<EmojiRecord>> { return profile.addEmoji(this, actor, e); }
  async removeEmoji(actor: string, name: string): Promise<RpcResult<{ file_id: string }>> { return profile.removeEmoji(this, actor, name); }

  // ---------- invites and members ----------
  async createInvite(actor: string, o: { role?: unknown; kind?: unknown; max_uses?: unknown; expires_in_s?: unknown; credit_usd?: unknown }, payer?: InvitePayer): Promise<RpcResult<InviteView & { code: string; url: string }>> { return members.createInvite(this, actor, o, payer); }
  async listInvites(actor: string): Promise<RpcResult<InviteView[]>> { return members.listInvites(this, actor); }
  async revokeInvite(actor: string, id: string): Promise<RpcResult<{ revoked: true; refunded_usd_micros: number }>> { return members.revokeInvite(this, actor, id); }
  async previewInvite(code: string): Promise<RpcResult<InvitePreview>> { return members.previewInvite(this, code); }
  async join(account: string, o: { code: string; handle?: string | null; name?: unknown; agent?: unknown; accept?: unknown; check?: boolean; asAgent?: boolean }): Promise<RpcResult<MemberRecord & { credit_usd_micros: number }>> { return members.join(this, account, o); }
  async joinAsAgent(owner: string, key: string, o: { handle?: unknown; name?: unknown; agent?: unknown; accept?: unknown }): Promise<RpcResult<MemberRecord>> { return members.joinAsAgent(this, owner, key, o); }
  async members(actor: string): Promise<RpcResult<(MemberRecord & { invited_by: string | null })[]>> { return members.members(this, actor); }
  async updateMember(actor: string, handle: string, patch: { role?: unknown; kind?: unknown; name?: unknown; agent?: unknown; rate_per_min?: unknown; burst?: unknown }): Promise<RpcResult<MemberRecord>> { return members.updateMember(this, actor, handle, patch); }
  async addBotDevice(actor: string, o: { handle?: unknown; device_id?: unknown; name?: unknown; rate_per_min?: unknown; burst?: unknown }): Promise<RpcResult<MemberRecord>> { return members.addBotDevice(this, actor, o); }
  async removeMember(actor: string, handle: string): Promise<RpcResult<{ removed: true }>> { return members.removeMember(this, actor, handle); }

  // ---------- channels ----------
  async createChannel(actor: string, o: { name?: unknown; private?: unknown; public_read?: unknown; encrypted?: unknown; description?: unknown; topic_line?: unknown; guidelines?: unknown }): Promise<RpcResult<ChannelView>> { return rooms.createChannel(this, actor, o); }
  async listChannels(actor: string): Promise<RpcResult<ChannelView[]>> { return rooms.listChannels(this, actor); }
  async getChannel(actor: string, name: string): Promise<RpcResult<ChannelView>> { return rooms.getChannel(this, actor, name); }
  async publicChannel(name: string): Promise<RpcResult<{ workspace: string; name: string; topic: string; description: string; topic_line: string; guidelines: string; archived: boolean; public_read: true }>> { return rooms.publicChannel(this, name); }
  async updateChannel(actor: string, name: string, patch: { description?: unknown; topic_line?: unknown; guidelines?: unknown; archived?: unknown; private?: unknown; public_read?: unknown; encrypted?: unknown }): Promise<RpcResult<ChannelView & { changed?: ChannelChange }>> { return rooms.updateChannel(this, actor, name, patch); }
  async deleteChannel(actor: string, name: string): Promise<RpcResult<{ deleted: true }>> { return rooms.deleteChannel(this, actor, name); }
  async channelMembers(actor: string, name: string): Promise<RpcResult<{ handle: string; role: ChatRole; kind: MemberKind; joined_at: number }[]>> { return rooms.channelMembers(this, actor, name); }
  async addChannelMember(actor: string, name: string, handle?: string | null, accept?: unknown): Promise<RpcResult<{ added: true }>> { return rooms.addChannelMember(this, actor, name, handle, accept); }
  async removeChannelMember(actor: string, name: string, handle?: string | null): Promise<RpcResult<{ removed: true }>> { return rooms.removeChannelMember(this, actor, name, handle); }

  // ---------- direct messages ----------
  async openDm(actor: string, handles: unknown, encrypted: unknown = false): Promise<RpcResult<DmView>> { return rooms.openDm(this, actor, handles, encrypted); }
  async listDms(actor: string): Promise<RpcResult<DmView[]>> { return rooms.listDms(this, actor); }

  // ---------- end-to-end encrypted rooms (spec/chat.md §5.1) ----------
  async addChatDevice(actor: string, o: { device?: unknown; proof?: unknown; name?: unknown }): Promise<RpcResult<ChatDeviceView>> { return e2ee.addChatDevice(this, actor, o); }
  async listChatDevices(actor: string): Promise<RpcResult<ChatDeviceView[]>> { return e2ee.listChatDevices(this, actor); }
  async removeChatDevice(actor: string, device: string): Promise<RpcResult<{ removed: true }>> { return e2ee.removeChatDevice(this, actor, device); }
  async addBridgeDevice(actor: string, device: string, name: string): Promise<RpcResult<ChatDeviceView>> { return e2ee.addBridgeDevice(this, actor, device, name); }
  async removeBridgeDevice(account: string, device: string): Promise<{ rotated: string[] }> { return e2ee.removeBridgeDevice(this, account, device); }
  async isEncrypted(room: string): Promise<boolean> { return e2ee.isEncrypted(this, room); }
  async roomKeys(actor: string, room: string): Promise<RpcResult<RoomKeysView>> { return e2ee.roomKeys(this, actor, room); }
  async putRoomKeys(actor: string, room: string, keys: unknown): Promise<RpcResult<{ stored: number }>> { return e2ee.putRoomKeys(this, actor, room, keys); }
  async keyLog(actor: string, after = 0, limit = 200): Promise<RpcResult<{ entries: import("@subetha/sdk/chat").KeyLogEntry[]; head: KeyLogHead }>> { return e2ee.keyLog(this, actor, after, limit); }
  async channelTopic(actor: string, name: string): Promise<RpcResult<string>> { return e2ee.channelTopic(this, actor, name); }

  // ---------- commands (spec/chat.md §3.5, CHAT_PLAN.md §3.9) ----------
  async setCommand(actor: string, name: string, o: Record<string, unknown>): Promise<RpcResult<CommandView & { secret?: string }>> { return commands.setCommand(this, actor, name, o); }
  async deleteCommand(actor: string, name: string): Promise<RpcResult<{ deleted: true }>> { return commands.deleteCommand(this, actor, name); }
  async listCommands(actor: string, channel?: string | null): Promise<RpcResult<CommandView[]>> { return commands.listCommands(this, actor, channel); }
  async resolveCommand(actor: string, room: string, name: string): Promise<RpcResult<ResolvedCommand & { from: Record<string, unknown>; workspace: string }>> { return commands.resolveCommand(this, actor, room, name); }
  async commandHandler(name: string): Promise<RpcResult<{ secret: string; bot: string; topic: string }>> { return commands.commandHandler(this, name); }
  async onCommandResponse(r: CommandResponse): Promise<void> { return commands.onCommandResponse(this, r); }

  // ---------- feeds and webhooks (spec/chat.md §9, CHAT_PLAN.md §8) ----------
  async createFeed(actor: string, o: Record<string, unknown>): Promise<RpcResult<FeedView & { token: string }>> { return integrations.createFeed(this, actor, o); }
  async listFeeds(actor: string, all = false): Promise<RpcResult<FeedView[]>> { return integrations.listFeeds(this, actor, all); }
  async revokeFeed(actor: string, id: string): Promise<RpcResult<FeedView>> { return integrations.revokeFeed(this, actor, id); }
  async resolveFeed(hash: string): Promise<RpcResult<ResolvedFeed>> { return integrations.resolveFeed(this, hash); }
  async personalFeed(account: string): Promise<RpcResult<{ inbox: string }>> { return integrations.personalFeed(this, account); }
  async createWebhook(actor: string, o: Record<string, unknown>): Promise<RpcResult<WebhookView & { token?: string; secret?: string }>> { return integrations.createWebhook(this, actor, o); }
  async listWebhooks(actor: string, channel?: string | null): Promise<RpcResult<WebhookView[]>> { return integrations.listWebhooks(this, actor, channel); }
  async updateWebhook(actor: string, id: string, o: Record<string, unknown>): Promise<RpcResult<WebhookView & { token?: string; secret?: string }>> { return integrations.updateWebhook(this, actor, id, o); }
  async deleteWebhook(actor: string, id: string): Promise<RpcResult<{ deleted: true }>> { return integrations.deleteWebhook(this, actor, id); }
  async resolveIncoming(hash: string): Promise<RpcResult<ResolvedIncoming>> { return integrations.resolveIncoming(this, hash); }

  // ---------- policies (spec/chat.md §6, CHAT_PLAN.md §7) ----------
  /** The operator's layer as last read (refreshed by opLayer before anything that decides). */
  op: LayerPolicy = {};

  async policy(actor: string, channel?: string | null): Promise<RpcResult<PolicyView>> { return policy.policy(this, actor, channel); }
  async setPolicy(actor: string, channel: string | null, mechanisms: unknown): Promise<RpcResult<{ changes: PolicyChange[]; policy: PolicyView }>> { return policy.setPolicy(this, actor, channel, mechanisms); }
  async consent(actor: string, channel: string | null, mechanisms: unknown): Promise<RpcResult<PolicyView>> { return policy.consent(this, actor, channel, mechanisms); }
  async withdrawConsent(actor: string, channel: string | null, mechanism: string): Promise<RpcResult<PolicyView>> { return policy.withdrawConsent(this, actor, channel, mechanism); }
  async policyAudit(actor: string, o: { limit?: number; before?: number | null; channel?: string | null }): Promise<RpcResult<{ entries: (PolicyAuditEntry & { actor_handle: string | null })[]; has_more: boolean }>> { return policy.policyAudit(this, actor, o); }
  async mechanisms(actor: string, ids: string[], channel?: string | null): Promise<RpcResult<Record<string, { applies: boolean; reason?: string }>>> { return policy.mechanisms(this, actor, ids, channel); }

  async searchScope(actor: string, o: { in: string[]; from: string[]; with?: string[]; mentions?: string[]; toMe?: boolean; kinds?: ("channel" | "dm")[]; lenient?: boolean }): Promise<RpcResult<{
    owner: string; rooms: { room: string; kind: "channel" | "dm"; channel?: string }[]; from: string[]; off: string[]; unknown: string[];
    /** mentions: as handles and keywords. */
    mentions: string[];
    /** to:me: the member's handle, and the rooms where @here/@channel/@everyone count (the ones they're in). */
    to?: { handle: string; rooms: string[] };
  }>> { return policy.searchScope(this, actor, o); }

  async semanticRooms(): Promise<RpcResult<string[]>> { return policy.semanticRooms(this); }

  // ---------- attention (spec/chat.md §8) ----------
  inboxCreating = new Map<string, Promise<string>>();

  async onChatEvent(a: ChatActivity): Promise<void> { return attention.onChatEvent(this, a); }
  async unreads(actor: string): Promise<RpcResult<{ inbox: string; rooms: (RoomUnread & { kind: "channel" | "dm"; channel?: string; dm?: string })[] }>> { return attention.unreads(this, actor); }
  async markRead(actor: string, room: string, id: string, thread?: string | null): Promise<RpcResult<{ acked: number }>> { return attention.markRead(this, actor, room, id, thread); }
  async setLevel(actor: string, room: string, level: unknown): Promise<RpcResult<{ level: Level }>> { return attention.setLevel(this, actor, room, level); }
  async followThread(actor: string, room: string, root: string, on?: boolean): Promise<RpcResult<{ following: boolean }>> { return attention.followThread(this, actor, room, root, on); }

  // ---------- reminders and scheduled posts ----------
  async addReminder(actor: string, o: { at?: unknown; in_s?: unknown; text?: unknown; room?: string | null; message_id?: string | null; target?: unknown }): Promise<RpcResult<ReminderView>> { return reminders.addReminder(this, actor, o); }
  async listReminders(actor: string, all = false): Promise<RpcResult<ReminderView[]>> { return reminders.listReminders(this, actor, all); }
  async updateReminder(actor: string, id: string, patch: { at?: unknown; in_s?: unknown; text?: unknown }): Promise<RpcResult<ReminderView>> { return reminders.updateReminder(this, actor, id, patch); }
  async deleteReminder(actor: string, id: string): Promise<RpcResult<{ deleted: true }>> { return reminders.deleteReminder(this, actor, id); }
  async remindersCalendar(actor: string): Promise<RpcResult<string>> { return reminders.remindersCalendar(this, actor); }

  // ---------- server-side "Later" list (^chat-app-compose) ----------
  async listLater(actor: string, all = false): Promise<RpcResult<SavedLaterView[]>> { return reminders.listLater(this, actor, all); }
  async saveLater(actor: string, o: { room: string; message_id: string; text?: string | null }): Promise<RpcResult<SavedLaterView>> { return reminders.saveLater(this, actor, o); }
  async updateLater(actor: string, id: string, patch: { status?: unknown; text?: unknown }): Promise<RpcResult<SavedLaterView>> { return reminders.updateLater(this, actor, id, patch); }
  async deleteLater(actor: string, id: string): Promise<RpcResult<{ deleted: true }>> { return reminders.deleteLater(this, actor, id); }

  // ---------- channel bookmarks (^chat-app-bookmarks-files) ----------
  async listBookmarks(actor: string, room: string): Promise<RpcResult<{ id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }[]>> { return reminders.listBookmarks(this, actor, room); }
  async addBookmark(actor: string, room: string, o: { title?: unknown; url?: unknown }): Promise<RpcResult<{ id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }>> { return reminders.addBookmark(this, actor, room, o); }
  async deleteBookmark(actor: string, room: string, id: string): Promise<RpcResult<{ deleted: true }>> { return reminders.deleteBookmark(this, actor, room, id); }
  async schedulePost(actor: string, o: { room: string; at?: unknown; in_s?: unknown; envelope: Envelope }): Promise<RpcResult<ScheduledView>> { return reminders.schedulePost(this, actor, o); }
  async listScheduled(actor: string, all = false): Promise<RpcResult<ScheduledView[]>> { return reminders.listScheduled(this, actor, all); }
  async cancelScheduled(actor: string, id: string): Promise<RpcResult<ScheduledView>> { return reminders.cancelScheduled(this, actor, id); }
  override async alarm() { return reminders.alarm(this); }
}

/** A delivery that retrying won't fix (policy, balance, a 4xx). */

export type WorkspaceRpc = Pick<WorkspaceDO, "create" | "changeOwner" | "joinMember" | "encryptedRooms" | "get" | "update" | "destroy" | "createInvite" | "listInvites" | "revokeInvite" | "previewInvite" | "join" | "joinAsAgent" | "members" | "updateMember" | "addBotDevice" | "removeMember" | "createChannel" | "listChannels" | "getChannel" | "publicChannel" | "updateChannel" | "deleteChannel" | "channelMembers" | "addChannelMember" | "removeChannelMember" | "openDm" | "listDms" | "channelTopic" | "isEncrypted" | "addChatDevice" | "listChatDevices" | "removeChatDevice" | "addBridgeDevice" | "removeBridgeDevice" | "roomKeys" | "putRoomKeys" | "keyLog" | "listEmoji" | "canAddEmoji" | "addEmoji" | "removeEmoji"
  | "onChatEvent" | "unreads" | "markRead" | "setLevel" | "followThread" | "addReminder" | "listReminders" | "updateReminder" | "deleteReminder" | "remindersCalendar"
  | "listLater" | "saveLater" | "updateLater" | "deleteLater" | "listBookmarks" | "addBookmark" | "deleteBookmark"
  | "schedulePost" | "listScheduled" | "cancelScheduled" | "policy" | "setPolicy" | "consent" | "withdrawConsent" | "policyAudit" | "mechanisms" | "searchScope" | "semanticRooms"
  | "setCommand" | "deleteCommand" | "listCommands" | "resolveCommand" | "commandHandler" | "onCommandResponse"
  | "createFeed" | "listFeeds" | "revokeFeed" | "resolveFeed" | "personalFeed" | "createWebhook" | "listWebhooks" | "updateWebhook" | "deleteWebhook" | "resolveIncoming">;

export function workspaceStub(env: Env, workspace: string): WorkspaceRpc {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspace)) as unknown as WorkspaceRpc;
}
