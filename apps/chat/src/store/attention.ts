// Attention (spec/chat.md §8): unreads, levels, follows, reminders, the inbox and "Later".
import { batch } from "@preact/signals";
import { type Envelope, type Subscription } from "@subetha/sdk";
import { type ChatLevel, type ChatMessage, type ChatReminder, type ChatRoom } from "@subetha/sdk/chat";
import { relayUrl } from "../relay.ts";
import { routePath } from "../route.ts";
import { addEphemeral } from "./messages.ts";
import { api, chat, fail, inboxTopic, laterItems, reminders, room, roomName, say, se, thread, threadFollowing, token, unreads, workspace } from "./state.ts";

let unreadSeq = 0;
/** Re-reads every room's unread counts (on open, on inbox events, on focus, and every minute). */
export async function refreshUnreads() {
  const w = workspace.value;
  if (!w || !chat) return;
  const seq = ++unreadSeq;
  try {
    const u = await chat.unreads(w.ws);
    if (seq !== unreadSeq || workspace.value?.ws !== w.ws) return;
    batch(() => {
      unreads.value = new Map(u.rooms.map((x) => [x.room, x]));
      inboxTopic.value = u.inbox;
    });
  } catch { /* the next refresh tries again */ }
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refreshUnreads(), 250);
}

let inbox: Subscription | null = null;
let poller: ReturnType<typeof setInterval> | undefined;
const onFocus = () => { if (document.visibilityState === "visible") { refreshSoon(); void markSeen(); } };

export function closeInbox() {
  inbox?.close();
  inbox = null;
  clearInterval(poller);
  removeEventListener("focus", onFocus);
  document.removeEventListener("visibilitychange", onFocus);
}

/** Follows the viewer's inbox live: each notification refreshes the counts (and is shown, unless it's about what they're looking at). */
export function goInbox(ws: string) {
  closeInbox();
  const topic = inboxTopic.value;
  if (!se || !topic) return;
  inbox = se.subscribe(topic, (env) => onNotification(ws, env), { autoAck: false, raw: true });
  poller = setInterval(() => void refreshUnreads(), 60_000);
  addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
}

function onNotification(ws: string, env: Envelope) {
  if (workspace.value?.ws !== ws || env.chat?.kind !== "notify") return;
  refreshSoon();
  const reason = env.chat.reason as string | undefined;
  if (reason === "reminder") void loadReminders();
  if (reason === "response") {
    // A command's answer meant only for you: shown under the room it ran in.
    addEphemeral({
      key: `resp:${String(env.chat.response ?? env.id)}`, ws, room: String(env.chat.room ?? ""), ...(typeof env.chat.thread === "string" ? { thread: env.chat.thread } : {}),
      title: env.title ?? "Command", text: env.message ?? "", ...(env.content_type ? { contentType: env.content_type } : {}), ...(typeof env.chat.command === "string" ? { command: env.chat.command } : {}),
    });
  }
  const r = room.value;
  const here = r && typeof env.chat.room === "string" && roomName(r.room) === env.chat.room && document.visibilityState === "visible";
  if (!here && env.title && !(reason === "response" && r && workspace.value?.ws === ws)) say(`${env.title}${env.message ? `: ${env.message}` : ""}`);
}

const seenSent = new Map<string, string>();
/** Marks the open room read up to its newest message, while the viewer can see it. */
export async function markSeen() {
  const r = room.value, w = workspace.value;
  if (!r || !w || !chat || r.loading || r.hasNewer || document.visibilityState !== "visible") return;
  const last = [...r.messages].reverse().find((m) => !m.thread || m.broadcast);
  if (!last) return;
  const key = roomName(r.room);
  const u = unreads.value.get(key);
  if (!u) return; // not a room the viewer has joined
  if ((u.last_read && u.last_read >= last.id && !u.mentions) || seenSent.get(`${w.ws}/${key}`) === last.id) return;
  seenSent.set(`${w.ws}/${key}`, last.id);
  try {
    await chat.markRead(w.ws, r.room, last.id);
    const next = new Map(unreads.value);
    next.set(key, { ...u, unread: 0, mentions: 0, last_read: last.id > (u.last_read ?? "") ? last.id : u.last_read });
    unreads.value = next;
  } catch { seenSent.delete(`${w.ws}/${key}`); }
}

/** Marks the open thread read, acknowledging its notifications. */
export async function markThreadSeen() {
  const r = room.value, w = workspace.value, t = thread.value;
  if (!r || !w || !t || !chat || document.visibilityState !== "visible") return;
  const last = t.messages[t.messages.length - 1];
  if (!last) return;
  try {
    const { acked } = await chat.markRead(w.ws, r.room, last.id, t.root);
    if (acked) refreshSoon();
  } catch { /* not important */ }
}

export async function setLevel(level: ChatLevel) {
  const r = room.value, w = workspace.value;
  if (!r || !w) return;
  try {
    await api().setLevel(w.ws, r.room, level);
    await refreshUnreads();
    say(level === "follow" ? "You'll be notified about @channel and @here here." : level === "mute" ? "Muted: you'll be notified only when mentioned by name." : "Ignored: no unreads or notifications from here.");
  } catch (e) { fail(e); }
}

export async function loadThreadFollow(root: string) {
  const r = room.value, w = workspace.value;
  if (!r || !w || !chat) return;
  try {
    const f = await chat.follow(w.ws, r.room, root);
    if (thread.value?.root === root) threadFollowing.value = f.following;
  } catch { /* unknown */ }
}

export async function toggleThreadFollow() {
  const r = room.value, w = workspace.value, t = thread.value;
  if (!r || !w || !t) return;
  try {
    const f = await api().follow(w.ws, r.room, t.root, !threadFollowing.value);
    threadFollowing.value = f.following;
  } catch (e) { fail(e); }
}

/** "Remind me about this" on a message: in `inS` seconds. */
export async function remindAbout(m: ChatMessage, inS: number) {
  const r = room.value, w = workspace.value;
  if (!r || !w) return;
  try {
    const rem = await api().remind(w.ws, { in_s: inS }, { room: r.room, message_id: m.id });
    say(`I'll remind you ${new Date(rem.at * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`);
    await loadReminders();
  } catch (e) { fail(e); }
}

export async function loadReminders() {
  const w = workspace.value;
  if (!w || !chat) return;
  try {
    const { reminders: list } = await chat.reminders(w.ws, { all: true });
    if (workspace.value?.ws === w.ws) reminders.value = list;
  } catch (e) { fail(e); }
}

export async function snoozeReminder(id: string, inS: number) {
  const w = workspace.value;
  if (!w) return;
  try { await api().updateReminder(w.ws, id, { in_s: inS }); await loadReminders(); } catch (e) { fail(e); }
}

export async function deleteReminder(id: string) {
  const w = workspace.value;
  if (!w) return;
  try { await api().deleteReminder(w.ws, id); await loadReminders(); } catch (e) { fail(e); }
}

/** The reminders' calendar feed URL (carries the signed-in token, so treat it like a password). */
export function calendarUrl(): string | null {
  const w = workspace.value;
  if (!w || !chat || !token.value) return null;
  const auth = btoa(`Bearer ${token.value}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${relayUrl(chat.calendarPath(w.ws))}?auth=${auth}`;
}

/** The link a reminder opens: its message, or its room. */
export function reminderLink(r: Pick<ChatReminder, "room" | "message_id">): string | null {
  const w = workspace.value;
  if (!w || !r.room) return null;
  const roomRef: ChatRoom = r.room.startsWith("c_") ? { channel: r.room.slice(2) } : { dm: r.room.slice(2) };
  return routePath({ view: "room", ws: w.ws, room: roomRef, ...(r.message_id ? { id: r.message_id } : {}) });
}

export async function loadLater() {
  const w = workspace.value;
  if (!w || !chat) return;
  try {
    const { items } = await chat.later(w.ws, { all: true });
    if (workspace.value?.ws === w.ws) laterItems.value = items;
  } catch (e) { fail(e); }
}

export async function saveForLater(m: ChatMessage) {
  const r = room.value, w = workspace.value;
  if (!r || !w) return;
  try {
    const preview = m.enc ? undefined : m.message?.trim().slice(0, 200);
    await api().saveLater(w.ws, r.room, m.id, preview);
    say("Saved for later");
    void loadLater();
  } catch (e) { fail(e); }
}

export async function setLaterStatus(id: string, status: "open" | "done") {
  const w = workspace.value;
  if (!w) return;
  try { await api().updateLater(w.ws, id, { status }); await loadLater(); } catch (e) { fail(e); }
}

export async function deleteLaterItem(id: string) {
  const w = workspace.value;
  if (!w) return;
  try { await api().deleteLater(w.ws, id); await loadLater(); } catch (e) { fail(e); }
}
