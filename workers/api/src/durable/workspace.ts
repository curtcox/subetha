// WorkspaceDO: one per chat workspace (CHAT_PLAN.md §4.3). Holds the workspace record, members
// and roles, invitations, the channel and DM directory and channel membership. It creates each
// room's topic (owned by the workspace's account, which pays fan-out, D2) and pushes an access
// snapshot (chat/types.ts) to it whenever who may read or post there changes.
import { DurableObject } from "cloudflare:workers";
import { CHANNEL_NAME_RE, dmTopic, memberTopic, MENTION_KEYWORDS, WORKSPACE_RE } from "@subetha/sdk/chat";
import { tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { ULID_RE, ulid, type Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../errors.ts";
import { accountTransportsOf, getAccount, recordTopic } from "../accounts.ts";
import { deleteTopicAttachments } from "../attachments.ts";
import { emojiTopic, uploadsTopic } from "../chat/media.ts";
import { randomBase32, sha256Hex } from "../crypto.ts";
import { topicStub } from "./topic.ts";
import { CHAT_ROLES, MEMBER_KINDS, type ChatAccess, type ChatActivity, type ChatMemberInfo, type ChatRole, type MemberKind } from "../chat/types.ts";
import type { Caller, Env, PublishInput, TopicMeta } from "../types.ts";
import {
  ATTENTION_SCHEMA, ATTENTION_TABLES, LEVELS, MAX_AHEAD_S, MAX_REMINDERS, MAX_SCHEDULED, REASON_PRIORITY, autoFollow, isFollowing, logActivity, markRead,
  messageUrl, nextDue, notificationTitle, recipients, remindersIcs, setFollow, unreadFor,
  type Level, type Reason, type ReminderView, type RoomUnread, type ScheduledView,
} from "./workspace-attention.ts";

const PRICES = prices as unknown as PriceTable;
/** Phase 1 keeps every member in each public channel's snapshot, so workspaces are bounded. */
export const MAX_MEMBERS = 1000;
export const MAX_ROOMS = 500;
/** Chat history stays in the channel's topic for the longest retention a topic allows. */
export const CHAT_RETENTION_S = 30 * 86400;
const MAX_TEXT = { name: 128, description: 1024, topic_line: 256, guidelines: 8192, agent: 256 };
const ADMIN: ReadonlySet<string> = new Set(["owner", "admin"]);

export interface WorkspaceInfo { workspace: string; owner: string; name: string; description: string; created_at: number }
export interface MemberRecord { account: string; handle: string; name: string | null; role: ChatRole; kind: MemberKind; agent: string | null; joined_at: number }
export interface RoomRecord {
  room: string; kind: "channel" | "dm"; name: string | null; private: boolean; description: string; topic_line: string; guidelines: string;
  created_by: string; created_at: number; archived: boolean;
}
export interface ChannelView {
  name: string; topic: string; private: boolean; description: string; topic_line: string; guidelines: string;
  created_by: string | null; created_at: number; archived: boolean; member: boolean; member_count: number;
}
export interface DmView { id: string; topic: string; members: string[]; created_at: number }
export interface EmojiRecord { name: string; file_id: string; file_name: string; type: string; created_by: string | null; created_at: number }
/** Custom emoji per workspace (CHAT_PLAN §3.5, decision C5). */
export const MAX_EMOJI = 500;
export interface InviteView { id: string; role: ChatRole; kind: MemberKind; max_uses: number | null; uses: number; expires: number | null; created_by: string | null; created_at: number; revoked: boolean }

type RoomRow = { room: string; kind: "channel" | "dm"; name: string | null; private: number; description: string; topic_line: string; guidelines: string; created_by: string; created_at: number; archived: number };
type MemberRow = { account: string; handle: string; name: string | null; role: ChatRole; kind: MemberKind; agent: string | null; joined_at: number };
type InviteRow = { id: string; hash: string; role: ChatRole; kind: MemberKind; max_uses: number | null; uses: number; expires: number | null; created_by: string; created_at: number; revoked: number };

const text = (field: keyof typeof MAX_TEXT, v: unknown): string => {
  if (typeof v !== "string" || [...v].length > MAX_TEXT[field]) throw rpcError("bad_request", `${field} must be a string of at most ${MAX_TEXT[field]} characters`);
  return v;
};

function checkMemberHandle(h: unknown): string {
  if (typeof h !== "string" || !WORKSPACE_RE.test(h)) throw rpcError("bad_request", "member handle must match [a-z0-9][a-z0-9-]{0,38} (no trailing dash)");
  if ((MENTION_KEYWORDS as readonly string[]).includes(h)) throw rpcError("conflict", `@${h} is a mention keyword`);
  return h;
}

export class WorkspaceDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (account TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL, kind TEXT NOT NULL, agent TEXT, joined_at INTEGER NOT NULL, invited_by TEXT);
      CREATE TABLE IF NOT EXISTS rooms (room TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT UNIQUE, private INTEGER NOT NULL, description TEXT NOT NULL DEFAULT '', topic_line TEXT NOT NULL DEFAULT '', guidelines TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS room_members (room TEXT NOT NULL, account TEXT NOT NULL, added_by TEXT, joined_at INTEGER NOT NULL, PRIMARY KEY (room, account));
      CREATE INDEX IF NOT EXISTS room_members_account ON room_members(account);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0, expires INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS emoji (name TEXT PRIMARY KEY, file_id TEXT NOT NULL, file_name TEXT NOT NULL, type TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);`);
    this.sql.exec(ATTENTION_SCHEMA);
  }

  // ---------- helpers ----------
  private info(): WorkspaceInfo {
    const r = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = 'info'").toArray()[0];
    if (!r) throw rpcError("not_found", "no such workspace");
    return JSON.parse(r.v) as WorkspaceInfo;
  }
  private putInfo(i: WorkspaceInfo) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES ('info', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(i));
  }
  private member(account: string): MemberRecord | null {
    return this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at FROM members WHERE account = ?", account).toArray()[0] ?? null;
  }
  private memberByHandle(handle: string): MemberRecord {
    const m = this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at FROM members WHERE handle = ?", handle.replace(/^@/, "")).toArray()[0];
    if (!m) throw rpcError("not_found", `no member @${handle.replace(/^@/, "")} in this workspace`);
    return m;
  }
  /** The caller's membership; workspaces are invisible to non-members. */
  private requireMember(actor: string): MemberRecord {
    this.info();
    const m = this.member(actor);
    if (!m) throw rpcError("not_found", "no such workspace (or you aren't a member)");
    return m;
  }
  private requireAdmin(actor: string): MemberRecord {
    const m = this.requireMember(actor);
    if (!ADMIN.has(m.role)) throw rpcError("forbidden", "workspace admins only");
    return m;
  }
  private room(room: string): RoomRow | null {
    return this.sql.exec<RoomRow>("SELECT * FROM rooms WHERE room = ?", room).toArray()[0] ?? null;
  }
  private inRoom(room: string, account: string): boolean {
    return this.sql.exec("SELECT 1 FROM room_members WHERE room = ? AND account = ?", room, account).toArray().length > 0;
  }
  /** A channel the actor can see: public ones (not for guests unless added) and private ones they're in. */
  private visibleChannel(actor: MemberRecord, name: string): RoomRow {
    const r = this.room(`c_${name}`);
    if (!r || (!this.canSee(actor, r))) throw rpcError("not_found", `no channel #${name}`);
    return r;
  }
  private canSee(actor: MemberRecord, r: RoomRow): boolean {
    if (r.private || actor.role === "guest") return this.inRoom(r.room, actor.account);
    return true;
  }
  private topicOf(room: string): string {
    return `@${this.info().workspace}/${room}`;
  }

  /** Who may read and post in a room, as the room's topic sees it. */
  private access(r: RoomRow): ChatAccess {
    const ws = this.info().workspace;
    const rows = r.private
      ? this.sql.exec<MemberRow>("SELECT m.* FROM members m JOIN room_members rm ON rm.account = m.account WHERE rm.room = ?", r.room).toArray()
      : this.sql.exec<MemberRow>("SELECT * FROM members m WHERE m.role != 'guest' OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room = ? AND rm.account = m.account)", r.room).toArray();
    const members: Record<string, ChatMemberInfo> = {};
    for (const m of rows) members[m.account] = { handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind, ...(m.agent ? { agent: m.agent } : {}) };
    return { workspace: ws, room: r.room, kind: r.kind, private: !!r.private, archived: !!r.archived, members };
  }

  private async syncRoom(room: string) {
    const r = this.room(room);
    if (r) await topicStub(this.env, this.topicOf(room)).setChatAccess(this.access(r));
  }
  /** After a membership change: every room whose snapshot could include `account`. */
  private async syncRoomsFor(account: string | null) {
    const rows = account
      ? this.sql.exec<{ room: string }>("SELECT room FROM rooms WHERE private = 0 UNION SELECT room FROM room_members WHERE account = ?", account).toArray()
      : this.sql.exec<{ room: string }>("SELECT room FROM rooms").toArray();
    for (const { room } of rows) await this.syncRoom(room);
  }

  private async createTopic(room: string, kind: "channel" | "dm" | "member", member?: string) {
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

  private async d1Member(m: MemberRecord) {
    const ws = this.info().workspace;
    await this.env.DB.prepare("INSERT INTO chat_members (workspace, account_id, handle, role, joined_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace, account_id) DO UPDATE SET handle = excluded.handle, role = excluded.role")
      .bind(ws, m.account, m.handle, m.role, m.joined_at).run();
  }

  private channelView(actor: MemberRecord, r: RoomRow): ChannelView {
    const count = r.private
      ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM room_members WHERE room = ?", r.room).one().n
      : this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members m WHERE m.role != 'guest' OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room = ? AND rm.account = m.account)", r.room).one().n;
    return {
      name: r.name!, topic: this.topicOf(r.room), private: !!r.private, description: r.description, topic_line: r.topic_line, guidelines: r.guidelines,
      created_by: this.member(r.created_by)?.handle ?? null, created_at: r.created_at, archived: !!r.archived,
      member: this.inRoom(r.room, actor.account), member_count: count,
    };
  }

  // ---------- workspace ----------
  /** Creates the workspace (owner = the handle's account) with a public #general. */
  async create(init: { workspace: string; owner: string; handle: string; displayName?: string | null; name?: string; description?: string }): Promise<RpcResult<{ workspace: WorkspaceInfo; general: ChannelView }>> {
    return asResult(async () => {
      if (this.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) throw rpcError("conflict", "workspace already exists");
      const info: WorkspaceInfo = { workspace: init.workspace, owner: init.owner, name: init.name === undefined ? init.workspace : text("name", init.name), description: init.description === undefined ? "" : text("description", init.description), created_at: Date.now() };
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.putInfo(info);
        this.sql.exec("INSERT INTO members (account, handle, name, role, kind, joined_at) VALUES (?, ?, ?, 'owner', 'human', ?)", init.owner, init.handle, init.displayName ?? null, now);
        this.sql.exec("INSERT INTO rooms (room, kind, name, private, created_by, created_at, description) VALUES ('c_general', 'channel', 'general', 0, ?, ?, 'Everyone in the workspace')", init.owner, now);
        this.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", init.owner, init.owner, now);
      });
      await this.env.DB.prepare("INSERT INTO chat_workspaces (handle, owner_account_id, created_at) VALUES (?, ?, ?)").bind(info.workspace, info.owner, now).run();
      await this.d1Member(this.member(init.owner)!);
      await this.createTopic("c_general", "channel");
      await this.syncRoom("c_general");
      return { workspace: info, general: this.channelView(this.member(init.owner)!, this.room("c_general")!) };
    });
  }

  async get(actor: string): Promise<RpcResult<WorkspaceInfo & { member_count: number; you: MemberRecord }>> {
    return asResult(async () => {
      const you = this.requireMember(actor);
      const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n;
      return { ...this.info(), member_count: n, you };
    });
  }

  async update(actor: string, patch: { name?: unknown; description?: unknown }): Promise<RpcResult<WorkspaceInfo>> {
    return asResult(async () => {
      this.requireAdmin(actor);
      const info = this.info();
      if (patch.name !== undefined) info.name = text("name", patch.name);
      if (patch.description !== undefined) info.description = text("description", patch.description);
      this.putInfo(info);
      return info;
    });
  }

  /** Deletes the workspace: every room's topic and its history, members and invites. Owner only. */
  async destroy(actor: string): Promise<RpcResult<{ deleted: true; topics: number }>> {
    return asResult(async () => {
      const m = this.requireMember(actor);
      if (m.role !== "owner") throw rpcError("forbidden", "only the workspace owner can delete it");
      const info = this.info();
      const rooms = this.sql.exec<{ room: string }>("SELECT room FROM rooms").toArray();
      for (const { room } of rooms) await this.dropTopic(room);
      for (const { topic } of this.sql.exec<{ topic: string }>("SELECT topic FROM inboxes").toArray()) await this.dropTopic(topic.slice(topic.indexOf("/") + 1));
      // Custom emoji and uploads not yet posted live outside the rooms' topics.
      await deleteTopicAttachments(this.env, emojiTopic(info.workspace));
      await deleteTopicAttachments(this.env, uploadsTopic(info.workspace));
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM chat_members WHERE workspace = ?").bind(info.workspace),
        this.env.DB.prepare("DELETE FROM chat_workspaces WHERE handle = ?").bind(info.workspace),
      ]);
      this.ctx.storage.transactionSync(() => {
        for (const t of ["kv", "members", "rooms", "room_members", "invites", "emoji", ...ATTENTION_TABLES]) this.sql.exec(`DELETE FROM ${t}`);
      });
      await this.ctx.storage.deleteAlarm();
      return { deleted: true as const, topics: rooms.length };
    });
  }

  // ---------- custom emoji ----------

  async listEmoji(actor: string): Promise<RpcResult<EmojiRecord[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec<EmojiRecord & Record<string, SqlStorageValue>>("SELECT e.name, e.file_id, e.file_name, e.type, m.handle AS created_by, e.created_at FROM emoji e LEFT JOIN members m ON m.account = e.created_by ORDER BY e.name").toArray();
    });
  }

  /**
   * Who may add custom emoji, checked before the image is stored: members, admins and the owner
   * (not guests or bots; mechanism custom_emoji_upload). Returns the account that will own the
   * file (the workspace owner, who pays its downloads).
   */
  async canAddEmoji(actor: string, name: string): Promise<RpcResult<{ owner: string }>> {
    return asResult(async () => {
      const m = this.requireMember(actor);
      if (m.role === "guest" || m.role === "bot") throw rpcError("forbidden", "guests and bots can't add custom emoji");
      if (this.sql.exec("SELECT 1 FROM emoji WHERE name = ?", name).toArray().length) throw rpcError("conflict", `:${name}: already exists in this workspace`);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM emoji").one().n >= MAX_EMOJI) throw rpcError("conflict", `a workspace has at most ${MAX_EMOJI} custom emoji`);
      return { owner: this.info().owner };
    });
  }

  async addEmoji(actor: string, e: { name: string; file_id: string; file_name: string; type: string }): Promise<RpcResult<EmojiRecord>> {
    return asResult(async () => {
      const m = this.requireMember(actor);
      if (m.role === "guest" || m.role === "bot") throw rpcError("forbidden", "guests and bots can't add custom emoji");
      if (this.sql.exec("SELECT 1 FROM emoji WHERE name = ?", e.name).toArray().length) throw rpcError("conflict", `:${e.name}: already exists in this workspace`);
      const created_at = Math.floor(Date.now() / 1000);
      this.sql.exec("INSERT INTO emoji (name, file_id, file_name, type, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", e.name, e.file_id, e.file_name, e.type, actor, created_at);
      return { ...e, created_by: m.handle, created_at };
    });
  }

  /** Removes a custom emoji: its creator or an admin. Returns the file to delete. */
  async removeEmoji(actor: string, name: string): Promise<RpcResult<{ file_id: string }>> {
    return asResult(async () => {
      const m = this.requireMember(actor);
      const e = this.sql.exec<{ file_id: string; created_by: string }>("SELECT file_id, created_by FROM emoji WHERE name = ?", name).toArray()[0];
      if (!e) throw rpcError("not_found", `no custom emoji :${name}:`);
      if (e.created_by !== actor && !ADMIN.has(m.role)) throw rpcError("forbidden", "only its creator or an admin can remove a custom emoji");
      this.sql.exec("DELETE FROM emoji WHERE name = ?", name);
      return { file_id: e.file_id };
    });
  }

  private async dropTopic(room: string) {
    const name = this.topicOf(room);
    await topicStub(this.env, name).destroy();
    await deleteTopicAttachments(this.env, name);
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM subscriptions WHERE topic = ?").bind(name),
      this.env.DB.prepare("DELETE FROM topics WHERE name = ?").bind(name),
    ]);
  }

  // ---------- invites and members ----------
  async createInvite(actor: string, o: { role?: unknown; kind?: unknown; max_uses?: unknown; expires_in_s?: unknown }): Promise<RpcResult<InviteView & { code: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const role = (o.role ?? "member") as ChatRole;
      if (!CHAT_ROLES.includes(role) || role === "owner") throw rpcError("bad_request", "role must be admin, member, guest or bot");
      if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "guests and bots can't invite");
      if ((role === "admin" || role === "bot") && !ADMIN.has(me.role)) throw rpcError("forbidden", `only admins can invite a ${role}`);
      const kind = (o.kind ?? (role === "bot" ? "bot" : "human")) as MemberKind;
      if (!MEMBER_KINDS.includes(kind)) throw rpcError("bad_request", "kind must be human, bot or agent");
      const maxUses = o.max_uses === undefined || o.max_uses === null ? null : Number(o.max_uses);
      if (maxUses !== null && !(Number.isSafeInteger(maxUses) && maxUses >= 1 && maxUses <= 10_000)) throw rpcError("bad_request", "max_uses must be 1–10000");
      const ttl = o.expires_in_s === undefined || o.expires_in_s === null ? 7 * 86400 : Number(o.expires_in_s);
      if (!(Number.isSafeInteger(ttl) && ttl >= 60 && ttl <= 90 * 86400)) throw rpcError("bad_request", "expires_in_s must be 60 s to 90 days");
      const code = `inv_${randomBase32(20)}`;
      const row: InviteRow = { id: `invite_${ulid()}`, hash: await sha256Hex(code), role, kind, max_uses: maxUses, uses: 0, expires: Math.floor(Date.now() / 1000) + ttl, created_by: actor, created_at: Date.now(), revoked: 0 };
      this.sql.exec("INSERT INTO invites (id, hash, role, kind, max_uses, uses, expires, created_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)", row.id, row.hash, role, kind, maxUses, row.expires, actor, row.created_at);
      return { ...this.inviteView(row), code };
    });
  }

  private inviteView(r: InviteRow): InviteView {
    return { id: r.id, role: r.role, kind: r.kind, max_uses: r.max_uses, uses: r.uses, expires: r.expires, created_by: this.member(r.created_by)?.handle ?? null, created_at: r.created_at, revoked: !!r.revoked };
  }

  async listInvites(actor: string): Promise<RpcResult<InviteView[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const rows = ADMIN.has(me.role)
        ? this.sql.exec<InviteRow>("SELECT * FROM invites ORDER BY created_at DESC").toArray()
        : this.sql.exec<InviteRow>("SELECT * FROM invites WHERE created_by = ? ORDER BY created_at DESC", actor).toArray();
      return rows.map((r) => this.inviteView(r));
    });
  }

  async revokeInvite(actor: string, id: string): Promise<RpcResult<{ revoked: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.sql.exec<InviteRow>("SELECT * FROM invites WHERE id = ?", id).toArray()[0];
      if (!r || (r.created_by !== actor && !ADMIN.has(me.role))) throw rpcError("not_found", "no such invite");
      this.sql.exec("UPDATE invites SET revoked = 1 WHERE id = ?", id);
      return { revoked: true as const };
    });
  }

  /** Redeems an invite code. `handle` defaults to the account's own handle. */
  async join(account: string, o: { code: string; handle?: string | null; name?: unknown; agent?: unknown }): Promise<RpcResult<MemberRecord>> {
    return asResult(async () => {
      this.info();
      const hash = await sha256Hex(String(o.code ?? ""));
      const inv = this.sql.exec<InviteRow>("SELECT * FROM invites WHERE hash = ?", hash).toArray()[0];
      const now = Math.floor(Date.now() / 1000);
      if (!inv || inv.revoked || (inv.expires !== null && inv.expires < now) || (inv.max_uses !== null && inv.uses >= inv.max_uses)) {
        throw rpcError("not_found", "invite code is invalid, used up, revoked or expired");
      }
      if (this.member(account)) throw rpcError("conflict", "already a member of this workspace");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n >= MAX_MEMBERS) throw rpcError("conflict", `this workspace has reached ${MAX_MEMBERS} members`);
      if (!o.handle) throw rpcError("bad_request", "pick a member handle (your account has none): {\"handle\": \"…\"}");
      const handle = checkMemberHandle(o.handle);
      if (this.sql.exec("SELECT 1 FROM members WHERE handle = ?", handle).toArray().length) throw rpcError("conflict", `@${handle} is taken in this workspace; pass another handle`);
      const name = o.name === undefined || o.name === null ? null : text("name", o.name);
      const agent = o.agent === undefined || o.agent === null ? null : text("agent", o.agent);
      const rec: MemberRecord = { account, handle, name, role: inv.role, kind: inv.kind, agent, joined_at: Date.now() };
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", account, handle, name, rec.role, rec.kind, agent, rec.joined_at, inv.created_by);
        this.sql.exec("UPDATE invites SET uses = uses + 1 WHERE id = ?", inv.id);
        // Everyone but guests joins #general.
        if (rec.role !== "guest" && this.room("c_general")) this.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", account, inv.created_by, rec.joined_at);
      });
      await this.d1Member(rec);
      await this.syncRoomsFor(account);
      return rec;
    });
  }

  async members(actor: string): Promise<RpcResult<MemberRecord[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at FROM members ORDER BY handle").toArray();
    });
  }

  /** Members change their own name and agent label; admins change roles and kinds. */
  async updateMember(actor: string, handle: string, patch: { role?: unknown; kind?: unknown; name?: unknown; agent?: unknown }): Promise<RpcResult<MemberRecord>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const m = this.memberByHandle(handle);
      const self = m.account === actor;
      if (!self && !ADMIN.has(me.role)) throw rpcError("forbidden", "you can only change your own profile");
      const next = { ...m };
      if (patch.name !== undefined) next.name = patch.name === null ? null : text("name", patch.name);
      if (patch.agent !== undefined) next.agent = patch.agent === null ? null : text("agent", patch.agent);
      if (patch.role !== undefined && patch.role !== m.role) {
        if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change roles");
        if (m.role === "owner" || patch.role === "owner") throw rpcError("forbidden", "the owner's role can't change");
        if (!CHAT_ROLES.includes(patch.role as ChatRole)) throw rpcError("bad_request", "role must be admin, member, guest or bot");
        next.role = patch.role as ChatRole;
      }
      if (patch.kind !== undefined && patch.kind !== m.kind) {
        if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change how a member is labelled");
        if (!MEMBER_KINDS.includes(patch.kind as MemberKind)) throw rpcError("bad_request", "kind must be human, bot or agent");
        next.kind = patch.kind as MemberKind;
      }
      this.sql.exec("UPDATE members SET name = ?, agent = ?, role = ?, kind = ? WHERE account = ?", next.name, next.agent, next.role, next.kind, m.account);
      await this.d1Member(next);
      await this.syncRoomsFor(m.role === "guest" || next.role === "guest" ? null : m.account);
      return next;
    });
  }

  /** Leave (yourself) or remove (admins). The owner can't leave; delete the workspace instead. */
  async removeMember(actor: string, handle: string): Promise<RpcResult<{ removed: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const m = this.memberByHandle(handle);
      if (m.account !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins remove members");
      if (m.role === "owner") throw rpcError("forbidden", "the owner can't leave; delete the workspace instead");
      const rooms = this.sql.exec<{ room: string }>("SELECT room FROM rooms WHERE private = 0 UNION SELECT room FROM room_members WHERE account = ?", m.account).toArray();
      const inbox = this.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", m.account).toArray()[0]?.topic;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM members WHERE account = ?", m.account);
        this.sql.exec("DELETE FROM room_members WHERE account = ?", m.account);
        for (const t of ["room_prefs", "read_cursors", "thread_follows", "notifications", "inboxes", "reminders", "scheduled"]) this.sql.exec(`DELETE FROM ${t} WHERE account = ?`, m.account);
      });
      await this.env.DB.prepare("DELETE FROM chat_members WHERE workspace = ? AND account_id = ?").bind(this.info().workspace, m.account).run();
      // Their inbox, and the endpoints they routed it to, go with them.
      if (inbox) await this.dropTopic(inbox.slice(inbox.indexOf("/") + 1));
      for (const { room } of rooms) await this.syncRoom(room);
      return { removed: true as const };
    });
  }

  // ---------- channels ----------
  async createChannel(actor: string, o: { name?: unknown; private?: unknown; description?: unknown; topic_line?: unknown; guidelines?: unknown }): Promise<RpcResult<ChannelView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      if (me.role === "guest") throw rpcError("forbidden", "guests can't create channels");
      if (typeof o.name !== "string" || !CHANNEL_NAME_RE.test(o.name)) throw rpcError("bad_request", "channel name must match [a-z]([a-z0-9_-]{0,60}[a-z0-9])?");
      if (o.private !== undefined && typeof o.private !== "boolean") throw rpcError("bad_request", "private must be a boolean");
      const room = `c_${o.name}`;
      if (this.room(room)) throw rpcError("conflict", `#${o.name} already exists`);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms").one().n >= MAX_ROOMS) throw rpcError("conflict", `this workspace has reached ${MAX_ROOMS} channels and DMs`);
      const description = o.description === undefined ? "" : text("description", o.description);
      const topicLine = o.topic_line === undefined ? "" : text("topic_line", o.topic_line);
      const guidelines = o.guidelines === undefined ? "" : text("guidelines", o.guidelines);
      await this.createTopicFor(room, "channel", () => {
        const now = Date.now();
        this.sql.exec("INSERT INTO rooms (room, kind, name, private, description, topic_line, guidelines, created_by, created_at) VALUES (?, 'channel', ?, ?, ?, ?, ?, ?, ?)", room, o.name, o.private ? 1 : 0, description, topicLine, guidelines, actor, now);
        this.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", room, actor, actor, now);
      });
      return this.channelView(me, this.room(room)!);
    });
  }

  /** Creates the room's topic, then records the room; a failure leaves no half-made room. */
  private async createTopicFor(room: string, kind: "channel" | "dm", record: () => void) {
    await this.createTopic(room, kind);
    this.ctx.storage.transactionSync(record);
    await this.syncRoom(room);
  }

  async listChannels(actor: string): Promise<RpcResult<ChannelView[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      return this.sql.exec<RoomRow>("SELECT * FROM rooms WHERE kind = 'channel' ORDER BY name").toArray().filter((r) => this.canSee(me, r)).map((r) => this.channelView(me, r));
    });
  }

  async getChannel(actor: string, name: string): Promise<RpcResult<ChannelView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      return this.channelView(me, this.visibleChannel(me, name));
    });
  }

  /** Channel resources (description, topic line, guidelines) and archiving: its creator or an admin. */
  async updateChannel(actor: string, name: string, patch: { description?: unknown; topic_line?: unknown; guidelines?: unknown; archived?: unknown; private?: unknown }): Promise<RpcResult<ChannelView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.visibleChannel(me, name);
      if (r.created_by !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only the channel's creator or an admin can change it");
      if (patch.private !== undefined && patch.private !== !!r.private) throw rpcError("bad_request", "a channel's privacy is fixed when it is created");
      if (patch.archived !== undefined && typeof patch.archived !== "boolean") throw rpcError("bad_request", "archived must be a boolean");
      if (patch.archived === true && r.room === "c_general") throw rpcError("forbidden", "#general can't be archived");
      const next = {
        description: patch.description === undefined ? r.description : text("description", patch.description),
        topic_line: patch.topic_line === undefined ? r.topic_line : text("topic_line", patch.topic_line),
        guidelines: patch.guidelines === undefined ? r.guidelines : text("guidelines", patch.guidelines),
        archived: patch.archived === undefined ? r.archived : patch.archived ? 1 : 0,
      };
      this.sql.exec("UPDATE rooms SET description = ?, topic_line = ?, guidelines = ?, archived = ? WHERE room = ?", next.description, next.topic_line, next.guidelines, next.archived, r.room);
      if (next.archived !== r.archived) await this.syncRoom(r.room);
      return this.channelView(me, this.room(r.room)!);
    });
  }

  /** Deletes a channel and its history. Admins only; #general stays. */
  async deleteChannel(actor: string, name: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      const me = this.requireAdmin(actor);
      const r = this.visibleChannel(me, name);
      if (r.room === "c_general") throw rpcError("forbidden", "#general can't be deleted");
      await this.dropTopic(r.room);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM room_members WHERE room = ?", r.room);
        this.sql.exec("DELETE FROM rooms WHERE room = ?", r.room);
        for (const t of ["room_prefs", "read_cursors", "room_log", "thread_follows", "notifications", "scheduled"]) this.sql.exec(`DELETE FROM ${t} WHERE room = ?`, r.room);
      });
      return { deleted: true as const };
    });
  }

  async channelMembers(actor: string, name: string): Promise<RpcResult<{ handle: string; role: ChatRole; kind: MemberKind; joined_at: number }[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.visibleChannel(me, name);
      return this.sql.exec<{ handle: string; role: ChatRole; kind: MemberKind; joined_at: number }>(
        "SELECT m.handle, m.role, m.kind, rm.joined_at FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", r.room,
      ).toArray();
    });
  }

  /**
   * Adds a member to a channel (`handle` omitted: yourself, joining a public channel). Private
   * channels: any of their members may add others. Guests are added only by admins.
   */
  async addChannelMember(actor: string, name: string, handle?: string | null): Promise<RpcResult<{ added: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.room(`c_${name}`);
      if (!r) throw rpcError("not_found", `no channel #${name}`);
      const who = handle ? this.memberByHandle(handle) : me;
      const self = who.account === actor;
      if (r.private && !this.inRoom(r.room, actor)) throw rpcError("not_found", `no channel #${name}`);
      if (!r.private && !self && !this.canSee(me, r)) throw rpcError("not_found", `no channel #${name}`);
      if (self && me.role === "guest" && !this.inRoom(r.room, actor)) throw rpcError("forbidden", "guests are added to channels by admins");
      if (who.role === "guest" && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins add guests to channels");
      this.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", r.room, who.account, actor, Date.now());
      if (r.private || who.role === "guest") await this.syncRoom(r.room);
      return { added: true as const };
    });
  }

  /** Leave a channel, or (admins, and members of a private channel) remove someone from it. */
  async removeChannelMember(actor: string, name: string, handle?: string | null): Promise<RpcResult<{ removed: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.visibleChannel(me, name);
      const who = handle ? this.memberByHandle(handle) : me;
      if (who.account !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins remove others from a channel");
      if (r.room === "c_general" && who.role !== "guest") throw rpcError("forbidden", "everyone stays in #general");
      this.sql.exec("DELETE FROM room_members WHERE room = ? AND account = ?", r.room, who.account);
      if (r.private || who.role === "guest") await this.syncRoom(r.room);
      return { removed: true as const };
    });
  }

  // ---------- direct messages ----------
  /** The DM topic shared by the caller and `handles` (1–31 others), created on first use. */
  async openDm(actor: string, handles: unknown): Promise<RpcResult<DmView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      if (!Array.isArray(handles) || handles.length > 31 || !handles.every((h) => typeof h === "string")) throw rpcError("bad_request", "members must be 0–31 member handles");
      const others = (handles as string[]).map((h) => this.memberByHandle(h));
      const accounts = [...new Set([actor, ...others.map((m) => m.account)])].sort();
      const ws = this.info().workspace;
      const topic = await dmTopic(ws, accounts);
      const room = topic.slice(topic.indexOf("/") + 1);
      if (!this.room(room)) {
        if (me.role === "guest" && others.some((o) => o.role !== "guest" && !ADMIN.has(o.role))) {
          // Guests may DM admins and other guests only.
          throw rpcError("forbidden", "guests can only message admins");
        }
        await this.createTopicFor(room, "dm", () => {
          const now = Date.now();
          this.sql.exec("INSERT INTO rooms (room, kind, name, private, created_by, created_at) VALUES (?, 'dm', NULL, 1, ?, ?)", room, actor, now);
          for (const a of accounts) this.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", room, a, actor, now);
        });
      }
      return this.dmView(room);
    });
  }

  private dmView(room: string): DmView {
    const r = this.room(room)!;
    const members = this.sql.exec<{ handle: string }>("SELECT m.handle FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", room).toArray().map((x) => x.handle);
    return { id: room.slice(2), topic: this.topicOf(room), members, created_at: r.created_at };
  }

  async listDms(actor: string): Promise<RpcResult<DmView[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec<{ room: string }>("SELECT r.room FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE r.kind = 'dm' AND rm.account = ? ORDER BY r.created_at", actor).toArray().map((x) => this.dmView(x.room));
    });
  }

  /** The topic of a channel the actor can see (for the message routes). */
  async channelTopic(actor: string, name: string): Promise<RpcResult<string>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      return this.topicOf(this.visibleChannel(me, name).room);
    });
  }

  // ---------- attention (spec/chat.md §8) ----------
  /** A channel or DM the member can read: `c_<name>` or `d_<id>`. */
  private readableRoom(me: MemberRecord, room: string): RoomRow {
    const r = this.room(room);
    if (!r || (r.kind === "channel" ? !this.canSee(me, r) : !this.inRoom(room, me.account))) throw rpcError("not_found", room.startsWith("c_") ? `no channel #${room.slice(2)}` : "no such DM");
    return r;
  }

  private inboxCreating = new Map<string, Promise<string>>();
  /** The member's inbox topic (`@ws/m-<handle>_inbox`), created on first use: read by them alone, published to by the relay. */
  private async ensureInbox(m: MemberRecord): Promise<string> {
    const known = this.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", m.account).toArray()[0]?.topic;
    if (known) return known;
    let p = this.inboxCreating.get(m.account);
    if (!p) {
      p = (async () => {
        const ws = this.info().workspace;
        const topic = memberTopic(ws, m.handle);
        const room = topic.slice(topic.indexOf("/") + 1);
        await this.createTopic(room, "member", m.account);
        const access: ChatAccess = { workspace: ws, room, kind: "member", private: true, archived: false, members: { [m.account]: { handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind } } };
        await topicStub(this.env, topic).setChatAccess(access);
        this.sql.exec("INSERT OR IGNORE INTO inboxes (account, topic) VALUES (?, ?)", m.account, topic);
        return topic;
      })().finally(() => this.inboxCreating.delete(m.account));
      this.inboxCreating.set(m.account, p);
    }
    return p;
  }

  /** The relay's publish to a member's inbox, paid by the workspace owner (D2). Returns the inbox message id. */
  private async publishToInbox(m: MemberRecord, env: Omit<Envelope, "topic">, idem: string): Promise<string | null> {
    const topic = await this.ensureInbox(m);
    const owner = this.info().owner;
    const caller: Caller = { accountId: owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    const input: PublishInput = {
      envelope: { ...env, topic } as Envelope, caller, autoCreateOwner: null, chatSystem: true, idempotencyKey: idem, bodyHash: idem, dryRun: false,
      route: { mode: "any", maxCost: null, deny: [], allow: null },
    };
    const r = await topicStub(this.env, topic).publish(input);
    if (!r.ok) { console.error("chat inbox publish", topic, r.error); return null; }
    return r.value.message.id ?? null;
  }

  /** Publishes one notification and records it for unread counts and ack-on-read. */
  private async notify(m: MemberRecord, n: { reason: Reason; room: string; message_id: string; thread?: string; by?: string; text: string }) {
    const r = this.room(n.room);
    if (!r) return;
    const ws = this.info().workspace;
    const id = await this.publishToInbox(m, {
      title: notificationTitle(n.reason, n.by, n.room),
      message: n.text || "(no text)",
      content_type: "text/plain",
      priority: REASON_PRIORITY[n.reason],
      tags: ["chat", n.reason],
      click: messageUrl(this.env.BASE_URL, ws, n.room, n.message_id, n.thread),
      chat: { v: 1, kind: "notify", reason: n.reason, room: n.room, target: n.message_id, ...(n.thread ? { thread: n.thread } : {}), ...(n.by ? { by: n.by } : {}) },
    }, `n:${n.message_id}:${m.account}`);
    if (id) this.sql.exec("INSERT OR IGNORE INTO notifications (account, inbox_id, room, message_id, thread, reason, time) VALUES (?, ?, ?, ?, ?, ?, ?)",
      m.account, id, n.room, n.message_id, n.thread ?? null, n.reason, Math.floor(Date.now() / 1000));
  }

  /** Acknowledges inbox messages (stopping their escalation). */
  private async ackInbox(account: string, ids: string[]) {
    if (!ids.length) return;
    const topic = this.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", account).toArray()[0]?.topic;
    if (!topic) return;
    const stub = topicStub(this.env, topic);
    for (const id of ids) await stub.ack(id, "read").catch((e) => console.error("chat ack", topic, e));
  }

  /**
   * Called by a room's topic after it stores a post, reply, system message or delete (never by
   * a client): records unread state and thread follows, and notifies the members it concerns.
   */
  async onChatEvent(a: ChatActivity): Promise<void> {
    if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return;
    const r = this.room(a.room);
    if (!r) return;
    logActivity(this.sql, a);
    if (a.kind !== "post" && a.kind !== "reply") return;
    const root = a.kind === "reply" && a.thread ? a.thread : a.id;
    const mentioned = a.mentions.map((h) => this.member(this.sql.exec<{ account: string }>("SELECT account FROM members WHERE handle = ?", h).toArray()[0]?.account ?? "")).filter((m): m is MemberRecord => !!m);
    if (a.author) {
      // Posting (or replying) follows the thread and means you've read up to there.
      autoFollow(this.sql, a.room, root, [a.author]);
      const seen = a.kind === "post" || a.broadcast ? markRead(this.sql, a.author, a.room, a.id) : markRead(this.sql, a.author, a.room, a.id, a.thread);
      await this.ackInbox(a.author, seen);
    }
    const access = this.access(r);
    const list = recipients(this.sql, a, {
      roomKind: r.kind,
      joined: this.sql.exec<{ account: string }>("SELECT account FROM room_members WHERE room = ?", a.room).toArray().map((x) => x.account),
      canSee: (acct) => !!access.members[acct],
      accountOf: (h) => this.sql.exec<{ account: string }>("SELECT account FROM members WHERE handle = ?", h).toArray()[0]?.account ?? null,
    });
    if (a.kind === "reply") autoFollow(this.sql, a.room, root, mentioned.filter((m) => !!access.members[m.account]).map((m) => m.account));
    for (let i = 0; i < list.length; i += 16) {
      await Promise.all(list.slice(i, i + 16).map(async ({ account, reason }) => {
        const m = this.member(account);
        if (!m) return;
        try {
          await this.notify(m, { reason, room: a.room, message_id: a.id, ...(a.kind === "reply" && a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), text: a.text });
        } catch (e) {
          console.error("chat notify", a.room, account, e);
        }
      }));
    }
  }

  /** The member's rooms with unread counts and levels, and their inbox topic (to subscribe to). */
  async unreads(actor: string): Promise<RpcResult<{ inbox: string; rooms: (RoomUnread & { kind: "channel" | "dm"; channel?: string; dm?: string })[] }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const inbox = await this.ensureInbox(me);
      const rows = this.sql.exec<{ room: string; kind: "channel" | "dm"; name: string | null; joined_at: number }>(
        "SELECT r.room, r.kind, r.name, rm.joined_at FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE rm.account = ? ORDER BY r.kind, r.name, r.created_at", actor).toArray();
      const u = unreadFor(this.sql, actor, rows.map((r) => ({ room: r.room, joinedAt: r.joined_at })));
      return { inbox, rooms: u.map((x, i) => ({ ...x, kind: rows[i]!.kind, ...(rows[i]!.kind === "channel" ? { channel: rows[i]!.name! } : { dm: rows[i]!.room.slice(2) }) })) };
    });
  }

  /** Marks a room read up to `id` (or, with `thread`, that thread), acknowledging the notifications it covers. */
  async markRead(actor: string, room: string, id: string, thread?: string | null): Promise<RpcResult<{ acked: number }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      this.readableRoom(me, room);
      if (!ULID_RE.test(id) || (thread && !ULID_RE.test(thread))) throw rpcError("bad_request", "id and thread are message ids");
      const ids = markRead(this.sql, actor, room, id.toUpperCase(), thread ? thread.toUpperCase() : undefined);
      await this.ackInbox(actor, ids);
      return { acked: ids.length };
    });
  }

  /** follow (the default), mute (notified only for @-mentions of you) or ignore (no unreads, no notifications). */
  async setLevel(actor: string, room: string, level: unknown): Promise<RpcResult<{ level: Level }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      this.readableRoom(me, room);
      if (!LEVELS.includes(level as Level)) throw rpcError("bad_request", "level must be follow, mute or ignore");
      if (level === "follow") this.sql.exec("DELETE FROM room_prefs WHERE account = ? AND room = ?", actor, room);
      else this.sql.exec("INSERT INTO room_prefs (account, room, level) VALUES (?, ?, ?) ON CONFLICT(account, room) DO UPDATE SET level = excluded.level", actor, room, level);
      return { level: level as Level };
    });
  }

  /** Follows or unfollows a thread (`root` is its first message); `on` omitted reads the state. */
  async followThread(actor: string, room: string, root: string, on?: boolean): Promise<RpcResult<{ following: boolean }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      this.readableRoom(me, room);
      if (on !== undefined) setFollow(this.sql, room, root, actor, on);
      return { following: isFollowing(this.sql, room, root, actor) };
    });
  }

  // ---------- reminders and scheduled posts ----------
  private when(o: { at?: unknown; in_s?: unknown }): number {
    const now = Math.floor(Date.now() / 1000);
    let at: number;
    if (o.in_s !== undefined && o.at !== undefined) throw rpcError("bad_request", "pass at or in_s, not both");
    if (o.in_s !== undefined) {
      if (!Number.isInteger(o.in_s) || (o.in_s as number) < 0) throw rpcError("bad_request", "in_s must be a whole number of seconds ≥ 0");
      at = now + (o.in_s as number);
    } else if (typeof o.at === "number" && Number.isInteger(o.at)) at = o.at;
    else if (typeof o.at === "string" && !Number.isNaN(Date.parse(o.at))) at = Math.floor(Date.parse(o.at) / 1000);
    else throw rpcError("bad_request", "at (Unix seconds or an RFC 3339 time) or in_s is required");
    if (at < now - 60) throw rpcError("bad_request", "that time has passed");
    if (at > now + MAX_AHEAD_S) throw rpcError("bad_request", "at most a year ahead");
    return Math.max(at, now);
  }

  private async rearm() {
    const due = nextDue(this.sql);
    if (due === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(due * 1000, Date.now()));
  }

  private reminderView(r: Record<string, SqlStorageValue>): ReminderView {
    return { id: r.id as string, at: r.at as number, text: r.text as string, room: (r.room as string | null) ?? null, message_id: (r.message_id as string | null) ?? null, created_at: r.created_at as number, state: r.state as ReminderView["state"], fired_at: (r.fired_at as number | null) ?? null };
  }

  async addReminder(actor: string, o: { at?: unknown; in_s?: unknown; text?: unknown; room?: string | null; message_id?: string | null }): Promise<RpcResult<ReminderView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const at = this.when(o);
      if (typeof o.text !== "string" || !o.text.trim() || [...o.text].length > 1000) throw rpcError("bad_request", "text must be 1–1000 characters");
      if (o.room) this.readableRoom(me, o.room);
      if (o.message_id && (!o.room || !ULID_RE.test(o.message_id))) throw rpcError("bad_request", "message_id needs its room");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM reminders WHERE account = ? AND state = 'pending'", actor).one().n >= MAX_REMINDERS) throw rpcError("conflict", `at most ${MAX_REMINDERS} pending reminders`);
      const id = `rem_${ulid()}`;
      const now = Math.floor(Date.now() / 1000);
      this.sql.exec("INSERT INTO reminders (id, account, at, text, room, message_id, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')", id, actor, at, o.text, o.room ?? null, o.message_id?.toUpperCase() ?? null, now);
      await this.rearm();
      return this.reminderView(this.sql.exec("SELECT * FROM reminders WHERE id = ?", id).one());
    });
  }

  async listReminders(actor: string, all = false): Promise<RpcResult<ReminderView[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec(`SELECT * FROM reminders WHERE account = ? ${all ? "" : "AND state = 'pending'"} ORDER BY at`, actor).toArray().map((r) => this.reminderView(r));
    });
  }

  /** Changes a reminder's text or time; a new time on a fired reminder snoozes it (pending again). */
  async updateReminder(actor: string, id: string, patch: { at?: unknown; in_s?: unknown; text?: unknown }): Promise<RpcResult<ReminderView>> {
    return asResult(async () => {
      this.requireMember(actor);
      const r = this.sql.exec("SELECT * FROM reminders WHERE id = ? AND account = ?", id, actor).toArray()[0];
      if (!r) throw rpcError("not_found", "no such reminder");
      if (patch.text !== undefined && (typeof patch.text !== "string" || !patch.text.trim() || [...patch.text].length > 1000)) throw rpcError("bad_request", "text must be 1–1000 characters");
      const at = patch.at !== undefined || patch.in_s !== undefined ? this.when(patch) : (r.at as number);
      const state = patch.at !== undefined || patch.in_s !== undefined ? "pending" : (r.state as string);
      this.sql.exec("UPDATE reminders SET at = ?, text = ?, state = ?, fired_at = CASE WHEN ? = 'pending' THEN NULL ELSE fired_at END WHERE id = ?", at, (patch.text as string | undefined) ?? (r.text as string), state, state, id);
      await this.rearm();
      return this.reminderView(this.sql.exec("SELECT * FROM reminders WHERE id = ?", id).one());
    });
  }

  async deleteReminder(actor: string, id: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      this.requireMember(actor);
      if (!this.sql.exec("SELECT 1 FROM reminders WHERE id = ? AND account = ?", id, actor).toArray().length) throw rpcError("not_found", "no such reminder");
      this.sql.exec("DELETE FROM reminders WHERE id = ?", id);
      await this.rearm();
      return { deleted: true as const };
    });
  }

  /** The member's pending reminders as an iCalendar feed. */
  async remindersCalendar(actor: string): Promise<RpcResult<string>> {
    return asResult(async () => {
      this.requireMember(actor);
      const ws = this.info().workspace;
      const list = this.sql.exec("SELECT * FROM reminders WHERE account = ? AND state = 'pending' ORDER BY at", actor).toArray().map((r) => this.reminderView(r));
      return remindersIcs(ws, list, (r) => (r.room && r.message_id ? messageUrl(this.env.BASE_URL, ws, r.room, r.message_id) : r.room ? `${this.env.BASE_URL}/chat/@${ws}/${r.room.startsWith("c_") ? r.room.slice(2) : `~${r.room.slice(2)}`}` : null));
    });
  }

  private scheduledView(r: Record<string, SqlStorageValue>): ScheduledView {
    const body = JSON.parse(r.body as string) as Envelope;
    return { id: r.id as string, room: r.room as string, at: r.at as number, message: body.message ?? "", created_at: r.created_at as number, state: r.state as ScheduledView["state"], message_id: (r.message_id as string | null) ?? null, error: (r.error as string | null) ?? null };
  }

  /** Holds a post (already checked by a dry run) to publish as its author at `at`. */
  async schedulePost(actor: string, o: { room: string; at?: unknown; in_s?: unknown; envelope: Envelope }): Promise<RpcResult<ScheduledView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      this.readableRoom(me, o.room);
      const at = this.when(o);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM scheduled WHERE account = ? AND state = 'pending'", actor).one().n >= MAX_SCHEDULED) throw rpcError("conflict", `at most ${MAX_SCHEDULED} scheduled messages`);
      const id = `sched_${ulid()}`;
      this.sql.exec("INSERT INTO scheduled (id, account, room, at, body, created_at, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')", id, actor, o.room, at, JSON.stringify(o.envelope), Math.floor(Date.now() / 1000));
      await this.rearm();
      return this.scheduledView(this.sql.exec("SELECT * FROM scheduled WHERE id = ?", id).one());
    });
  }

  async listScheduled(actor: string, all = false): Promise<RpcResult<ScheduledView[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec(`SELECT * FROM scheduled WHERE account = ? ${all ? "" : "AND state = 'pending'"} ORDER BY at`, actor).toArray().map((r) => this.scheduledView(r));
    });
  }

  async cancelScheduled(actor: string, id: string): Promise<RpcResult<ScheduledView>> {
    return asResult(async () => {
      this.requireMember(actor);
      const r = this.sql.exec("SELECT * FROM scheduled WHERE id = ? AND account = ?", id, actor).toArray()[0];
      if (!r) throw rpcError("not_found", "no such scheduled message");
      if (r.state !== "pending") throw rpcError("conflict", `already ${r.state as string}`);
      this.sql.exec("UPDATE scheduled SET state = 'canceled' WHERE id = ?", id);
      await this.rearm();
      return this.scheduledView(this.sql.exec("SELECT * FROM scheduled WHERE id = ?", id).one());
    });
  }

  /** Fires due reminders (to the member's inbox) and publishes due scheduled posts (as their authors). */
  override async alarm() {
    if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return;
    const now = Math.floor(Date.now() / 1000);
    const ws = this.info().workspace;
    for (const r of this.sql.exec("SELECT * FROM reminders WHERE state = 'pending' AND at <= ? ORDER BY at LIMIT 50", now).toArray()) {
      const m = this.member(r.account as string);
      this.sql.exec("UPDATE reminders SET state = 'fired', fired_at = ? WHERE id = ?", now, r.id);
      if (!m) continue;
      try {
        const room = r.room as string | null, msg = r.message_id as string | null;
        const inboxId = await this.publishToInbox(m, {
          title: notificationTitle("reminder", undefined, room ?? ""), message: r.text as string, content_type: "text/plain", priority: REASON_PRIORITY.reminder, tags: ["chat", "reminder"],
          ...(room ? { click: msg ? messageUrl(this.env.BASE_URL, ws, room, msg) : `${this.env.BASE_URL}/chat/@${ws}/${room.startsWith("c_") ? room.slice(2) : `~${room.slice(2)}`}` } : {}),
          chat: { v: 1, kind: "notify", reason: "reminder", reminder: r.id as string, ...(room ? { room } : {}), ...(msg ? { target: msg } : {}) },
        }, `r:${r.id as string}:${r.at as number}`);
        if (inboxId) {
          this.sql.exec("UPDATE reminders SET inbox_id = ? WHERE id = ?", inboxId, r.id);
          this.sql.exec("INSERT OR IGNORE INTO notifications (account, inbox_id, room, message_id, thread, reason, time) VALUES (?, ?, ?, ?, NULL, 'reminder', ?)", m.account, inboxId, room ?? "", msg ?? "", now);
        }
      } catch (e) {
        console.error("chat reminder", r.id, e);
      }
    }
    for (const s of this.sql.exec("SELECT * FROM scheduled WHERE state = 'pending' AND at <= ? ORDER BY at LIMIT 20", now).toArray()) {
      const id = s.id as string;
      const m = this.member(s.account as string);
      // A retried alarm publishes again with the same idempotency key, so nothing posts twice.
      if (!m) { this.sql.exec("UPDATE scheduled SET state = 'failed', error = 'no longer a member' WHERE id = ?", id); continue; }
      const envelope = JSON.parse(s.body as string) as Envelope;
      const caller: Caller = { accountId: m.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
      let error: string | null = null;
      try {
        const r = await topicStub(this.env, envelope.topic).publish({ envelope, caller, autoCreateOwner: null, chatWorkspace: true, idempotencyKey: `sched:${id}`, bodyHash: id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null } });
        if (r.ok) this.sql.exec("UPDATE scheduled SET state = 'sent', message_id = ? WHERE id = ?", r.value.message.id ?? null, id);
        else error = r.error.message ?? r.error.code;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (error !== null) {
        this.sql.exec("UPDATE scheduled SET state = 'failed', error = ? WHERE id = ?", error, id);
        const room = s.room as string;
        await this.publishToInbox(m, {
          title: `Your scheduled message to ${room.startsWith("c_") ? `#${room.slice(2)}` : "a direct message"} wasn't sent`, message: error, content_type: "text/plain",
          priority: 4, tags: ["chat", "scheduled", "warning"], chat: { v: 1, kind: "notify", reason: "scheduled", room, scheduled: id },
        }, `s:${id}`).catch((e) => console.error("chat scheduled notice", id, e));
      }
    }
    await this.rearm();
  }
}

export type WorkspaceRpc = Pick<WorkspaceDO, "create" | "get" | "update" | "destroy" | "createInvite" | "listInvites" | "revokeInvite" | "join" | "members" | "updateMember" | "removeMember" | "createChannel" | "listChannels" | "getChannel" | "updateChannel" | "deleteChannel" | "channelMembers" | "addChannelMember" | "removeChannelMember" | "openDm" | "listDms" | "channelTopic" | "listEmoji" | "canAddEmoji" | "addEmoji" | "removeEmoji"
  | "onChatEvent" | "unreads" | "markRead" | "setLevel" | "followThread" | "addReminder" | "listReminders" | "updateReminder" | "deleteReminder" | "remindersCalendar"
  | "schedulePost" | "listScheduled" | "cancelScheduled">;

export function workspaceStub(env: Env, workspace: string): WorkspaceRpc {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspace)) as unknown as WorkspaceRpc;
}
