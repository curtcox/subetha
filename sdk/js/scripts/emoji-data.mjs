// Generates src/chat/emoji-data.json, the system emoji set for SubEtha Chat (CHAT_PLAN §3.5),
// from emojibase-data (MIT, © Miles Johnson). Run after bumping the emojibase-data version:
//   node scripts/emoji-data.mjs
// Shortcodes are Slack's (iamcal) first, then GitHub's and Emojibase's, limited to names the
// SubEtha Markdown `:name:` syntax accepts (spec/chat.md §4.2). Skin-tone variants and the
// "component" group (tones, hair) are left out.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** @typedef {{ hexcode: string, unicode: string, order?: number, group?: number, tags?: string[] }} CompactEmoji */

/** JSON from emojibase-data, whose files declare no types. @type {(path: string) => any} */
const require = createRequire(import.meta.url);
const pkg = require("emojibase-data/package.json");
/** @type {CompactEmoji[]} */
const compact = require("emojibase-data/en/compact.json");
/** @type {{ hexcode: string, type: number }[]} */
const data = require("emojibase-data/en/data.json");
const presentation = new Map(data.map((e) => [e.hexcode, e.type]));
/** @type {{ groups: Record<string, string> }} */
const groupsMeta = require("emojibase-data/meta/groups.json");
/** Each set: hexcode to its shortcode or shortcodes. @type {Record<string, string | string[] | undefined>[]} */
const sets = ["iamcal", "github", "emojibase"].map((s) => require(`emojibase-data/en/shortcodes/${s}.json`));

const NAME = /^[a-z0-9_+-]{1,64}$/;
/** @param {string} n */
const valid = (n) => NAME.test(n) && !/^\d+$/.test(n);
// Emojibase writes every emoji with U+FE0F; Unicode's fully-qualified form drops it for emoji
// that already default to emoji presentation (👍 is U+1F44D alone), so the text matches what
// people type and paste.
/** @param {CompactEmoji} e */
const qualified = (e) => (presentation.get(e.hexcode) === 1 && !e.hexcode.includes("FE0F") && e.unicode.endsWith("\uFE0F") ? e.unicode.slice(0, -1) : e.unicode);
/** @param {string | string[] | undefined} v */
const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** @type {[number, string][]} */
const groupNames = Object.entries(groupsMeta.groups).filter(([, n]) => n !== "component").map(([i, n]) => [Number(i), n]);
const groupIndex = new Map(groupNames.map(([i], k) => [i, k]));

const taken = new Set();
const out = [];
for (const e of [...compact].sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9))) {
  if (e.group === undefined || !groupIndex.has(e.group)) continue;
  /** @type {string[]} */
  const names = [];
  for (const s of sets) for (const n of list(s[e.hexcode])) if (valid(n) && !taken.has(n) && !names.includes(n)) names.push(n);
  if (!names.length) continue;
  for (const n of names) taken.add(n);
  const tags = (e.tags ?? []).filter((t) => !names.includes(t)).slice(0, 6);
  out.push([qualified(e), groupIndex.get(e.group), names, tags]);
}

const set = {
  source: `emojibase-data ${pkg.version} (MIT, Miles Johnson); shortcodes from iamcal, GitHub and Emojibase`,
  groups: groupNames.map(([, n]) => n),
};
const file = fileURLToPath(new URL("../src/chat/emoji-data.json", import.meta.url));
// One emoji per line keeps diffs readable.
writeFileSync(file, `{"source":${JSON.stringify(set.source)},\n"groups":${JSON.stringify(set.groups)},\n"emoji":[\n${out.map((x) => JSON.stringify(x)).join(",\n")}\n]}\n`);
console.log(`${out.length} emoji, ${taken.size} shortcodes → ${file}`);
