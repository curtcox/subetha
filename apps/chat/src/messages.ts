// Pure helpers for the message lists: turning live envelopes into message views and merging
// them into the lists the panes show. Lists stay sorted by id (ULIDs sort by time).
import type { Envelope } from "@subetha/sdk";
import type { ChatMessage } from "@subetha/sdk/chat";

/** The history view (GET …/messages) of a post, reply or system event received live. */
export function viewOf(env: Envelope): ChatMessage {
  const c = env.chat!;
  const v: ChatMessage = { id: env.id!, topic: env.topic, time: env.time ?? Math.floor(Date.now() / 1000), kind: c.kind, reply_count: 0, reactions: [] };
  if (c.thread) v.thread = c.thread;
  if (c.broadcast) v.broadcast = true;
  if (env.from) v.from = env.from as ChatMessage["from"];
  for (const k of ["message", "title", "content_type", "attachments", "attachment", "enc"] as const) {
    if (env[k] !== undefined) (v as unknown as Record<string, unknown>)[k] = env[k];
  }
  if (c.mentions) v.mentions = c.mentions;
  return v;
}

/** Inserts or replaces `m`, keeping the list in id order. */
export function upsert(list: ChatMessage[], m: ChatMessage): ChatMessage[] {
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) return list.map((x, j) => (j === i ? m : x));
  const out = [...list, m];
  // Usually appended at the end; only sort when it arrived out of order.
  if (list.length && list[list.length - 1]!.id > m.id) out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/** Replaces `m` if the list has it (a refreshed view after an edit, reaction, pin or delete). */
export function replace(list: ChatMessage[], m: ChatMessage): ChatMessage[] {
  return list.some((x) => x.id === m.id) ? list.map((x) => (x.id === m.id ? m : x)) : list;
}

/** Merges two pages, dropping duplicates. */
export function merge(a: ChatMessage[], b: ChatMessage[]): ChatMessage[] {
  let out = a;
  for (const m of b) out = upsert(out, m);
  return out;
}

/** A thread root's reply count and last-reply time after a new reply. */
export function bumpReplies(list: ChatMessage[], root: string, time: number): ChatMessage[] {
  return list.map((x) => (x.id === root ? { ...x, reply_count: x.reply_count + 1, last_reply_at: time } : x));
}

/** Who wrote a message, for display. */
export function authorName(m: ChatMessage): string {
  return m.from?.name || (m.from?.handle ? `@${m.from.handle}` : m.kind === "system" ? "SubEtha" : "unknown");
}

/** Whether two consecutive messages are shown as one group (same author within five minutes). */
export function groupsWith(prev: ChatMessage | undefined, m: ChatMessage): boolean {
  return !!prev && !prev.deleted_at && !m.deleted_at && prev.kind !== "system" && m.kind !== "system" &&
    !!m.from?.account && prev.from?.account === m.from.account && m.time - prev.time < 300 && dayOf(prev.time) === dayOf(m.time);
}

export const dayOf = (t: number) => new Date(t * 1000).toDateString();
