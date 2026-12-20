// Opening rooms and threads, and paging through their history.
import { type ChatMessage, type ChatRoom } from "@subetha/sdk/chat";
import { merge, upsert } from "../messages.ts";
import { firstMessageOnOrAfter, parseLocalDateMs, ulidFloorForDate } from "../list.ts";
import { roomKey } from "../route.ts";
import { loadThreadFollow, markSeen, markThreadSeen } from "./attention.ts";
import { loadBookmarks } from "./bookmarks.ts";
import { isEncrypted, keyTimer, opened, prepareKeys, roomKeyState } from "./e2ee.ts";
import { webhooks } from "./integrations.ts";
import { closeLive, goLive } from "./live.ts";
import { navigate } from "./navigation.ts";
import { loadPolicy } from "./policy.ts";
import { api, bookmarks, fail, highlight, room, roomName, roomPolicy, route, say, thread, threadFollowing, unreads, workspace } from "./state.ts";

const PAGE = 50;

export async function openRoom(ws: string, r: ChatRoom, around?: string) {
  closeLive();
  clearTimeout(keyTimer);
  roomKeyState.value = "none";
  const key = roomKey(ws, r);
  const initialUnread = unreads.value.get(roomName(r));
  const unreadMarker = initialUnread && initialUnread.unread > 0 && initialUnread.last_read ? initialUnread.last_read : null;
  room.value = { ws, room: r, messages: [], hasMore: false, hasNewer: false, unreadMarker, loading: true, live: false };
  roomPolicy.value = null; webhooks.value = null; bookmarks.value = [];
  void loadPolicy();
  if ("channel" in r) void loadBookmarks(ws, r.channel);
  const isMember = "dm" in r || !!workspace.value?.channels.find((c) => c.name === r.channel)?.member;
  if (!isMember) {
    // A public channel the viewer hasn't joined: they can read it once they join.
    room.value = { ...room.value, loading: false };
    return;
  }
  const c = api();
  let messages: ChatMessage[];
  let hasMore: boolean, hasNewer = false;
  if (around) {
    const target = await c.message(ws, r, around).catch(() => null);
    if (!target) {
      say("That message is gone (deleted or past the channel's retention).", true);
      const page = await c.history(ws, r, { limit: PAGE });
      messages = page.messages;
      hasMore = page.has_more;
    } else {
      const anchor = target.thread && !target.broadcast ? target.thread : target.id;
      const [before, after, root] = await Promise.all([
        c.history(ws, r, { before: anchor, limit: PAGE / 2 }),
        c.history(ws, r, { after: anchor, limit: PAGE }),
        anchor === target.id ? Promise.resolve(target) : c.message(ws, r, anchor),
      ]);
      messages = merge(before.messages, [root, ...after.messages]);
      if (anchor !== target.id) messages = upsert(messages, target);
      hasMore = before.has_more;
      hasNewer = after.has_more;
    }
  } else {
    const page = await c.history(ws, r, { limit: PAGE });
    messages = page.messages;
    hasMore = page.has_more;
  }
  if (isEncrypted(r)) {
    await prepareKeys(ws, r);
    messages = await opened(ws, r, messages).catch(() => messages);
  }
  if (roomKey(room.value?.ws ?? "", room.value?.room ?? r) !== key) return;
  room.value = { ...room.value!, messages, hasMore, hasNewer, loading: false };
  goLive(ws, r);
  void markSeen();
}

export async function loadOlder() {
  const r = room.value;
  if (!r || !r.hasMore || !r.messages.length) return;
  try {
    const page = await api().history(r.ws, r.room, { before: r.messages[0]!.id, limit: PAGE });
    const older = await opened(r.ws, r.room, page.messages);
    if (room.value !== r && room.value?.messages[0]?.id !== r.messages[0]?.id) return;
    room.value = { ...room.value!, messages: merge(older, room.value!.messages), hasMore: page.has_more };
  } catch (e) { fail(e); }
}

export function jumpToLatest() {
  const r = room.value;
  if (!r) return;
  navigate({ view: "room", ws: r.ws, room: r.room });
  void openRoom(r.ws, r.room);
}

/** Jumps the open room to the first message on or after a YYYY-MM-DD local date. */
export async function jumpToDate(dateStr: string): Promise<boolean> {
  const r = room.value;
  if (!r) return false;
  const targetMs = parseLocalDateMs(dateStr);
  const floor = ulidFloorForDate(dateStr);
  if (targetMs === null || !floor) { say("Enter a valid date.", true); return false; }
  const targetSec = Math.floor(targetMs / 1000);
  // If loaded history already spans this date, scroll right to it.
  if (r.messages.length && (r.messages[0]!.time <= targetSec || !r.hasMore)) {
    const found = firstMessageOnOrAfter(r.messages, dateStr);
    if (found) {
      highlight.value = found.id;
      return true;
    }
  }
  try {
    const page = await api().history(r.ws, r.room, { after: floor, limit: 1 });
    const first = page.messages[0];
    if (!first) {
      say(`No messages on or after ${dateStr}.`);
      return false;
    }
    navigate({ view: "room", ws: r.ws, room: r.room, id: first.id });
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}


export async function openThread(root: string) {
  const r = room.value;
  if (!r) return;
  if (thread.value?.root !== root) {
    thread.value = { root, messages: r.messages.filter((m) => m.id === root), loading: true };
    threadFollowing.value = null;
  }
  try {
    let messages: ChatMessage[] = [];
    let before: string | undefined;
    // Threads are short; page through them oldest-last until the root comes back.
    for (let i = 0; i < 10; i++) {
      const page = await api().history(r.ws, r.room, { thread: root, limit: 100, ...(before ? { before } : {}) });
      messages = merge(await opened(r.ws, r.room, page.messages), messages);
      if (!page.has_more || !page.messages.length) break;
      before = page.messages[0]!.id;
    }
    if (thread.value?.root === root) thread.value = { root, messages: merge(thread.value.messages, messages), loading: false };
    void loadThreadFollow(root);
    void markThreadSeen();
  } catch (e) {
    if (thread.value?.root === root) thread.value = { ...thread.value, loading: false };
    fail(e);
  }
}

/** Opens a thread pane without changing the URL (a permalink names one reply, not a pane). */
export function showThread(root: string) {
  highlight.value = null;
  void openThread(root);
}

export function closeThread() {
  const r = room.value;
  thread.value = null;
  if (r && route.value.view === "room" && route.value.reply) navigate({ view: "room", ws: r.ws, room: r.room });
}
