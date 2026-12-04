// Chat events (spec/chat.md §3): the rules a relay applies to envelopes on chat channel and DM
// topics, on top of base envelope validation. spec/vectors/chat/events.json pins the messages.

import type { ChatHeader, Envelope } from "../protocol/envelope.ts";
import { utf8 } from "../protocol/encoding.ts";
import { mentionsOf } from "./markdown.ts";
import { MECHANISM_ID_RE } from "./mechanisms.ts";

/** A message can narrow at most this many mechanisms (`chat.deny`, spec/chat.md §6). */
export const MAX_MESSAGE_DENY = 16;

export const CHAT_VERSION = 1;
/** Kinds a publisher may send in v1. */
export const CHAT_KINDS = ["post", "reply", "edit", "delete", "react", "unreact", "pin", "unpin"] as const;
/** Kinds only the relay publishes. */
export const RELAY_CHAT_KINDS = ["system", "command"] as const;
/** Kinds a command's handler publishes on its command topic (spec/chat.md §3.5). */
export const HANDLER_CHAT_KINDS = ["response"] as const;
/** Kinds reserved for a later version. */
export const RESERVED_CHAT_KINDS = [] as const;
export type ChatKind = (typeof CHAT_KINDS)[number] | (typeof RELAY_CHAT_KINDS)[number] | (typeof HANDLER_CHAT_KINDS)[number];
/** Who sees a command's response: only the person who ran it, or everyone in the room. */
export const RESPONSE_VISIBILITY = ["ephemeral", "in_channel"] as const;
export type ResponseVisibility = (typeof RESPONSE_VISIBILITY)[number];

export const CHAT_MARKDOWN = "text/x-subetha-markdown";
const SHORTCODE_REACTION = /^:[a-z0-9_+-]{1,64}:$/;
const PICTO = /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
const KEYCAP = /^[0-9#*]\uFE0F?\u20E3$/u;

/** A reaction is one `:shortcode:` or one Unicode emoji sequence (spec/chat.md §3.4). */
export function isReaction(s: unknown): boolean {
  if (typeof s !== "string" || s.length === 0) return false;
  if (SHORTCODE_REACTION.test(s)) return !/^:\d+:$/.test(s);
  if (KEYCAP.test(s)) return true;
  return utf8.encode(s).length <= 64 && !/[\sA-Za-z]/u.test(s) && PICTO.test(s);
}

const present = (v: unknown) => v !== undefined && v !== null;
const hasText = (e: Envelope) => typeof e.message === "string" && e.message.length > 0;
const hasFiles = (e: Envelope) => Array.isArray(e.attachments) && e.attachments.length > 0 || present(e.attachment);
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export interface ChatCheckOptions {
  /** True when the relay itself is publishing (it may send `system` events). */
  relay?: boolean;
}

/**
 * Problems with a chat event on a channel or DM topic (empty = acceptable). Assumes the envelope
 * already passed base validation (`validateEnvelope`).
 */
export function validateChatEvent(env: Envelope, opts: ChatCheckOptions = {}): string[] {
  const c = env.chat as ChatHeader | undefined;
  if (!c) return ["chat: chat topics need a chat header"];
  if (c.v !== CHAT_VERSION) return [`chat: unsupported chat version ${c.v}`];
  const kind = c.kind;
  if ((RESERVED_CHAT_KINDS as readonly string[]).includes(kind)) return [`chat: kind ${kind} is reserved for a later version`];
  if ((RELAY_CHAT_KINDS as readonly string[]).includes(kind) && !opts.relay) return [`chat: only the relay publishes ${kind} events`];
  if (![...CHAT_KINDS, ...RELAY_CHAT_KINDS, ...HANDLER_CHAT_KINDS].includes(kind as ChatKind)) return [`chat: unknown kind ${kind}`];
  if (kind === "command" || kind === "response") return commandProblems(env, c);

  const errs: string[] = [];
  const need = (k: "thread" | "target") => { if (!present(c[k])) errs.push(`chat: ${kind} needs ${k}`); };
  const deny = (k: "thread" | "target" | "broadcast") => { if (present(c[k])) errs.push(`chat: ${kind} has no ${k}`); };
  const encrypted = present(env.enc);
  const content = kind === "post" || kind === "reply" || kind === "edit" || kind === "system";

  switch (kind) {
    case "post": case "system": deny("thread"); deny("target"); deny("broadcast"); break;
    case "reply": need("thread"); deny("target"); break;
    default: need("target"); deny("thread"); deny("broadcast");
  }
  if (content) {
    if (kind === "edit" ? !hasText(env) : !hasText(env) && !hasFiles(env)) errs.push(`chat: ${kind} needs ${kind === "edit" ? "a message" : "a message or attachments"}`);
    const ct = env.content_type ?? "text/plain";
    if (ct !== CHAT_MARKDOWN && ct !== "text/plain") errs.push(`chat: ${kind} content_type must be ${CHAT_MARKDOWN} or text/plain`);
    // The relay can only check mentions it can read.
    if (!encrypted && present(c.mentions)) {
      const want = ct === CHAT_MARKDOWN && typeof env.message === "string" ? mentionsOf(env.message) : [];
      if (!sameList(c.mentions!, want)) errs.push(`chat: mentions must be ${JSON.stringify(want)}`);
    }
    // The message layer (spec/chat.md §6): mechanisms this message turns off for itself.
    if (present(c.deny)) {
      const d = c.deny;
      if (!Array.isArray(d) || d.length === 0 || d.length > MAX_MESSAGE_DENY || !d.every((x) => typeof x === "string" && MECHANISM_ID_RE.test(x)) || new Set(d).size !== d.length) {
        errs.push(`chat: deny must be 1-${MAX_MESSAGE_DENY} distinct mechanism ids`);
      }
    }
  } else {
    if (present(c.mentions)) errs.push(`chat: ${kind} has no mentions`);
    if (present(c.deny)) errs.push(`chat: ${kind} has no deny`);
    if (hasFiles(env)) errs.push(`chat: ${kind} has no attachments`);
    if (kind === "react" || kind === "unreact") {
      // Reactions stay in the clear, like threads and pins, so the relay can count them (spec/chat.md §5).
      if (encrypted) errs.push(`chat: ${kind} is never encrypted`);
      else if (!isReaction(env.message)) errs.push(`chat: ${kind} message must be one emoji`);
    } else if (present(env.message) || present(env.title)) {
      errs.push(`chat: ${kind} has no message or title`);
    }
  }
  return errs;
}

/**
 * `command` (the relay, on a command topic: the invocation as JSON) and `response` (a handler,
 * on the same topic: text for the person who ran it or the room). spec/chat.md §3.5.
 */
function commandProblems(env: Envelope, c: ChatHeader): string[] {
  const kind = c.kind;
  const errs: string[] = [];
  for (const k of ["thread", "broadcast", "mentions", "deny"] as const) if (present(c[k])) errs.push(`chat: ${kind} has no ${k}`);
  if (hasFiles(env)) errs.push(`chat: ${kind} has no attachments`);
  if (!hasText(env)) errs.push(`chat: ${kind} needs a message`);
  const ct = env.content_type ?? "text/plain";
  if (kind === "command") {
    if (present(c.target)) errs.push("chat: command has no target");
    if (present(c.visibility)) errs.push("chat: command has no visibility");
    if (ct !== "application/json") errs.push("chat: command content_type must be application/json");
    else if (hasText(env)) {
      let body: unknown = null;
      try { body = JSON.parse(env.message!); } catch { /* reported below */ }
      if (typeof body !== "object" || body === null || Array.isArray(body) || typeof (body as { command?: unknown }).command !== "string") errs.push("chat: command message must be a JSON object naming the command");
    }
  } else {
    if (!present(c.target)) errs.push("chat: response needs target");
    if (present(c.visibility) && !(RESPONSE_VISIBILITY as readonly unknown[]).includes(c.visibility)) errs.push("chat: response visibility must be ephemeral or in_channel");
    if (ct !== CHAT_MARKDOWN && ct !== "text/plain") errs.push(`chat: response content_type must be ${CHAT_MARKDOWN} or text/plain`);
  }
  return errs;
}

/**
 * Fills `chat.mentions` from the message when it is missing, as the relay does for unsigned,
 * unencrypted chat Markdown (spec/chat.md §3.2). Returns the envelope unchanged otherwise.
 */
export function withMentions(env: Envelope): Envelope {
  const c = env.chat;
  if (!c || present(c.mentions) || present(env.sig) || present(env.enc)) return env;
  if (env.content_type !== CHAT_MARKDOWN || typeof env.message !== "string") return env;
  if (!["post", "reply", "edit"].includes(c.kind)) return env;
  const mentions = mentionsOf(env.message);
  return mentions.length ? { ...env, chat: { ...c, mentions } } : env;
}
