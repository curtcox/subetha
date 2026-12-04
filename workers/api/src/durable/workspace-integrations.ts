// Feeds and webhooks in a WorkspaceDO (spec/chat.md §9, CHAT_PLAN.md §8): feed tokens (read-only,
// one room, revocable) and incoming/outgoing webhooks of channels. Tokens are stored hashed; a
// feed reads as the member who made it, so it stops working when they lose access.
import { CHAT_MARKDOWN, slackToMarkdown, type SlackPayload } from "@subetha/sdk/chat";
import { rpcError } from "../errors.ts";
import { unfurlRefusal } from "../chat/unfurl.ts";

export const INTEGRATIONS_SCHEMA = `CREATE TABLE IF NOT EXISTS feeds (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, account TEXT NOT NULL, scope TEXT NOT NULL, room TEXT, thread TEXT, query TEXT,
    title TEXT NOT NULL, created_at INTEGER NOT NULL, last_read_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, direction TEXT NOT NULL, hash TEXT UNIQUE, room TEXT NOT NULL, name TEXT NOT NULL, bot TEXT NOT NULL,
    url TEXT, secret TEXT, format TEXT, kinds TEXT, triggers TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    last_at INTEGER, last_status TEXT, failures INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS hook_queue (id TEXT PRIMARY KEY, hook TEXT NOT NULL, due INTEGER NOT NULL, attempt INTEGER NOT NULL, body TEXT NOT NULL);`;
export const INTEGRATION_TABLES = ["feeds", "webhooks", "hook_queue"];

export const MAX_FEEDS_PER_MEMBER = 50;
export const MAX_WEBHOOKS = 100;
/** Outgoing deliveries: attempts, and the wait before each retry (seconds). */
export const HOOK_RETRIES_S = [10, 60, 300, 1800];
/** Consecutive failed deliveries (after retries) that disable an outgoing webhook. */
export const HOOK_DISABLE_AFTER = 20;

export const FEED_SCOPES = ["room", "thread", "inbox", "search"] as const;
/** Longest saved search a feed keeps. */
export const MAX_FEED_QUERY = 500;
export type FeedScope = (typeof FEED_SCOPES)[number];
export const OUTGOING_FORMATS = ["subetha", "slack"] as const;
export type OutgoingFormat = (typeof OUTGOING_FORMATS)[number];
export const OUTGOING_KINDS = ["post", "reply"] as const;

export type FeedRow = { id: string; hash: string; account: string; scope: FeedScope; room: string | null; thread: string | null; query: string | null; title: string; created_at: number; last_read_at: number | null; revoked: number };
export type WebhookRow = {
  id: string; direction: "incoming" | "outgoing"; hash: string | null; room: string; name: string; bot: string; url: string | null; secret: string | null;
  format: OutgoingFormat | null; kinds: string | null; triggers: string | null; created_by: string; created_at: number;
  last_at: number | null; last_status: string | null; failures: number; disabled: number;
};

export interface FeedView {
  id: string; scope: FeedScope; channel?: string; dm?: string; thread?: string; query?: string; title: string;
  created_by: string | null; created_at: number; last_read_at: number | null; revoked: boolean;
}
export interface WebhookView {
  id: string; direction: "incoming" | "outgoing"; name: string; channel: string; bot: string | null;
  url?: string; format?: OutgoingFormat; kinds?: string[]; triggers?: string[];
  created_by: string | null; created_at: number; last_at: number | null; last_status: string | null; failures: number; disabled: boolean;
}

/** What the relay needs to serve a feed (internal). */
export interface ResolvedFeed {
  id: string; scope: FeedScope; title: string; workspace: string; account: string;
  topic: string; channel?: string; dm?: string; thread?: string; query?: string; description: string;
}
/** What the relay needs to post an incoming webhook's payload (internal). */
export interface ResolvedIncoming { id: string; workspace: string; topic: string; channel: string; bot: { account: string; handle: string } }

const nameOf = (v: unknown, fallback: string): string => {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v !== "string" || [...v.trim()].length > 80 || !v.trim()) throw rpcError("bad_request", "name must be 1-80 characters");
  return v.trim();
};

/** Outgoing webhook URLs: https on a public host (the same guard as command handlers). */
export function outgoingUrl(v: unknown): string {
  if (typeof v !== "string" || v.length > 2048) throw rpcError("bad_request", "url must be a string");
  const why = unfurlRefusal(v);
  if (why) throw rpcError("bad_request", `url: ${why.replace(/ don't get previews| get previews/, " aren't allowed")}`);
  if (!v.startsWith("https://")) throw rpcError("bad_request", "url must be https");
  return v;
}

export interface OutgoingDef { name: string; url: string; format: OutgoingFormat; kinds: string[]; triggers: string[] }

/** Reads an outgoing webhook's settings; `prev` fills what an update leaves out. */
export function checkOutgoing(o: Record<string, unknown>, prev: WebhookRow | null): OutgoingDef {
  const name = nameOf(o.name ?? prev?.name, "Outgoing webhook");
  const url = o.url === undefined && prev?.url ? prev.url : outgoingUrl(o.url);
  const format = (o.format ?? prev?.format ?? "subetha") as OutgoingFormat;
  if (!OUTGOING_FORMATS.includes(format)) throw rpcError("bad_request", "format must be subetha or slack");
  const kinds = o.kinds === undefined ? (prev?.kinds ? JSON.parse(prev.kinds) as string[] : ["post", "reply"]) : o.kinds;
  if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !(OUTGOING_KINDS as readonly string[]).includes(k as string))) throw rpcError("bad_request", "kinds must be a non-empty list of post and reply");
  const triggers = o.triggers === undefined ? (prev?.triggers ? JSON.parse(prev.triggers) as string[] : []) : o.triggers;
  if (!Array.isArray(triggers) || triggers.length > 10 || triggers.some((t) => typeof t !== "string" || !t.trim() || [...t].length > 40 || /\s/.test(t.trim()))) {
    throw rpcError("bad_request", "triggers must be up to 10 words (no spaces), each at most 40 characters");
  }
  return { name, url, format, kinds: [...new Set(kinds as string[])], triggers: (triggers as string[]).map((t) => t.trim()) };
}

export function checkIncomingName(o: Record<string, unknown>): string {
  return nameOf(o.name, "Incoming webhook");
}

export function feedTitle(v: unknown, fallback: string): string {
  return nameOf(v, fallback);
}

/** The trigger word a message starts with (case-insensitive), or "" with no triggers; null if none match. */
export function triggerOf(text: string, triggers: string[]): string | null {
  if (!triggers.length) return "";
  const first = text.trimStart().split(/\s/, 1)[0]!.toLowerCase();
  return triggers.find((t) => first === t.toLowerCase() || first.startsWith(t.toLowerCase())) ?? null;
}

/** A message as an outgoing webhook sends it. */
export interface OutgoingMessage {
  workspace: string; channel: string; id: string; kind: string; thread?: string; time: number;
  user: { account: string | null; handle?: string };
  message: string; content_type: string; permalink: string;
}

/**
 * The body of an outgoing delivery: SubEtha's JSON event, or Slack's legacy outgoing-webhook form
 * (`token`, `team_domain`, `channel_name`, `user_name`, `text`, `trigger_word`, …).
 */
export function outgoingBody(format: OutgoingFormat, hookId: string, secret: string, m: OutgoingMessage, trigger: string): { body: string; contentType: string } {
  if (format === "slack") {
    const form = new URLSearchParams({
      token: secret, team_id: m.workspace, team_domain: m.workspace, service_id: hookId,
      channel_id: `c_${m.channel}`, channel_name: m.channel, timestamp: String(m.time), user_id: m.user.account ?? "", user_name: m.user.handle ?? "",
      text: m.message, trigger_word: trigger, message_id: m.id,
      ...(m.thread ? { thread_ts: m.thread } : {}),
    });
    return { body: form.toString(), contentType: "application/x-www-form-urlencoded" };
  }
  return { body: JSON.stringify({ type: "chat.message", webhook: hookId, ...m, ...(trigger ? { trigger_word: trigger } : {}) }), contentType: "application/json" };
}

/**
 * An outgoing webhook's answer to post back as its bot: Slack's `{"text": …}` (mrkdwn), or
 * SubEtha's `{"message": …, "content_type": …}`. Anything else (including an empty body) is no answer.
 */
export function outgoingAnswer(text: string, contentType: string | null): { message: string; content_type: "text/plain" | typeof CHAT_MARKDOWN } | null {
  const t = text.trim();
  if (!t || !((contentType ?? "").includes("json") || t.startsWith("{"))) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(t) as Record<string, unknown>; } catch { return null; }
  if (typeof j !== "object" || j === null) return null;
  if (typeof j.message === "string" && j.message.trim()) return { message: j.message, content_type: j.content_type === "text/plain" ? "text/plain" : CHAT_MARKDOWN };
  return slackToMarkdown(j as SlackPayload);
}
