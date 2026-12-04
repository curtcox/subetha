// Emoji for the chat app: the SDK's system set (Emojibase shortcodes) plus the workspace's
// custom emoji. Renderers resolve `:name:` to a custom emoji first, then a system one
// (spec/chat.md §4.3); unknown shortcodes stay as written.
import { emojiForShortcode, searchSystemEmoji } from "@subetha/sdk/chat";

/** A workspace's custom emoji: name → image URL. */
export type CustomEmoji = ReadonlyMap<string, string>;

/** Reactions offered on every message's toolbar, as shortcodes (`:+1:` shows as 👍). */
export const QUICK_REACTIONS = [":+1:", ":heart:", ":joy:", ":tada:", ":eyes:", ":rocket:"];

export type EmojiView = { kind: "custom"; name: string; url: string } | { kind: "text"; text: string; name?: string };

/** What a `:shortcode:` or Unicode reaction shows as. */
export function emojiView(code: string, custom: CustomEmoji = new Map()): EmojiView {
  const m = /^:([a-z0-9_+-]{1,64}):$/.exec(code);
  if (!m) return { kind: "text", text: code };
  const name = m[1]!;
  const url = custom.get(name);
  if (url) return { kind: "custom", name, url };
  const sys = emojiForShortcode(name);
  return sys ? { kind: "text", text: sys.emoji, name } : { kind: "text", text: code };
}

/** A reaction as plain text (custom emoji stay `:name:`). */
export function emojiText(code: string): string {
  const v = emojiView(code);
  return v.kind === "text" ? v.text : `:${v.name}:`;
}

/** True if `:name:` names neither a custom nor a system emoji (so the custom list may be stale). */
export function unknownShortcode(name: string, custom: CustomEmoji): boolean {
  return !custom.has(name) && !emojiForShortcode(name);
}

export interface EmojiChoice { name: string; emoji?: string; url?: string }

/** Custom then system emoji matching `q`, for autocomplete and the picker's search. */
export function searchEmoji(q: string, custom: CustomEmoji = new Map(), limit = 20): EmojiChoice[] {
  const query = q.toLowerCase().replace(/^:|:$/g, "");
  const mine = [...custom].filter(([n]) => n.includes(query)).sort(([a], [b]) => Number(!a.startsWith(query)) - Number(!b.startsWith(query)) || a.localeCompare(b))
    .map(([name, url]) => ({ name, url }));
  const sys = searchSystemEmoji(query, limit).map((e) => ({ name: e.name, emoji: e.emoji }));
  return [...mine, ...sys].slice(0, limit);
}

/** The shortcode to send for a system emoji picked by its Unicode form (reactions use shortcodes). */
export function reactionCode(choice: EmojiChoice): string {
  return `:${choice.name}:`;
}
