// Helpers for virtualized message lists, the "new messages" divider, and jump-to-date (^chat-app-list).
import type { ChatMessage } from "@subetha/sdk/chat";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface VirtualWindow {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
}

/**
 * Computes the visible slice `[start, end)` plus top/bottom spacer heights for a variable-height
 * message list. Below `threshold` items, renders everything so small rooms incur zero virtualization overhead.
 */
export function computeVirtualWindow(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  heights: ReadonlyMap<number, number>,
  opts: { defaultHeight?: number; overscan?: number; threshold?: number; pinIndex?: number } = {},
): VirtualWindow {
  const threshold = opts.threshold ?? 80;
  if (total <= threshold || viewportHeight <= 0) {
    return { start: 0, end: total, topPad: 0, bottomPad: 0 };
  }
  const def = opts.defaultHeight ?? 64;
  const overscan = opts.overscan ?? 10;
  const rowH = (i: number) => heights.get(i) ?? def;

  let y = 0;
  let start = 0;
  while (start < total && y + rowH(start) < scrollTop) {
    y += rowH(start);
    start++;
  }
  let end = start;
  const limit = scrollTop + viewportHeight;
  while (end < total && y < limit) {
    y += rowH(end);
    end++;
  }

  start = Math.max(0, start - overscan);
  end = Math.min(total, end + overscan);

  if (opts.pinIndex !== undefined && opts.pinIndex >= 0 && opts.pinIndex < total) {
    if (opts.pinIndex < start) start = opts.pinIndex;
    if (opts.pinIndex >= end) end = opts.pinIndex + 1;
  }

  let topPad = 0;
  for (let i = 0; i < start; i++) topPad += rowH(i);
  let bottomPad = 0;
  for (let i = end; i < total; i++) bottomPad += rowH(i);
  return { start, end, topPad, bottomPad };
}

/**
 * Index of the first message newer than `lastReadId`, for placing the "New messages" divider.
 * Returns -1 when there are no unread messages or when `lastReadId` is unset.
 */
export function findNewMessagesIndex(messages: readonly ChatMessage[], lastReadId: string | null): number {
  if (!lastReadId || !messages.length) return -1;
  const idx = messages.findIndex((m) => m.id > lastReadId);
  return idx;
}

/** Parses `YYYY-MM-DD` as local midnight in milliseconds, or null if invalid. */
export function parseLocalDateMs(dateStr: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  const dt = new Date(y, mo, d, 0, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null;
  return dt.getTime();
}

/** Minimum ULID with the given timestamp (ms), for `history({ after })` date jumps. */
export function ulidFloorForTime(ms: number): string {
  let t = Math.max(0, Math.floor(ms));
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[t % 32] + head;
    t = Math.floor(t / 32);
  }
  return head + "0000000000000000";
}

/** Minimum ULID for a `YYYY-MM-DD` local date, or null if invalid. */
export function ulidFloorForDate(dateStr: string): string | null {
  const ms = parseLocalDateMs(dateStr);
  return ms === null ? null : ulidFloorForTime(ms);
}

/** First message at or after local midnight of `dateStr`, or null if none. */
export function firstMessageOnOrAfter(messages: readonly ChatMessage[], dateStr: string): ChatMessage | null {
  const ms = parseLocalDateMs(dateStr);
  if (ms === null) return null;
  const targetSec = Math.floor(ms / 1000);
  return messages.find((m) => m.time >= targetSec) ?? null;
}
