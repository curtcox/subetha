// The viewer's attention in the demo (spec/chat.md §8): what they're told of, unread counts,
// reminders, messages to send later and "Later". Only the viewer has an inbox here.
import type { Envelope } from "@subetha/sdk";
import { ulid } from "@subetha/sdk/protocol";
import { memberTopic, type ChatMessage, type ChatReminder, type ChatRoomUnread } from "@subetha/sdk/chat";
import type { DemoRelay } from "./relay.ts";
import { bareName, isChannel, memberOf, nowS, type DemoRoom, type DemoWorkspace } from "./state.ts";

export const inboxOf = (ws: DemoWorkspace, me: string) => memberTopic(ws.name, memberOf(ws, me)!.handle);
const place = (room: DemoRoom) => (isChannel(room) ? `#${bareName(room.id)}` : "a direct message");

/** Publishes something to the viewer's inbox, as the relay's notifications are. */
function tellInbox(relay: DemoRelay, ws: DemoWorkspace, o: { reason: string; title: string; message: string; room?: string; target?: string; thread?: string; by?: string; priority?: number; command?: string; content_type?: string }) {
  const topic = inboxOf(ws, relay.state.me.id);
  const id = ulid();
  const { reason, title, message, priority = 3, content_type = "text/plain", command, ...where } = o;
  relay.emit(topic, {
    id, event: "message", time: nowS(), topic, title, message, content_type, priority, tags: ["chat", reason],
    chat: { v: 1, kind: "notify", reason, ...where, ...(command ? { command, response: id } : {}) },
  } as unknown as Envelope);
}

/** Tells the viewer about a message, once, for the strongest reason (workers/api/src/durable/workspace-attention.ts). */
export function notify(relay: DemoRelay, ws: DemoWorkspace, room: DemoRoom, m: ChatMessage) {
  const me = relay.state.me.id, you = memberOf(ws, me);
  if (!you || m.from?.account === me || !(me in room.members) || room.level === "ignore") return;
  const named = !!m.mentions?.includes(you.handle);
  const broad = isChannel(room) && !!m.mentions?.some((h) => ["here", "channel", "everyone"].includes(h));
  const reason = !isChannel(room) ? "dm" : named ? "mention" : broad ? "channel" : m.thread && room.follows[m.thread]?.includes(me) ? "thread" : null;
  if (!reason || (room.level === "mute" && !named)) return;
  ws.notes.push({ room: room.id, message: m.id, ...(m.thread ? { thread: m.thread } : {}), reason, read: false });
  const who = m.from?.handle ? `@${m.from.handle}` : "Someone";
  const title = { dm: `${who} sent you a direct message`, mention: `${who} mentioned you in ${place(room)}`, channel: `${who} notified ${place(room)}`, thread: `${who} replied to a thread in ${place(room)}` }[reason];
  const text = m.enc !== undefined ? "(encrypted message)" : m.message ?? "(file)";
  tellInbox(relay, ws, { reason, title, message: text.length > 160 ? `${text.slice(0, 160)}…` : text, room: room.id, target: m.id, ...(m.thread ? { thread: m.thread } : {}), ...(m.from?.handle ? { by: m.from.handle } : {}), priority: reason === "dm" || reason === "mention" ? 4 : 3 });
}

const inMainList = (m: ChatMessage) => !m.thread || !!m.broadcast;

export function unreads(ws: DemoWorkspace, me: string): ChatRoomUnread[] {
  return ws.rooms.filter((r) => me in r.members && !r.archived).map((r) => {
    const main = r.messages.filter((m) => inMainList(m) && !m.deleted_at);
    const notes = ws.notes.filter((n) => n.room === r.id && !n.read);
    const threads = notes.filter((n) => n.reason === "thread").length;
    return {
      room: r.id, kind: isChannel(r) ? "channel" as const : "dm" as const, ...(isChannel(r) ? { channel: bareName(r.id) } : { dm: bareName(r.id) }), level: r.level,
      unread: r.level === "ignore" ? 0 : main.filter((m) => m.from?.account !== me && (r.last_read ? m.id > r.last_read : m.time * 1000 >= r.members[me]!)).length,
      mentions: notes.length - threads, threads, last_read: r.last_read, last_id: main.at(-1)?.id ?? null,
    };
  });
}

/** Moves the read cursor forward (or a thread's) and answers how many notifications that settled. */
export function markRead(ws: DemoWorkspace, room: DemoRoom, id: string, thread?: string): number {
  if (!thread && (!room.last_read || id > room.last_read)) room.last_read = id;
  const covered = ws.notes.filter((n) => !n.read && n.room === room.id && n.message <= id && (thread ? n.thread === thread : !n.thread || !!room.messages.find((m) => m.id === n.message)?.broadcast));
  for (const n of covered) n.read = true;
  return covered.length;
}

/** Fires what has come due: reminders, and messages scheduled for now. */
export function tick(relay: DemoRelay) {
  const now = nowS(), me = relay.state.me.id;
  for (const ws of relay.state.workspaces) {
    const you = memberOf(ws, me);
    if (!you) continue;
    for (const r of ws.reminders.filter((x) => x.state === "pending" && x.at <= now)) {
      r.state = "fired";
      r.fired_at = now;
      fire(relay, ws, r);
    }
    for (const s of ws.scheduled.filter((x) => x.state === "pending" && x.at <= now)) {
      const room = ws.rooms.find((r) => r.id === s.room);
      try {
        s.message_id = relay.post(ws, room!, you, { message: s.message }).message.id;
        s.state = "sent";
      } catch (e) { s.state = "failed"; s.error = e instanceof Error ? e.message : String(e); }
      relay.changed();
    }
  }
}

function fire(relay: DemoRelay, ws: DemoWorkspace, r: ChatReminder) {
  const room = ws.rooms.find((x) => x.id === r.room), you = memberOf(ws, relay.state.me.id)!;
  if (r.target === "channel" && room) relay.system(ws, room, `Reminder from @${you.handle}: ${r.text}`);
  else tellInbox(relay, ws, { reason: "reminder", title: "Reminder", message: r.text, priority: 4, ...(r.room ? { room: r.room } : {}), ...(r.message_id ? { target: r.message_id } : {}) });
}
