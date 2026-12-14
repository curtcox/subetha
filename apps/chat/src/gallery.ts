// Channel bookmarks & files gallery helpers (^chat-app-bookmarks-files).
import type { ChatMessage } from "@subetha/sdk/chat";
import { kindOf, type PreparedAttachment } from "./media.ts";
import { authorName } from "./messages.ts";

export type FileFilter = "all" | "image" | "video" | "audio" | "file";

export interface RoomFileEntry {
  key: string;
  messageId: string;
  time: number;
  author: string;
  kind: "image" | "video" | "audio" | "file";
  attachment: PreparedAttachment;
}

/** Collects every non-deleted message's attachments in newest-first order. */
export function collectRoomFiles(messages: readonly ChatMessage[]): RoomFileEntry[] {
  const out: RoomFileEntry[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.deleted_at || !Array.isArray(m.attachments) || !m.attachments.length) continue;
    const author = authorName(m);
    for (let j = 0; j < m.attachments.length; j++) {
      const att = m.attachments[j]! as PreparedAttachment;
      const type = att.enc?.type ?? att.type;
      out.push({
        key: `${m.id}:${j}`,
        messageId: m.id,
        time: m.time,
        author,
        kind: kindOf(type),
        attachment: att,
      });
    }
  }
  return out;
}

export function filterRoomFiles(entries: readonly RoomFileEntry[], filter: FileFilter): RoomFileEntry[] {
  return filter === "all" ? [...entries] : entries.filter((e) => e.kind === filter);
}

/** Validates that a bookmark URL is `https:`, `http:`, or an internal `/chat/` path. */
export function safeBookmarkUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s || s.length > 2048) return null;
  if (s.startsWith("/chat/")) return s;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}
