// The system emoji set (CHAT_PLAN §3.5): Unicode emoji with Slack/GitHub/Emojibase shortcodes,
// generated from emojibase-data (MIT; see emoji-data.LICENSE) by scripts/emoji-data.mjs.
// Renderers resolve `:name:` to a workspace's custom emoji first, then this set
// (spec/chat.md §4.3).
import data from "./emoji-data.json" with { type: "json" };

export const EMOJI_GROUPS = data.groups as readonly string[];
export type EmojiGroup = string;

export interface SystemEmoji {
  /** The emoji itself (Unicode). */
  emoji: string;
  /** Primary shortcode (no colons). */
  name: string;
  /** Every shortcode, primary first. */
  names: string[];
  group: EmojiGroup;
  /** Search keywords. */
  tags: string[];
}

let list: SystemEmoji[] | null = null;
let byName: Map<string, SystemEmoji> | null = null;

/** The whole set, in Unicode order. */
export function systemEmoji(): SystemEmoji[] {
  if (!list) {
    list = (data.emoji as [string, number, string[], string[]][]).map(([emoji, g, names, tags]) => ({ emoji, name: names[0]!, names, group: EMOJI_GROUPS[g]!, tags }));
    byName = new Map();
    for (const e of list) for (const n of e.names) byName.set(n, e);
  }
  return list;
}

/** The system emoji for a shortcode (with or without colons), or undefined. */
export function emojiForShortcode(name: string): SystemEmoji | undefined {
  systemEmoji();
  return byName!.get(name.replace(/^:|:$/g, ""));
}

/** True if the shortcode is a system emoji's; custom emoji can't use these names. */
export function isSystemShortcode(name: string): boolean {
  return emojiForShortcode(name) !== undefined;
}

/** A custom emoji name: a shortcode (`[a-z0-9_+-]{1,64}`, not all digits) that isn't a system one. */
export const CUSTOM_EMOJI_RE = /^(?!\d+$)[a-z0-9_+-]{1,64}$/;

/**
 * Emoji matching a query: shortcodes starting with it first, then shortcodes and keywords
 * containing it. An empty query returns the first `limit` emoji.
 */
export function searchSystemEmoji(query: string, limit = 50): SystemEmoji[] {
  const q = query.toLowerCase().replace(/^:|:$/g, "").trim();
  const all = systemEmoji();
  if (!q) return all.slice(0, limit);
  const starts: SystemEmoji[] = [], contains: SystemEmoji[] = [];
  for (const e of all) {
    if (e.names.some((n) => n.startsWith(q))) starts.push(e);
    else if (e.names.some((n) => n.includes(q)) || e.tags.some((t) => t.startsWith(q))) contains.push(e);
    if (starts.length >= limit) break;
  }
  return [...starts, ...contains].slice(0, limit);
}
