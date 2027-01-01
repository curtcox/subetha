// Sending, editing, reacting to and deleting messages, the offline outbox, and commands.
import { signEnvelope, type Envelope } from "@subetha/sdk";
import { parseCommandLine, type ChatCommandResult, type ChatMessage } from "@subetha/sdk/chat";
import type { Attachment } from "@subetha/sdk";
import type { PreparedAttachment } from "../media.ts";
import { currentPath, linkTo } from "../address.ts";
import { addOutboxItem, isNetworkError, removeOutboxItem } from "../outbox.ts";
import { buildSignedChatEnvelope } from "../auth.ts";
import { roomKey, routePath, type Route } from "../route.ts";
import { loadReminders } from "./attention.ts";
import { e2eeFor, isEncrypted } from "./e2ee.ts";
import { onLive, refreshMessage } from "./live.ts";
import { navigate } from "./navigation.ts";
import { broadMentions, mechanism } from "./policy.ts";
import { settingsChanged } from "./privacy.ts";
import { type Ephemeral, api, browserDevice, chat, ephemerals, fail, flushingOutbox, me, online, outbox, room, roomName, say, setOutbox, signPosts } from "./state.ts";
import { refreshWorkspace } from "./uploads.ts";

/** Posts to the open room, or replies in the open thread. Returns false if it failed. */
export async function send(text: string, o: { thread?: string; broadcast?: boolean; attachments?: Attachment[] } = {}): Promise<boolean> {
  const r = room.value;
  const files = o.attachments?.length ? o.attachments : undefined;
  if (!r || (!text.trim() && !files)) return false;
  const encrypted = isEncrypted(r.room);
  // A message starting with /name runs a command (Slack-style); "//" posts a literal slash.
  if (!files && parseCommandLine(text.trim())) {
    if (encrypted) { say("Commands are off in encrypted rooms: the relay would read them. Start with // to post a slash.", true); return false; }
    return runCommand(text.trim(), o.thread);
  }
  if (text.startsWith("//")) text = text.slice(1);
  const queueOffline = () => {
    setOutbox(addOutboxItem(outbox.value, {
      ws: r.ws,
      room: r.room,
      text,
      encrypted,
      ...(o.thread ? { thread: o.thread } : {}),
      ...(o.broadcast ? { broadcast: true } : {}),
      ...(files ? { attachments: files as PreparedAttachment[] } : {}),
    }));
    say("Offline: message queued and will send when you reconnect.");
    return true;
  };
  if (!online.value) return queueOffline();
  const signingKey = signPosts.value ? browserDevice.value : null;
  if (encrypted) {
    try {
      const e2ee = await e2eeFor(r.ws);
      let env: Envelope;
      if (signingKey) {
        const encEnv = await e2ee.encryptEvent(r.room, { message: text, ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
        env = await api().postEnvelope(r.ws, r.room, await signEnvelope(encEnv, signingKey));
      } else {
        env = await e2ee.post(r.room, text, { ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
      }
      void onLive(roomKey(r.ws, r.room), env);
      return true;
    } catch (e) {
      if (isNetworkError(e, online.value)) return queueOffline();
      // Encryption was turned off while this room was open: nothing was sent; show the notice first.
      if (/isn't end-to-end encrypted/.test(e instanceof Error ? e.message : "")) {
        await settingsChanged(r.ws, r.room);
        say("End-to-end encryption was turned off here while you had it open. Nothing was sent: read the notice before you send it in the clear.", true);
        return false;
      }
      fail(e); return false;
    }
  }
  // The relay enforces policy; this only explains it before a round trip.
  const blocked = broadMentions(text).map((id) => mechanism(id)).find((m) => m && !m.applies);
  if (blocked) { say(blocked.reason ?? `${blocked.title} is off here`, true); return false; }
  try {
    const env = signingKey
      ? await api().postEnvelope(r.ws, r.room, await buildSignedChatEnvelope({ ws: r.ws, room: r.room, text, device: signingKey, ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) }))
      : await api().post(r.ws, r.room, text, { ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
    // The live stream brings it too; show it now in case the stream is reconnecting.
    void onLive(roomKey(r.ws, r.room), env);
    return true;
  } catch (e) {
    if (isNetworkError(e, online.value)) return queueOffline();
    // Encryption was turned on while this room was open: nothing was sent in the clear.
    if ((e as { code?: string }).code === "encryption_required") {
      await settingsChanged(r.ws, r.room);
      say("This room is now end-to-end encrypted. Nothing was sent: send it again to send it encrypted.", true);
      return false;
    }
    fail(e); return false;
  }
}

/** Replays queued offline messages in FIFO order once back online. */
export async function flushOutbox(): Promise<number> {
  if (flushingOutbox.value || !chat || !outbox.value.length || !online.value) return 0;
  flushingOutbox.value = true;
  let sent = 0;
  try {
    for (const item of [...outbox.value]) {
      if (!online.value) break;
      try {
        const files = item.attachments?.length ? item.attachments : undefined;
        const env = item.encrypted
          ? await (await e2eeFor(item.ws)).post(item.room, item.text, { ...(item.thread ? { thread: item.thread } : {}), ...(item.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) })
          : await api().post(item.ws, item.room, item.text, { ...(item.thread ? { thread: item.thread } : {}), ...(item.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
        setOutbox(removeOutboxItem(outbox.value, item.id));
        void onLive(roomKey(item.ws, item.room), env);
        sent++;
      } catch (e) {
        if (isNetworkError(e, online.value)) break;
        const msg = e instanceof Error ? e.message : String(e);
        setOutbox(outbox.value.map((x) => (x.id === item.id ? { ...x, lastError: msg } : x)));
      }
    }
    if (sent > 0) say(`Sent ${sent} queued ${sent === 1 ? "message" : "messages"}`);
  } finally {
    flushingOutbox.value = false;
  }
  return sent;
}

let ephemeralSeq = 0;
export function addEphemeral(e: Omit<Ephemeral, "time" | "key"> & { key?: string }) {
  const key = e.key ?? `local:${++ephemeralSeq}`;
  // One handler answer can arrive twice: in the run's result and through the inbox.
  if (ephemerals.value.some((x) => x.key === key || (e.command && x.command === e.command && x.text === e.text))) return;
  ephemerals.value = [...ephemerals.value.slice(-19), { ...e, key, time: Math.floor(Date.now() / 1000) }];
}
export function dismissEphemeral(key: string) {
  ephemerals.value = ephemerals.value.filter((e) => e.key !== key);
}

/** Runs a slash command in the open room (or thread). Returns false if the relay refused it. */
async function runCommand(line: string, threadId?: string): Promise<boolean> {
  const r = room.value;
  if (!r) return false;
  const where = { ws: r.ws, room: roomName(r.room), ...(threadId ? { thread: threadId } : {}) };
  let res: ChatCommandResult;
  try {
    res = await api().run(r.ws, r.room, line, threadId ? { thread: threadId } : {});
  } catch (e) {
    addEphemeral({ ...where, title: line.split(/\s/)[0]!, text: e instanceof Error ? e.message : String(e), contentType: "text/plain", error: true });
    return true; // the line is spent: its error shows under it
  }
  const title = `/${res.command}`;
  if (res.ephemeral) addEphemeral({ ...where, title, text: res.ephemeral });
  if (res.response && res.response.visibility === "ephemeral") addEphemeral({ ...where, title, text: res.response.message, contentType: res.response.content_type, command: res.id });
  if (res.error) addEphemeral({ ...where, title, text: res.error, contentType: "text/plain", error: true });
  if (res.message && (res.message as Envelope).chat) void onLive(roomKey(r.ws, r.room), res.message as Envelope);
  if (["topic", "describe", "join", "leave", "invite", "kick"].includes(res.command)) void refreshWorkspace();
  if (res.command === "dm" && res.dm) { void refreshWorkspace(); const id = res.dm.id; if (id) navigate({ view: "room", ws: r.ws, room: { dm: id } }); }
  if (res.command === "remind") void loadReminders();
  return true;
}

export async function edit(id: string, text: string): Promise<boolean> {
  const r = room.value;
  if (!r) return false;
  try {
    if (isEncrypted(r.room)) await (await e2eeFor(r.ws)).edit(r.room, id, text);
    else await api().edit(r.ws, r.room, id, text);
    await refreshMessage(id);
    return true;
  } catch (e) { fail(e); return false; }
}

export async function remove(id: string) {
  const r = room.value;
  if (!r) return;
  try { await api().delete(r.ws, r.room, id); await refreshMessage(id); } catch (e) { fail(e); }
}

export async function toggleReaction(m: ChatMessage, emoji: string) {
  const r = room.value, mine = me.value;
  if (!r || !mine) return;
  const reacted = m.reactions.some((x) => x.emoji === emoji && x.accounts.includes(mine.id));
  try {
    if (reacted) await api().unreact(r.ws, r.room, m.id, emoji);
    else await api().react(r.ws, r.room, m.id, emoji);
    await refreshMessage(m.id);
  } catch (e) { fail(e); }
}

export async function togglePin(m: ChatMessage) {
  const r = room.value;
  if (!r) return;
  try {
    if (m.pinned_at) await api().unpin(r.ws, r.room, m.id);
    else await api().pin(r.ws, r.room, m.id);
    await refreshMessage(m.id);
  } catch (e) { fail(e); }
}

/** The path of a message's permalink (a reply links into its root's thread). */
export function messagePath(m: ChatMessage): string {
  const r = room.value;
  if (!r) return currentPath();
  const target: Route = m.thread && !m.broadcast
    ? { view: "room", ws: r.ws, room: r.room, id: m.thread, reply: m.id }
    : { view: "room", ws: r.ws, room: r.room, id: m.id };
  return routePath(target);
}

export async function copyLink(m: ChatMessage) {
  const link = linkTo(messagePath(m));
  try {
    await navigator.clipboard.writeText(link);
    say("Link copied");
  } catch {
    say(link);
  }
}
