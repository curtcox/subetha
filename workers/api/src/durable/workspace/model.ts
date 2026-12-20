// WorkspaceDO's records, rows, limits and the small checks its operations share.
import { MENTION_KEYWORDS, WORKSPACE_RE } from "@subetha/sdk/chat";
import { rpcError } from "../../errors.ts";
import type { InviteState } from "../workspace-invites.ts";
import type { ChatRole, MemberKind } from "../../chat/types.ts";

/** Every member is in each public channel's access snapshot, so workspaces are bounded. */
export const MAX_MEMBERS = 1000;
export const MAX_ROOMS = 500;
/** Chat history stays in the channel's topic for the longest retention a topic allows. */
export const CHAT_RETENTION_S = 30 * 86400;
export const MAX_TEXT = { name: 128, description: 1024, topic_line: 256, guidelines: 8192, agent: 256 };
export const ADMIN: ReadonlySet<string> = new Set(["owner", "admin"]);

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

export interface DmView { id: string; topic: string; members: string[]; created_at: number; encrypted: boolean }
export interface EmojiRecord { name: string; file_id: string; file_name: string; type: string; created_by: string | null; created_at: number }
/** Custom emoji per workspace (CHAT_PLAN §3.5, decision C5). */
export const MAX_EMOJI = 500;
export interface InviteView { id: string; role: ChatRole; kind: MemberKind; max_uses: number | null; uses: number; expires: number | null; created_by: string | null; created_at: number; revoked: boolean; state: InviteState; credit_usd_micros: number }

export type RoomRow = { room: string; kind: "channel" | "dm"; name: string | null; private: number; public_read: number; description: string; topic_line: string; guidelines: string; created_by: string; created_at: number; archived: number; encrypted: number; key_reset_at: number | null; encryption_changed_at: number | null; encryption_changed_by: string | null };
export type MemberRow = { account: string; handle: string; name: string | null; role: ChatRole; kind: MemberKind; agent: string | null; joined_at: number; rate_per_min?: number | null; burst?: number | null };
export type InviteRow = { id: string; hash: string; role: ChatRole; kind: MemberKind; max_uses: number | null; uses: number; expires: number | null; created_by: string; created_at: number; revoked: number; fund_micros: number; settled: number };

export const text = (field: keyof typeof MAX_TEXT, v: unknown): string => {
  if (typeof v !== "string" || [...v].length > MAX_TEXT[field]) throw rpcError("bad_request", `${field} must be a string of at most ${MAX_TEXT[field]} characters`);
  return v;
};

export function checkMemberHandle(h: unknown): string {
  if (typeof h !== "string" || !WORKSPACE_RE.test(h)) throw rpcError("bad_request", "member handle must match [a-z0-9][a-z0-9-]{0,38} (no trailing dash)");
  if ((MENTION_KEYWORDS as readonly string[]).includes(h)) throw rpcError("conflict", `@${h} is a mention keyword`);
  return h;
}
