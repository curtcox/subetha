// Generates src/chat/emoji-data.json, the system emoji set for SubEtha Chat (CHAT_PLAN §3.5),
// from emojibase-data (MIT, © Miles Johnson). Run after bumping the emojibase-data version:
//   node scripts/emoji-data.mjs
// Shortcodes are Slack's (iamcal) first, then GitHub's and Emojibase's, limited to names the
// SubEtha Markdown `:name:` syntax accepts (spec/chat.md §4.2). Skin-tone variants and the
// "component" group (tones, hair) are left out.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pkg = require("emojibase-data/package.json");
const compact = require("emojibase-data/en/compact.json");
const presentation = new Map(require("emojibase-data/en/data.json").map((e) => [e.hexcode, e.type]));
const groupsMeta = require("emojibase-data/meta/groups.json");
const sets = ["iamcal", "github", "emojibase"].map((s) => require(`emojibase-data/en/shortcodes/${s}.json`));

const NAME = /^[a-z0-9_+-]{1,64}$/;
const valid = (n) => NAME.test(n) && !/^\d+$/.test(n);
// Emojibase writes every emoji with U+FE0F; Unicode's fully-qualified form drops it for emoji
// that already default to emoji presentation (👍 is U+1F44D alone), so the text matches what
// people type and paste.
const qualified = (e) => (presentation.get(e.hexcode) === 1 && !e.hexcode.includes("FE0F") && e.unicode.endsWith("\uFE0F") ? e.unicode.slice(0, -1) : e.unicode);
const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

const groupNames = Object.entries(groupsMeta.groups).filter(([, n]) => n !== "component").map(([i, n]) => [Number(i), n]);
const groupIndex = new Map(groupNames.map(([i], k) => [i, k]));

const taken = new Set();
const out = [];
for (const e of [...compact].sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9))) {
  if (e.group === undefined || !groupIndex.has(e.group)) continue;
  const names = [];
  for (const s of sets) for (const n of list(s[e.hexcode])) if (valid(n) && !taken.has(n) && !names.includes(n)) names.push(n);
  if (!names.length) continue;
  for (const n of names) taken.add(n);
  const tags = (e.tags ?? []).filter((t) => !names.includes(t)).slice(0, 6);
  out.push([qualified(e), groupIndex.get(e.group), names, tags]);
}

const data = {
  source: `emojibase-data ${pkg.version} (MIT, Miles Johnson); shortcodes from iamcal, GitHub and Emojibase`,
  groups: groupNames.map(([, n]) => n),
  emoji: out,
};
const file = fileURLToPath(new URL("../src/chat/emoji-data.json", import.meta.url));
// One emoji per line keeps diffs readable.
writeFileSync(file, `{"source":${JSON.stringify(data.source)},\n"groups":${JSON.stringify(data.groups)},\n"emoji":[\n${out.map((x) => JSON.stringify(x)).join(",\n")}\n]}\n`);
console.log(`${out.length} emoji, ${taken.size} shortcodes → ${file}`);
