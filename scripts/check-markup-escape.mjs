// Text placed in HTML is escaped by escapeHtml in sdk/js/src/chat/html.ts, and XML by escapeXml in
// workers/api/src/markup.ts, which builds on it (^markup-escape-once). Reject entity replacements
// written anywhere else in a TypeScript src/ tree.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const allowed = new Map([
  ["sdk/js/src/chat/html.ts", "the escaper"],
  ["sdk/js/src/chat/slack.ts", "decodes the entities Slack sends"],
]);
const entity = /&(?:lt|gt|apos|#39|#60|#62);|&#\$\{/;
const errors = [];

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.ts", "*.tsx"], { encoding: "utf8" })
  .split("\n")
  .filter((path) => /(^|\/)src\//.test(path) && !/(^|\/)(vendor|node_modules|generated)\//.test(path) && !path.endsWith(".d.ts"));

for (const path of files) {
  if (allowed.has(path)) continue;
  let text;
  try { text = readFileSync(path, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    if (entity.test(line)) errors.push(`${path}:${i + 1}: escape with escapeHtml from @subetha/sdk/chat (or escapeXml in workers/api/src/markup.ts)`);
  });
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
