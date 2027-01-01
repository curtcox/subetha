// Text placed in HTML is escaped by escapeHtml in sdk/js/src/protocol/escape.ts, and XML by escapeXml in
// workers/api/src/markup.ts, which builds on it (^markup-escape-once). Reject entity replacements
// written anywhere else in a TypeScript src/ tree. The console is plain JavaScript served as is, so
// it has its own copy, once, in apps/site/public/console/html.js.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const allowed = new Map([
  ["sdk/js/src/protocol/escape.ts", "the escaper"],
  ["sdk/js/src/chat/slack.ts", "decodes the entities Slack sends"],
  ["apps/site/public/console/html.js", "the console's escaper"],
]);
const entity = /&(?:lt|gt|apos|#39|#60|#62);|&#\$\{/;
/** @type {string[]} */
const errors = [];

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.ts", "*.tsx", "apps/site/public/console/*.js"], { encoding: "utf8" })
  .split("\n")
  .filter((path) => /(^|\/)(src|public\/console)\//.test(path) && !/(^|\/)(vendor|node_modules|generated)\//.test(path) && !path.endsWith(".d.ts"));

for (const path of files) {
  if (allowed.has(path)) continue;
  let text;
  try { text = readFileSync(path, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    if (entity.test(line)) errors.push(`${path}:${i + 1}: escape with escapeHtml from @subetha/sdk/protocol (escapeXml in workers/api/src/markup.ts for XML, esc in html.js in the console)`);
  });
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
