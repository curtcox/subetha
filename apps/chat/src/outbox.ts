// Persistent offline outbox for SubEtha Chat (^chat-app-offline-push): queues messages composed
// while offline or during transient network drops, and flushes them in FIFO order on reconnect.
import type { ChatRoom } from "@subetha/sdk/chat";
import type { PreparedAttachment } from "./media.ts";
import { sameRoom } from "./route.ts";

export interface OutboxItem {
  id: string;
  ws: string;
  room: ChatRoom;
  text: string;
  thread?: string;
  broadcast?: boolean;
  attachments?: PreparedAttachment[];
  encrypted?: boolean;
  createdAt: number;
  lastError?: string;
}

export const OUTBOX_KEY = "subetha.chat.outbox";
const MAX_OUTBOX = 100;

export function loadOutbox(storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage): OutboxItem[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OutboxItem[]) : [];
  } catch {
    return [];
  }
}

export function saveOutbox(items: OutboxItem[], storage: Pick<Storage, "setItem" | "removeItem"> | null = typeof localStorage === "undefined" ? null : localStorage): void {
  if (!storage) return;
  try {
    if (!items.length) storage.removeItem(OUTBOX_KEY);
    else storage.setItem(OUTBOX_KEY, JSON.stringify(items.slice(-MAX_OUTBOX)));
  } catch { /* private mode */ }
}

export function addOutboxItem(items: readonly OutboxItem[], item: Omit<OutboxItem, "id" | "createdAt"> & { id?: string; createdAt?: number }): OutboxItem[] {
  const entry: OutboxItem = {
    ...item,
    id: item.id ?? `out_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: item.createdAt ?? Date.now(),
  };
  return [...items, entry].slice(-MAX_OUTBOX);
}

export function removeOutboxItem(items: readonly OutboxItem[], id: string): OutboxItem[] {
  return items.filter((x) => x.id !== id);
}

export function outboxForRoom(items: readonly OutboxItem[], ws: string, room: ChatRoom, thread?: string): OutboxItem[] {
  return items.filter((x) => x.ws === ws && sameRoom(x.room, room) && (x.thread ?? null) === (thread ?? null));
}

/** True for offline or transport-level fetch failures (not 4xx/5xx API rejections). */
export function isNetworkError(err: unknown, online = typeof navigator === "undefined" ? true : navigator.onLine): boolean {
  if (!online) return true;
  if (!err || typeof err !== "object") return false;
  if ("status" in err && typeof (err as { status?: unknown }).status === "number") return false;
  if (err instanceof TypeError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /failed to fetch|networkerror|network request failed|load failed|offline/i.test(msg);
}
