// Emoji for the chat app: the SDK's system set (Emojibase shortcodes), Fitzpatrick skin tones,
// optional image emoji rendering (Twemoji SVG with graceful native fallback), and the workspace's
// custom emoji. Renderers resolve `:name:` to a custom emoji first, then a system one
// (spec/chat.md §4.3); unknown shortcodes stay as written.
import { signal } from "@preact/signals";
import { emojiForShortcode, searchSystemEmoji } from "@subetha/sdk/chat";

/** A workspace's custom emoji: name → image URL. */
export type CustomEmoji = ReadonlyMap<string, string>;

/** Reactions offered on every message's toolbar, as shortcodes (`:+1:` shows as 👍). */
export const QUICK_REACTIONS = [":+1:", ":heart:", ":joy:", ":tada:", ":eyes:", ":rocket:"];

export type SkinTone = 0 | 1 | 2 | 3 | 4 | 5;
export const SKIN_TONE_MODIFIERS: Record<SkinTone, string> = {
  0: "",
  1: "\u{1F3FB}",
  2: "\u{1F3FC}",
  3: "\u{1F3FD}",
  4: "\u{1F3FE}",
  5: "\u{1F3FF}",
};
export const SKIN_TONE_LABELS: Record<SkinTone, string> = {
  0: "Default skin tone",
  1: "Light skin tone",
  2: "Medium-light skin tone",
  3: "Medium skin tone",
  4: "Medium-dark skin tone",
  5: "Dark skin tone",
};

export type EmojiStyle = "native" | "twemoji";
export const TWEMOJI_BASE = "https://cdn.jsdelivr.net/gh/jdecked/twemoji@15.1.0/assets/svg";

const TONE_KEY = "subetha.chat.skinTone";
const STYLE_KEY = "subetha.chat.emojiStyle";

function readTone(): SkinTone {
  try {
    const v = Number(localStorage.getItem(TONE_KEY));
    if (v >= 0 && v <= 5 && Number.isInteger(v)) return v as SkinTone;
  } catch { /* ignore */ }
  return 0;
}
function readStyle(): EmojiStyle {
  try { return localStorage.getItem(STYLE_KEY) === "twemoji" ? "twemoji" : "native"; } catch { return "native"; }
}

export const skinTone = signal<SkinTone>(readTone());
export const emojiStyle = signal<EmojiStyle>(readStyle());

export function setSkinTone(tone: SkinTone): void {
  skinTone.value = tone;
  try { localStorage.setItem(TONE_KEY, String(tone)); } catch { /* ignore */ }
}

export function setEmojiStyle(style: EmojiStyle): void {
  emojiStyle.value = style;
  try { localStorage.setItem(STYLE_KEY, style); } catch { /* ignore */ }
}

const MODIFIER_BASE_RE = /\p{Emoji_Modifier_Base}/u;
const EXISTING_TONE_RE = /[\u{1F3FB}-\u{1F3FF}]/gu;

/** True when a Unicode emoji accepts a Fitzpatrick skin-tone modifier (UTS #51). */
export function supportsSkinTone(emoji: string): boolean {
  return MODIFIER_BASE_RE.test(emoji);
}

/** Applies a Fitzpatrick skin tone modifier to a supported emoji (no-op for unsupported emoji or tone 0). */
export function applySkinTone(emoji: string, tone: SkinTone): string {
  const clean = emoji.replace(EXISTING_TONE_RE, "");
  if (tone === 0 || !supportsSkinTone(clean)) return clean;
  const mod = SKIN_TONE_MODIFIERS[tone];
  // Insert immediately after the first Emoji_Modifier_Base, dropping an adjacent FE0F variation selector.
  return clean.replace(/(\p{Emoji_Modifier_Base})\uFE0F?/u, `$1${mod}`);
}

/** Converts a Unicode emoji into its standard Twemoji lowercase hex codepoint sequence. */
export function emojiCodepoints(emoji: string): string {
  const cps: string[] = [];
  const hasZwj = emoji.includes("\u200D");
  for (const ch of emoji) {
    const cp = ch.codePointAt(0)!;
    if (!hasZwj && cp === 0xfe0f) continue;
    cps.push(cp.toString(16));
  }
  return cps.join("-");
}

/** Image URL for a Unicode emoji in the configured image emoji set (Twemoji SVG). */
export function emojiImageUrl(emoji: string, base = TWEMOJI_BASE): string {
  return `${base.replace(/\/+$/, "")}/${emojiCodepoints(emoji)}.svg`;
}

export type EmojiView = { kind: "custom"; name: string; url: string } | { kind: "text"; text: string; name?: string };

const TONE_SUFFIX_RE = /^(.+)_tone([1-5])$/;

/** Resolves a system shortcode, optionally carrying a `_tone1`..`_tone5` Fitzpatrick suffix. */
function resolveSystemName(name: string): { emoji: string } | null {
  const direct = emojiForShortcode(name);
  if (direct) return direct;
  const m = TONE_SUFFIX_RE.exec(name);
  if (!m) return null;
  const base = emojiForShortcode(m[1]!);
  if (!base || !supportsSkinTone(base.emoji)) return null;
  return { emoji: applySkinTone(base.emoji, Number(m[2]) as SkinTone) };
}

/** What a `:shortcode:` or Unicode reaction shows as. */
export function emojiView(code: string, custom: CustomEmoji = new Map()): EmojiView {
  const m = /^:([a-z0-9_+-]{1,64}):$/.exec(code);
  if (!m) return { kind: "text", text: code };
  const name = m[1]!;
  const url = custom.get(name);
  if (url) return { kind: "custom", name, url };
  const sys = resolveSystemName(name);
  return sys ? { kind: "text", text: sys.emoji, name } : { kind: "text", text: code };
}

/** A reaction as plain text (custom emoji stay `:name:`). */
export function emojiText(code: string): string {
  const v = emojiView(code);
  return v.kind === "text" ? v.text : `:${v.name}:`;
}

/** True if `:name:` names neither a custom nor a system emoji (so the custom list may be stale). */
export function unknownShortcode(name: string, custom: CustomEmoji): boolean {
  return !custom.has(name) && !resolveSystemName(name);
}

export interface EmojiChoice { name: string; emoji?: string; url?: string }

/** Applies the chosen skin tone to an EmojiChoice (updating both display emoji and shortcode name). */
export function withSkinTone(choice: EmojiChoice, tone: SkinTone): EmojiChoice {
  if (!choice.emoji || tone === 0 || !supportsSkinTone(choice.emoji)) return choice;
  return { name: `${choice.name}_tone${tone}`, emoji: applySkinTone(choice.emoji, tone) };
}

/** Custom then system emoji matching `q`, for autocomplete and the picker's search. */
export function searchEmoji(q: string, custom: CustomEmoji = new Map(), limit = 20, tone: SkinTone = 0): EmojiChoice[] {
  const query = q.toLowerCase().replace(/^:|:$/g, "");
  const mine = [...custom].filter(([n]) => n.includes(query)).sort(([a], [b]) => Number(!a.startsWith(query)) - Number(!b.startsWith(query)) || a.localeCompare(b))
    .map(([name, url]) => ({ name, url }));
  const sys = searchSystemEmoji(query, limit).map((e) => withSkinTone({ name: e.name, emoji: e.emoji }, tone));
  return [...mine, ...sys].slice(0, limit);
}

/** The shortcode to send for a system emoji picked by its Unicode form (reactions use shortcodes). */
export function reactionCode(choice: EmojiChoice): string {
  return `:${choice.name}:`;
}
