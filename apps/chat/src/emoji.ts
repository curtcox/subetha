// A small system emoji set for `:shortcode:` rendering, the composer's autocomplete and quick
// reactions. The full set, a picker and custom emoji come with CHAT_PLAN Phase 3.
export const EMOJI: Record<string, string> = {
  "+1": "👍", thumbsup: "👍", "-1": "👎", thumbsdown: "👎", ok_hand: "👌", clap: "👏", wave: "👋",
  pray: "🙏", muscle: "💪", raised_hands: "🙌", point_up: "☝️", eyes: "👀", brain: "🧠",
  heart: "❤️", broken_heart: "💔", sparkling_heart: "💖", fire: "🔥", star: "⭐", sparkles: "✨",
  tada: "🎉", confetti_ball: "🎊", rocket: "🚀", zap: "⚡", boom: "💥", 100: "💯",
  smile: "😄", grin: "😁", joy: "😂", rofl: "🤣", slightly_smiling_face: "🙂", wink: "😉",
  blush: "😊", heart_eyes: "😍", thinking: "🤔", thinking_face: "🤔", neutral_face: "😐",
  sweat_smile: "😅", sob: "😭", cry: "😢", scream: "😱", rage: "😡", sunglasses: "😎",
  upside_down_face: "🙃", shrug: "🤷", facepalm: "🤦", party: "🥳", partying_face: "🥳",
  white_check_mark: "✅", heavy_check_mark: "✔️", x: "❌", warning: "⚠️", question: "❓",
  exclamation: "❗", no_entry: "⛔", bulb: "💡", memo: "📝", pushpin: "📌", link: "🔗",
  lock: "🔒", key: "🔑", bell: "🔔", calendar: "📅", hourglass: "⌛", clock: "🕐",
  bug: "🐛", wrench: "🔧", hammer: "🔨", gear: "⚙️", package: "📦", chart: "📈",
  coffee: "☕", pizza: "🍕", beer: "🍺", cake: "🍰", sun: "☀️", rainbow: "🌈", earth: "🌍",
  ship: "🚢", robot: "🤖", ghost: "👻", alien: "👽", dolphin: "🐬", fish: "🐟", whale: "🐳",
  telescope: "🔭", satellite: "🛰️", speech_balloon: "💬", mega: "📣",
};

/** Reactions offered on every message's toolbar. */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "🚀"];

/** A `:shortcode:` or Unicode reaction as shown (unknown shortcodes stay as written). */
export function emojiText(reaction: string): string {
  const m = /^:([a-z0-9_+-]{1,64}):$/.exec(reaction);
  return m ? (EMOJI[m[1]!] ?? reaction) : reaction;
}

/** Shortcodes starting with (then containing) `q`, for autocomplete. */
export function searchEmoji(q: string, limit = 20): { name: string; emoji: string }[] {
  const all = Object.entries(EMOJI);
  const starts = all.filter(([n]) => n.startsWith(q));
  const contains = all.filter(([n]) => !n.startsWith(q) && n.includes(q));
  return [...starts, ...contains].slice(0, limit).map(([name, emoji]) => ({ name, emoji }));
}
