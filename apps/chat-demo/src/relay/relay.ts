// The demo's relay: its state, who is listening, and what happens to a message. It stands in for
// workers/api and keeps its rules where a visitor can see them (who may read, edit, delete and
// mention; threads; notifications). Requests arrive through routes.ts, live ones through live.ts.
import type { Envelope } from "@subetha/sdk";
import { ulid } from "@subetha/sdk/protocol";
import { CHAT_MARKDOWN, isReaction, mentionsOf, type ChatCommand, type ChatCommandResult, type ChatMember, type ChatMessage, type ChatPreview, type ChatSearchSkipReason } from "@subetha/sdk/chat";
import { notify } from "./attention.ts";
import type { CommandPlace } from "./commands.ts";
import { policyView, requireMechanism } from "./policy.ts";
import { reactionCode } from "./reactions.ts";
import { isAdmin, isChannel, memberOf, nowS, RelayError, topicOf, type DemoRoom, type DemoState, type DemoWorkspace } from "./state.ts";

/** What a member publishes: a post, or with `thread` a reply. */
export interface Draft {
  message?: string; content_type?: string; title?: string; thread?: string; broadcast?: boolean;
  attachments?: unknown[]; deny?: string[];
  /** Sent encrypted: the envelope as the member's device made it. */
  envelope?: Envelope;
  /** For history made up when the demo starts: when it was sent (ms), and its id. */
  at?: number; id?: string;
}

/** Things the tour, the agents and the live conversations react to. */
export type DemoEvent =
  | { type: "post"; ws: DemoWorkspace; room: DemoRoom; message: ChatMessage; by: ChatMember }
  | { type: "react"; ws: DemoWorkspace; room: DemoRoom; message: ChatMessage; by: ChatMember; emoji: string }
  | { type: "listen"; topic: string }
  | { type: "request"; method: string; path: string; account: string | null };

type Listener = (env: Envelope) => void;

export class DemoRelay {
  state: DemoState;
  private readonly save: (s: DemoState) => void;
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly watchers = new Set<(e: DemoEvent) => void>();
  /** Called with each live event, so another tab's relay can show it too (main.ts). */
  onEmit: ((topic: string, env: Envelope) => void) | null = null;
  /** Runs a command a member registered (agents/commands.ts). */
  runCommand: (at: CommandPlace, command: ChatCommand, args: Record<string, string | number | boolean>) => Promise<ChatCommandResult> | ChatCommandResult = (_, c) => ({ command: c.name, error: "nobody is answering this command" });
  /** What links in the sample messages look like; the demo fetches no pages. */
  previews: Record<string, Omit<ChatPreview, "url">> = {};

  constructor(state: DemoState, save: (s: DemoState) => void = () => {}) {
    this.state = state;
    this.save = save;
  }

  /** Keeps the state after a change. */
  changed() { this.save(this.state); }

  watch(f: (e: DemoEvent) => void) { this.watchers.add(f); }
  tell(e: DemoEvent) { for (const f of this.watchers) f(e); }

  listen(topic: string, f: Listener): () => void {
    const set = this.listeners.get(topic) ?? new Set();
    this.listeners.set(topic, set.add(f));
    this.tell({ type: "listen", topic });
    return () => { set.delete(f); };
  }
  /** Whether a page has this topic open. */
  isOpen(topic: string): boolean { return !!this.listeners.get(topic)?.size; }

  /** Delivers a live event to whoever has its topic open. */
  deliver(topic: string, env: Envelope) { for (const f of [...(this.listeners.get(topic) ?? [])]) f(env); }
  emit(topic: string, env: Envelope) {
    this.changed();
    this.deliver(topic, env);
    this.onEmit?.(topic, env);
  }

  // ---------- who may do what ----------
  workspace(name: string, account: string | null): { ws: DemoWorkspace; you: ChatMember } {
    const ws = this.state.workspaces.find((w) => w.name === name);
    const you = ws && account ? memberOf(ws, account) : undefined;
    if (!ws || !you) throw new RelayError("not_found", `no workspace @${name}, or you aren't a member`);
    return { ws, you };
  }

  /** A room the member can see: one they joined, or a public channel. */
  room(ws: DemoWorkspace, id: string, account: string): DemoRoom {
    const room = ws.rooms.find((r) => r.id === id);
    if (!room || (!(account in room.members) && (room.private || !isChannel(room)))) throw new RelayError("not_found", id.startsWith("c_") ? `no channel #${id.slice(2)}` : "no such DM");
    return room;
  }

  message(room: DemoRoom, id: string): ChatMessage {
    const m = room.messages.find((x) => x.id === id.toUpperCase());
    if (!m) throw new RelayError("not_found", "no such message");
    return m;
  }

  /** The workspaces a search of them all covers, and why it leaves the others out. */
  searchable(account: string | null): { searchable: DemoWorkspace[]; skipped: { workspace: string; reason: ChatSearchSkipReason }[] } {
    const mine = this.state.workspaces.flatMap((ws) => ws.members.filter((m) => m.account === account).map((you) => ({ ws, on: policyView(ws, null, you).mechanisms.some((m) => m.id === "search" && m.applies) })));
    return { searchable: mine.filter((x) => x.on).map((x) => x.ws), skipped: mine.filter((x) => !x.on).map((x) => ({ workspace: x.ws.name, reason: "search_off" })) };
  }

  // ---------- messages ----------
  /** Publishes a post or reply as `by`, checking what the room allows, and tells everyone who should hear. */
  post(ws: DemoWorkspace, room: DemoRoom, by: ChatMember, d: Draft): { message: ChatMessage; envelope: Envelope } {
    if (!(by.account in room.members)) throw new RelayError("forbidden", "join the channel to post in it");
    if (room.archived) throw new RelayError("forbidden", "this channel is archived");
    if (by.kind === "agent") requireMechanism(ws, room, "agents_post", by.account);
    if (by.kind === "bot") requireMechanism(ws, room, "bots_post", by.account);
    const env = d.envelope;
    if (room.encrypted && env?.enc === undefined) throw new RelayError("encryption_required", "this room is end-to-end encrypted: send an encrypted event");
    if (!room.encrypted && env?.enc !== undefined) throw new RelayError("bad_request", "this room isn't end-to-end encrypted");
    const chat = env?.chat;
    const text = env?.message ?? d.message;
    const thread = (chat?.thread ?? d.thread)?.toUpperCase();
    const attachments = env?.attachments ?? d.attachments;
    if (!text?.trim() && !attachments?.length) throw new RelayError("bad_request", "a post needs a message or attachments");
    const content_type = env?.content_type ?? d.content_type ?? CHAT_MARKDOWN;
    const mentions = chat?.mentions ?? (content_type === CHAT_MARKDOWN && text ? mentionsOf(text) : []);
    if (mentions.includes("here")) requireMechanism(ws, room, "mention_here", by.account);
    if (mentions.some((m) => m === "channel" || m === "everyone")) requireMechanism(ws, room, "mention_channel", by.account);
    const root = thread ? this.message(room, thread) : undefined;
    if (root?.thread) throw new RelayError("bad_request", "thread must be a thread's first message");
    const at = d.at ?? Date.now();
    const m: ChatMessage = {
      id: env?.id ?? d.id ?? ulid(at), topic: topicOf(ws.name, room.id), time: Math.floor(at / 1000), kind: thread ? "reply" : "post",
      ...(thread ? { thread } : {}), ...(chat?.broadcast ?? d.broadcast ? { broadcast: true } : {}),
      from: authorOf(by, env?.sender),
      ...(text ? { message: text } : {}), ...(env?.title ?? d.title ? { title: env?.title ?? d.title } : {}), ...(env?.enc === undefined ? { content_type } : {}),
      ...(attachments?.length ? { attachments } : {}), ...(mentions.length ? { mentions } : {}), ...(d.deny?.length ? { deny: d.deny } : {}),
      ...(env?.enc !== undefined ? { enc: env.enc, sealed: sealedOf(env) } : {}),
      reply_count: 0, reactions: [],
    };
    this.insert(room, m);
    if (root) {
      root.reply_count++;
      root.last_reply_at = m.time;
      follow(room, root.id, root.from?.account);
      follow(room, root.id, by.account);
    }
    for (const h of mentions) follow(room, thread ?? m.id, ws.members.find((x) => x.handle === h)?.account);
    const live = liveEnvelope(m, env);
    if (d.at === undefined) {
      this.emit(m.topic, live);
      notify(this, ws, room, m);
      this.tell({ type: "post", ws, room, message: m, by });
    }
    return { message: m, envelope: live };
  }

  /** A `system` message: what the relay itself announces. */
  system(ws: DemoWorkspace, room: DemoRoom, message: string, o: { tags?: string[]; at?: number } = {}): ChatMessage {
    const at = o.at ?? Date.now();
    const m: ChatMessage = { id: ulid(at), topic: topicOf(ws.name, room.id), time: Math.floor(at / 1000), kind: "system", message, content_type: "text/plain", reply_count: 0, reactions: [] };
    this.insert(room, m);
    if (o.at === undefined) this.emit(m.topic, { ...liveEnvelope(m), ...(o.tags ? { tags: o.tags } : {}) });
    return m;
  }

  private insert(room: DemoRoom, m: ChatMessage) {
    const at = room.messages.findLastIndex((x) => x.id < m.id) + 1;
    room.messages.splice(at, 0, m);
  }

  edit(ws: DemoWorkspace, room: DemoRoom, by: ChatMember, id: string, d: { message?: string; content_type?: string; envelope?: Envelope }): Envelope {
    const m = this.message(room, id);
    if (m.from?.account !== by.account) throw new RelayError("forbidden", "only the author can edit a message");
    if (m.deleted_at) throw new RelayError("conflict", "the message was deleted");
    if (m.reply_count) requireMechanism(ws, room, "edit_after_reply", by.account);
    const text = d.envelope?.message ?? d.message;
    if (!text?.trim()) throw new RelayError("bad_request", "an edit needs a message");
    m.message = text;
    m.content_type = d.envelope?.content_type ?? d.content_type ?? CHAT_MARKDOWN;
    if (d.envelope?.enc !== undefined) { m.enc = d.envelope.enc; m.sealed = sealedOf(d.envelope); }
    else if (m.content_type === CHAT_MARKDOWN) m.mentions = mentionsOf(text);
    m.edited_at = nowS();
    return this.change(m, "edit");
  }

  remove(ws: DemoWorkspace, room: DemoRoom, by: ChatMember, id: string): Envelope {
    const m = this.message(room, id);
    if (m.from?.account !== by.account) {
      if (!isAdmin(by) && room.created_by !== by.handle) throw new RelayError("forbidden", "only the author or an admin can delete a message");
      requireMechanism(ws, room, "delete_others", by.account);
    }
    for (const k of ["message", "title", "attachments", "enc", "sealed", "mentions", "pinned_at", "pinned_by"] as const) delete m[k];
    m.reactions = [];
    m.deleted_at = nowS();
    m.deleted_by = by.handle;
    ws.notes = ws.notes.filter((n) => n.message !== m.id);
    return this.change(m, "delete");
  }

  react(ws: DemoWorkspace, room: DemoRoom, by: ChatMember, id: string, reaction: string, on: boolean): Envelope {
    const m = this.message(room, id);
    if (!isReaction(reaction)) throw new RelayError("bad_request", "a reaction is one emoji");
    const emoji = reactionCode(reaction);
    if (!(by.account in room.members)) throw new RelayError("forbidden", "join the channel to react in it");
    const r = m.reactions.find((x) => x.emoji === emoji);
    if (on && !r) m.reactions.push({ emoji, count: 1, accounts: [by.account] });
    else if (on && r && !r.accounts.includes(by.account)) { r.accounts.push(by.account); r.count++; }
    else if (!on && r?.accounts.includes(by.account)) {
      r.accounts = r.accounts.filter((a) => a !== by.account);
      if (!--r.count) m.reactions = m.reactions.filter((x) => x !== r);
    }
    const env = this.change(m, on ? "react" : "unreact");
    if (on) this.tell({ type: "react", ws, room, message: m, by, emoji });
    return env;
  }

  pin(room: DemoRoom, by: ChatMember, id: string, on: boolean): Envelope {
    const m = this.message(room, id);
    if (on) { m.pinned_at = nowS(); m.pinned_by = by.handle; }
    else { delete m.pinned_at; delete m.pinned_by; }
    return this.change(m, on ? "pin" : "unpin");
  }

  /** Tells whoever has the room open that a message changed: they read it again. */
  private change(m: ChatMessage, kind: string): Envelope {
    const env = { id: ulid(), event: "message", time: nowS(), topic: m.topic, chat: { v: 1, kind, target: m.id } } as unknown as Envelope;
    this.emit(m.topic, env);
    return env;
  }
}

/** How a member is shown on their messages. */
function authorOf(m: ChatMember, device?: string): NonNullable<ChatMessage["from"]> {
  return { account: m.account, handle: m.handle, kind: m.kind, ...(m.name ? { name: m.name } : {}), ...(m.agent ? { agent: m.agent } : {}), ...(device ? { device } : {}) };
}

export function follow(room: DemoRoom, root: string, account: string | undefined) {
  if (!account) return;
  const list = (room.follows[root] ??= []);
  if (!list.includes(account)) list.push(account);
}

/** What history keeps of an encrypted event besides its ciphertext (`sealedEnvelope` puts them together again). */
function sealedOf(env: Envelope): Record<string, unknown> {
  const { message: _m, enc: _e, sender: _s, sig: _g, ...rest } = env;
  for (const k of ["hops", "event", "from"]) delete (rest as Record<string, unknown>)[k];
  return rest;
}

/** A message as a live event. */
function liveEnvelope(m: ChatMessage, sent?: Envelope): Envelope {
  // Nothing may be added to an encrypted one: its ciphertext vouches for the rest of it.
  if (sent?.enc !== undefined) return { ...sent, event: "message", from: m.from as Envelope["from"] };
  return {
    ...sent, id: m.id, event: "message", time: m.time, topic: m.topic, from: m.from,
    ...(m.message !== undefined ? { message: m.message } : {}), ...(m.title ? { title: m.title } : {}), content_type: m.content_type, ...(m.attachments ? { attachments: m.attachments } : {}),
    chat: { v: 1, kind: m.kind, ...(m.thread ? { thread: m.thread } : {}), ...(m.broadcast ? { broadcast: true } : {}), ...(m.mentions?.length ? { mentions: m.mentions } : {}), ...(m.deny ? { deny: m.deny } : {}) },
  } as unknown as Envelope;
}
