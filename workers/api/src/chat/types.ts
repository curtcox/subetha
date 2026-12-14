// Shared shapes for SubEtha Chat on the relay (spec/chat.md, CHAT_PLAN.md §4).
import type { CommandInvocation } from "@subetha/sdk/chat";
import type { ChatPolicySnapshot } from "./policy.ts";

export const CHAT_ROLES = ["owner", "admin", "member", "guest", "bot"] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];
/** How a member's messages are labelled (`from.kind`); gateways and anonymous posters aren't members. */
export const MEMBER_KINDS = ["human", "bot", "agent"] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/** `policy.chat` on a topic: which workspace it belongs to and what it is. */
export interface ChatPolicy {
  workspace: string; // "@acme"
  kind: "channel" | "dm" | "member" | "command";
}

/** What a chat topic knows about one member who may read and post in it. */
export interface ChatMemberInfo {
  handle: string;
  name?: string;
  role: ChatRole;
  kind: MemberKind;
  agent?: string;
  /** Optional per-member rate limit overrides (events/min and burst), configured by admins (primarily for bots). */
  rate_per_min?: number;
  burst?: number;
}

/**
 * The access snapshot a WorkspaceDO pushes to each of its channel and DM topics: who may read and
 * post, and what the relay attests about them in `from`.
 */
export interface ChatAccess {
  workspace: string; // "acme"
  room: string; // "c_general" | "d_<id>" | "m-alice_inbox"
  /**
   * A member topic (an inbox) is read by its member only and written by the relay only. A command
   * topic (`k_<name>`) is read by the command's handler and creator, who answer it with responses.
   */
  kind: "channel" | "dm" | "member" | "command";
  private: boolean;
  /** World-readable channel: anyone (including anonymous callers) can read history and public feeds. */
  public_read?: boolean;
  archived: boolean;
  /** End-to-end encrypted (spec/chat.md §5): content must arrive encrypted. */
  encrypted?: boolean;
  members: Record<string, ChatMemberInfo>;
  /** The workspace and channel policy layers with members' consent (spec/chat.md §6); absent on inboxes. */
  policy?: ChatPolicySnapshot;
}

/** One message as the history API returns it: the current body plus the projection's state. */
export interface ChatMessageView {
  id: string;
  topic: string;
  time: number;
  kind: string;
  thread?: string;
  broadcast?: boolean;
  from?: Record<string, unknown>;
  message?: string;
  title?: string;
  content_type?: string;
  attachments?: unknown[];
  attachment?: unknown;
  enc?: unknown;
  /** Encrypted messages: the rest of the event as published; decrypt `{ ...sealed, enc, message }` (spec/chat.md §5). */
  sealed?: Record<string, unknown>;
  mentions?: string[];
  /** Mechanisms the message turned off for itself (the message layer, spec/chat.md §6). */
  deny?: string[];
  reply_count: number;
  last_reply_at?: number;
  edited_at?: number;
  deleted_at?: number;
  deleted_by?: string;
  /** Past retention, read from the archive (spec/chat.md §10.1). */
  archived?: boolean;
  reactions: { emoji: string; count: number; accounts: string[] }[];
  pinned_by?: string;
  pinned_at?: number;
}

export interface ChatHistoryParams {
  before?: string;
  after?: string;
  thread?: string;
  limit?: number;
}

/**
 * What a channel or DM topic tells its workspace after storing a chat event, for unreads, thread
 * follows and notifications (spec/chat.md §8). `text` is the plain-text form, cut short.
 */
export interface ChatActivity {
  room: string; // "c_general" | "d_<id>"
  id: string;
  kind: string;
  thread?: string;
  broadcast?: boolean;
  target?: string;
  author: string | null;
  handle?: string;
  mentions: string[];
  text: string;
  time: number;
  /** Posts and replies (unencrypted): the message as written, for outgoing webhooks. */
  message?: string;
  content_type?: string;
  /** Mechanisms the message turned off for itself. */
  deny?: string[];
  /** For react events: the target message's author account and the reaction emoji. */
  targetAuthor?: string | null;
  emoji?: string;
}

/** A response stored on a command topic, handed to the workspace to deliver (spec/chat.md §3.5). */
export interface CommandResponse {
  /** The command event's id, and what it carried. */
  command: string;
  invocation: CommandInvocation;
  /** The response's id, and who sent it. */
  id: string;
  by: string;
  handle?: string;
  message: string;
  content_type: "text/plain" | "text/x-subetha-markdown";
  visibility: "ephemeral" | "in_channel";
}

/** `from` on what the relay itself publishes to a member's inbox (`chat` is a reserved handle). */
export const CHAT_SYSTEM_FROM = { handle: "chat", name: "SubEtha Chat", kind: "gateway" } as const;
