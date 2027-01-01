import { emojiForShortcode, systemEmoji } from "@subetha/sdk/chat";

let byEmoji: Map<string, string> | null = null;
const plain = (s: string) => s.replaceAll("\uFE0F", "");

/** One name for a reaction, so 👍 and `:+1:` count together: the shortcode the app itself sends. */
export function reactionCode(reaction: string): string {
  const named = emojiForShortcode(reaction);
  if (named) return `:${named.name}:`;
  byEmoji ??= new Map(systemEmoji().map((e) => [plain(e.emoji), `:${e.name}:`]));
  return byEmoji.get(plain(reaction)) ?? reaction;
}
