// WorkspaceDO: one per chat workspace (CHAT_PLAN.md §4.3). Holds the workspace record, members
// and roles, invitations, the channel and DM directory and channel membership. It creates each
// room's topic (owned by the workspace's account, which pays fan-out, D2) and pushes an access
// snapshot (chat/types.ts) to it whenever who may read or post there changes.
import { semanticAvailable } from "./search-semantic.ts";
import { searchStub } from "./search.ts";
import { DurableObject } from "cloudflare:workers";
import { CHANNEL_NAME_RE, CHAT_MARKDOWN, dmTopic, memberTopic, MENTION_KEYWORDS, parseNaturalTime, parseSearchQuery, searchIsEmpty, searchPlacesIn, WORKSPACE_RE } from "@subetha/sdk/chat";
import { actionPriceMicros, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { ULID_RE, ulid, type Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../errors.ts";
import { accountTier, accountTransportsOf, getAccount, recordTopic } from "../accounts.ts";
import { deleteTopicAttachments } from "../attachments.ts";
import { emojiTopic, uploadsTopic } from "../chat/media.ts";
import { randomBase32, sha256Hex } from "../crypto.ts";
import { topicStub } from "./topic.ts";
import { accountStub } from "./account.ts";
import { memberAccount } from "../auth.ts";
import { signWebhook } from "../delivery/webhook.ts";
import { INVITE_GIFTS_SCHEMA, inviteState, inviteUrl, migrateInvites, parseCredit, type InvitePayer, type InvitePreview, type InviteState } from "./workspace-invites.ts";
import {
  FEED_SCOPES, INTEGRATIONS_SCHEMA, MAX_FEED_QUERY, MAX_FEEDS_PER_MEMBER, MAX_WEBHOOKS, HOOK_DISABLE_AFTER, HOOK_RETRIES_S, checkIncomingName, checkOutgoing, feedTitle, outgoingAnswer, outgoingBody, triggerOf,
  type FeedRow, type FeedScope, type FeedView, type OutgoingMessage, type ResolvedFeed, type ResolvedIncoming, type WebhookRow, type WebhookView,
} from "./workspace-integrations.ts";
import { CHAT_ROLES, MEMBER_KINDS, type ChatAccess, type ChatActivity, type ChatMemberInfo, type ChatRole, type MemberKind } from "../chat/types.ts";
import type { Caller, Env, PublishInput, TopicMeta } from "../types.ts";
import type { CommandResponse } from "../chat/types.ts";
import {
  COMMANDS_SCHEMA, HANDLER_MECHANISM, MAX_COMMANDS, checkCommandDef, checkCommandName,
  type CommandRow, type CommandView, type ResolvedCommand,
} from "./workspace-commands.ts";
import {
  ATTENTION_SCHEMA, ATTENTION_TABLES, LEVELS, MAX_AHEAD_S, MAX_REMINDERS, MAX_SAVED_LATER, MAX_SCHEDULED, REASON_PRIORITY, autoFollow, isFollowing, levelOf, logActivity, markRead,
  messageUrl, nextDue, notificationTitle, recipients, remindersIcs, setFollow, unreadFor,
  type Level, type Reason, type ReminderView, type RoomUnread, type SavedLaterView, type ScheduledView,
} from "./workspace-attention.ts";
import { effectiveOf, layersOf, mechanismDef, operatorPolicy, REGISTRY, requireMechanism, verdict, type ChatPolicySnapshot, type ConsentScope } from "../chat/policy.ts";
import type { Effective, LayerPolicy, MechanismState } from "@subetha/sdk/chat";
import {
  POLICY_SCHEMA, POLICY_TABLES, WS_SCOPE, applyPatch, auditPage, checkPatch, layerOf, recordConsent, snapshotOf, withdrawConsent,
  type PolicyAuditEntry, type PolicyChange,
} from "./workspace-policy.ts";
import { chatLimits } from "../chat/limits.ts";
import {
  E2EE_SCHEMA, MAX_CHAT_DEVICES, appendKeyLog, checkDeviceProof, checkWrappedKeys, forgetRoomKeys, pruneRoomKids, readKeyLog,
  type ChatDeviceView, type KeyLogHead, type RoomKeysView, type RoomKeyView,
} from "./workspace-e2ee.ts";
import { ledgerRef } from "../ledger-refs.ts";

const PRICES = prices as unknown as PriceTable;
/** Every member is in each public channel's access snapshot, so workspaces are bounded. */
export const MAX_MEMBERS = 1000;
export const MAX_ROOMS = 500;
/** Chat history stays in the channel's topic for the longest retention a topic allows. */
export const CHAT_RETENTION_S = 30 * 86400;
const MAX_TEXT = { name: 128, description: 1024, topic_line: 256, guidelines: 8192, agent: 256 };
const ADMIN: ReadonlySet<string> = new Set(["owner", "admin"]);

export interface WorkspaceInfo {
  workspace: string; owner: string; name: string; description: string; created_at: number;
  /** The owner turned on search by meaning (spec/chat.md §10.2.2). */
  semantic_search?: boolean;
}
export interface MemberRecord { account: string; handle: string; name: string | null; role: ChatRole; kind: MemberKind; agent: string | null; joined_at: number; rate_per_min?: number | null; burst?: number | null }
export interface RoomRecord {
  room: string; kind: "channel" | "dm"; name: string | null; private: boolean; description: string; topic_line: string; guidelines: string;
  created_by: string; created_at: number; archived: boolean; encrypted: boolean;
}
export interface ChannelView {
  name: string; topic: string; private: boolean; public_read: boolean; description: string; topic_line: string; guidelines: string;
  created_by: string | null; created_at: number; archived: boolean; member: boolean; member_count: number;
  /** End-to-end encrypted (spec/chat.md §5); such channels are private. The owner can change it. */
  encrypted: boolean;
  /** When encryption was last turned on or off after creation, and by whom (handle); null if never. */
  encryption_changed_at: number | null;
  encryption_changed_by: string | null;
  /** Mechanisms this channel enabled with consent: joining means accepting them (spec/chat.md §6). */
  opt_ins: string[];
}
/** What a channel update changed in its privacy or encryption (PATCH …/channels/{c}). */
export interface ChannelChange { private?: boolean; public_read?: boolean; encrypted?: boolean; feeds_revoked?: number; webhooks_disabled?: number }

/** The `system` message announcing a privacy or encryption change (docs/chat-privacy.md). */
export function channelChangeNotice(by: string, c: ChannelChange, wasPrivate: boolean, docs = "/docs/chat-privacy"): string {
  const parts: string[] = [];
  if (c.encrypted === true) {
    parts.push(`@${by} turned on end-to-end encryption.${wasPrivate ? "" : " The channel is now private: only its members can see it."} From now on messages are encrypted on members' devices and the relay stores only ciphertext. Earlier messages stay as they were: stored in the clear. Search, link previews, feeds, webhooks and commands are off here.`);
    if (c.feeds_revoked || c.webhooks_disabled) parts.push(`Turned off: ${[c.feeds_revoked ? `${c.feeds_revoked} feed${c.feeds_revoked === 1 ? "" : "s"}` : "", c.webhooks_disabled ? `${c.webhooks_disabled} webhook${c.webhooks_disabled === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")}.`);
  } else if (c.encrypted === false) {
    parts.push(`@${by} turned off end-to-end encryption. From now on messages are sent in the clear: the relay can read and store them. Messages sent while it was encrypted stay encrypted, readable only on members' devices.`);
  }
  if (c.private === true && c.encrypted !== true) parts.push(`@${by} made this channel private: only its members can see it, read it and add people.`);
  if (c.private === false) parts.push(`@${by} made this channel public: everyone in the workspace can find it, join it and read its history, including what was posted while it was private.`);
  if (c.public_read === true) parts.push(`@${by} made this channel world-readable: anyone can read its history and public feeds without signing in.`);
  if (c.public_read === false && c.private !== true && c.encrypted !== true) parts.push(`@${by} turned off world-readable access: only workspace members can read this channel now.`);
  return `${parts.join(" ")} Details: ${docs}`;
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
export interface DmView { id: string; topic: string; members: string[]; created_at: number; encrypted: boolean }
export interface EmojiRecord { name: string; file_id: string; file_name: string; type: string; created_by: string | null; created_at: number }
/** Custom emoji per workspace (CHAT_PLAN §3.5, decision C5). */
export const MAX_EMOJI = 500;
export interface InviteView { id: string; role: ChatRole; kind: MemberKind; max_uses: number | null; uses: number; expires: number | null; created_by: string | null; created_at: number; revoked: boolean; state: InviteState; credit_usd_micros: number }

type RoomRow = { room: string; kind: "channel" | "dm"; name: string | null; private: number; public_read: number; description: string; topic_line: string; guidelines: string; created_by: string; created_at: number; archived: number; encrypted: number; key_reset_at: number | null; encryption_changed_at: number | null; encryption_changed_by: string | null };
type MemberRow = { account: string; handle: string; name: string | null; role: ChatRole; kind: MemberKind; agent: string | null; joined_at: number; rate_per_min?: number | null; burst?: number | null };
type InviteRow = { id: string; hash: string; role: ChatRole; kind: MemberKind; max_uses: number | null; uses: number; expires: number | null; created_by: string; created_at: number; revoked: number; fund_micros: number; settled: number };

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
  private info(): WorkspaceInfo {
    const r = this.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = 'info'").toArray()[0];
    if (!r) throw rpcError("not_found", "no such workspace");
    return JSON.parse(r.v) as WorkspaceInfo;
  }
  private putInfo(i: WorkspaceInfo) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES ('info', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(i));
  }
  private member(account: string): MemberRecord | null {
    return this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at, rate_per_min, burst FROM members WHERE account = ?", account).toArray()[0] ?? null;
  }
  private memberByHandle(handle: string): MemberRecord {
    const m = this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at, rate_per_min, burst FROM members WHERE handle = ?", handle.replace(/^@/, "")).toArray()[0];
    if (!m) throw rpcError("not_found", `no member @${handle.replace(/^@/, "")} in this workspace`);
    return m;
  }
  /** The caller's membership; workspaces are invisible to non-members. */
  private requireMember(actor: string): MemberRecord {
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
    for (const m of rows) members[m.account] = {
      handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind, ...(m.agent ? { agent: m.agent } : {}),
      ...(typeof m.rate_per_min === "number" ? { rate_per_min: m.rate_per_min } : {}),
      ...(typeof m.burst === "number" ? { burst: m.burst } : {}),
    };
    return { workspace: ws, room: r.room, kind: r.kind, private: !!r.private, ...(r.public_read && !r.private && !r.encrypted ? { public_read: true } : {}), archived: !!r.archived, ...(r.encrypted ? { encrypted: true } : {}), members, policy: this.policySnap(r.room) };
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
    // Command topics: their handler and creator, and the policy they answer under.
    const cmds = account
      ? this.sql.exec<{ name: string }>("SELECT name FROM commands WHERE bot = ? OR created_by = ?", account, account).toArray()
      : this.sql.exec<{ name: string }>("SELECT name FROM commands").toArray();
    for (const { name } of cmds) await this.syncCommand(name);
  }

  private async createTopic(room: string, kind: "channel" | "dm" | "member" | "command", member?: string) {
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
      name: r.name!, topic: this.topicOf(r.room), private: !!r.private, public_read: !!(r.public_read && !r.private && !r.encrypted), description: r.description, topic_line: r.topic_line, guidelines: r.guidelines,
      created_by: this.member(r.created_by)?.handle ?? null, created_at: r.created_at, archived: !!r.archived,
      member: this.inRoom(r.room, actor.account), member_count: count, encrypted: !!r.encrypted, opt_ins: this.optIns(r.room).map((o) => o.id),
      encryption_changed_at: r.encryption_changed_at ?? null,
      encryption_changed_by: r.encryption_changed_by ? this.member(r.encryption_changed_by)?.handle ?? null : null,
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

  async update(actor: string, patch: { name?: unknown; description?: unknown; semantic_search?: unknown }): Promise<RpcResult<WorkspaceInfo>> {
    return asResult(async () => {
      this.requireAdmin(actor);
      const info = this.info();
      if (patch.name !== undefined) info.name = text("name", patch.name);
      if (patch.description !== undefined) info.description = text("description", patch.description);
      if (patch.semantic_search !== undefined) {
        const on = patch.semantic_search;
        if (typeof on !== "boolean") throw rpcError("bad_request", "semantic_search must be true or false");
        // It sends members' messages to a model and the owner pays for it: the owner's decision alone.
        if (this.requireMember(actor).role !== "owner") throw rpcError("forbidden", "only the workspace owner can turn searching by meaning on or off");
        if (on && !semanticAvailable(this.env)) throw rpcError("unsupported", "this relay doesn't offer searching by meaning");
        await searchStub(this.env, info.workspace).setSemantic(on, info.owner, info.workspace);
        const now = this.info();
        this.putInfo({ ...now, ...(patch.name !== undefined ? { name: info.name } : {}), ...(patch.description !== undefined ? { description: info.description } : {}), semantic_search: on });
        return this.info();
      }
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
      // Credit owed to members is paid, and what nobody claimed goes back to the inviters.
      await this.payGifts();
      for (const r of this.sql.exec<InviteRow>("SELECT * FROM invites WHERE fund_micros > 0 AND settled = 0").toArray()) {
        this.sql.exec("UPDATE invites SET revoked = 1 WHERE id = ?", r.id);
        await this.settleInvite({ ...r, revoked: 1 });
      }
      const rooms = this.sql.exec<{ room: string }>("SELECT room FROM rooms").toArray();
      for (const { room } of rooms) await this.dropTopic(room);
      for (const { topic } of this.sql.exec<{ topic: string }>("SELECT topic FROM inboxes").toArray()) await this.dropTopic(topic.slice(topic.indexOf("/") + 1));
      for (const { name } of this.sql.exec<{ name: string }>("SELECT name FROM commands").toArray()) await this.dropTopic(`k_${name}`);
      // Custom emoji and uploads not yet posted live outside the rooms' topics.
      await deleteTopicAttachments(this.env, emojiTopic(info.workspace));
      await deleteTopicAttachments(this.env, uploadsTopic(info.workspace));
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM chat_members WHERE workspace = ?").bind(info.workspace),
        this.env.DB.prepare("DELETE FROM chat_workspaces WHERE handle = ?").bind(info.workspace),
      ]);
      this.ctx.storage.transactionSync(() => {
        for (const t of ["kv", "members", "rooms", "room_members", "invites", "invite_gifts", "emoji", "bookmarks", "commands", "chat_devices", "room_keys", "key_log", ...ATTENTION_TABLES, ...POLICY_TABLES]) this.sql.exec(`DELETE FROM ${t}`);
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
      await this.need("custom_emoji_upload", actor, null);
      if (this.sql.exec("SELECT 1 FROM emoji WHERE name = ?", name).toArray().length) throw rpcError("conflict", `:${name}: already exists in this workspace`);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM emoji").one().n >= MAX_EMOJI) throw rpcError("conflict", `a workspace has at most ${MAX_EMOJI} custom emoji`);
      return { owner: this.info().owner };
    });
  }

  async addEmoji(actor: string, e: { name: string; file_id: string; file_name: string; type: string }): Promise<RpcResult<EmojiRecord>> {
    return asResult(async () => {
      const m = this.requireMember(actor);
      if (m.role === "guest" || m.role === "bot") throw rpcError("forbidden", "guests and bots can't add custom emoji");
      await this.need("custom_emoji_upload", actor, null);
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
  /**
   * Makes an invite. With `credit_usd`, each person who joins gets that much credit, and the whole
   * amount (credit × max_uses) is taken from the inviter now, within `payer`'s spend caps; what
   * isn't claimed goes back when the invite is revoked or expires. Only an admin-scoped credential
   * may fund one (the route passes `payer` only for those).
   */
  async createInvite(actor: string, o: { role?: unknown; kind?: unknown; max_uses?: unknown; expires_in_s?: unknown; credit_usd?: unknown }, payer?: InvitePayer): Promise<RpcResult<InviteView & { code: string; url: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const role = (o.role ?? "member") as ChatRole;
      if (!CHAT_ROLES.includes(role) || role === "owner") throw rpcError("bad_request", "role must be admin, member, guest or bot");
      if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "guests and bots can't invite");
      if ((role === "admin" || role === "bot") && !ADMIN.has(me.role)) throw rpcError("forbidden", `only admins can invite a ${role}`);
      if (role === "guest") await this.notLocked("guests");
      const L = chatLimits(this.env);
      const now = Date.now();
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND created_at > ?", actor, now - 86_400_000).one().n >= L.invitesPerDay) {
        throw rpcError("rate_limited", `at most ${L.invitesPerDay} invites a day each`, { retry_after_s: 3600 });
      }
      const open = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invites WHERE revoked = 0 AND (expires IS NULL OR expires > ?) AND (max_uses IS NULL OR uses < max_uses)", Math.floor(now / 1000)).one().n;
      if (open >= L.openInvites) throw rpcError("conflict", `this workspace has ${L.openInvites} open invites: revoke some first`);
      const kind = (o.kind ?? (role === "bot" ? "bot" : "human")) as MemberKind;
      if (!MEMBER_KINDS.includes(kind)) throw rpcError("bad_request", "kind must be human, bot or agent");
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
        const r = await accountStub(this.env, memberAccount(actor)).charge(total, ledgerRef("invfund", row.id), payer!.tokenId, payer!.caps, false, `sku=invite_credit workspace=${this.info().workspace}`);
        if (!r.ok) {
          if (r.code === "insufficient_balance") throw rpcError("insufficient_balance", `this invite holds $${(total / 1e6).toFixed(2)} (${maxUses} × $${(credit / 1e6).toFixed(2)}); your balance is $${(r.available / 1e6).toFixed(2)}`, { required_usd_micros: total, shortfall_usd_micros: r.shortfall });
          if (r.cap === "account_paused") throw rpcError("forbidden", "your account is paused");
          throw rpcError("spend_cap_exceeded", `holding $${(total / 1e6).toFixed(2)} for this invite would pass your ${r.cap.replace("_", " ")} spend cap`, { cap: r.cap, remaining_usd_micros: r.remaining });
        }
      }
      this.sql.exec("INSERT INTO invites (id, hash, role, kind, max_uses, uses, expires, created_by, created_at, fund_micros, settled) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)", row.id, row.hash, role, kind, maxUses, row.expires, actor, row.created_at, row.fund_micros, row.settled);
      if (credit > 0) await this.rearm(); // to give back what's unclaimed when it expires
      return { ...this.inviteView(row), code, url: inviteUrl(this.env.BASE_URL, this.info().workspace, code) };
    });
  }

  private inviteView(r: InviteRow): InviteView {
    return { id: r.id, role: r.role, kind: r.kind, max_uses: r.max_uses, uses: r.uses, expires: r.expires, created_by: this.member(r.created_by)?.handle ?? null, created_at: r.created_at, revoked: !!r.revoked, state: inviteState(r), credit_usd_micros: r.fund_micros };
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

  async revokeInvite(actor: string, id: string): Promise<RpcResult<{ revoked: true; refunded_usd_micros: number }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.sql.exec<InviteRow>("SELECT * FROM invites WHERE id = ?", id).toArray()[0];
      if (!r || (r.created_by !== actor && !ADMIN.has(me.role))) throw rpcError("not_found", "no such invite");
      this.sql.exec("UPDATE invites SET revoked = 1 WHERE id = ?", id);
      return { revoked: true as const, refunded_usd_micros: await this.settleInvite({ ...r, revoked: 1 }) };
    });
  }

  /**
   * Gives the inviter back the credit nobody can claim any more (the invite is revoked, expired or
   * used up). Idempotent: the ledger ignores a second refund with the same ref.
   */
  private async settleInvite(r: InviteRow): Promise<number> {
    if (r.fund_micros <= 0 || r.settled) return 0;
    if (inviteState(r) === "open") return 0;
    const unclaimed = Math.max(0, (r.max_uses ?? 0) - r.uses) * r.fund_micros;
    if (unclaimed > 0) await accountStub(this.env, memberAccount(r.created_by)).adjust(unclaimed, `invrefund:${r.id}`, `unclaimed invite credit returned (@${this.info().workspace})`);
    this.sql.exec("UPDATE invites SET settled = 1 WHERE id = ?", r.id);
    return unclaimed;
  }

  /** Pays the credit owed to members who joined with funded invites (idempotent per invite and member). */
  private async payGifts(): Promise<void> {
    const ws = this.info().workspace;
    for (const g of this.sql.exec<{ invite: string; account: string; amount: number }>("SELECT invite, account, amount FROM invite_gifts WHERE paid = 0 LIMIT 50").toArray()) {
      try {
        await accountStub(this.env, memberAccount(g.account)).adjust(g.amount, `invgift:${g.invite}:${g.account}`, `invite credit from @${ws}`);
        this.sql.exec("UPDATE invite_gifts SET paid = 1 WHERE invite = ? AND account = ?", g.invite, g.account);
      } catch (e) {
        console.error("chat invite gift", g.invite, g.account, e); // the alarm tries again
      }
    }
  }

  /** The invite a code names, if it can still be used. */
  private openInvite(code: string, hash: string): InviteRow {
    const inv = code.startsWith("inv_") ? this.sql.exec<InviteRow>("SELECT * FROM invites WHERE hash = ?", hash).toArray()[0] : undefined;
    if (!inv || inviteState(inv) !== "open") throw rpcError("not_found", "invite code is invalid, used up, revoked or expired");
    return inv;
  }

  /** What an invite offers, for anyone holding its code: the workspace, who invited, the credit. */
  async previewInvite(code: string): Promise<RpcResult<InvitePreview>> {
    return asResult(async () => {
      const info = this.info();
      await this.opLayer();
      const inv = this.openInvite(String(code ?? ""), await sha256Hex(String(code ?? "")));
      return {
        workspace: info.workspace, name: info.name, description: info.description, invited_by: this.member(inv.created_by)?.handle ?? null,
        role: inv.role, kind: inv.kind, credit_usd_micros: inv.fund_micros, expires: inv.expires, uses_left: inv.max_uses === null ? null : inv.max_uses - inv.uses,
        member_count: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n, opt_ins: this.optIns(null),
      };
    });
  }

  /**
   * Redeems an invite code. `handle` defaults to the account's own handle. With `check`, only says
   * whether the join would succeed (the invite, the handle, opt-ins), changing nothing: the invite
   * link checks this before it creates an account for someone new.
   */
  /**
   * Joins with an invite. `asAgent`: an AI client connected through devicebasedauth.org accepting
   * it as a member of its own (`account` is its key, `<owner>:<credential>`): it takes the
   * invite's role but is always labelled an agent, and its owner's account gets any credit.
   */
  async join(account: string, o: { code: string; handle?: string | null; name?: unknown; agent?: unknown; accept?: unknown; check?: boolean; asAgent?: boolean }): Promise<RpcResult<MemberRecord & { credit_usd_micros: number }>> {
    return asResult(async () => {
      this.info();
      await this.opLayer();
      const code = String(o.code ?? "");
      const inv = this.openInvite(code, await sha256Hex(code));
      if (o.asAgent && memberAccount(account) === account) throw rpcError("bad_request", "not an AI client's member key");
      if (this.member(account)) throw rpcError("conflict", o.asAgent ? "this AI client is already a member of this workspace" : "already a member of this workspace");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n >= MAX_MEMBERS) throw rpcError("conflict", `this workspace has reached ${MAX_MEMBERS} members`);
      if (!o.handle) throw rpcError("bad_request", o.asAgent ? "pick a handle of your own: {\"handle\": \"…\"}" : "pick a member handle (your account has none): {\"handle\": \"…\"}");
      const handle = checkMemberHandle(o.handle);
      if (this.sql.exec("SELECT 1 FROM members WHERE handle = ?", handle).toArray().length) throw rpcError("conflict", `@${handle} is taken in this workspace; pass another handle`);
      const name = o.name === undefined || o.name === null ? null : text("name", o.name);
      const agent = o.agent === undefined || o.agent === null ? null : text("agent", o.agent);
      // Joining a workspace whose policy has opt-ins means accepting them (spec/chat.md §6).
      const accepted = this.requireAccepted(null, o.accept);
      const rec: MemberRecord = { account, handle, name, role: inv.role, kind: o.asAgent ? "agent" : inv.kind, agent, joined_at: Date.now() };
      if (o.check) return { ...rec, credit_usd_micros: inv.fund_micros };
      this.ctx.storage.transactionSync(() => {
        for (const id of accepted) recordConsent(this.sql, account, WS_SCOPE, id, rec.joined_at);
        this.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", account, handle, name, rec.role, rec.kind, agent, rec.joined_at, inv.created_by);
        this.sql.exec("UPDATE invites SET uses = uses + 1 WHERE id = ?", inv.id);
        if (inv.fund_micros > 0) {
          this.sql.exec("INSERT OR IGNORE INTO invite_gifts (invite, account, amount, created_at) VALUES (?, ?, ?, ?)", inv.id, account, inv.fund_micros, rec.joined_at);
          // The last use claims the last of the credit: nothing is left to give back.
          if (inv.max_uses !== null && inv.uses + 1 >= inv.max_uses) this.sql.exec("UPDATE invites SET settled = 1 WHERE id = ?", inv.id);
        }
        // Everyone but guests joins #general.
        if (rec.role !== "guest" && this.room("c_general")) this.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", account, inv.created_by, rec.joined_at);
      });
      if (inv.fund_micros > 0) {
        await this.payGifts();
        await this.rearm(); // retries a gift that didn't go through
      }
      await this.d1Member(rec);
      // A new member can end a workspace-wide unanimous opt-in, which every room's snapshot carries.
      await this.syncRoomsFor(this.optIns(null).length ? null : account);
      return { ...rec, credit_usd_micros: inv.fund_micros };
    });
  }

  /**
   * An AI client connected through devicebasedauth.org joins as a member of its own (`agent`
   * kind, role member), brought by the person whose account connected it, so the workspace can
   * tell who is talking. `key` is `<owner>:<credential>` (auth.ts chatMember); the owner pays.
   */
  async joinAsAgent(owner: string, key: string, o: { handle?: unknown; name?: unknown; agent?: unknown; accept?: unknown }): Promise<RpcResult<MemberRecord>> {
    return asResult(async () => {
      if (memberAccount(key) !== owner || key === owner) throw rpcError("bad_request", "not an AI client's member key");
      const me = this.member(owner);
      if (!me) throw rpcError("not_found", "no such workspace (or the person who connected you isn't a member): ask for an invite");
      if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "guests and bots can't bring an AI client in");
      await this.opLayer();
      if (this.member(key)) throw rpcError("conflict", "this AI client is already a member of this workspace");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n >= MAX_MEMBERS) throw rpcError("conflict", `this workspace has reached ${MAX_MEMBERS} members`);
      if (!o.handle) throw rpcError("bad_request", `pick a handle of your own, not @${me.handle}'s: {"handle": "…"}`);
      const handle = checkMemberHandle(o.handle);
      if (this.sql.exec("SELECT 1 FROM members WHERE handle = ?", handle).toArray().length) throw rpcError("conflict", `@${handle} is taken in this workspace; pass another handle`);
      const name = o.name === undefined || o.name === null ? null : text("name", o.name);
      const agent = o.agent === undefined || o.agent === null ? null : text("agent", o.agent);
      const accepted = this.requireAccepted(null, o.accept);
      const rec: MemberRecord = { account: key, handle, name, role: "member", kind: "agent", agent, joined_at: Date.now() };
      this.ctx.storage.transactionSync(() => {
        for (const id of accepted) recordConsent(this.sql, key, WS_SCOPE, id, rec.joined_at);
        this.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", key, handle, name, rec.role, rec.kind, agent, rec.joined_at, owner);
        if (this.room("c_general")) this.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", key, owner, rec.joined_at);
      });
      await this.d1Member(rec);
      await this.syncRoomsFor(this.optIns(null).length ? null : key);
      return rec;
    });
  }

  /**
   * Everyone in the workspace. `invited_by` is who vouched for each member, as a handle: the
   * invite's creator, or the person who brought an AI client in (null for the owner, or once
   * that member has left). The server records it; members can't set it.
   */
  async members(actor: string): Promise<RpcResult<(MemberRecord & { invited_by: string | null })[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec<MemberRow & { invited_by: string | null }>("SELECT m.account, m.handle, m.name, m.role, m.kind, m.agent, m.joined_at, m.rate_per_min, m.burst, i.handle AS invited_by FROM members m LEFT JOIN members i ON i.account = m.invited_by AND i.account != m.account ORDER BY m.handle").toArray();
    });
  }

  /** Members change their own name and agent label; admins change roles, kinds, and per-member rate limits. */
  async updateMember(actor: string, handle: string, patch: { role?: unknown; kind?: unknown; name?: unknown; agent?: unknown; rate_per_min?: unknown; burst?: unknown }): Promise<RpcResult<MemberRecord>> {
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
        if (patch.role === "guest") await this.notLocked("guests");
        next.role = patch.role as ChatRole;
      }
      if (patch.kind !== undefined && patch.kind !== m.kind) {
        if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change how a member is labelled");
        if (!MEMBER_KINDS.includes(patch.kind as MemberKind)) throw rpcError("bad_request", "kind must be human, bot or agent");
        next.kind = patch.kind as MemberKind;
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
      this.sql.exec("UPDATE members SET name = ?, agent = ?, role = ?, kind = ?, rate_per_min = ?, burst = ? WHERE account = ?", next.name, next.agent, next.role, next.kind, next.rate_per_min ?? null, next.burst ?? null, m.account);
      await this.d1Member(next);
      await this.syncRoomsFor(m.role === "guest" || next.role === "guest" ? null : m.account);
      return next;
    });
  }

  /** Registers a bot member backed by a DBA or enrolled device (admins only). Charges go to the admin's account. */
  async addBotDevice(actor: string, o: { handle?: unknown; device_id?: unknown; name?: unknown; rate_per_min?: unknown; burst?: unknown }): Promise<RpcResult<MemberRecord>> {
    return asResult(async () => {
      const me = this.requireAdmin(actor);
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
      if (this.member(botAccount)) throw rpcError("conflict", "this device is already registered as a bot in this workspace");
      if (this.sql.exec("SELECT 1 FROM members WHERE handle = ?", o.handle).toArray().length) throw rpcError("conflict", `@${o.handle} is already taken in this workspace`);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n >= MAX_MEMBERS) throw rpcError("conflict", `this workspace has reached ${MAX_MEMBERS} members`);
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO members (account, handle, name, role, kind, agent, joined_at, invited_by, rate_per_min, burst) VALUES (?, ?, ?, 'bot', 'bot', NULL, ?, ?, ?, ?)", botAccount, o.handle, name, now, me.account, ratePerMin, burst);
        this.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", botAccount, me.account, now);
      });
      const rec = this.member(botAccount)!;
      await this.d1Member(rec);
      await this.syncRoomsFor(botAccount);
      return rec;
    });
  }

  /** Leave (yourself) or remove (admins). The owner can't leave; delete the workspace instead. */
  async removeMember(actor: string, handle: string): Promise<RpcResult<{ removed: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const m = this.memberByHandle(handle);
      if (m.account !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins remove members");
      if (m.role === "owner") throw rpcError("forbidden", "the owner can't leave; delete the workspace instead");
      await this.dropMember(m);
      // AI clients the member brought in as members of their own (joinAsAgent) leave with them.
      if (m.account === memberAccount(m.account)) {
        for (const a of this.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at FROM members WHERE substr(account, 1, ?) = ?", m.account.length + 1, `${m.account}:`).toArray()) await this.dropMember(a);
      }
      return { removed: true as const };
    });
  }

  private async dropMember(m: MemberRecord) {
    {
      const rooms = this.sql.exec<{ room: string }>("SELECT room FROM rooms WHERE private = 0 UNION SELECT room FROM room_members WHERE account = ?", m.account).toArray();
      const inbox = this.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", m.account).toArray()[0]?.topic;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE encrypted = 1 AND room IN (SELECT room FROM room_members WHERE account = ?)", Date.now(), m.account);
        this.sql.exec("DELETE FROM members WHERE account = ?", m.account);
        this.sql.exec("DELETE FROM room_members WHERE account = ?", m.account);
        this.sql.exec("DELETE FROM room_keys WHERE account = ?", m.account);
        this.sql.exec("DELETE FROM chat_devices WHERE account = ?", m.account);
        for (const t of ["room_prefs", "read_cursors", "thread_follows", "notifications", "inboxes", "reminders", "scheduled", "saved_later", "consents"]) this.sql.exec(`DELETE FROM ${t} WHERE account = ?`, m.account);
      });
      await this.env.DB.prepare("DELETE FROM chat_members WHERE workspace = ? AND account_id = ?").bind(this.info().workspace, m.account).run();
      // Their inbox, and the endpoints they routed it to, go with them.
      if (inbox) await this.dropTopic(inbox.slice(inbox.indexOf("/") + 1));
      if (this.sql.exec("SELECT 1 FROM policy WHERE scope = ? AND state = 'allow'", WS_SCOPE).toArray().length) await this.syncRoomsFor(null);
      else {
        for (const { room } of rooms) await this.syncRoom(room);
        for (const { name } of this.sql.exec<{ name: string }>("SELECT name FROM commands WHERE bot = ? OR created_by = ?", m.account, m.account).toArray()) await this.syncCommand(name);
      }
    }
  }

  // ---------- channels ----------
  async createChannel(actor: string, o: { name?: unknown; private?: unknown; public_read?: unknown; encrypted?: unknown; description?: unknown; topic_line?: unknown; guidelines?: unknown }): Promise<RpcResult<ChannelView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      if (me.role === "guest") throw rpcError("forbidden", "guests can't create channels");
      if (typeof o.name !== "string" || !CHANNEL_NAME_RE.test(o.name)) throw rpcError("bad_request", "channel name must match [a-z]([a-z0-9_-]{0,60}[a-z0-9])?");
      if (o.private !== undefined && typeof o.private !== "boolean") throw rpcError("bad_request", "private must be a boolean");
      if (o.public_read !== undefined && typeof o.public_read !== "boolean") throw rpcError("bad_request", "public_read must be a boolean");
      if (o.encrypted !== undefined && typeof o.encrypted !== "boolean") throw rpcError("bad_request", "encrypted must be a boolean");
      // An encrypted channel's members are exactly the people added to it: they hold its key.
      if (o.encrypted && o.private === false) throw rpcError("bad_request", "an encrypted channel is private");
      const encrypted = o.encrypted === true;
      const priv = o.private === true || encrypted;
      const publicRead = o.public_read === true;
      if (publicRead && (priv || encrypted)) throw rpcError("bad_request", "a private or encrypted channel cannot be world-readable");
      const room = `c_${o.name}`;
      if (this.room(room)) throw rpcError("conflict", `#${o.name} already exists`);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms").one().n >= MAX_ROOMS) throw rpcError("conflict", `this workspace has reached ${MAX_ROOMS} channels and DMs`);
      const description = o.description === undefined ? "" : text("description", o.description);
      const topicLine = o.topic_line === undefined ? "" : text("topic_line", o.topic_line);
      const guidelines = o.guidelines === undefined ? "" : text("guidelines", o.guidelines);
      await this.createTopicFor(room, "channel", () => {
        const now = Date.now();
        this.sql.exec("INSERT INTO rooms (room, kind, name, private, public_read, encrypted, description, topic_line, guidelines, created_by, created_at) VALUES (?, 'channel', ?, ?, ?, ?, ?, ?, ?, ?, ?)", room, o.name, priv ? 1 : 0, publicRead ? 1 : 0, encrypted ? 1 : 0, description, topicLine, guidelines, actor, now);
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
      await this.opLayer();
      return this.sql.exec<RoomRow>("SELECT * FROM rooms WHERE kind = 'channel' ORDER BY name").toArray().filter((r) => this.canSee(me, r)).map((r) => this.channelView(me, r));
    });
  }

  async getChannel(actor: string, name: string): Promise<RpcResult<ChannelView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      await this.opLayer();
      return this.channelView(me, this.visibleChannel(me, name));
    });
  }

  /** Public metadata for a world-readable channel (unauthenticated callers and anonymous feeds). */
  async publicChannel(name: string): Promise<RpcResult<{ workspace: string; name: string; topic: string; description: string; topic_line: string; guidelines: string; archived: boolean; public_read: true }>> {
    return asResult(async () => {
      if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) throw rpcError("not_found", "no such channel");
      const r = this.room(`c_${name}`);
      if (!r || r.kind !== "channel" || !r.public_read || r.private || r.encrypted) throw rpcError("not_found", "no such public channel");
      return {
        workspace: this.info().workspace,
        name: r.name!,
        topic: this.topicOf(r.room),
        description: r.description,
        topic_line: r.topic_line,
        guidelines: r.guidelines,
        archived: !!r.archived,
        public_read: true as const,
      };
    });
  }

  /**
   * Channel resources (description, topic line, guidelines), archiving, privacy and end-to-end
   * encryption: its creator (the channel's owner) or an admin. Privacy and encryption changes are
   * announced in the channel (docs/chat-privacy.md says what each means and what changing it does):
   * - turning encryption on makes the channel private, turns off its feeds and webhooks, and makes
   *   the next member client make a new key for the current members; earlier messages stay as they
   *   were (in the clear on the relay);
   * - turning it off keeps the room's sealed keys so members can still read the encrypted history;
   *   new messages are in the clear;
   * - an encrypted channel stays private, and #general's privacy and encryption don't change.
   */
  async updateChannel(actor: string, name: string, patch: { description?: unknown; topic_line?: unknown; guidelines?: unknown; archived?: unknown; private?: unknown; public_read?: unknown; encrypted?: unknown }): Promise<RpcResult<ChannelView & { changed?: ChannelChange }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.visibleChannel(me, name);
      if (r.created_by !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only the channel's creator or an admin can change it");
      if (patch.archived !== undefined && typeof patch.archived !== "boolean") throw rpcError("bad_request", "archived must be a boolean");
      if (patch.private !== undefined && typeof patch.private !== "boolean") throw rpcError("bad_request", "private must be a boolean");
      if (patch.public_read !== undefined && typeof patch.public_read !== "boolean") throw rpcError("bad_request", "public_read must be a boolean");
      if (patch.encrypted !== undefined && typeof patch.encrypted !== "boolean") throw rpcError("bad_request", "encrypted must be a boolean");
      if (patch.archived === true && r.room === "c_general") throw rpcError("forbidden", "#general can't be archived");
      const wasPrivate = !!r.private, wasEncrypted = !!r.encrypted, wasPublicRead = !!r.public_read;
      const encrypted = patch.encrypted === undefined ? wasEncrypted : patch.encrypted;
      // Turning encryption on makes the channel private unless the request says otherwise (which it can't).
      const priv = patch.private === undefined ? (encrypted && !wasEncrypted ? true : wasPrivate) : patch.private;
      if (encrypted && !priv) throw rpcError("bad_request", wasEncrypted && patch.encrypted === undefined ? "an encrypted channel is private: turn encryption off first (\"encrypted\": false)" : "an encrypted channel is private", { code: "encrypted_is_private" });
      if (r.room === "c_general" && (priv !== wasPrivate || encrypted !== wasEncrypted)) throw rpcError("forbidden", "#general is everyone's channel: its privacy and encryption don't change");
      const publicRead = patch.public_read === undefined ? (priv || encrypted ? false : wasPublicRead) : patch.public_read;
      if (publicRead && (priv || encrypted)) throw rpcError("bad_request", "a private or encrypted channel cannot be world-readable");
      const next = {
        description: patch.description === undefined ? r.description : text("description", patch.description),
        topic_line: patch.topic_line === undefined ? r.topic_line : text("topic_line", patch.topic_line),
        guidelines: patch.guidelines === undefined ? r.guidelines : text("guidelines", patch.guidelines),
        archived: patch.archived === undefined ? r.archived : patch.archived ? 1 : 0,
      };
      const now = Date.now();
      const changed: ChannelChange = {};
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE rooms SET description = ?, topic_line = ?, guidelines = ?, archived = ? WHERE room = ?", next.description, next.topic_line, next.guidelines, next.archived, r.room);
        if (priv !== wasPrivate) {
          this.sql.exec("UPDATE rooms SET private = ? WHERE room = ?", priv ? 1 : 0, r.room);
          changed.private = priv;
        }
        if (publicRead !== wasPublicRead) {
          this.sql.exec("UPDATE rooms SET public_read = ? WHERE room = ?", publicRead ? 1 : 0, r.room);
          changed.public_read = publicRead;
        }
        if (encrypted !== wasEncrypted) {
          changed.encrypted = encrypted;
          if (encrypted) {
            // The next member client to open the room makes a new key for the members now in it;
            // copies sealed to anyone else (from an earlier encrypted period) go.
            this.sql.exec("UPDATE rooms SET encrypted = 1, key_reset_at = ?, encryption_changed_at = ?, encryption_changed_by = ? WHERE room = ?", now, now, actor, r.room);
            this.sql.exec("DELETE FROM room_keys WHERE room = ? AND account NOT IN (SELECT account FROM room_members WHERE room = ?)", r.room, r.room);
            // The relay can't read what feeds and webhooks would carry: they stop.
            changed.feeds_revoked = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM feeds WHERE room = ? AND revoked = 0", r.room).one().n;
            this.sql.exec("UPDATE feeds SET revoked = 1 WHERE room = ? AND revoked = 0", r.room);
            changed.webhooks_disabled = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks WHERE room = ? AND disabled = 0", r.room).one().n;
            this.sql.exec("UPDATE webhooks SET disabled = 1 WHERE room = ?", r.room);
            this.sql.exec("DELETE FROM hook_queue WHERE hook IN (SELECT id FROM webhooks WHERE room = ?)", r.room);
          } else {
            // Members keep reading the encrypted history with the keys they were sealed; no new key is made.
            this.sql.exec("UPDATE rooms SET encrypted = 0, key_reset_at = NULL, encryption_changed_at = ?, encryption_changed_by = ? WHERE room = ?", now, actor, r.room);
          }
        }
      });
      if (next.archived !== r.archived || changed.private !== undefined || changed.public_read !== undefined || changed.encrypted !== undefined) await this.syncRoom(r.room);
      if (changed.private !== undefined || changed.public_read !== undefined || changed.encrypted !== undefined) await this.announce(r.room, channelChangeNotice(me.handle, changed, wasPrivate, `${this.env.BASE_URL}/docs/chat-privacy`), ["chat", "settings"]);
      const view = this.channelView(me, this.room(r.room)!);
      return Object.keys(changed).length ? { ...view, changed } : view;
    });
  }

  /** Deletes a channel and its history. Admins only; #general stays. */
  async deleteChannel(actor: string, name: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      const me = this.requireAdmin(actor);
      const r = this.visibleChannel(me, name);
      if (r.room === "c_general") throw rpcError("forbidden", "#general can't be deleted");
      await this.dropTopic(r.room);
      for (const { name } of this.sql.exec<{ name: string }>("SELECT name FROM commands WHERE room = ?", r.room).toArray()) await this.dropTopic(`k_${name}`);
      this.sql.exec("DELETE FROM commands WHERE room = ?", r.room);
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM room_members WHERE room = ?", r.room);
        this.sql.exec("DELETE FROM rooms WHERE room = ?", r.room);
        for (const t of ["room_prefs", "read_cursors", "room_log", "thread_follows", "notifications", "scheduled", "saved_later", "bookmarks", "room_keys"]) this.sql.exec(`DELETE FROM ${t} WHERE room = ?`, r.room);
        for (const t of ["policy", "consents"]) this.sql.exec(`DELETE FROM ${t} WHERE scope = ?`, r.room);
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
  async addChannelMember(actor: string, name: string, handle?: string | null, accept?: unknown): Promise<RpcResult<{ added: true }>> {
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
      if (who.role === "guest") await this.need("guests", actor, r.room);
      await this.opLayer();
      // Joining a channel yourself means accepting its opt-ins; someone added by others accepts later, or not.
      const accepted = self && !this.inRoom(r.room, actor) ? this.requireAccepted(r.room, accept) : [];
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", r.room, who.account, actor, now);
        for (const id of accepted) recordConsent(this.sql, who.account, r.room, id, now);
      });
      // The snapshot carries unanimity among the channel's members, so a join can change it.
      await this.syncRoom(r.room);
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
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM room_members WHERE room = ? AND account = ?", r.room, who.account);
        // Their copies of the key go, and the next key the members make leaves them out.
        forgetRoomKeys(this.sql, r.room, who.account);
        if (r.encrypted) this.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE room = ?", Date.now(), r.room);
      });
      await this.syncRoom(r.room);
      return { removed: true as const };
    });
  }

  // ---------- direct messages ----------
  /** The DM topic shared by the caller and `handles` (1–31 others), created on first use. */
  async openDm(actor: string, handles: unknown, encrypted: unknown = false): Promise<RpcResult<DmView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      if (!Array.isArray(handles) || handles.length > 31 || !handles.every((h) => typeof h === "string")) throw rpcError("bad_request", "members must be 0–31 member handles");
      const others = (handles as string[]).map((h) => this.memberByHandle(h));
      const accounts = [...new Set([actor, ...others.map((m) => m.account)])].sort();
      const ws = this.info().workspace;
      if (typeof encrypted !== "boolean") throw rpcError("bad_request", "encrypted must be a boolean");
      // An encrypted DM is another room with the same people (spec/chat.md §2).
      const topic = await dmTopic(ws, accounts, { encrypted });
      const room = topic.slice(topic.indexOf("/") + 1);
      if (!this.room(room)) {
        const L = chatLimits(this.env);
        if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms WHERE kind = 'dm' AND created_by = ? AND created_at > ?", actor, Date.now() - 86_400_000).one().n >= L.dmsPerDay) {
          throw rpcError("rate_limited", `at most ${L.dmsPerDay} new direct messages a day each`, { retry_after_s: 3600 });
        }
        if (me.role === "guest" && others.some((o) => o.role !== "guest" && !ADMIN.has(o.role))) {
          // Guests may DM admins and other guests only.
          throw rpcError("forbidden", "guests can only message admins");
        }
        await this.createTopicFor(room, "dm", () => {
          const now = Date.now();
          this.sql.exec("INSERT INTO rooms (room, kind, name, private, encrypted, created_by, created_at) VALUES (?, 'dm', NULL, 1, ?, ?, ?)", room, encrypted ? 1 : 0, actor, now);
          for (const a of accounts) this.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", room, a, actor, now);
        });
      }
      return this.dmView(room);
    });
  }

  private dmView(room: string): DmView {
    const r = this.room(room)!;
    const members = this.sql.exec<{ handle: string }>("SELECT m.handle FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", room).toArray().map((x) => x.handle);
    return { id: room.slice(2), topic: this.topicOf(room), members, created_at: r.created_at, encrypted: !!r.encrypted };
  }

  async listDms(actor: string): Promise<RpcResult<DmView[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec<{ room: string }>("SELECT r.room FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE r.kind = 'dm' AND rm.account = ? ORDER BY r.created_at", actor).toArray().map((x) => this.dmView(x.room));
    });
  }

  // ---------- end-to-end encrypted rooms (spec/chat.md §5.1) ----------
  /** Registers one of the caller's devices for encrypted rooms, with its signature as proof of holding the key. */
  async addChatDevice(actor: string, o: { device?: unknown; proof?: unknown; name?: unknown }): Promise<RpcResult<ChatDeviceView>> {
    return asResult(async () => {
      this.requireMember(actor);
      const device = await checkDeviceProof(this.info().workspace, actor, o.device, o.proof);
      const name = o.name === undefined ? "" : text("name", o.name);
      const known = this.sql.exec("SELECT 1 FROM chat_devices WHERE account = ? AND device = ?", actor, device).toArray().length > 0;
      if (!known && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_devices WHERE account = ?", actor).one().n >= MAX_CHAT_DEVICES) {
        throw rpcError("conflict", `at most ${MAX_CHAT_DEVICES} devices each: remove one first`);
      }
      const now = Date.now();
      this.sql.exec("INSERT INTO chat_devices (account, device, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account, device) DO UPDATE SET name = excluded.name", actor, device, name, now);
      if (!known) await appendKeyLog(this.sql, { action: "device.add", actor, account: actor, device, detail: name || null, time: now });
      return this.sql.exec<ChatDeviceView>("SELECT device, name, created_at FROM chat_devices WHERE account = ? AND device = ?", actor, device).one();
    });
  }

  async listChatDevices(actor: string): Promise<RpcResult<ChatDeviceView[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec<ChatDeviceView>("SELECT device, name, created_at FROM chat_devices WHERE account = ? ORDER BY created_at", actor).toArray();
    });
  }

  /** Removes a device and every key sealed to it. */
  async removeChatDevice(actor: string, device: string): Promise<RpcResult<{ removed: true }>> {
    return asResult(async () => {
      this.requireMember(actor);
      if (!this.sql.exec("SELECT 1 FROM chat_devices WHERE account = ? AND device = ?", actor, device).toArray().length) throw rpcError("not_found", "no such device");
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM chat_devices WHERE account = ? AND device = ?", actor, device);
        this.sql.exec("DELETE FROM room_keys WHERE account = ? AND device = ?", actor, device);
      });
      await appendKeyLog(this.sql, { action: "device.remove", actor, account: actor, device });
      return { removed: true as const };
    });
  }

  /**
   * Registers a chat bridge's device for a member (chat/bridges.ts): the member approved it from
   * its own session and the bridge proved it holds the key, so no registration proof is needed here.
   */
  async addBridgeDevice(actor: string, device: string, name: string): Promise<RpcResult<ChatDeviceView>> {
    return asResult(async () => {
      this.requireMember(actor);
      const known = this.sql.exec("SELECT 1 FROM chat_devices WHERE account = ? AND device = ?", actor, device).toArray().length > 0;
      if (!known && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_devices WHERE account = ?", actor).one().n >= MAX_CHAT_DEVICES) {
        throw rpcError("conflict", `at most ${MAX_CHAT_DEVICES} devices each: remove one first`);
      }
      const now = Date.now();
      this.sql.exec("INSERT INTO chat_devices (account, device, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account, device) DO UPDATE SET name = excluded.name", actor, device, name.slice(0, 80), now);
      if (!known) await appendKeyLog(this.sql, { action: "bridge.add", actor, account: actor, device, detail: name.slice(0, 80) || null, time: now });
      return this.sql.exec<ChatDeviceView>("SELECT device, name, created_at FROM chat_devices WHERE account = ? AND device = ?", actor, device).one();
    });
  }

  /**
   * Takes a revoked bridge's device out of the key directory: its sealed keys go, and every
   * encrypted room it held a key for rotates (the next member client to get ready makes a new key
   * that leaves it out), because it saw those rooms' keys. Older messages stay readable to members.
   * Works whether or not the member is still here (it may have left).
   */
  async removeBridgeDevice(account: string, device: string): Promise<{ rotated: string[] }> {
    if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return { rotated: [] };
    const rooms = this.sql.exec<{ room: string }>("SELECT DISTINCT room FROM room_keys WHERE account = ? AND device = ?", account, device).toArray().map((r) => r.room);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM chat_devices WHERE account = ? AND device = ?", account, device);
      this.sql.exec("DELETE FROM room_keys WHERE account = ? AND device = ?", account, device);
      for (const room of rooms) this.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE room = ? AND encrypted = 1", now, room);
    });
    await appendKeyLog(this.sql, { action: "bridge.remove", actor: account, account, device, detail: rooms.length ? `rotated:${rooms.join(",")}` : null, time: now });
    return { rotated: rooms };
  }

  /** Whether a room is end-to-end encrypted (false for no such room). */
  async isEncrypted(room: string): Promise<boolean> {
    return !!this.room(room)?.encrypted;
  }

  /** An encrypted room the actor is in. */
  private encryptedRoom(me: MemberRecord, room: string): RoomRow {
    const r = this.room(room);
    if (!r || !this.inRoom(room, me.account)) throw rpcError("not_found", room.startsWith("c_") ? `no channel #${room.slice(2)}` : "no such DM");
    // A room whose encryption was turned off keeps its keys, for reading its encrypted history.
    if (!r.encrypted && r.encryption_changed_at === null) throw rpcError("bad_request", "this room isn't end-to-end encrypted");
    return r;
  }

  /** The room's keys sealed to the caller's devices, and everyone's devices to seal keys to. */
  async roomKeys(actor: string, room: string): Promise<RpcResult<RoomKeysView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.encryptedRoom(me, room);
      const keys = this.sql.exec<{ wrapped: string; by: string; created_at: number }>(
        "SELECT k.wrapped, k.by, k.created_at FROM room_keys k JOIN chat_devices d ON d.account = k.account AND d.device = k.device WHERE k.room = ? AND k.account = ? ORDER BY k.created_at DESC", r.room, actor,
      ).toArray().map((k): RoomKeyView => ({ ...JSON.parse(k.wrapped), by: this.member(k.by)?.handle ?? null, created_at: k.created_at }));
      const devs = this.sql.exec<{ handle: string; device: string; name: string }>(
        "SELECT m.handle, d.device, d.name FROM room_members rm JOIN members m ON m.account = rm.account JOIN chat_devices d ON d.account = rm.account WHERE rm.room = ? ORDER BY m.handle, d.created_at", r.room,
      ).toArray();
      const held = new Map<string, string[]>();
      for (const k of this.sql.exec<{ device: string; kid: string }>("SELECT device, kid FROM room_keys WHERE room = ? ORDER BY created_at", r.room).toArray()) held.set(k.device, [...(held.get(k.device) ?? []), k.kid]);
      const members = new Map<string, RoomKeysView["members"][number]>();
      for (const h of this.sql.exec<{ handle: string }>("SELECT m.handle FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", r.room).toArray()) members.set(h.handle, { handle: h.handle, devices: [] });
      for (const d of devs) members.get(d.handle)?.devices.push({ device: d.device, name: d.name, kids: held.get(d.device) ?? [] });
      return { room: r.room, topic: this.topicOf(r.room), rotate_after: r.key_reset_at, keys, members: [...members.values()], ...(r.encrypted ? {} : { encrypted: false }) };
    });
  }

  /** Stores keys a member sealed to room members' devices (the relay can't open them). */
  async putRoomKeys(actor: string, room: string, keys: unknown): Promise<RpcResult<{ stored: number }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.encryptedRoom(me, room);
      const list = checkWrappedKeys(keys, this.topicOf(r.room));
      const owners = new Map(this.sql.exec<{ account: string; device: string }>(
        "SELECT d.account, d.device FROM chat_devices d JOIN room_members rm ON rm.account = d.account WHERE rm.room = ?", r.room,
      ).toArray().map((d) => [d.device, d.account]));
      list.forEach((k, i) => { if (!owners.has(k.to)) throw rpcError("forbidden", `keys[${i}] is sealed to ${k.to}, which isn't a device of a member of this room`); });
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        for (const k of list) {
          this.sql.exec("INSERT INTO room_keys (room, kid, device, account, wrapped, by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(room, kid, device) DO UPDATE SET wrapped = excluded.wrapped, by = excluded.by, created_at = excluded.created_at",
            r.room, k.kid, k.to, owners.get(k.to)!, JSON.stringify(k), actor, now);
        }
        pruneRoomKids(this.sql, r.room);
      });
      const kids = [...new Set(list.map((k) => k.kid))].sort();
      const targets = [...new Set(list.map((k) => k.to))].sort();
      await appendKeyLog(this.sql, { action: "room.keys", actor, account: actor, room: r.room, detail: `kids=${kids.join(",")};devices=${targets.length}`, time: now });
      return { stored: list.length };
    });
  }

  /** Returns hash-chained key transparency log entries after `after` plus the current head. */
  async keyLog(actor: string, after = 0, limit = 200): Promise<RpcResult<{ entries: import("@subetha/sdk/chat").KeyLogEntry[]; head: KeyLogHead }>> {
    return asResult(async () => {
      this.requireMember(actor);
      return readKeyLog(this.sql, Math.max(0, Math.floor(after)), limit);
    });
  }

  /** The topic of a channel the actor can see (for the message routes). */
  async channelTopic(actor: string, name: string): Promise<RpcResult<string>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      return this.topicOf(this.visibleChannel(me, name).room);
    });
  }

  // ---------- commands (spec/chat.md §3.5, CHAT_PLAN.md §3.9) ----------
  private commandRow(name: string): CommandRow | null {
    return this.sql.exec<CommandRow>("SELECT * FROM commands WHERE name = ?", name).toArray()[0] ?? null;
  }
  /** The command topic's snapshot: its handler and creator read it; the handler answers there. */
  private commandAccess(c: CommandRow): ChatAccess {
    const members: Record<string, ChatMemberInfo> = {};
    for (const a of new Set([c.bot, c.created_by])) {
      const m = this.member(a);
      if (m) members[m.account] = { handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind, ...(m.agent ? { agent: m.agent } : {}) };
    }
    return { workspace: this.info().workspace, room: `k_${c.name}`, kind: "command", private: true, archived: false, members, policy: this.policySnap(c.room) };
  }
  private async syncCommand(name: string) {
    const c = this.commandRow(name);
    if (c) await topicStub(this.env, this.topicOf(`k_${name}`)).setChatAccess(this.commandAccess(c));
  }
  private commandView(c: CommandRow): CommandView {
    return {
      name: c.name, description: c.description, usage: c.usage, args: c.args ? JSON.parse(c.args) : null,
      handler: { type: c.handler, ...(c.url ? { url: c.url } : {}), ...(c.tool ? { tool: c.tool } : {}) },
      channel: c.room ? c.room.slice(2) : null, topic: this.topicOf(`k_${c.name}`),
      bot: this.member(c.bot)?.handle ?? null, created_by: this.member(c.created_by)?.handle ?? null, created_at: c.created_at, updated_at: c.updated_at,
    };
  }
  /** Who may change a command: admins, for a channel's command its creator, and the command's own creator. */
  private canEditCommand(me: MemberRecord, room: RoomRow | null, c: CommandRow | null): boolean {
    if (ADMIN.has(me.role)) return true;
    if (c && c.created_by === me.account) return true;
    return !!room && room.created_by === me.account;
  }

  /** Registers or changes a command. Returns its view, and the signing secret when new or rotated. */
  async setCommand(actor: string, name: string, o: Record<string, unknown>): Promise<RpcResult<CommandView & { secret?: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      checkCommandName(name);
      const prev = this.commandRow(name);
      const channel = o.channel === undefined ? (prev?.room ? prev.room.slice(2) : null) : o.channel;
      if (channel !== null && typeof channel !== "string") throw rpcError("bad_request", "channel must be a channel name or null");
      const r = channel ? this.visibleChannel(me, channel) : null;
      if (r?.encrypted) throw rpcError("encryption_required", `#${r.name} is end-to-end encrypted: commands would read its messages`);
      if (prev && (prev.room ?? null) !== (r?.room ?? null) && !this.canEditCommand(me, prev.room ? this.room(prev.room) : null, prev)) throw rpcError("forbidden", "only its creator or an admin can move a command");
      if (!this.canEditCommand(me, r, prev)) throw rpcError("forbidden", r ? "only the channel's creator or an admin adds commands to it" : "only admins add workspace commands");
      if (!prev && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM commands").one().n >= MAX_COMMANDS) throw rpcError("conflict", `a workspace has at most ${MAX_COMMANDS} commands`);
      const def = checkCommandDef(o, prev);
      await this.notLocked(HANDLER_MECHANISM[def.handler]);
      // Responses are posted as the bot: the one registering it, or a member with the bot role.
      let bot = prev?.bot ?? actor;
      if (o.bot !== undefined) {
        const b = this.memberByHandle(String(o.bot));
        if (b.account !== actor && b.role !== "bot") throw rpcError("forbidden", "a command answers as you or as a member with the bot role");
        bot = b.account;
      }
      const rotate = !prev || o.rotate_secret === true;
      const secret = rotate ? `whsec_${randomBase32(20)}` : prev!.secret;
      const now = Date.now();
      if (!prev) await this.createTopic(`k_${name}`, "command");
      this.sql.exec(
        `INSERT INTO commands (name, room, description, usage, args, handler, url, tool, token, secret, bot, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET room = excluded.room, description = excluded.description, usage = excluded.usage, args = excluded.args, handler = excluded.handler,
           url = excluded.url, tool = excluded.tool, token = excluded.token, secret = excluded.secret, bot = excluded.bot, updated_at = excluded.updated_at`,
        name, r?.room ?? null, def.description, def.usage, def.args ? JSON.stringify(def.args) : null, def.handler, def.url, def.tool, def.token, secret, bot, actor, now, now,
      );
      await this.syncCommand(name);
      return { ...this.commandView(this.commandRow(name)!), ...(rotate ? { secret } : {}) };
    });
  }

  async deleteCommand(actor: string, name: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const c = this.commandRow(name);
      if (!c) throw rpcError("not_found", `no command /${name}`);
      if (!this.canEditCommand(me, c.room ? this.room(c.room) : null, c)) throw rpcError("forbidden", "only its creator, the channel's creator or an admin can remove a command");
      await this.dropTopic(`k_${name}`);
      this.sql.exec("DELETE FROM commands WHERE name = ?", name);
      return { deleted: true as const };
    });
  }

  /** Commands the actor can see: the workspace's, and those of channels they can see (or just `channel`'s). */
  async listCommands(actor: string, channel?: string | null): Promise<RpcResult<CommandView[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const only = channel ? this.visibleChannel(me, channel).room : null;
      return this.sql.exec<CommandRow>("SELECT * FROM commands ORDER BY name").toArray()
        .filter((c) => (only ? c.room === null || c.room === only : c.room === null || (() => { const r = this.room(c.room!); return !!r && this.canSee(me, r); })()))
        .map((c) => this.commandView(c));
    });
  }

  /**
   * Running a registered command in a room: checks the actor may post there and the handler's
   * mechanism applies to them, and returns what the relay needs to publish and dispatch it.
   */
  async resolveCommand(actor: string, room: string, name: string): Promise<RpcResult<ResolvedCommand & { from: Record<string, unknown>; workspace: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.readableRoom(me, room);
      if (r.archived) throw rpcError("topic_paused", "this channel is archived");
      if (r.encrypted) throw rpcError("encryption_required", "commands are off in end-to-end encrypted rooms: the relay can't read them");
      const c = this.commandRow(name);
      if (!c || (c.room !== null && c.room !== r.room)) throw rpcError("not_found", `no command /${name} here (/help lists them)`);
      await this.need(HANDLER_MECHANISM[c.handler], actor, r.kind === "channel" ? r.room : null);
      const bot = this.member(c.bot);
      if (!bot) throw rpcError("conflict", `/${name}'s handler is no longer a member`);
      return {
        name: c.name, handler: c.handler, url: c.url, tool: c.tool, token: c.token, secret: c.secret, args: c.args ? JSON.parse(c.args) : null, usage: c.usage,
        topic: this.topicOf(`k_${c.name}`), bot: { account: bot.account, handle: bot.handle }, workspace: this.info().workspace,
        from: { account: me.account, handle: me.handle, ...(me.name ? { name: me.name } : {}), kind: me.kind, ...(me.agent ? { agent: me.agent } : {}) },
      };
    });
  }

  /** The secret a response URL is signed with, and who its responses come from (internal). */
  async commandHandler(name: string): Promise<RpcResult<{ secret: string; bot: string; topic: string }>> {
    return asResult(async () => {
      const c = this.commandRow(name);
      if (!c) throw rpcError("not_found", `no command /${name}`);
      return { secret: c.secret, bot: c.bot, topic: this.topicOf(`k_${c.name}`) };
    });
  }

  /**
   * Called by a command topic after it stores a response: in the room as its author (`in_channel`),
   * or to the person who ran the command, in their inbox (`ephemeral`). Never called by a client.
   */
  async onCommandResponse(r: CommandResponse): Promise<void> {
    if (!this.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return;
    const inv = r.invocation;
    const invoker = this.sql.exec<MemberRow>("SELECT * FROM members WHERE handle = ?", inv.user).toArray()[0];
    const room = this.room(inv.room);
    if (!invoker || !room) return;
    const ws = this.info().workspace;
    const where = room.kind === "channel" ? `/chat/@${ws}/${room.name}` : `/chat/@${ws}/~${room.room.slice(2)}`;
    const ephemeral = (message: string, content_type: string, idem: string) => this.publishToInbox(invoker, {
      title: `/${inv.command}${r.handle ? ` · @${r.handle}` : ""}`, message, content_type: content_type as Envelope["content_type"], priority: 2, tags: ["chat", "response"],
      click: `${this.env.BASE_URL}${where}`,
      chat: { v: 1, kind: "notify", reason: "response", room: inv.room, command: r.command, response: r.id, ...(r.handle ? { by: r.handle } : {}), ...(inv.thread ? { thread: inv.thread } : {}) },
    }, idem, false);
    if (r.visibility === "ephemeral") { await ephemeral(r.message, r.content_type, `resp:${r.id}`); return; }
    const topic = this.topicOf(room.room);
    const caller: Caller = { accountId: memberAccount(r.by), member: r.by, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    let error: string | null = null;
    try {
      const out = await topicStub(this.env, topic).publish({
        envelope: { topic, message: r.message, content_type: r.content_type, chat: inv.thread ? { v: 1, kind: "reply", thread: inv.thread } : { v: 1, kind: "post" } } as Envelope,
        caller, autoCreateOwner: null, chatWorkspace: true, idempotencyKey: `resp:${r.id}`, bodyHash: r.id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
      });
      if (!out.ok) error = out.error.message ?? out.error.code;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (error !== null) await ephemeral(`@${r.handle ?? "the handler"}'s response couldn't be posted here: ${error}`, "text/plain", `resp-fail:${r.id}`);
  }

  // ---------- feeds and webhooks (spec/chat.md §9, CHAT_PLAN.md §8) ----------
  private feedView(f: FeedRow): FeedView {
    const r = f.room ? this.room(f.room) : null;
    return {
      id: f.id, scope: f.scope, ...(r?.kind === "channel" ? { channel: r.name! } : f.room?.startsWith("d_") ? { dm: f.room.slice(2) } : {}), ...(f.thread ? { thread: f.thread } : {}), ...(f.query ? { query: f.query } : {}),
      title: f.title, created_by: this.member(f.account)?.handle ?? null, created_at: f.created_at, last_read_at: f.last_read_at, revoked: !!f.revoked,
    };
  }
  /** A room named by a request: `channel` (a name) or `dm` (an id). */
  private namedRoom(me: MemberRecord, o: { channel?: unknown; dm?: unknown }): RoomRow {
    if (typeof o.channel === "string" && o.channel) return this.visibleChannel(me, o.channel.replace(/^#/, ""));
    if (typeof o.dm === "string" && /^[a-z2-7]{26}$/.test(o.dm)) return this.readableRoom(me, `d_${o.dm}`);
    throw rpcError("bad_request", "name a channel (or a dm)");
  }

  /** Makes a feed token for a room, a thread or the caller's inbox. The token is returned only now. */
  async createFeed(actor: string, o: Record<string, unknown>): Promise<RpcResult<FeedView & { token: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const scope = (o.scope ?? (o.thread ? "thread" : o.channel || o.dm ? "room" : undefined)) as FeedScope | undefined;
      if (!scope || !FEED_SCOPES.includes(scope)) throw rpcError("bad_request", "scope must be room, thread, inbox or search");
      let r: RoomRow | null = null, thread: string | null = null, query: string | null = null;
      if (scope === "search") {
        if (typeof o.query !== "string" || !o.query.trim() || o.query.length > MAX_FEED_QUERY) throw rpcError("bad_request", `query must be a search of 1-${MAX_FEED_QUERY} characters`);
        const q = parseSearchQuery(o.query);
        if (q.errors.length) throw rpcError("bad_request", `can't search for that: ${q.errors.join("; ")}`);
        if (searchIsEmpty(q)) throw rpcError("bad_request", "query must search for something");
        if (!searchPlacesIn(q, this.info().workspace)) throw rpcError("bad_request", `a search feed is in @${this.info().workspace}; in:@ names another workspace`);
        query = o.query.trim();
        await this.need("feeds", actor, null);
      } else if (scope !== "inbox") {
        r = this.namedRoom(me, o);
        if (r.encrypted) throw rpcError("encryption_required", "feeds are off in end-to-end encrypted rooms: the relay can't read them");
        await this.need("feeds", actor, r.kind === "channel" ? r.room : null);
        if (scope === "thread") {
          if (typeof o.thread !== "string" || !ULID_RE.test(o.thread)) throw rpcError("bad_request", "thread must be the id of its first message");
          thread = o.thread.toUpperCase();
        }
      } else await this.need("feeds", actor, null);
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM feeds WHERE account = ? AND revoked = 0", actor).one().n >= MAX_FEEDS_PER_MEMBER) throw rpcError("conflict", `at most ${MAX_FEEDS_PER_MEMBER} feeds each: revoke one first`);
      const ws = this.info().workspace;
      const fallback = scope === "inbox" ? `@${me.handle}'s notifications in @${ws}` : scope === "search" ? `"${[...query!].length > 60 ? [...query!].slice(0, 59).join("") + "…" : query}" in @${ws}` : r!.kind === "channel" ? `#${r!.name}${thread ? " thread" : ""} in @${ws}` : `Direct message in @${ws}`;
      const title = feedTitle(o.title, fallback);
      const token = `sfeed_${randomBase32(20)}`;
      const id = ulid();
      this.sql.exec("INSERT INTO feeds (id, hash, account, scope, room, thread, query, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, await sha256Hex(token), actor, scope, r?.room ?? null, thread, query, title, Math.floor(Date.now() / 1000));
      return { ...this.feedView(this.sql.exec<FeedRow>("SELECT * FROM feeds WHERE id = ?", id).one()), token };
    });
  }

  /** The caller's feeds (admins: everyone's with `all`). */
  async listFeeds(actor: string, all = false): Promise<RpcResult<FeedView[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      if (all && !ADMIN.has(me.role)) throw rpcError("forbidden", "workspace admins only");
      const rows = all ? this.sql.exec<FeedRow>("SELECT * FROM feeds ORDER BY created_at DESC").toArray() : this.sql.exec<FeedRow>("SELECT * FROM feeds WHERE account = ? ORDER BY created_at DESC", actor).toArray();
      return rows.map((f) => this.feedView(f));
    });
  }

  async revokeFeed(actor: string, id: string): Promise<RpcResult<FeedView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const f = this.sql.exec<FeedRow>("SELECT * FROM feeds WHERE id = ?", id).toArray()[0];
      if (!f || (f.account !== actor && !ADMIN.has(me.role))) throw rpcError("not_found", "no such feed");
      this.sql.exec("UPDATE feeds SET revoked = 1 WHERE id = ?", id);
      return this.feedView({ ...f, revoked: 1 });
    });
  }

  /**
   * Serving a feed (internal): its token's hash → what to read, as whom. Refused once revoked, or
   * when its member can no longer read the room or the feeds mechanism no longer applies to them.
   */
  async resolveFeed(hash: string): Promise<RpcResult<ResolvedFeed>> {
    return asResult(async () => {
      const f = this.sql.exec<FeedRow>("SELECT * FROM feeds WHERE hash = ? AND revoked = 0", hash).toArray()[0];
      const me = f ? this.member(f.account) : null;
      if (!f || !me) throw rpcError("not_found", "no such feed (revoked, or its member left)");
      const ws = this.info().workspace;
      let out: ResolvedFeed;
      if (f.scope === "search") {
        await this.need("feeds", me.account, null);
        out = { id: f.id, scope: f.scope, title: f.title, workspace: ws, account: me.account, topic: "", query: f.query!, description: `Messages matching "${f.query}" in @${ws}` };
      } else if (f.scope === "inbox") {
        await this.need("feeds", me.account, null);
        out = { id: f.id, scope: f.scope, title: f.title, workspace: ws, account: me.account, topic: await this.ensureInbox(me), description: `Notifications for @${me.handle} in @${ws}` };
      } else {
        const r = this.readableRoom(me, f.room!);
        await this.need("feeds", me.account, r.kind === "channel" ? r.room : null);
        out = {
          id: f.id, scope: f.scope, title: f.title, workspace: ws, account: me.account, topic: this.topicOf(r.room),
          ...(r.kind === "channel" ? { channel: r.name! } : { dm: r.room.slice(2) }), ...(f.thread ? { thread: f.thread } : {}),
          description: r.kind === "channel" ? r.description || r.topic_line || `#${r.name} in @${ws}` : `A direct message in @${ws}`,
        };
      }
      this.sql.exec("UPDATE feeds SET last_read_at = ? WHERE id = ?", Math.floor(Date.now() / 1000), f.id);
      return out;
    });
  }

  /**
   * A member's personal feed reading this workspace (chat/personal-feeds.ts): refused where the
   * feeds mechanism doesn't apply to them, otherwise the topic their notifications are in.
   */
  async personalFeed(account: string): Promise<RpcResult<{ inbox: string }>> {
    return asResult(async () => {
      const me = this.requireMember(account);
      await this.need("feeds", account, null);
      return { inbox: await this.ensureInbox(me) };
    });
  }

  private webhookRow(id: string): WebhookRow | null {
    return this.sql.exec<WebhookRow>("SELECT * FROM webhooks WHERE id = ?", id).toArray()[0] ?? null;
  }
  private webhookView(w: WebhookRow): WebhookView {
    return {
      id: w.id, direction: w.direction, name: w.name, channel: this.room(w.room)?.name ?? w.room.slice(2), bot: this.member(w.bot)?.handle ?? null,
      ...(w.direction === "outgoing" ? { url: w.url!, format: w.format!, kinds: JSON.parse(w.kinds ?? "[]") as string[], triggers: JSON.parse(w.triggers ?? "[]") as string[] } : {}),
      created_by: this.member(w.created_by)?.handle ?? null, created_at: w.created_at, last_at: w.last_at, last_status: w.last_status, failures: w.failures, disabled: !!w.disabled,
    };
  }
  /** Who may manage a channel's webhooks: admins, the channel's creator, and the webhook's creator. */
  private canEditHook(me: MemberRecord, r: RoomRow, w: WebhookRow | null): boolean {
    return ADMIN.has(me.role) || r.created_by === me.account || (!!w && w.created_by === me.account);
  }
  private hookBot(actor: string, o: Record<string, unknown>, prev: string | null): string {
    if (o.bot === undefined) return prev ?? actor;
    const b = this.memberByHandle(String(o.bot));
    if (b.account !== actor && b.role !== "bot") throw rpcError("forbidden", "a webhook posts as you or as a member with the bot role");
    return b.account;
  }

  /**
   * Adds a webhook to a channel. Incoming: returns its secret token once (the URL embeds it).
   * Outgoing: returns its signing secret once.
   */
  async createWebhook(actor: string, o: Record<string, unknown>): Promise<RpcResult<WebhookView & { token?: string; secret?: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      if (typeof o.channel !== "string") throw rpcError("bad_request", "channel is required (webhooks belong to channels)");
      const r = this.visibleChannel(me, o.channel.replace(/^#/, ""));
      if (!this.canEditHook(me, r, null)) throw rpcError("forbidden", "only the channel's creator or an admin adds webhooks to it");
      if (r.encrypted) throw rpcError("encryption_required", "webhooks are off in end-to-end encrypted channels: the relay can't read or write their messages");
      if (r.archived) throw rpcError("topic_paused", "this channel is archived");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks").one().n >= MAX_WEBHOOKS) throw rpcError("conflict", `a workspace has at most ${MAX_WEBHOOKS} webhooks`);
      const bot = this.hookBot(actor, o, null);
      const id = ulid();
      const now = Math.floor(Date.now() / 1000);
      if (o.direction === "incoming") {
        await this.need("incoming_webhooks", actor, r.room);
        const token = `shook_${randomBase32(20)}`;
        this.sql.exec("INSERT INTO webhooks (id, direction, hash, room, name, bot, created_by, created_at) VALUES (?, 'incoming', ?, ?, ?, ?, ?, ?)", id, await sha256Hex(token), r.room, checkIncomingName(o), bot, actor, now);
        return { ...this.webhookView(this.webhookRow(id)!), token };
      }
      if (o.direction !== "outgoing") throw rpcError("bad_request", "direction must be incoming or outgoing");
      // Outgoing webhooks send the channel's messages out of SubEtha: they need the channel's
      // consent (spec/chat.md §6), checked again at every delivery.
      await this.need("outgoing_webhooks", null, r.room);
      const def = checkOutgoing(o, null);
      const secret = `whsec_${randomBase32(20)}`;
      this.sql.exec("INSERT INTO webhooks (id, direction, room, name, bot, url, secret, format, kinds, triggers, created_by, created_at) VALUES (?, 'outgoing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, r.room, def.name, bot, def.url, secret, def.format, JSON.stringify(def.kinds), JSON.stringify(def.triggers), actor, now);
      return { ...this.webhookView(this.webhookRow(id)!), secret };
    });
  }

  /** Webhooks of the channels the caller can see (or of one channel). */
  async listWebhooks(actor: string, channel?: string | null): Promise<RpcResult<WebhookView[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const only = channel ? this.visibleChannel(me, channel.replace(/^#/, "")).room : null;
      return this.sql.exec<WebhookRow>("SELECT * FROM webhooks ORDER BY created_at").toArray()
        .filter((w) => { const r = this.room(w.room); return !!r && (only ? w.room === only : this.canSee(me, r)); })
        .map((w) => this.webhookView(w));
    });
  }

  /** Changes a webhook: name, bot, enabled; for outgoing ones url, format, kinds, triggers; rotate its secret or token. */
  async updateWebhook(actor: string, id: string, o: Record<string, unknown>): Promise<RpcResult<WebhookView & { token?: string; secret?: string }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const w = this.webhookRow(id);
      const r = w ? this.room(w.room) : null;
      if (!w || !r || !this.canSee(me, r)) throw rpcError("not_found", "no such webhook");
      if (!this.canEditHook(me, r, w)) throw rpcError("forbidden", "only its creator, the channel's creator or an admin can change a webhook");
      const bot = this.hookBot(actor, o, w.bot);
      if (o.disabled !== undefined && typeof o.disabled !== "boolean") throw rpcError("bad_request", "disabled must be a boolean");
      const disabled = o.disabled === undefined ? w.disabled : o.disabled ? 1 : 0;
      const failures = disabled ? w.failures : 0;
      const extra: { token?: string; secret?: string } = {};
      if (w.direction === "incoming") {
        if (o.url !== undefined || o.format !== undefined || o.kinds !== undefined || o.triggers !== undefined) throw rpcError("bad_request", "incoming webhooks take only name, bot and disabled");
        const name = o.name === undefined ? w.name : checkIncomingName(o);
        let hash = w.hash;
        if (o.rotate === true) { extra.token = `shook_${randomBase32(20)}`; hash = await sha256Hex(extra.token); }
        this.sql.exec("UPDATE webhooks SET name = ?, bot = ?, disabled = ?, failures = ?, hash = ? WHERE id = ?", name, bot, disabled, failures, hash, id);
      } else {
        const def = checkOutgoing(o, w);
        if (!disabled) await this.need("outgoing_webhooks", null, r.room);
        const secret = o.rotate === true ? (extra.secret = `whsec_${randomBase32(20)}`) : w.secret;
        this.sql.exec("UPDATE webhooks SET name = ?, bot = ?, disabled = ?, failures = ?, url = ?, format = ?, kinds = ?, triggers = ?, secret = ? WHERE id = ?",
          def.name, bot, disabled, failures, def.url, def.format, JSON.stringify(def.kinds), JSON.stringify(def.triggers), secret, id);
      }
      return { ...this.webhookView(this.webhookRow(id)!), ...extra };
    });
  }

  async deleteWebhook(actor: string, id: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const w = this.webhookRow(id);
      const r = w ? this.room(w.room) : null;
      if (!w || !r || !this.canSee(me, r)) throw rpcError("not_found", "no such webhook");
      if (!this.canEditHook(me, r, w)) throw rpcError("forbidden", "only its creator, the channel's creator or an admin can remove a webhook");
      this.sql.exec("DELETE FROM webhooks WHERE id = ?", id);
      this.sql.exec("DELETE FROM hook_queue WHERE hook = ?", id);
      return { deleted: true as const };
    });
  }

  /** Posting through an incoming webhook (internal): its token's hash → the channel and the bot that posts. */
  async resolveIncoming(hash: string): Promise<RpcResult<ResolvedIncoming>> {
    return asResult(async () => {
      const w = this.sql.exec<WebhookRow>("SELECT * FROM webhooks WHERE hash = ? AND direction = 'incoming'", hash).toArray()[0];
      if (!w) throw rpcError("not_found", "no_service");
      if (w.disabled) throw rpcError("forbidden", "no_active_hooks");
      const r = this.room(w.room);
      const bot = this.member(w.bot);
      if (!r || !bot) throw rpcError("not_found", r ? "no_service" : "channel_not_found");
      if (r.archived) throw rpcError("topic_paused", "channel_is_archived");
      if (r.encrypted) throw rpcError("encryption_required", "channel_is_encrypted");
      await this.need("incoming_webhooks", w.created_by, r.room);
      this.sql.exec("UPDATE webhooks SET last_at = ? WHERE id = ?", Math.floor(Date.now() / 1000), w.id);
      return { id: w.id, workspace: this.info().workspace, topic: this.topicOf(r.room), channel: r.name!, bot: { account: bot.account, handle: bot.handle } };
    });
  }

  /** Queues a post or reply for the channel's outgoing webhooks it matches, then delivers what's due. */
  private async queueOutgoing(a: ChatActivity, r: RoomRow) {
    if (r.kind !== "channel" || a.message === undefined || r.encrypted) return;
    const hooks = this.sql.exec<WebhookRow>("SELECT * FROM webhooks WHERE room = ? AND direction = 'outgoing' AND disabled = 0", r.room).toArray();
    if (!hooks.length) return;
    // Bots don't trigger outgoing webhooks (as on Slack, so answers can't loop); nor do messages that opt out.
    const author = a.author ? this.member(a.author) : null;
    if (a.deny?.includes("outgoing_webhooks") || author?.role === "bot" || author?.kind === "bot") return;
    const ws = this.info().workspace;
    const now = Math.floor(Date.now() / 1000);
    for (const w of hooks) {
      if (!(JSON.parse(w.kinds ?? "[]") as string[]).includes(a.kind)) continue;
      const trigger = triggerOf(a.text, JSON.parse(w.triggers ?? "[]") as string[]);
      if (trigger === null) continue;
      const m: OutgoingMessage = {
        workspace: ws, channel: r.name!, id: a.id, kind: a.kind, ...(a.thread ? { thread: a.thread } : {}), time: a.time,
        user: { account: a.author, ...(a.handle ? { handle: a.handle } : {}) }, message: a.message, content_type: a.content_type ?? "text/plain",
        permalink: messageUrl(this.env.BASE_URL, ws, r.room, a.id, a.thread),
      };
      this.sql.exec("INSERT OR IGNORE INTO hook_queue (id, hook, due, attempt, body) VALUES (?, ?, ?, 0, ?)", `${w.id}:${a.id}`, w.id, now, JSON.stringify({ m, trigger }));
    }
    await this.deliverHooks();
  }

  /** Sends due outgoing deliveries; failures retry with backoff (HOOK_RETRIES_S), then count against the webhook. */
  private async deliverHooks() {
    const now = Math.floor(Date.now() / 1000);
    const due = this.sql.exec<{ id: string; hook: string; attempt: number; body: string }>("SELECT * FROM hook_queue WHERE due <= ? ORDER BY due LIMIT 20", now).toArray();
    await Promise.all(due.map(async (j) => {
      const w = this.webhookRow(j.hook);
      const r = w ? this.room(w.room) : null;
      if (!w || !r || w.disabled) { this.sql.exec("DELETE FROM hook_queue WHERE id = ?", j.id); return; }
      // Claim it, so a concurrent run doesn't send it again.
      this.sql.exec("UPDATE hook_queue SET due = ? WHERE id = ?", now + 3600, j.id);
      const { m, trigger } = JSON.parse(j.body) as { m: OutgoingMessage; trigger: string };
      let status: string, retry = false;
      try {
        status = await this.sendOutgoing(w, r, m, trigger, j.attempt === 0);
      } catch (e) {
        status = e instanceof Error ? e.message : String(e);
        retry = !(e instanceof HookRefused);
      }
      const ok = status.startsWith("ok");
      if (!ok && retry && j.attempt < HOOK_RETRIES_S.length) {
        this.sql.exec("UPDATE hook_queue SET due = ?, attempt = ? WHERE id = ?", now + HOOK_RETRIES_S[j.attempt]!, j.attempt + 1, j.id);
      } else this.sql.exec("DELETE FROM hook_queue WHERE id = ?", j.id);
      const failures = ok ? 0 : w.failures + (retry && j.attempt < HOOK_RETRIES_S.length ? 0 : 1);
      this.sql.exec("UPDATE webhooks SET last_at = ?, last_status = ?, failures = ?, disabled = CASE WHEN ? >= ? THEN 1 ELSE disabled END WHERE id = ?",
        now, status.slice(0, 200), failures, failures, HOOK_DISABLE_AFTER, w.id);
    }));
    await this.rearm();
  }

  /** One delivery: checks policy, charges the webhook's creator, POSTs, and posts any answer as the bot. */
  private async sendOutgoing(w: WebhookRow, r: RoomRow, m: OutgoingMessage, trigger: string, first: boolean): Promise<string> {
    const snap = this.policySnap(r.room);
    const v = verdict("outgoing_webhooks", layersOf(await this.opLayer(), snap), snap, null);
    if (!v.ok) throw new HookRefused(`not sent: ${v.reason}`);
    if (first) {
      const price = actionPriceMicros(PRICES, "deliver_webhook", await accountTier(this.env, w.created_by));
      const c = await accountStub(this.env, memberAccount(w.created_by)).charge(price, ledgerRef("chat_webhook", w.id, m.id), null, { tokenDaily: null, tokenTotal: null });
      if (!c.ok) throw new HookRefused(`not sent: ${c.code === "insufficient_balance" ? "its creator's balance is too low" : "its creator's account is paused or capped"}`);
    }
    const { body, contentType } = outgoingBody(w.format!, w.id, w.secret!, m, trigger);
    let res: Response;
    try {
      res = await fetch(w.url!, {
        method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { "content-type": contentType, "user-agent": "SubEtha-Webhook/1", "x-subetha-webhook": w.id, "x-subetha-message-id": m.id, "x-subetha-signature": await signWebhook(w.secret!, body) },
      });
    } catch (e) {
      throw new Error((e as Error).name === "TimeoutError" ? "timed out after 10 s" : `unreachable: ${(e as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) throw new HookRefused(`redirected (HTTP ${res.status}); use the final URL`);
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new HookRefused(`HTTP ${res.status}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const answer = text.length <= 16384 ? outgoingAnswer(text, res.headers.get("content-type")) : null;
    if (!answer) return `ok (HTTP ${res.status})`;
    const bot = this.member(w.bot);
    if (!bot) return `ok (HTTP ${res.status}); its answer wasn't posted: the bot is no longer a member`;
    const topic = this.topicOf(r.room);
    const caller: Caller = { accountId: memberAccount(bot.account), member: bot.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    const out = await topicStub(this.env, topic).publish({
      envelope: { topic, message: answer.message, content_type: answer.content_type, chat: m.thread ? { v: 1, kind: "reply", thread: m.thread } : { v: 1, kind: "post" } } as Envelope,
      caller, autoCreateOwner: null, chatWorkspace: true, idempotencyKey: `hook:${w.id}:${m.id}`, bodyHash: m.id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
    });
    return out.ok ? `ok (HTTP ${res.status}); answer posted` : `ok (HTTP ${res.status}); its answer wasn't posted: ${out.error.message ?? out.error.code}`;
  }

  // ---------- policies (spec/chat.md §6, CHAT_PLAN.md §7) ----------
  /** The operator's layer as last read (refreshed by opLayer before anything that decides). */
  private op: LayerPolicy = {};
  private async opLayer(): Promise<LayerPolicy> {
    this.op = await operatorPolicy(this.env);
    return this.op;
  }
  private allAccounts(): string[] {
    return this.sql.exec<{ account: string }>("SELECT account FROM members").toArray().map((r) => r.account);
  }
  private joinedAccounts(room: string): string[] {
    return this.sql.exec<{ account: string }>("SELECT account FROM room_members WHERE room = ?", room).toArray().map((r) => r.account);
  }
  /** The workspace and (for a channel) channel layers with current consent, as a room's topic gets them. */
  private policySnap(room: string | null): ChatPolicySnapshot {
    const channel = room?.startsWith("c_") ? room : null;
    return snapshotOf(this.sql, channel, this.allAccounts(), channel ? this.joinedAccounts(channel) : []);
  }
  /** Throws mechanism_off unless `id` applies to `account` (in `room`, or workspace-wide). */
  private async need(id: string, account: string | null, room: string | null) {
    const snap = this.policySnap(room);
    requireMechanism(id, layersOf(await this.opLayer(), snap), snap, account);
  }
  /** Throws mechanism_off if `id` is forbidden above the workspace's members (operator or workspace). */
  private async notLocked(id: string) {
    const e = effectiveOf(id, { operator: await this.opLayer(), workspace: layerOf(this.sql, WS_SCOPE) });
    if (e.locked) throw rpcError("mechanism_off", `${mechanismDef(id)!.title} (${id}) is forbidden ${e.decided_by === "operator" ? "on this relay" : "in this workspace"}`, { mechanism: id, decided_by: e.decided_by, locked: true, consent: null });
  }
  /** Does paid_escalation apply to `account` for notices about `room` (or the workspace)? */
  private async paidFor(account: string, room: string | null): Promise<boolean> {
    const snap = this.policySnap(room);
    return verdict("paid_escalation", layersOf(await this.opLayer(), snap), snap, account).ok;
  }
  /** Mechanisms that ask for consent at a scope (a channel's room, or the workspace), using the last operator layer read. */
  private optIns(room: string | null): OptIn[] {
    const kind: ConsentScope = room ? "channel" : "workspace";
    const layers = layersOf(this.op, this.policySnap(room));
    if (!room) layers.channel = {};
    return REGISTRY.mechanisms.filter((m) => effectiveOf(m.id, layers).consent_scope === kind).map((m) => ({ id: m.id, title: m.title, description: m.description, risk: m.risk, consent: m.consent }));
  }
  /** Checks that a joiner accepted every opt-in at the scope; returns them to record. */
  private requireAccepted(room: string | null, accept: unknown): string[] {
    const list = this.optIns(room);
    if (!list.length) return [];
    const got = Array.isArray(accept) ? new Set(accept.filter((x) => typeof x === "string")) : new Set<string>();
    const missing = list.filter((o) => !got.has(o.id));
    if (missing.length) {
      throw rpcError("consent_required", `joining ${room ? `#${room.slice(2)}` : "this workspace"} means accepting: ${missing.map((o) => o.id).join(", ")} (pass "accept": [...])`, { mechanisms: list });
    }
    return list.map((o) => o.id);
  }
  /** Re-pushes snapshots after consent at a scope changed. */
  private async syncScope(room: string | null) {
    if (room) await this.syncRoom(room);
    else await this.syncRoomsFor(null);
  }
  /** Posts a relay `system` event in a channel (policy changes), paid by the owner. */
  private async announce(room: string, message: string, tags: string[] = ["chat", "policy"]) {
    if (!this.room(room)) return;
    const owner = this.info().owner;
    const caller: Caller = { accountId: owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    const topic = this.topicOf(room);
    const r = await topicStub(this.env, topic).publish({
      envelope: { topic, message, content_type: "text/plain", tags, chat: { v: 1, kind: "system" } } as Envelope,
      caller, autoCreateOwner: null, chatSystem: true, idempotencyKey: null, bodyHash: "", dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
    });
    if (!r.ok) console.error("chat announce", topic, r.error);
  }

  private policyScope(me: MemberRecord, channel: string | null | undefined): { r: RoomRow | null; scope: string; kind: ConsentScope } {
    const r = channel ? this.visibleChannel(me, channel) : null;
    return { r, scope: r?.room ?? WS_SCOPE, kind: r ? "channel" : "workspace" };
  }

  private policyView(me: MemberRecord, r: RoomRow | null): PolicyView {
    const snap = this.policySnap(r?.room ?? null);
    const layers = layersOf(this.op, snap);
    if (!r) layers.channel = {};
    const scopeMembers: Record<ConsentScope, string[]> = { workspace: this.allAccounts(), channel: r ? this.joinedAccounts(r.room) : [] };
    const mechanisms = REGISTRY.mechanisms.map((def): MechanismView => {
      const v = verdict(def.id, layers, snap, me.account);
      const s = v.effective.consent_scope;
      const view: MechanismView = {
        id: def.id, title: def.title, description: def.description, risk: def.risk, default: def.default, consent: def.consent,
        operator: this.op[def.id] ?? null, workspace: snap.workspace[def.id] ?? null, ...(r ? { channel: snap.channel[def.id] ?? null } : {}),
        effective: v.effective, applies: v.ok, ...(v.ok ? {} : { reason: v.reason }),
      };
      if (s) {
        const accepted = new Set(snap.consent[s][def.id] ?? []);
        view.accepted = accepted.has(me.account);
        view.accepted_count = scopeMembers[s].filter((a) => accepted.has(a)).length;
        view.of = scopeMembers[s].length;
      }
      return view;
    });
    const can_edit = ADMIN.has(me.role) || (!!r && r.created_by === me.account);
    return { workspace: this.info().workspace, channel: r?.name ?? null, can_edit, mechanisms };
  }

  /** The workspace's (or a channel's) policy as the member sees it. */
  async policy(actor: string, channel?: string | null): Promise<RpcResult<PolicyView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const { r } = this.policyScope(me, channel);
      await this.opLayer();
      return this.policyView(me, r);
    });
  }

  /**
   * Changes the workspace's layer (admins) or a channel's (its creator or an admin). Enabling a
   * mechanism denied above asks members for consent, and the one enabling it accepts it. The
   * change is announced in the channel (#general for the workspace) and audited.
   */
  async setPolicy(actor: string, channel: string | null, mechanisms: unknown): Promise<RpcResult<{ changes: PolicyChange[]; policy: PolicyView }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const { r, scope, kind } = this.policyScope(me, channel);
      if (!r && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins change the workspace's policy");
      if (r && r.created_by !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only the channel's creator or an admin can change its policy");
      const patch = checkPatch(kind, mechanisms);
      const op = await this.opLayer();
      const above = r ? { operator: op, workspace: layerOf(this.sql, WS_SCOPE) } : { operator: op };
      for (const [id, st] of Object.entries(patch)) {
        if (st !== "allow") continue;
        const e = effectiveOf(id, above);
        if (e.locked) {
          throw rpcError("mechanism_off", `${mechanismDef(id)!.title} (${id}) is forbidden ${e.decided_by === "operator" ? "on this relay" : "in this workspace"}; no lower layer can enable it`, { mechanism: id, decided_by: e.decided_by, locked: true, consent: null });
        }
      }
      const now = Date.now();
      const changes = this.ctx.storage.transactionSync(() => applyPatch(this.sql, scope, patch, actor, now));
      if (changes.length) {
        const layers = layersOf(op, this.policySnap(r?.room ?? null));
        if (!r) layers.channel = {};
        const lines: string[] = [];
        for (const c of changes) {
          const def = mechanismDef(c.mechanism)!;
          const e = effectiveOf(c.mechanism, layers);
          let line = `@${me.handle} set ${def.title} (${c.mechanism}) to ${c.to} ${r ? "in this channel" : "for the workspace"}.`;
          if (c.to === "allow" && e.consent_scope === kind) {
            recordConsent(this.sql, actor, scope, c.mechanism, now);
            line += def.consent === "unanimous" ? " It takes effect once every member accepts it." : " It applies only to members who accept it.";
            line += ` Risk: ${def.risk}`;
          }
          lines.push(line);
        }
        await this.syncScope(r?.room ?? null);
        await this.announce(r?.room ?? "c_general", lines.join("\n"));
      }
      return { changes, policy: this.policyView(me, r) };
    });
  }

  /** Accepts mechanisms that ask for consent at the workspace or a channel. */
  async consent(actor: string, channel: string | null, mechanisms: unknown): Promise<RpcResult<PolicyView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const { r, scope, kind } = this.policyScope(me, channel);
      if (!Array.isArray(mechanisms) || !mechanisms.length || !mechanisms.every((x) => typeof x === "string")) throw rpcError("bad_request", "mechanisms must be a non-empty list of mechanism ids");
      await this.opLayer();
      const asks = new Set(this.optIns(r?.room ?? null).map((o) => o.id));
      for (const id of mechanisms as string[]) {
        if (!mechanismDef(id)) throw rpcError("bad_request", `${id}: unknown mechanism`);
        if (!asks.has(id)) throw rpcError("bad_request", `${id} doesn't ask for consent ${r ? "in this channel" : "in this workspace"}`);
      }
      const now = Date.now();
      let changed = false;
      for (const id of mechanisms as string[]) changed = recordConsent(this.sql, actor, scope, id, now) || changed;
      if (changed) await this.syncScope(r?.room ?? null);
      void kind;
      return this.policyView(me, r);
    });
  }

  /** Withdraws consent; it takes effect at once. */
  async withdrawConsent(actor: string, channel: string | null, mechanism: string): Promise<RpcResult<PolicyView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const { r, scope } = this.policyScope(me, channel);
      if (!mechanismDef(mechanism)) throw rpcError("not_found", `no mechanism ${mechanism}`);
      await this.opLayer();
      if (withdrawConsent(this.sql, actor, scope, mechanism, Date.now())) await this.syncScope(r?.room ?? null);
      return this.policyView(me, r);
    });
  }

  /** Policy changes and consents, newest first (admins). */
  async policyAudit(actor: string, o: { limit?: number; before?: number | null; channel?: string | null }): Promise<RpcResult<{ entries: (PolicyAuditEntry & { actor_handle: string | null })[]; has_more: boolean }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const { r } = this.policyScope(me, o.channel);
      if (!ADMIN.has(me.role)) throw rpcError("forbidden", "only admins read the policy audit log");
      const page = auditPage(this.sql, o.limit ?? 50, o.before ?? null, r?.room ?? null);
      return { entries: page.entries.map((e) => ({ ...e, actor_handle: e.actor ? this.member(e.actor)?.handle ?? null : null })), has_more: page.has_more };
    });
  }

  /** Whether mechanisms apply to the actor (in a channel, or workspace-wide), for checks made outside a publish. */
  async mechanisms(actor: string, ids: string[], channel?: string | null): Promise<RpcResult<Record<string, { applies: boolean; reason?: string }>>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const { r } = this.policyScope(me, channel);
      const snap = this.policySnap(r?.room ?? null);
      const layers = layersOf(await this.opLayer(), snap);
      const out: Record<string, { applies: boolean; reason?: string }> = {};
      for (const id of ids) {
        if (!mechanismDef(id)) throw rpcError("bad_request", `${id}: unknown mechanism`);
        const v = verdict(id, layers, snap, actor);
        out[id] = v.ok ? { applies: true } : { applies: false, reason: v.reason };
      }
      return out;
    });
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
  async searchScope(actor: string, o: { in: string[]; from: string[]; with?: string[]; mentions?: string[]; toMe?: boolean; kinds?: ("channel" | "dm")[]; lenient?: boolean }): Promise<RpcResult<{
    owner: string; rooms: { room: string; kind: "channel" | "dm"; channel?: string }[]; from: string[]; off: string[]; unknown: string[];
    /** mentions: as handles and keywords. */
    mentions: string[];
    /** to:me: the member's handle, and the rooms where @here/@channel/@everyone count (the ones they're in). */
    to?: { handle: string; rooms: string[] };
  }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const layers = await this.opLayer();
      const unknown: string[] = [];
      const missing = (what: string, message: string) => {
        if (!o.lenient) throw rpcError("bad_request", `${what}: ${message}`);
        unknown.push(what);
        return null;
      };
      const member = (key: string, h: string) => {
        if (h === "me") return me;
        return this.sql.exec<{ account: string; handle: string }>("SELECT account, handle FROM members WHERE handle = ?", h).toArray()[0] ?? missing(`${key}:@${h}`, "no such member");
      };
      const handles = o.from.map((h) => member("from", h)?.handle).filter((h): h is string => !!h);
      const withMembers = (o.with ?? []).map((h) => member("with", h));
      const withAccounts = [...new Set(withMembers.filter((m) => !!m).map((m) => m.account))];
      const mentioned = [...new Set((o.mentions ?? []).map((h) => ((MENTION_KEYWORDS as readonly string[]).includes(h) ? h : member("mentions", h)?.handle)).filter((h): h is string => !!h))];
      const inNames = o.in;
      let rows: RoomRow[];
      if (inNames.length) {
        rows = inNames.map((n) => {
          const r = this.room(`c_${n}`);
          return r && this.canSee(me, r) ? r : missing(`in:#${n}`, "no such channel");
        }).filter((r): r is RoomRow => !!r);
      } else {
        rows = [
          ...this.sql.exec<RoomRow>("SELECT * FROM rooms WHERE kind = 'channel' ORDER BY name").toArray().filter((r) => this.canSee(me, r)),
          ...this.sql.exec<RoomRow>("SELECT r.* FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE r.kind = 'dm' AND rm.account = ?", actor).toArray(),
        ];
      }
      // Lenient: when every from: member is unknown here, or any with: member, nothing here matches.
      if ((o.from.length && !handles.length) || withMembers.some((m) => !m) || (o.mentions?.length && !mentioned.length)) rows = [];
      const kinds = new Set(o.kinds?.length ? o.kinds : ["channel", "dm"]);
      if (withAccounts.length) kinds.delete("channel");
      rows = rows.filter((r) => kinds.has(r.kind) && withAccounts.every((a) => this.inRoom(r.room, a)));
      const rooms: { room: string; kind: "channel" | "dm"; channel?: string }[] = [];
      const off: string[] = [];
      for (const r of rows) {
        const snap = this.policySnap(r.kind === "channel" ? r.room : null);
        if (!verdict("search", layersOf(layers, snap), snap, null).ok) { if (r.kind === "channel") off.push(r.name!); continue; }
        rooms.push({ room: r.room, kind: r.kind, ...(r.kind === "channel" ? { channel: r.name! } : {}) });
      }
      const to = o.toMe ? { handle: me.handle, rooms: rooms.filter((r) => this.inRoom(r.room, actor)).map((r) => r.room) } : undefined;
      return { owner: this.info().owner, rooms, from: [...new Set(handles)], off, unknown, mentions: mentioned, ...(to ? { to } : {}) };
    });
  }

  /**
   * The rooms whose messages may be embedded for searching by meaning: none unless the owner turned
   * it on; never encrypted rooms, nor those where search is off or AI features are forbidden.
   */
  async semanticRooms(): Promise<RpcResult<string[]>> {
    return asResult(async () => {
      if (!this.info().semantic_search) return [];
      const layers = await this.opLayer();
      return this.sql.exec<RoomRow>("SELECT * FROM rooms").toArray().filter((r) => {
        if (r.encrypted) return false;
        const snap = this.policySnap(r.kind === "channel" ? r.room : null);
        const on = layersOf(layers, snap);
        return verdict("search", on, snap, null).ok && !effectiveOf("ai_transforms", on).locked;
      }).map((r) => r.room);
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
  private async publishToInbox(m: MemberRecord, env: Omit<Envelope, "topic">, idem: string, paid: boolean): Promise<string | null> {
    const topic = await this.ensureInbox(m);
    const owner = this.info().owner;
    const caller: Caller = { accountId: owner, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    const input: PublishInput = {
      envelope: { ...env, topic } as Envelope, caller, autoCreateOwner: null, chatSystem: true, noPaidTransports: !paid, idempotencyKey: idem, bodyHash: idem, dryRun: false,
      route: { mode: "any", maxCost: null, deny: [], allow: null },
    };
    const r = await topicStub(this.env, topic).publish(input);
    if (!r.ok) { console.error("chat inbox publish", topic, r.error); return null; }
    return r.value.message.id ?? null;
  }

  /** Publishes one notification and records it for unread counts and ack-on-read. */
  private async notify(m: MemberRecord, n: { reason: Reason; room: string; message_id: string; event_id?: string; thread?: string; by?: string; emoji?: string; text: string }, paid: boolean) {
    const r = this.room(n.room);
    if (!r) return;
    const ws = this.info().workspace;
    const id = await this.publishToInbox(m, {
      title: notificationTitle(n.reason, n.by, n.room, "a direct message", n.emoji),
      message: n.text || "(no text)",
      content_type: "text/plain",
      priority: REASON_PRIORITY[n.reason],
      tags: ["chat", n.reason],
      click: messageUrl(this.env.BASE_URL, ws, n.room, n.message_id, n.thread),
      chat: { v: 1, kind: "notify", reason: n.reason, room: n.room, target: n.message_id, ...(n.thread ? { thread: n.thread } : {}), ...(n.by ? { by: n.by } : {}), ...(n.emoji ? { emoji: n.emoji } : {}) },
    }, `n:${n.event_id ?? n.message_id}:${m.account}`, paid);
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
    if (a.kind === "react") {
      if (!a.targetAuthor || a.targetAuthor === a.author) return;
      const access = this.access(r);
      if (!access.members[a.targetAuthor]) return;
      if (levelOf(this.sql, a.targetAuthor, a.room) !== "follow") return;
      const m = this.member(a.targetAuthor);
      if (!m) return;
      const snap = access.policy!;
      const layers = layersOf(await this.opLayer(), snap);
      const paid = verdict("paid_escalation", layers, snap, a.targetAuthor).ok;
      try {
        await this.notify(m, {
          reason: "reaction", room: a.room, message_id: a.target ?? a.id, event_id: a.id,
          ...(a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), ...(a.emoji ? { emoji: a.emoji } : {}), text: a.text,
        }, paid);
      } catch (e) {
        console.error("chat react notify", a.room, a.targetAuthor, e);
      }
      return;
    }
    if (a.kind === "edit") {
      if (!a.mentions.length) return;
      const access = this.access(r);
      const accountOf = (h: string) => this.sql.exec<{ account: string }>("SELECT account FROM members WHERE handle = ?", h).toArray()[0]?.account ?? null;
      const joined = this.sql.exec<{ account: string }>("SELECT account FROM room_members WHERE room = ?", a.room).toArray().map((x) => x.account);
      const out = new Map<string, Reason>();
      const keywords: string[] = a.mentions.filter((h) => h === "here" || h === "channel" || h === "everyone");
      for (const h of a.mentions) {
        if (keywords.includes(h)) continue;
        const acct = accountOf(h);
        if (acct && acct !== a.author && access.members[acct]) out.set(acct, "mention");
      }
      if (keywords.length && r.kind === "channel") {
        for (const acct of joined) if (acct !== a.author && access.members[acct] && !out.has(acct)) out.set(acct, "channel");
      }
      if (a.thread) {
        const newlyMentioned = [...out.entries()].filter(([, reason]) => reason === "mention").map(([acct]) => acct);
        if (newlyMentioned.length) autoFollow(this.sql, a.room, a.thread, newlyMentioned);
      }
      const snap = access.policy!;
      const layers = layersOf(await this.opLayer(), snap);
      const broad = a.mentions.some((x) => x === "channel" || x === "everyone") ? "mention_channel" : "mention_here";
      const sendTo: { account: string; reason: Reason }[] = [];
      for (const [account, reason] of out) {
        const level = levelOf(this.sql, account, a.room);
        if (level === "ignore") continue;
        if (level === "mute" && reason !== "mention") continue;
        if (reason === "channel" && !verdict(broad, layers, snap, account).ok) continue;
        sendTo.push({ account, reason });
      }
      for (let i = 0; i < sendTo.length; i += 16) {
        await Promise.all(sendTo.slice(i, i + 16).map(async ({ account, reason }) => {
          const m = this.member(account);
          if (!m) return;
          try {
            const paid = verdict("paid_escalation", layers, snap, account).ok;
            await this.notify(m, {
              reason, room: a.room, message_id: a.target ?? a.id, event_id: a.id,
              ...(a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), text: a.text,
            }, paid);
          } catch (e) {
            console.error("chat edit notify", a.room, account, e);
          }
        }));
      }
      return;
    }
    if (a.kind !== "post" && a.kind !== "reply") return;
    await this.queueOutgoing(a, r).catch((e) => console.error("chat outgoing webhooks", a.room, e));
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
    // Policy at fan-out (spec/chat.md §6): @here/@channel reach only members the mechanism
    // applies to, and only members paid_escalation applies to get SMS, voice or WhatsApp.
    const snap = access.policy!;
    const layers = layersOf(await this.opLayer(), snap);
    const broad = a.mentions.some((x) => x === "channel" || x === "everyone") ? "mention_channel" : "mention_here";
    const sendTo = list.filter((x) => x.reason !== "channel" || verdict(broad, layers, snap, x.account).ok);
    for (let i = 0; i < sendTo.length; i += 16) {
      await Promise.all(sendTo.slice(i, i + 16).map(async ({ account, reason }) => {
        const m = this.member(account);
        if (!m) return;
        try {
          const paid = verdict("paid_escalation", layers, snap, account).ok;
          await this.notify(m, { reason, room: a.room, message_id: a.id, ...(a.kind === "reply" && a.thread ? { thread: a.thread } : {}), ...(a.handle ? { by: a.handle } : {}), text: a.text }, paid);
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
    else if (typeof o.at === "string") {
      const natural = parseNaturalTime(o.at, now * 1000);
      if (natural !== null) at = natural;
      else if (!Number.isNaN(Date.parse(o.at))) at = Math.floor(Date.parse(o.at) / 1000);
      else throw rpcError("bad_request", "at must be Unix seconds, an RFC 3339 time, or a natural-language time (e.g. 'tomorrow at 9am', 'in 20m')");
    } else throw rpcError("bad_request", "at (Unix seconds, RFC 3339, or natural-language time) or in_s is required");
    if (at < now - 60) throw rpcError("bad_request", "that time has passed");
    if (at > now + MAX_AHEAD_S) throw rpcError("bad_request", "at most a year ahead");
    return Math.max(at, now);
  }

  private async rearm() {
    const now = Math.floor(Date.now() / 1000);
    // Funded invites expire (their unclaimed credit goes back), and unpaid gifts are retried in a minute.
    const expires = this.sql.exec<{ due: number | null }>("SELECT MIN(expires) AS due FROM invites WHERE fund_micros > 0 AND settled = 0").one().due;
    // A second after it expires; one already overdue (its refund failed) is retried in a minute.
    const invites = expires === null ? null : expires < now ? now + 60 : expires + 1;
    const gifts = this.sql.exec("SELECT 1 FROM invite_gifts WHERE paid = 0 LIMIT 1").toArray().length ? now + 60 : null;
    const due = [nextDue(this.sql), this.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM hook_queue").one().due, invites, gifts]
      .reduce<number | null>((a, b) => (b === null ? a : a === null ? b : Math.min(a, b)), null);
    if (due === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(due * 1000, Date.now()));
  }

  private reminderView(r: Record<string, SqlStorageValue>): ReminderView {
    return { id: r.id as string, at: r.at as number, text: r.text as string, room: (r.room as string | null) ?? null, message_id: (r.message_id as string | null) ?? null, target: (r.target === "channel" ? "channel" : "inbox"), created_at: r.created_at as number, state: r.state as ReminderView["state"], fired_at: (r.fired_at as number | null) ?? null };
  }

  async addReminder(actor: string, o: { at?: unknown; in_s?: unknown; text?: unknown; room?: string | null; message_id?: string | null; target?: unknown }): Promise<RpcResult<ReminderView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const at = this.when(o);
      if (typeof o.text !== "string" || !o.text.trim() || [...o.text].length > 1000) throw rpcError("bad_request", "text must be 1–1000 characters");
      const target: "inbox" | "channel" = o.target === undefined || o.target === "inbox" ? "inbox" : o.target === "channel" ? "channel" : (() => { throw rpcError("bad_request", "target must be inbox or channel"); })();
      if (o.room) this.readableRoom(me, o.room);
      if (target === "channel") {
        if (!o.room || !o.room.startsWith("c_")) throw rpcError("bad_request", "channel reminders require a channel");
        const ch = this.room(o.room);
        if (!ch || ch.archived) throw rpcError("conflict", "channel is archived");
        await this.need("reminders_to_channel", actor, o.room);
      }
      if (o.message_id && (!o.room || !ULID_RE.test(o.message_id))) throw rpcError("bad_request", "message_id needs its room");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM reminders WHERE account = ? AND state = 'pending'", actor).one().n >= MAX_REMINDERS) throw rpcError("conflict", `at most ${MAX_REMINDERS} pending reminders`);
      const id = `rem_${ulid()}`;
      const now = Math.floor(Date.now() / 1000);
      this.sql.exec("INSERT INTO reminders (id, account, at, text, room, message_id, target, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')", id, actor, at, o.text, o.room ?? null, o.message_id?.toUpperCase() ?? null, target, now);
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

  // ---------- server-side "Later" list (^chat-app-compose) ----------

  private laterView(r: Record<string, SqlStorageValue>): SavedLaterView {
    return {
      id: r.id as string,
      room: r.room as string,
      message_id: r.message_id as string,
      text: (r.text as string | null) ?? null,
      status: (r.status === "done" ? "done" : "open"),
      created_at: r.created_at as number,
      updated_at: r.updated_at as number,
    };
  }

  async listLater(actor: string, all = false): Promise<RpcResult<SavedLaterView[]>> {
    return asResult(async () => {
      this.requireMember(actor);
      return this.sql.exec(
        `SELECT * FROM saved_later WHERE account = ? ${all ? "" : "AND status = 'open'"} ORDER BY created_at DESC`,
        actor,
      ).toArray().map((r) => this.laterView(r));
    });
  }

  async saveLater(actor: string, o: { room: string; message_id: string; text?: string | null }): Promise<RpcResult<SavedLaterView>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      this.readableRoom(me, o.room);
      const mid = o.message_id.toUpperCase();
      const text = typeof o.text === "string" && o.text.trim() ? [...o.text.trim()].slice(0, 500).join("") : null;
      const now = Math.floor(Date.now() / 1000);
      const existing = this.sql.exec("SELECT * FROM saved_later WHERE account = ? AND room = ? AND message_id = ?", actor, o.room, mid).toArray()[0];
      if (existing) {
        this.sql.exec("UPDATE saved_later SET status = 'open', text = COALESCE(?, text), updated_at = ? WHERE id = ?", text, now, existing.id);
        return this.laterView(this.sql.exec("SELECT * FROM saved_later WHERE id = ?", existing.id).one());
      }
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM saved_later WHERE account = ?", actor).one().n >= MAX_SAVED_LATER) {
        throw rpcError("conflict", `at most ${MAX_SAVED_LATER} saved items`);
      }
      const id = `lat_${ulid().toLowerCase()}`;
      this.sql.exec("INSERT INTO saved_later (id, account, room, message_id, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)", id, actor, o.room, mid, text, now, now);
      return this.laterView(this.sql.exec("SELECT * FROM saved_later WHERE id = ?", id).one());
    });
  }

  async updateLater(actor: string, id: string, patch: { status?: unknown; text?: unknown }): Promise<RpcResult<SavedLaterView>> {
    return asResult(async () => {
      this.requireMember(actor);
      const r = this.sql.exec("SELECT * FROM saved_later WHERE id = ? AND account = ?", id, actor).toArray()[0];
      if (!r) throw rpcError("not_found", "no such saved item");
      let status = r.status as string;
      if (patch.status !== undefined) {
        if (patch.status !== "open" && patch.status !== "done") throw rpcError("bad_request", "status must be open or done");
        status = patch.status;
      }
      let text = (r.text as string | null) ?? null;
      if (patch.text !== undefined) {
        if (patch.text === null) text = null;
        else if (typeof patch.text === "string") text = [...patch.text.trim()].slice(0, 500).join("") || null;
        else throw rpcError("bad_request", "text must be a string or null");
      }
      const now = Math.floor(Date.now() / 1000);
      this.sql.exec("UPDATE saved_later SET status = ?, text = ?, updated_at = ? WHERE id = ?", status, text, now, id);
      return this.laterView(this.sql.exec("SELECT * FROM saved_later WHERE id = ?", id).one());
    });
  }

  async deleteLater(actor: string, id: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      this.requireMember(actor);
      if (!this.sql.exec("SELECT 1 FROM saved_later WHERE id = ? AND account = ?", id, actor).toArray().length) throw rpcError("not_found", "no such saved item");
      this.sql.exec("DELETE FROM saved_later WHERE id = ?", id);
      return { deleted: true as const };
    });
  }

  // ---------- channel bookmarks (^chat-app-bookmarks-files) ----------

  private bookmarkView(r: Record<string, SqlStorageValue>) {
    const adder = r.added_by ? this.member(r.added_by as string)?.handle ?? null : null;
    return {
      id: r.id as string,
      room: r.room as string,
      title: r.title as string,
      url: r.url as string,
      added_by: adder,
      created_at: r.created_at as number,
    };
  }

  async listBookmarks(actor: string, room: string): Promise<RpcResult<{ id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }[]>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      this.readableRoom(me, room);
      return this.sql.exec("SELECT * FROM bookmarks WHERE room = ? ORDER BY created_at ASC", room).toArray().map((r) => this.bookmarkView(r));
    });
  }

  async addBookmark(actor: string, room: string, o: { title?: unknown; url?: unknown }): Promise<RpcResult<{ id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.readableRoom(me, room);
      if (r.archived) throw rpcError("conflict", "channel is archived");
      if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "members and admins can add bookmarks");
      const title = typeof o.title === "string" ? o.title.trim() : "";
      if (!title || [...title].length > 120) throw rpcError("bad_request", "title must be 1–120 characters");
      const rawUrl = typeof o.url === "string" ? o.url.trim() : "";
      const safe = rawUrl.startsWith("/chat/")
        ? rawUrl
        : (() => { try { const u = new URL(rawUrl); return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null; } catch { return null; } })();
      if (!safe || safe.length > 2048) throw rpcError("bad_request", "url must be http(s) or a /chat/ path");
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM bookmarks WHERE room = ?", room).one().n >= 50) {
        throw rpcError("conflict", "at most 50 bookmarks per channel");
      }
      const id = `bmk_${ulid().toLowerCase()}`;
      const now = Math.floor(Date.now() / 1000);
      this.sql.exec("INSERT INTO bookmarks (id, room, title, url, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, room, title, safe, actor, now);
      return this.bookmarkView(this.sql.exec("SELECT * FROM bookmarks WHERE id = ?", id).one());
    });
  }

  async deleteBookmark(actor: string, room: string, id: string): Promise<RpcResult<{ deleted: true }>> {
    return asResult(async () => {
      const me = this.requireMember(actor);
      const r = this.readableRoom(me, room);
      const row = this.sql.exec("SELECT * FROM bookmarks WHERE id = ? AND room = ?", id, room).toArray()[0];
      if (!row) throw rpcError("not_found", "no such bookmark");
      if (row.added_by !== actor && !ADMIN.has(me.role) && r.created_by !== actor) {
        throw rpcError("forbidden", "only the author, channel creator or a workspace admin can remove this bookmark");
      }
      this.sql.exec("DELETE FROM bookmarks WHERE id = ?", id);
      return { deleted: true as const };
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
      await this.need("scheduled_messages", actor, o.room);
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
    await this.payGifts();
    for (const r of this.sql.exec<InviteRow>("SELECT * FROM invites WHERE fund_micros > 0 AND settled = 0 AND expires < ? LIMIT 50", now).toArray()) {
      await this.settleInvite(r).catch((e) => console.error("chat invite refund", r.id, e));
    }
    for (const r of this.sql.exec("SELECT * FROM reminders WHERE state = 'pending' AND at <= ? ORDER BY at LIMIT 50", now).toArray()) {
      const m = this.member(r.account as string);
      this.sql.exec("UPDATE reminders SET state = 'fired', fired_at = ? WHERE id = ?", now, r.id);
      if (!m) continue;
      const room = r.room as string | null, msg = r.message_id as string | null;
      const target = r.target === "channel" ? "channel" : "inbox";
      if (target === "channel" && room && room.startsWith("c_")) {
        let error: string | null = null;
        try {
          const ch = this.room(room);
          if (!ch || ch.archived) throw new Error("channel is archived");
          await this.need("reminders_to_channel", m.account, room);
          const topic = this.topicOf(room);
          const caller: Caller = { accountId: memberAccount(m.account), member: m.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
          const envelope: Envelope = {
            topic,
            message: `Reminder: ${r.text as string}`,
            content_type: CHAT_MARKDOWN,
            tags: ["chat", "reminder"],
            chat: { v: 1, kind: "post" },
          };
          const pub = await topicStub(this.env, topic).publish({ envelope, caller, autoCreateOwner: null, chatWorkspace: true, scheduled: true, idempotencyKey: `crem:${r.id as string}:${r.at as number}`, bodyHash: r.id as string, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null } });
          if (pub.ok) {
            if (pub.value.message.id) this.sql.exec("UPDATE reminders SET inbox_id = ? WHERE id = ?", pub.value.message.id, r.id);
          } else {
            error = pub.error.message ?? pub.error.code;
          }
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        if (error !== null) {
          await this.publishToInbox(m, {
            title: `Your channel reminder to #${room.slice(2)} wasn't posted`,
            message: `${r.text as string} (${error})`,
            content_type: "text/plain",
            priority: REASON_PRIORITY.reminder,
            tags: ["chat", "reminder", "warning"],
            chat: { v: 1, kind: "notify", reason: "reminder", reminder: r.id as string, room },
          }, `r:${r.id as string}:${r.at as number}`, await this.paidFor(m.account, this.room(room) ? room : null)).catch((e) => console.error("chat channel reminder notice", r.id, e));
        }
        continue;
      }
      try {
        const inboxId = await this.publishToInbox(m, {
          title: notificationTitle("reminder", undefined, room ?? ""), message: r.text as string, content_type: "text/plain", priority: REASON_PRIORITY.reminder, tags: ["chat", "reminder"],
          ...(room ? { click: msg ? messageUrl(this.env.BASE_URL, ws, room, msg) : `${this.env.BASE_URL}/chat/@${ws}/${room.startsWith("c_") ? room.slice(2) : `~${room.slice(2)}`}` } : {}),
          chat: { v: 1, kind: "notify", reason: "reminder", reminder: r.id as string, ...(room ? { room } : {}), ...(msg ? { target: msg } : {}) },
        }, `r:${r.id as string}:${r.at as number}`, await this.paidFor(m.account, room && this.room(room) ? room : null));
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
      const caller: Caller = { accountId: memberAccount(m.account), member: m.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
      let error: string | null = null;
      try {
        const r = await topicStub(this.env, envelope.topic).publish({ envelope, caller, autoCreateOwner: null, chatWorkspace: true, scheduled: true, idempotencyKey: `sched:${id}`, bodyHash: id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null } });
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
        }, `s:${id}`, await this.paidFor(m.account, this.room(room) ? room : null)).catch((e) => console.error("chat scheduled notice", id, e));
      }
    }
    await this.deliverHooks();
  }
}

/** A delivery that retrying won't fix (policy, balance, a 4xx). */
class HookRefused extends Error {}

export type WorkspaceRpc = Pick<WorkspaceDO, "create" | "get" | "update" | "destroy" | "createInvite" | "listInvites" | "revokeInvite" | "previewInvite" | "join" | "joinAsAgent" | "members" | "updateMember" | "addBotDevice" | "removeMember" | "createChannel" | "listChannels" | "getChannel" | "publicChannel" | "updateChannel" | "deleteChannel" | "channelMembers" | "addChannelMember" | "removeChannelMember" | "openDm" | "listDms" | "channelTopic" | "isEncrypted" | "addChatDevice" | "listChatDevices" | "removeChatDevice" | "addBridgeDevice" | "removeBridgeDevice" | "roomKeys" | "putRoomKeys" | "keyLog" | "listEmoji" | "canAddEmoji" | "addEmoji" | "removeEmoji"
  | "onChatEvent" | "unreads" | "markRead" | "setLevel" | "followThread" | "addReminder" | "listReminders" | "updateReminder" | "deleteReminder" | "remindersCalendar"
  | "listLater" | "saveLater" | "updateLater" | "deleteLater" | "listBookmarks" | "addBookmark" | "deleteBookmark"
  | "schedulePost" | "listScheduled" | "cancelScheduled" | "policy" | "setPolicy" | "consent" | "withdrawConsent" | "policyAudit" | "mechanisms" | "searchScope" | "semanticRooms"
  | "setCommand" | "deleteCommand" | "listCommands" | "resolveCommand" | "commandHandler" | "onCommandResponse"
  | "createFeed" | "listFeeds" | "revokeFeed" | "resolveFeed" | "personalFeed" | "createWebhook" | "listWebhooks" | "updateWebhook" | "deleteWebhook" | "resolveIncoming">;

export function workspaceStub(env: Env, workspace: string): WorkspaceRpc {
  return env.WORKSPACE.get(env.WORKSPACE.idFromName(workspace)) as unknown as WorkspaceRpc;
}
