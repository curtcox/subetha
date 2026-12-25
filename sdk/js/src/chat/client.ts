// SubEtha Chat REST client (/v1/chat, spec/openapi.yaml). Wraps any SubEtha client's request(),
// so it authenticates however that client does (token, device signature, DBA).
import type { Envelope } from "../protocol/envelope.ts";
import type { WrappedKey } from "../protocol/keywrap.ts";
import type { KeyLogEntry } from "./e2ee.ts";
import { CHAT_MARKDOWN } from "./events.ts";
import type { Effective, MechanismDef, MechanismState } from "./mechanisms.ts";
import type { CommandArgsSchema, SystemCommand } from "./commands.ts";
import type { CompletionKind } from "./complete.ts";

/** Anything with SubEtha's request(): a `SubEtha` client. */
export interface ChatTransport {
  request<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  /** Raw-body requests (uploads and custom emoji). */
  requestBytes?<T = unknown>(method: string, path: string, bytes: Uint8Array, headers?: Record<string, string>): Promise<T>;
}

export const CHAT_ROLES = ["owner", "admin", "member", "guest", "bot"] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];
/** How a member's messages are labelled (`from.kind`); gateways and anonymous posters aren't members. */
export const CHAT_MEMBER_KINDS = ["human", "bot", "agent"] as const;
export type ChatMemberKind = (typeof CHAT_MEMBER_KINDS)[number];
export interface ChatWorkspace { workspace: string; owner: string; name: string; description: string; created_at: number;
  /** The owner turned on search by meaning (`sort: "semantic"`). */
  semantic_search?: boolean;
}
export interface ChatMember {
  account: string; handle: string; name: string | null; role: ChatRole; kind: ChatMemberKind; agent: string | null; joined_at: number;
  /** Who vouched for this member, as a handle (in the workspace's member list): null for the owner, or once they left. */
  invited_by?: string | null;
  /** Optional admin-configured rate limit overrides (events/min and burst). */
  rate_per_min?: number | null;
  burst?: number | null;
}
export interface ChatChannel {
  name: string; topic: string; private: boolean; public_read: boolean; description: string; topic_line: string; guidelines: string;
  created_by: string | null; created_at: number; archived: boolean; member: boolean; member_count: number;
  /** End-to-end encrypted (spec/chat.md §5); such channels are private. The owner can turn it on or off. */
  encrypted: boolean;
  /** When encryption was last turned on or off after creation, and by whom (handle); null if never. */
  encryption_changed_at: number | null;
  encryption_changed_by: string | null;
  /** Mechanisms the channel enabled with consent: joining means accepting them. */
  opt_ins: string[];
}
/** What a channel update changed in its privacy or encryption. */
export interface ChatChannelChange { private?: boolean; public_read?: boolean; encrypted?: boolean; feeds_revoked?: number; webhooks_disabled?: number }
export interface ChatDm { id: string; topic: string; members: string[]; created_at: number; encrypted: boolean }
/** A device registered for encrypted rooms (spec/chat.md §5.1). */
export interface ChatDevice { device: string; name: string; created_at: number }
/** An encrypted room's key directory: keys sealed to your devices, and whom to seal keys to. */
export interface ChatRoomKeys {
  room: string; topic: string;
  /** Rotate when the newest key is older than this (ms since the epoch): someone left since it was made. */
  rotate_after: number | null;
  keys: (WrappedKey & { by: string | null; created_at: number })[];
  members: { handle: string; devices: { device: string; name: string; kids: string[] }[] }[];
  /** false when the room's encryption was turned off: these keys only read its encrypted history. */
  encrypted?: false;
}
export type ChatInviteState = "open" | "used_up" | "expired" | "revoked";
export interface ChatInvite {
  id: string; role: ChatRole; kind: string; max_uses: number | null; uses: number; expires: number | null; created_by: string | null; created_at: number; revoked: boolean;
  state: ChatInviteState;
  /** Credit each person who joins gets (µ$), held from the inviter when the invite was made. */
  credit_usd_micros: number;
  /** Only when made: the code, and the invite link to share (`…/join/@ws/<code>`). */
  code?: string; url?: string;
}
/** A mechanism to accept when joining (`accept`). */
export type ChatOptIn = Pick<MechanismDef, "id" | "title" | "description" | "risk" | "consent">;
/** What an invite link says about itself (GET /join/@ws/<code>?format=json, spec/chat.md §3.2). */
export interface ChatInvitePreview {
  type: "subetha.chat.invite"; v: 1; url: string; summary: string;
  workspace: string; name: string; description: string; invited_by: string | null; role: ChatRole; kind: ChatMemberKind;
  credit_usd_micros: number; expires: number | null; expires_at: string | null; uses_left: number | null; member_count: number;
  opt_ins: ChatOptIn[];
  join: { method: "POST"; url: string; new_account: { note?: string }; existing_account: Record<string, unknown> };
  next: Record<string, string>;
}
/** The answer to joining through an invite link; `token` and `account` only when it created the account. */
export interface ChatLinkJoin {
  member: ChatMember; credit_usd_micros: number; links: Record<string, string>;
  token?: string; token_id?: string; account?: { id: string; handle: string };
}

/**
 * The workspace and code in an invite link (`https://subetha.us/join/@acme/inv_…`, or its path),
 * or in "acme inv_…" as typed; null if it's neither.
 */
export function parseInviteLink(input: string): { workspace: string; code: string } | null {
  const s = input.trim();
  const m = /(?:^|\/)join\/@?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/(inv_[a-z2-7]+)(?:[/?#]|$)/i.exec(s) ?? /^@?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\s+(inv_[a-z2-7]+)$/i.exec(s);
  return m ? { workspace: m[1]!.toLowerCase(), code: m[2]! } : null;
}
export interface ChatMessage {
  id: string; topic: string; time: number; kind: string; thread?: string; broadcast?: boolean;
  from?: { account?: string; handle?: string; name?: string; kind?: string; agent?: string; device?: string };
  message?: string; title?: string; content_type?: string; attachments?: unknown[]; attachment?: unknown; enc?: unknown;
  /** Encrypted messages: the rest of the event as published; `decryptChatMessage` opens `{ ...sealed, enc, message }`. */
  sealed?: Record<string, unknown>;
  mentions?: string[]; deny?: string[];
  reply_count: number; last_reply_at?: number; edited_at?: number; deleted_at?: number; deleted_by?: string;
  reactions: { emoji: string; count: number; accounts: string[] }[]; pinned_by?: string; pinned_at?: number;
  /** Past the channel's retention, kept in the archive (spec/chat.md §10.1): it can be deleted, not changed. */
  archived?: boolean;
}
export interface ChatHistory { messages: ChatMessage[]; has_more: boolean }
/** A file uploaded for a message not yet posted; pass `{ url, name, type, size }` (plus media fields) in `attachments`. */
export interface ChatUpload { id: string; name: string; type: string; size: number; url: string; expires: number; width?: number; height?: number }
export interface ChatPresignedUpload { id: string; name: string; upload_url: string; method: "PUT"; headers: Record<string, string>; expires_at: number; finalize_url: string; mode: "r2" | "direct" }
export interface ChatEmoji { name: string; url: string; type: string; created_by: string | null; created_at: number }
export interface ChatPreview { url: string; title?: string; description?: string; site_name?: string; image?: string; /** Why there is no preview (cached for an hour). */ unavailable?: string }

/** A channel (`{ channel: "general" }`) or a DM (`{ dm: "<26 base32>" }`) in a workspace. */
export type ChatRoom = { channel: string } | { dm: string };

/** follow: unreads and notifications; mute: unreads, notified only when @-mentioned; ignore: neither (spec/chat.md §8.1). */
export const CHAT_LEVELS = ["follow", "mute", "ignore"] as const;
export type ChatLevel = (typeof CHAT_LEVELS)[number];
export interface ChatRoomUnread {
  room: string; kind: "channel" | "dm"; channel?: string; dm?: string; level: ChatLevel;
  /** Main-list messages after your read cursor, not counting your own. */
  unread: number;
  /** Unread @-mentions of you, @channel/@here/@everyone, and DM messages. */
  mentions: number;
  /** Unread replies in threads you follow. */
  threads: number;
  last_read: string | null; last_id: string | null;
}
export interface ChatUnreads { inbox: string; rooms: ChatRoomUnread[] }
export interface ChatReminder { id: string; at: number; text: string; room: string | null; message_id: string | null; target: "inbox" | "channel"; created_at: number; state: "pending" | "fired" | "canceled"; fired_at: number | null }
export interface ChatScheduled { id: string; room: string; at: number; message: string; created_at: number; state: "pending" | "sent" | "failed" | "canceled"; message_id: string | null; error: string | null }
export interface ChatLaterItem { id: string; room: string; message_id: string; text: string | null; status: "open" | "done"; created_at: number; updated_at: number }
export interface ChatBookmark { id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }
/** One mechanism as a member sees it in a workspace or channel (spec/chat.md §6). */
export interface ChatMechanismView extends MechanismDef {
  operator: MechanismState | null; workspace: MechanismState | null; channel?: MechanismState | null;
  effective: Effective;
  /** Whether it applies to you here; `reason` says why not. */
  applies: boolean; reason?: string;
  /** When it needs consent: whether you accepted, and how many of the scope's members have. */
  accepted?: boolean; accepted_count?: number; of?: number;
}
export interface ChatPolicy { workspace: string; channel: string | null; can_edit: boolean; mechanisms: ChatMechanismView[] }
export interface ChatPolicyChange { mechanism: string; from: MechanismState; to: MechanismState }
export interface ChatPolicyAuditEntry { id: number; time: number; actor: string | null; actor_handle: string | null; action: string; scope: string; mechanism: string | null; detail: Record<string, unknown> | null }
/** The mechanism registry with the operator's states (GET /v1/chat/mechanisms). */
export interface ChatMechanisms { version: number; mechanisms: (MechanismDef & { operator: MechanismState; reason?: string; set_at?: number })[] }
/** A registered slash command (spec/chat.md §3.5); its secret is shown only when it's set. */
export interface ChatCommand {
  name: string; description: string; usage: string; args: CommandArgsSchema | null;
  handler: { type: "topic" | "webhook" | "mcp"; url?: string; tool?: string };
  /** The channel it's limited to, or null for the whole workspace. */
  channel: string | null;
  /** Where invocations are published and handlers answer: `@ws/k_<name>`. */
  topic: string; bot: string | null; created_by: string | null; created_at: number; updated_at: number;
  /** Signs webhook calls and response URLs (`whsec_…`): returned on create and rotate only. */
  secret?: string;
}
export interface ChatCommandGrant {
  workspace: string; command: string; state: string; audience?: string; action?: string; resource?: string;
  approval_url?: string; approval_expires_at?: number; credential?: { id: string; expires_at: number | null };
  last_error?: string; created_at: number; updated_at: number;
}
export interface ChatCommandDef {
  description?: string; usage?: string; args?: CommandArgsSchema | null;
  handler?: { type: "topic" } | { type: "webhook"; url: string } | { type: "mcp"; url: string; tool: string; token?: string | null };
  /** The member that answers (you, or a member with the bot role). */
  bot?: string;
  /** Limits it to one channel. */
  channel?: string | null;
  rotate_secret?: boolean;
}
/** A webhook or MCP handler's immediate answer to a command. */
export interface ChatCommandAnswer { message: string; visibility: "ephemeral" | "in_channel"; content_type: "text/plain" | "text/x-subetha-markdown" }
/** What running a command returned. */
export interface ChatCommandResult {
  command: string;
  /** The command event's id (registered commands): responses target it. */
  id?: string;
  handler?: "topic" | "webhook" | "mcp";
  /** Shown only to you (Markdown). */
  ephemeral?: string;
  /** A webhook or MCP handler's immediate answer. */
  response?: ChatCommandAnswer;
  error?: string;
  /** What a built-in command posted (/shrug, /me) or opened (/dm). */
  message?: Envelope;
  dm?: ChatDm;
}
/** When: `at` (Unix seconds or an RFC 3339 time) or `in_s` seconds from now. */
export type ChatWhen = { at: number | string; in_s?: never } | { in_s: number; at?: never };

/** A feed of a room, a thread or your notifications (spec/chat.md §9.1). */
export interface ChatFeed {
  id: string; scope: "room" | "thread" | "inbox" | "search"; query?: string; channel?: string; dm?: string; thread?: string; title: string;
  created_by: string | null; created_at: number; last_read_at: number | null; revoked: boolean;
}
/** A feed over every workspace you're in: your notifications, or a search (spec/chat.md §9.1.1). */
export interface PersonalChatFeed {
  id: string; scope: "inbox" | "search"; query?: string; title: string;
  created_at: number; last_read_at: number | null; revoked: boolean;
}
export type ChatFeedFormat = "rss" | "atom" | "json";
/** A webhook of a channel (spec/chat.md §9.2). */
export interface ChatWebhook {
  id: string; direction: "incoming" | "outgoing"; name: string; channel: string; bot: string | null;
  url?: string; format?: "subetha" | "slack"; kinds?: ("post" | "reply")[]; triggers?: string[];
  created_by: string | null; created_at: number; last_at: number | null; last_status: string | null; failures: number; disabled: boolean;
}
export type ChatWebhookDef =
  | { direction: "incoming"; channel: string; name?: string; bot?: string }
  | { direction: "outgoing"; channel: string; url: string; name?: string; bot?: string; format?: "subetha" | "slack"; kinds?: ("post" | "reply")[]; triggers?: string[] };
/** A search hit (spec/chat.md §10.2). `marks` are [start, end) offsets of matches in `snippet`. */
export interface ChatSearchResult {
  /** Set in a search across workspaces (searchAll). */
  workspace?: string;
  id: string; channel?: string; dm?: string; thread?: string; kind: string; time: number;
  from: { account: string | null; handle?: string }; snippet: string; marks: [number, number][]; permalink: string;
}
export interface ChatSearchPage { results: ChatSearchResult[]; has_more: boolean; cursor?: string; sort: "recent" | "relevant" | "semantic"; query: string }
/** Why searchAll left a workspace out: its search is off for you, its owner can't pay, there were too many, or it failed. */
export type ChatSearchSkipReason = "search_off" | "insufficient_balance" | "spend_cap_exceeded" | "too_many" | "unavailable";
/** A page of a search across workspaces: also which workspaces it covers and which it skipped. */
export interface ChatSearchAllPage extends ChatSearchPage { searched: string[]; skipped: { workspace: string; reason: ChatSearchSkipReason }[] }
export interface ChatExportPage { messages: (ChatMessage & { seq: number })[]; cursor?: string }
export interface ChatImportResult {
  workspace: string;
  dry_run: boolean;
  created_channels: string[];
  imported: number;
  threads_restored: number;
  skipped: { deleted: number; dms: number; system: number; errors: number; invalid: number; missing_channel: number };
}
export interface ChatCompletionItem { label: string; insert: string; detail?: string; description?: string; url?: string }
export interface ChatCompletions { kind: CompletionKind | null; query?: string; start?: number; end?: number; items: ChatCompletionItem[] }

export interface PostOptions {
  thread?: string;
  broadcast?: boolean;
  title?: string;
  contentType?: "text/plain" | "text/x-subetha-markdown";
  attachments?: Envelope["attachments"];
  idempotencyKey?: string;
  /** Mechanisms this message turns off for itself, e.g. `["link_unfurl"]`. */
  deny?: string[];
}

const seg = (s: string) => encodeURIComponent(s);
function searchQs(q: string, o: { sort?: "recent" | "relevant" | "semantic"; limit?: number; cursor?: string }): URLSearchParams {
  const p = new URLSearchParams({ q });
  if (o.sort) p.set("sort", o.sort);
  if (o.limit) p.set("limit", String(o.limit));
  if (o.cursor) p.set("cursor", o.cursor);
  return p;
}
const wsSeg = (ws: string) => seg(ws.replace(/^@/, ""));
const roomPath = (ws: string, r: ChatRoom) => `/v1/chat/${wsSeg(ws)}/${"channel" in r ? `channels/${seg(r.channel)}` : `dms/${seg(r.dm)}`}`;
const idem = (k?: string): Record<string, string> => (k ? { "idempotency-key": k } : {});

/**
 * ```ts
 * const chat = new ChatClient(new SubEtha({ token }));
 * await chat.post("acme", { channel: "general" }, "Deployed :rocket:");
 * ```
 */
export class ChatClient {
  private readonly t: ChatTransport;
  constructor(transport: ChatTransport) {
    this.t = transport;
  }
  private bytes<T>(method: string, path: string, bytes: Uint8Array, type?: string): Promise<T> {
    if (!this.t.requestBytes) throw new Error("this transport can't send files");
    return this.t.requestBytes<T>(method, path, bytes, type ? { "content-type": type } : {});
  }

  // workspaces
  workspaces() { return this.t.request<{ workspaces: { workspace: string; handle: string; role: ChatRole; joined_at: number }[] }>("GET", "/v1/chat/workspaces"); }
  createWorkspace(o: { workspace?: string; name?: string; description?: string; display_name?: string } = {}) {
    return this.t.request<{ workspace: ChatWorkspace; general: ChatChannel }>("POST", "/v1/chat/workspaces", o);
  }
  workspace(ws: string) { return this.t.request<ChatWorkspace & { member_count: number; you: ChatMember }>("GET", `/v1/chat/${wsSeg(ws)}`); }
  updateWorkspace(ws: string, patch: { name?: string; description?: string; /** Owner only: search by meaning, charged to them. */ semantic_search?: boolean }) { return this.t.request<ChatWorkspace>("PATCH", `/v1/chat/${wsSeg(ws)}`, patch); }
  deleteWorkspace(ws: string) { return this.t.request<{ deleted: true; topics: number }>("DELETE", `/v1/chat/${wsSeg(ws)}`); }

  // invites and members
  /**
   * Makes an invite; share its `url`. `credit_usd` (up to 25, needs `max_uses` and an admin
   * credential) gives each person who joins that much credit, all of it held from you now.
   */
  invite(ws: string, o: { role?: ChatRole; kind?: string; max_uses?: number; expires_in_s?: number; credit_usd?: number } = {}) { return this.t.request<ChatInvite & { code: string; url: string }>("POST", `/v1/chat/${wsSeg(ws)}/invites`, o); }
  invites(ws: string) { return this.t.request<{ invites: ChatInvite[] }>("GET", `/v1/chat/${wsSeg(ws)}/invites`); }
  /** Revokes an invite; credit nobody claimed comes back (`refunded_usd_micros`). */
  revokeInvite(ws: string, id: string) { return this.t.request<{ revoked: true; refunded_usd_micros: number }>("DELETE", `/v1/chat/${wsSeg(ws)}/invites/${seg(id)}`); }
  /** What an invite link offers (needs no credential and never uses the invite up). */
  invitePreview(ws: string, code: string) { return this.t.request<ChatInvitePreview>("GET", `/join/@${seg(ws.replace(/^@/, ""))}/${seg(code)}?format=json`); }
  /**
   * Joins through an invite link. With a credential, as that account; with none (a client made
   * without a token), creates an account named `handle` and returns its token, shown once.
   */
  joinWithLink(ws: string, code: string, o: { handle?: string; name?: string; agent?: string; accept?: string[] } = {}) { return this.t.request<ChatLinkJoin>("POST", `/join/@${seg(ws.replace(/^@/, ""))}/${seg(code)}`, o, { accept: "application/json" }); }
  /** `accept` lists the workspace's opt-in mechanisms; without them joining is refused (`consent_required`). */
  join(ws: string, code: string, o: { handle?: string; name?: string; agent?: string; accept?: string[] } = {}) { return this.t.request<ChatMember & { credit_usd_micros?: number }>("POST", `/v1/chat/${wsSeg(ws)}/join`, { code, ...o }); }
  members(ws: string) { return this.t.request<{ members: ChatMember[] }>("GET", `/v1/chat/${wsSeg(ws)}/members`); }
  updateMember(ws: string, handle: string, patch: { role?: ChatRole; kind?: string; name?: string | null; agent?: string | null; rate_per_min?: number | null; burst?: number | null }) {
    return this.t.request<ChatMember>("PATCH", `/v1/chat/${wsSeg(ws)}/members/${seg(handle)}`, patch);
  }
  /** Registers a bot member backed by one of your DBA or enrolled devices (admins). */
  createBot(ws: string, o: { handle: string; device_id?: string; dba_device_id?: string; name?: string; rate_per_min?: number; burst?: number }) {
    return this.t.request<ChatMember>("POST", `/v1/chat/${wsSeg(ws)}/bots`, o);
  }
  removeMember(ws: string, handle: string) { return this.t.request<{ removed: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/members/${seg(handle)}`); }

  // channels
  channels(ws: string) { return this.t.request<{ channels: ChatChannel[] }>("GET", `/v1/chat/${wsSeg(ws)}/channels`); }
  /** `encrypted`: end-to-end encrypted (spec/chat.md §5), and so private; `public_read`: world-readable (cannot be private/encrypted). */
  createChannel(ws: string, o: { name: string; private?: boolean; public_read?: boolean; encrypted?: boolean; description?: string; topic_line?: string; guidelines?: string }) {
    return this.t.request<ChatChannel>("POST", `/v1/chat/${wsSeg(ws)}/channels`, o);
  }
  channel(ws: string, name: string) { return this.t.request<ChatChannel>("GET", roomPath(ws, { channel: name })); }
  /**
   * Changes a channel: its creator or an admin. `private`, `public_read` and `encrypted` change who can see and
   * read it (docs/chat-privacy.md); turning encryption on also makes it private and turns off its
   * feeds and webhooks, and `changed` says what changed.
   */
  updateChannel(ws: string, name: string, patch: { description?: string; topic_line?: string; guidelines?: string; archived?: boolean; private?: boolean; public_read?: boolean; encrypted?: boolean }) {
    return this.t.request<ChatChannel & { changed?: ChatChannelChange }>("PATCH", roomPath(ws, { channel: name }), patch);
  }
  /** Path of a world-readable channel's anonymous RSS/Atom/JSON feed (no token required). */
  publicFeedPath(ws: string, channel: string, format: ChatFeedFormat = "rss") {
    return `/v1/chat/${wsSeg(ws)}/channels/${seg(channel)}/feed/${format}`;
  }
  deleteChannel(ws: string, name: string) { return this.t.request<{ deleted: true }>("DELETE", roomPath(ws, { channel: name })); }
  channelMembers(ws: string, name: string) { return this.t.request<{ members: { handle: string; role: ChatRole; kind: string; joined_at: number }[] }>("GET", `${roomPath(ws, { channel: name })}/members`); }
  /** Join a public channel (no handle), or add a member. */
  addToChannel(ws: string, name: string, handle?: string, o: { accept?: string[] } = {}) {
    return this.t.request<{ added: true }>("POST", `${roomPath(ws, { channel: name })}/members`, { ...(handle ? { handle } : {}), ...(o.accept ? { accept: o.accept } : {}) });
  }
  removeFromChannel(ws: string, name: string, handle: string) { return this.t.request<{ removed: true }>("DELETE", `${roomPath(ws, { channel: name })}/members/${seg(handle)}`); }

  // DMs
  dms(ws: string) { return this.t.request<{ dms: ChatDm[] }>("GET", `/v1/chat/${wsSeg(ws)}/dms`); }
  /** The DM with these members; `encrypted` opens the end-to-end encrypted one (another room with the same people). */
  openDm(ws: string, members: string[], o: { encrypted?: boolean } = {}) { return this.t.request<ChatDm>("POST", `/v1/chat/${wsSeg(ws)}/dms`, { members, ...(o.encrypted ? { encrypted: true } : {}) }); }

  // end-to-end encrypted rooms (spec/chat.md §5.1); ChatEncryption (chat/e2ee.ts) does the cryptography
  devices(ws: string) { return this.t.request<{ devices: ChatDevice[] }>("GET", `/v1/chat/${wsSeg(ws)}/me/devices`); }
  /** Registers a device; `proof` is its signature of chatDeviceProof() (base64url). */
  addDevice(ws: string, device: string, proof: string, o: { name?: string } = {}) {
    return this.t.request<ChatDevice>("PUT", `/v1/chat/${wsSeg(ws)}/me/devices/${seg(device)}`, { proof, ...(o.name !== undefined ? { name: o.name } : {}) });
  }
  removeDevice(ws: string, device: string) { return this.t.request<{ removed: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/me/devices/${seg(device)}`); }
  roomKeys(ws: string, room: ChatRoom) { return this.t.request<ChatRoomKeys>("GET", `${roomPath(ws, room)}/keys`); }
  putRoomKeys(ws: string, room: ChatRoom, keys: WrappedKey[]) { return this.t.request<{ stored: number }>("PUT", `${roomPath(ws, room)}/keys`, { keys }); }
  /** Append-only hash-chained key transparency log for this workspace (device registrations, removals, room key rotations). */
  keyLog(ws: string, o: { after?: number; limit?: number } = {}) {
    const q = new URLSearchParams();
    if (o.after !== undefined) q.set("after", String(o.after));
    if (o.limit !== undefined) q.set("limit", String(o.limit));
    const qs = q.toString();
    return this.t.request<{ entries: KeyLogEntry[]; head: { seq: number; hash: string } | null }>("GET", `/v1/chat/${wsSeg(ws)}/e2ee/log${qs ? `?${qs}` : ""}`);
  }
  /** Publishes an envelope you built (encrypted or signed): a post or reply, or with `edit` an edit of that message. */
  postEnvelope(ws: string, room: ChatRoom, envelope: Envelope, o: { edit?: string; idempotencyKey?: string } = {}) {
    return o.edit
      ? this.t.request<Envelope>("PATCH", `${roomPath(ws, room)}/messages/${seg(o.edit)}`, { envelope }, idem(o.idempotencyKey))
      : this.t.request<Envelope>("POST", `${roomPath(ws, room)}/messages`, { envelope }, idem(o.idempotencyKey));
  }

  // messages
  post(ws: string, room: ChatRoom, message: string, o: PostOptions = {}) {
    return this.t.request<Envelope>("POST", `${roomPath(ws, room)}/messages`, {
      message, content_type: o.contentType ?? CHAT_MARKDOWN,
      ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}),
      ...(o.title ? { title: o.title } : {}), ...(o.attachments ? { attachments: o.attachments } : {}), ...(o.deny ? { deny: o.deny } : {}),
    }, idem(o.idempotencyKey));
  }
  reply(ws: string, room: ChatRoom, thread: string, message: string, o: Omit<PostOptions, "thread"> = {}) { return this.post(ws, room, message, { ...o, thread }); }
  edit(ws: string, room: ChatRoom, id: string, message: string, o: Pick<PostOptions, "contentType" | "title" | "idempotencyKey"> = {}) {
    return this.t.request<Envelope>("PATCH", `${roomPath(ws, room)}/messages/${seg(id)}`, { message, content_type: o.contentType ?? CHAT_MARKDOWN, ...(o.title ? { title: o.title } : {}) }, idem(o.idempotencyKey));
  }
  delete(ws: string, room: ChatRoom, id: string, o: { idempotencyKey?: string } = {}) { return this.t.request<Envelope>("DELETE", `${roomPath(ws, room)}/messages/${seg(id)}`, undefined, idem(o.idempotencyKey)); }
  react(ws: string, room: ChatRoom, id: string, emoji: string) { return this.t.request<Envelope>("PUT", `${roomPath(ws, room)}/messages/${seg(id)}/reactions/${seg(emoji)}`); }
  unreact(ws: string, room: ChatRoom, id: string, emoji: string) { return this.t.request<Envelope>("DELETE", `${roomPath(ws, room)}/messages/${seg(id)}/reactions/${seg(emoji)}`); }
  pin(ws: string, room: ChatRoom, id: string) { return this.t.request<Envelope>("PUT", `${roomPath(ws, room)}/messages/${seg(id)}/pin`); }
  unpin(ws: string, room: ChatRoom, id: string) { return this.t.request<Envelope>("DELETE", `${roomPath(ws, room)}/messages/${seg(id)}/pin`); }
  message(ws: string, room: ChatRoom, id: string) { return this.t.request<ChatMessage>("GET", `${roomPath(ws, room)}/messages/${seg(id)}`); }
  // files and media (spec/chat.md §3.6)
  /** Uploads a file to attach to a message; post it within an hour with `attachments: [upload]`. */
  upload(ws: string, file: { name: string; bytes: Uint8Array; type?: string }) {
    return this.bytes<ChatUpload>("POST", `/v1/chat/${wsSeg(ws)}/uploads?name=${seg(file.name)}`, file.bytes, file.type);
  }
  /** Reserves a presigned direct upload (up to 100 MB for `large_media`); PUT bytes to `upload_url`, then call `completeUpload`. */
  presignUpload(ws: string, o: { name: string; content_type: string; size: number; channel?: string }) {
    return this.t.request<ChatPresignedUpload>("POST", `/v1/chat/${wsSeg(ws)}/uploads/presign`, o);
  }
  /** Finalizes a presigned upload after PUTting its bytes, returning an attachment-ready ChatUpload. */
  completeUpload(ws: string, id: string, o: { channel?: string } = {}) {
    return this.t.request<ChatUpload>("POST", `/v1/chat/${wsSeg(ws)}/uploads/${seg(id)}/complete`, o);
  }
  emoji(ws: string) { return this.t.request<{ emoji: ChatEmoji[] }>("GET", `/v1/chat/${wsSeg(ws)}/emoji`); }
  /** Adds a custom emoji: a PNG, GIF or WebP image, at most 128×128 and 256 KB. */
  addEmoji(ws: string, name: string, bytes: Uint8Array, type?: string) { return this.bytes<ChatEmoji>("PUT", `/v1/chat/${wsSeg(ws)}/emoji/${seg(name.replace(/^:|:$/g, ""))}`, bytes, type); }
  removeEmoji(ws: string, name: string) { return this.t.request<{ removed: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/emoji/${seg(name.replace(/^:|:$/g, ""))}`); }
  /** A link preview, if the relay offers them (403 otherwise). */
  unfurl(ws: string, url: string) { return this.t.request<ChatPreview>("GET", `/v1/chat/${wsSeg(ws)}/unfurl?url=${seg(url)}`); }

  // attention (spec/chat.md §8)
  /** Your rooms' unread counts and levels, and your inbox topic (subscribe to it for notifications). */
  unreads(ws: string) { return this.t.request<ChatUnreads>("GET", `/v1/chat/${wsSeg(ws)}/me/unreads`); }
  /** Marks a room read up to `id` (or, with `thread`, that thread), acknowledging its notifications. */
  markRead(ws: string, room: ChatRoom, id: string, thread?: string) { return this.t.request<{ acked: number }>("PUT", `${roomPath(ws, room)}/read`, { id, ...(thread ? { thread } : {}) }); }
  setLevel(ws: string, room: ChatRoom, level: ChatLevel) { return this.t.request<{ level: ChatLevel }>("PUT", `${roomPath(ws, room)}/level`, { level }); }
  /** Follow state of the thread a message starts or belongs to; `on` changes it. */
  follow(ws: string, room: ChatRoom, id: string, on?: boolean) {
    return this.t.request<{ thread: string; following: boolean }>(on === undefined ? "GET" : on ? "PUT" : "DELETE", `${roomPath(ws, room)}/messages/${seg(id)}/follow`);
  }
  reminders(ws: string, o: { all?: boolean } = {}) { return this.t.request<{ reminders: ChatReminder[] }>("GET", `/v1/chat/${wsSeg(ws)}/me/reminders${o.all ? "?all=1" : ""}`); }
  /** A reminder to your inbox (or a channel with `target: "channel"` when `reminders_to_channel` allows); about a message with `room` + `message_id`. */
  remind(ws: string, when: ChatWhen, o: { text?: string; room?: ChatRoom; message_id?: string; target?: "inbox" | "channel" } = {}) {
    return this.t.request<ChatReminder>("POST", `/v1/chat/${wsSeg(ws)}/me/reminders`, {
      ...when, ...(o.text !== undefined ? { text: o.text } : {}), ...(o.room ? ("channel" in o.room ? { channel: o.room.channel } : { dm: o.room.dm }) : {}), ...(o.message_id ? { message_id: o.message_id } : {}), ...(o.target ? { target: o.target } : {}),
    });
  }
  /** Changes a reminder; a new time snoozes a fired one. */
  updateReminder(ws: string, id: string, patch: Partial<{ at: number | string; in_s: number; text: string }>) { return this.t.request<ChatReminder>("PATCH", `/v1/chat/${wsSeg(ws)}/me/reminders/${seg(id)}`, patch); }
  deleteReminder(ws: string, id: string) { return this.t.request<{ deleted: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/me/reminders/${seg(id)}`); }
  /** The path of your reminders' iCalendar feed (calendar apps pass the credential as `?auth=`). */
  calendarPath(ws: string) { return `/v1/chat/${wsSeg(ws)}/me/reminders.ics`; }
  /** Posts later, as you: text only, checked now (spec/chat.md §8.5). */
  schedule(ws: string, room: ChatRoom, message: string, when: { send_at: number | string } | { delay_s: number }, o: Omit<PostOptions, "attachments" | "idempotencyKey"> = {}) {
    return this.t.request<ChatScheduled>("POST", `${roomPath(ws, room)}/messages`, {
      message, content_type: o.contentType ?? CHAT_MARKDOWN, ...when,
      ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(o.title ? { title: o.title } : {}),
    });
  }
  scheduled(ws: string, o: { all?: boolean } = {}) { return this.t.request<{ scheduled: ChatScheduled[] }>("GET", `/v1/chat/${wsSeg(ws)}/me/scheduled${o.all ? "?all=1" : ""}`); }
  cancelScheduled(ws: string, id: string) { return this.t.request<ChatScheduled>("DELETE", `/v1/chat/${wsSeg(ws)}/me/scheduled/${seg(id)}`); }
  /** Server-side "Later" list: saved messages for follow-up (^chat-app-compose). */
  later(ws: string, o: { all?: boolean } = {}) { return this.t.request<{ items: ChatLaterItem[] }>("GET", `/v1/chat/${wsSeg(ws)}/me/later${o.all ? "?all=1" : ""}`); }
  saveLater(ws: string, room: ChatRoom, messageId: string, text?: string) {
    return this.t.request<ChatLaterItem>("POST", `/v1/chat/${wsSeg(ws)}/me/later`, { ...room, message_id: messageId, ...(text !== undefined ? { text } : {}) });
  }
  updateLater(ws: string, id: string, patch: { status?: "open" | "done"; text?: string | null }) {
    return this.t.request<ChatLaterItem>("PATCH", `/v1/chat/${wsSeg(ws)}/me/later/${seg(id)}`, patch);
  }
  deleteLater(ws: string, id: string) { return this.t.request<{ deleted: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/me/later/${seg(id)}`); }
  /** Channel bookmarks (^chat-app-bookmarks-files). */
  bookmarks(ws: string, channel: string) { return this.t.request<{ bookmarks: ChatBookmark[] }>("GET", `${roomPath(ws, { channel })}/bookmarks`); }
  addBookmark(ws: string, channel: string, o: { title: string; url: string }) { return this.t.request<ChatBookmark>("POST", `${roomPath(ws, { channel })}/bookmarks`, o); }
  deleteBookmark(ws: string, channel: string, id: string) { return this.t.request<{ deleted: true }>("DELETE", `${roomPath(ws, { channel })}/bookmarks/${seg(id)}`); }

  // policies (spec/chat.md §6)
  /** The registry with the operator's states (public). */
  mechanisms() { return this.t.request<ChatMechanisms>("GET", "/v1/chat/mechanisms"); }
  /** The workspace's policy, or a channel's, as you see it. */
  policy(ws: string, channel?: string) { return this.t.request<ChatPolicy>("GET", `${channel ? roomPath(ws, { channel }) : `/v1/chat/${wsSeg(ws)}`}/policy`); }
  /** Changes the workspace's layer (admins) or a channel's (its creator or an admin); `null` or `inherit` clears. */
  setPolicy(ws: string, mechanisms: Record<string, MechanismState | null>, channel?: string) {
    return this.t.request<{ changes: ChatPolicyChange[]; policy: ChatPolicy }>("PUT", `${channel ? roomPath(ws, { channel }) : `/v1/chat/${wsSeg(ws)}`}/policy`, { mechanisms });
  }
  /** Accepts opt-in mechanisms at the workspace or a channel. */
  consent(ws: string, mechanisms: string[], channel?: string) { return this.t.request<ChatPolicy>("POST", `${channel ? roomPath(ws, { channel }) : `/v1/chat/${wsSeg(ws)}`}/policy/consent`, { mechanisms }); }
  /** Withdraws consent; it takes effect at once. */
  withdrawConsent(ws: string, mechanism: string, channel?: string) { return this.t.request<ChatPolicy>("DELETE", `${channel ? roomPath(ws, { channel }) : `/v1/chat/${wsSeg(ws)}`}/policy/consent/${seg(mechanism)}`); }
  /** Policy changes and consents, newest first (admins). */
  policyAudit(ws: string, o: { channel?: string; limit?: number; before?: number } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(o)) if (v !== undefined) q.set(k, String(v));
    const qs = q.toString();
    return this.t.request<{ entries: ChatPolicyAuditEntry[]; has_more: boolean }>("GET", `/v1/chat/${wsSeg(ws)}/policy/audit${qs ? `?${qs}` : ""}`);
  }

  // slash commands (spec/chat.md §3.5)
  /** Registered commands (in `channel`, also its own) and the built-in ones. */
  commands(ws: string, channel?: string) {
    return this.t.request<{ commands: ChatCommand[]; system: SystemCommand[] }>("GET", `/v1/chat/${wsSeg(ws)}/commands${channel ? `?channel=${seg(channel)}` : ""}`);
  }
  /** Registers or updates a command (admins; a channel's creator for its channel). */
  setCommand(ws: string, name: string, def: ChatCommandDef) { return this.t.request<ChatCommand>("PUT", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}`, def); }
  deleteCommand(ws: string, name: string) { return this.t.request<{ deleted: boolean }>("DELETE", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}`); }
  /** Starts a DBA-brokered grant enrollment for an MCP command handler. */
  startCommandGrant(ws: string, name: string, o: { action?: string; resource?: string; budget_usd_per_month?: number; lifetime_days?: number } = {}) {
    return this.t.request<ChatCommandGrant>("POST", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}/grant`, o);
  }
  /** Polls and activates a pending DBA grant for an MCP command handler. */
  finishCommandGrant(ws: string, name: string) {
    return this.t.request<ChatCommandGrant>("POST", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}/grant/finish`, {});
  }
  commandGrant(ws: string, name: string) {
    return this.t.request<ChatCommandGrant>("GET", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}/grant`);
  }
  revokeCommandGrant(ws: string, name: string) {
    return this.t.request<{ deleted: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}/grant`);
  }
  /** Runs a command line, e.g. `/deploy prod`, in a channel or DM (or a thread). */
  run(ws: string, room: ChatRoom, line: string, o: { thread?: string } = {}) {
    return this.t.request<ChatCommandResult>("POST", `${roomPath(ws, room)}/commands`, { text: line, ...(o.thread ? { thread: o.thread } : {}) });
  }
  /**
   * Answers a command as its bot: `ephemeral` (the default) shows only to whoever ran it,
   * `in_channel` posts in the room. Handlers can instead publish a `response` event on the
   * command topic, or POST to the invocation's `response_url` with no credential.
   */
  respond(ws: string, name: string, commandId: string, message: string, o: { visibility?: "ephemeral" | "in_channel"; contentType?: "text/plain" | "text/x-subetha-markdown"; idempotencyKey?: string } = {}) {
    return this.t.request<{ id: string; command: string; visibility: "ephemeral" | "in_channel" }>("POST", `/v1/chat/${wsSeg(ws)}/commands/${seg(name.replace(/^\//, ""))}/responses/${seg(commandId)}`,
      { message, visibility: o.visibility ?? "ephemeral", content_type: o.contentType ?? CHAT_MARKDOWN }, idem(o.idempotencyKey));
  }

  // feeds and webhooks (spec/chat.md §9)
  // search and export (spec/chat.md §10)
  /**
   * Searches a workspace's rooms you can read: words, "phrases", -words, prefix*, in:#c, from:@h,
   * with:@h, mentions:@h|me, to:me, before:/after:/on:/during:, has:link|file|image|video|audio|pdf,
   * is:thread|root|system|dm|channel.
   */
  search(ws: string, q: string, o: { sort?: "recent" | "relevant" | "semantic"; limit?: number; cursor?: string } = {}) {
    return this.t.request<ChatSearchPage>("GET", `/v1/chat/${wsSeg(ws)}/search?${searchQs(q, o)}`);
  }
  /** Searches every workspace you're in (narrow with in:@workspace); results name their workspace. */
  searchAll(q: string, o: { sort?: "recent" | "relevant"; limit?: number; cursor?: string } = {}) {
    return this.t.request<ChatSearchAllPage>("GET", `/v1/chat/search?${searchQs(q, o)}`);
  }
  /** One page (up to 1000) of a room's whole history, oldest first, threads included; pass the cursor for the next. */
  exportPage(ws: string, room: ChatRoom, o: { cursor?: string; limit?: number } = {}) {
    const p = new URLSearchParams({ format: "json" });
    if (o.cursor) p.set("cursor", o.cursor);
    if (o.limit) p.set("limit", String(o.limit));
    return this.t.request<ChatExportPage>("GET", `${roomPath(ws, room)}/export?${p}`);
  }
  /** Every message of a room, oldest first (archive included). */
  async *exportRoom(ws: string, room: ChatRoom): AsyncGenerator<ChatMessage & { seq: number }> {
    let cursor: string | undefined;
    do {
      const page = await this.exportPage(ws, room, cursor ? { cursor } : {});
      yield* page.messages;
      cursor = page.cursor;
    } while (cursor);
  }
  /** Restores an NDJSON export (or array of exported messages) into a workspace (admins/owners). */
  importExport(
    ws: string,
    input: string | Record<string, unknown>[],
    o: { channel?: string; createChannels?: boolean; preserveAttribution?: boolean; dryRun?: boolean } = {},
  ) {
    const body: Record<string, unknown> = typeof input === "string" ? { ndjson: input } : { messages: input };
    if (o.channel !== undefined) body.default_channel = o.channel;
    if (o.createChannels !== undefined) body.create_channels = o.createChannels;
    if (o.preserveAttribution !== undefined) body.preserve_attribution = o.preserveAttribution;
    if (o.dryRun !== undefined) body.dry_run = o.dryRun;
    return this.t.request<ChatImportResult>("POST", `/v1/chat/${wsSeg(ws)}/import`, body);
  }

  /**
   * Makes a feed URL for a room, a thread (`thread`: its first message's id), your notifications
   * (`{ scope: "inbox" }`) or a saved search (`{ scope: "search", query }`). The token, in the
   * URLs, is shown only now.
   */
  createFeed(ws: string, o: { channel?: string; dm?: string; thread?: string; scope?: "room" | "thread" | "inbox" | "search"; query?: string; title?: string }) {
    return this.t.request<ChatFeed & { token: string; urls: Record<ChatFeedFormat, string> }>("POST", `/v1/chat/${wsSeg(ws)}/feeds`, o);
  }
  /** Your feeds (admins: everyone's with `all`). */
  feeds(ws: string, o: { all?: boolean } = {}) { return this.t.request<{ feeds: ChatFeed[] }>("GET", `/v1/chat/${wsSeg(ws)}/feeds${o.all ? "?all=1" : ""}`); }
  revokeFeed(ws: string, id: string) { return this.t.request<ChatFeed>("DELETE", `/v1/chat/${wsSeg(ws)}/feeds/${seg(id)}`); }
  /**
   * Makes a feed URL over every workspace you're in: your notifications, or a search
   * (`{ query }`). You pay for each read. The token, in the URLs, is shown only now.
   */
  createPersonalFeed(o: { scope?: "inbox" | "search"; query?: string; title?: string } = {}) {
    return this.t.request<PersonalChatFeed & { token: string; urls: Record<ChatFeedFormat, string> }>("POST", "/v1/chat/me/feeds", o);
  }
  personalFeeds() { return this.t.request<{ feeds: PersonalChatFeed[] }>("GET", "/v1/chat/me/feeds"); }
  revokePersonalFeed(id: string) { return this.t.request<PersonalChatFeed>("DELETE", `/v1/chat/me/feeds/${seg(id)}`); }
  /**
   * Adds a webhook to a channel. Incoming: the result's `url` takes Slack-format payloads (shown
   * only now). Outgoing: the result's `secret` signs each delivery (shown only now).
   */
  createWebhook(ws: string, def: ChatWebhookDef) { return this.t.request<ChatWebhook & { url?: string; token?: string; secret?: string }>("POST", `/v1/chat/${wsSeg(ws)}/webhooks`, def); }
  webhooks(ws: string, channel?: string) { return this.t.request<{ webhooks: ChatWebhook[] }>("GET", `/v1/chat/${wsSeg(ws)}/webhooks${channel ? `?channel=${seg(channel)}` : ""}`); }
  /** Changes a webhook; `rotate: true` issues a new URL (incoming) or secret (outgoing). */
  updateWebhook(ws: string, id: string, patch: Partial<Omit<Extract<ChatWebhookDef, { direction: "outgoing" }>, "direction" | "channel">> & { disabled?: boolean; rotate?: boolean }) {
    return this.t.request<ChatWebhook & { url?: string; token?: string; secret?: string }>("PATCH", `/v1/chat/${wsSeg(ws)}/webhooks/${seg(id)}`, patch);
  }
  deleteWebhook(ws: string, id: string) { return this.t.request<{ deleted: true }>("DELETE", `/v1/chat/${wsSeg(ws)}/webhooks/${seg(id)}`); }

  /** Completions for what's typed: `q` like `#gen`, `@al`, `:tad` or `/dep`, or a draft and the cursor's offset. */
  complete(ws: string, q: string | { text: string; offset: number }, o: { limit?: number } = {}) {
    const p = new URLSearchParams(typeof q === "string" ? { q } : { text: q.text, offset: String(q.offset) });
    if (o.limit) p.set("limit", String(o.limit));
    return this.t.request<ChatCompletions>("GET", `/v1/chat/${wsSeg(ws)}/complete?${p}`);
  }

  history(ws: string, room: ChatRoom, o: { before?: string; after?: string; thread?: string; limit?: number } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(o)) if (v !== undefined) q.set(k, String(v));
    const qs = q.toString();
    return this.t.request<ChatHistory>("GET", `${roomPath(ws, room)}/messages${qs ? `?${qs}` : ""}`);
  }
}
