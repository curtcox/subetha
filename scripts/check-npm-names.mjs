// npm's `subetha` is somebody else's package and none of ours is published there (^npx-name), so a
// command that fetches one of these names would run a stranger's code. Refuse such commands
// everywhere people copy from. Once a package is on npm under our name, take it out of here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const fetches = /\b(?:npx|bunx|(?:pnpm|yarn) dlx|npm (?:i|install|add|exec|x)|(?:pnpm|yarn|bun) add)\b(?:\s+-{1,2}[\w-]+)*\s+(?:-p\s+)?["']?(?:subetha(?![\w/-])|@subetha\/)/;
// The warnings themselves, the task's own notes, and what past releases said.
const allowed = /Don't run `npx subetha`/;
const skip = new Set(["TASKS.md", "scripts/check-npm-names.mjs"]);

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.md", "*.sh", "*.mjs", "*.js", "*.ts", "*.html", "*.txt", "*.yml", "*.yaml", "*.json"], { encoding: "utf8" })
  .split("\n")
  .filter((path) => path && !skip.has(path) && !/(^|\/)(vendor|node_modules|docs-index)\//.test(path));
const errors = [];
for (const path of files) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    if (fetches.test(line) && !allowed.test(line)) errors.push(`${path}:${i + 1}: this would fetch a package that isn't ours from npm; point to docs/sdks.md#install-the-cli`);
  });
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
