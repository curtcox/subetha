// Shared shapes for SubEtha Chat on the relay (spec/chat.md, CHAT_PLAN.md §4).
import type { CommandInvocation, ChatMemberKind, ChatRole } from "@subetha/sdk/chat";
import type { ChatPolicySnapshot } from "./policy.ts";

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
  kind: ChatMemberKind;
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
/** Publishing to a room that isn't there (PublishInput.mustExist). */
export const NO_ROOM = "no such channel or DM in this workspace";
/** Why a topic's owner can't change it with the topic routes: its workspace sets its policy. */
export const ELSEWHERE = "this topic belongs to a chat workspace; manage it with /v1/chat";

/** What chat's own code says about a message it publishes (PublishInput.relay). Never from a request. */
export type ChatRelay =
  /** The relay speaks: a notice in an inbox, where `paid: false` leaves out SMS, voice and WhatsApp (mechanism paid_escalation), or a `system` event in a room. */
  | { as: "system"; paid?: boolean }
  /** A command someone ran (spec/chat.md §3.5): `from` is theirs, checked by the workspace. */
  | { as: "command"; from: Record<string, unknown> }
  /** A scheduled post firing: mechanism scheduled_messages is checked again when it does. */
  | { as: "scheduled" };

export const CHAT_SYSTEM_FROM = { handle: "chat", name: "SubEtha Chat", kind: "gateway" } as const;
