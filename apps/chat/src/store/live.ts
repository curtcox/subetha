// Live updates: the open room's subscription and what each event changes.
import { type Envelope, type Subscription } from "@subetha/sdk";
import { type ChatRoom } from "@subetha/sdk/chat";
import { bumpReplies, replace, upsert, viewOf as view } from "../messages.ts";
import { roomKey, roomTopic } from "../route.ts";
import { markSeen, markThreadSeen } from "./attention.ts";
import { type Shown, e2eeFor, opened } from "./e2ee.ts";
import { loadPolicy } from "./policy.ts";
import { settingsChanged } from "./privacy.ts";
import { api, room, se, thread } from "./state.ts";

let sub: Subscription | null = null;

export function closeLive() {
  sub?.close();
  sub = null;
}

export function goLive(ws: string, r: ChatRoom) {
  if (!se) return;
  const key = roomKey(ws, r);
  sub = se.subscribe(roomTopic(ws, r), (env) => onLive(key, env), {
    autoAck: false,
    raw: true,
    onOpen: () => { if (room.value && roomKey(room.value.ws, room.value.room) === key) room.value = { ...room.value, live: true }; },
    onError: () => { if (room.value && roomKey(room.value.ws, room.value.room) === key) room.value = { ...room.value, live: false }; },
  });
}

export async function onLive(key: string, env: Envelope) {
  let r = room.value;
  const c = env.chat;
  if (!r || roomKey(r.ws, r.room) !== key || !c || !env.id) return;
  let how: Pick<Shown, "e2ee" | "undecryptable"> = {};
  if (env.enc !== undefined && (c.kind === "post" || c.kind === "reply")) {
    // Encrypted: open it with this device's keys (a key made since needs fetching first).
    const e = await e2eeFor(r.ws);
    let open = await e.decryptEnvelope(env);
    if (!open) { await e.refresh(r.room).catch(() => {}); open = await e.decryptEnvelope(env); }
    if (open) env = open;
    how = open ? { e2ee: true } : { undecryptable: true };
    r = room.value;
    if (!r || roomKey(r.ws, r.room) !== key) return;
  }
  const viewOf = (x: Envelope): Shown => ({ ...view(x), ...how });
  switch (c.kind) {
    case "post":
    case "system":
      if (!r.hasNewer) room.value = { ...r, messages: upsert(r.messages, viewOf(env)) };
      void markSeen();
      // System messages announce policy changes, among others: what applies here may have moved.
      if (c.kind === "system") void loadPolicy();
      // …and privacy or encryption changes: the room may now need (or refuse) encryption.
      if (c.kind === "system" && env.tags?.includes("settings")) void settingsChanged(r.ws, r.room);
      return;
    case "reply": {
      const v = viewOf(env);
      let messages = bumpReplies(r.messages, c.thread!, v.time);
      if (c.broadcast && !r.hasNewer) messages = upsert(messages, v);
      room.value = { ...r, messages };
      const t = thread.value;
      if (t && t.root === c.thread) {
        thread.value = { ...t, messages: upsert(bumpReplies(t.messages, t.root, v.time), v) };
        void markThreadSeen();
      }
      if (c.broadcast) void markSeen();
      return;
    }
    default:
      if (c.target) await refreshMessage(c.target);
  }
}

/** Re-reads a message after an edit, reaction, pin or delete changed it. */
export async function refreshMessage(id: string) {
  const r = room.value;
  if (!r) return;
  const inRoom = r.messages.some((m) => m.id === id);
  const inThread = !!thread.value?.messages.some((m) => m.id === id);
  if (!inRoom && !inThread) return;
  try {
    const [m] = await opened(r.ws, r.room, [await api().message(r.ws, r.room, id)]);
    if (!m) return;
    if (room.value && roomKey(room.value.ws, room.value.room) === roomKey(r.ws, r.room)) room.value = { ...room.value, messages: replace(room.value.messages, m) };
    if (thread.value) thread.value = { ...thread.value, messages: replace(thread.value.messages, m) };
  } catch { /* gone past retention */ }
}
