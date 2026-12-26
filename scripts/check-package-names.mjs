// `subetha` on npm and PyPI and `subetha-core` on crates.io are other people's packages, and none of
// ours is published on those registries or pub.dev (^npx-name, ^pypi-name). A command that fetches one
// of our names there would run a stranger's code, and a link would vouch for it. Refuse both everywhere
// people copy from. Once a package is on a registry under our name, take it out of here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const flags = String.raw`(?:\s+-{1,2}[\w-]+)*\s+`;
const refused = [
  // npm: subetha, @subetha/*
  new RegExp(String.raw`\b(?:npx|bunx|(?:pnpm|yarn) dlx|npm (?:i|install|add|exec|x)|(?:pnpm|yarn|bun) add)\b${flags}(?:-p\s+)?["']?(?:subetha(?![\w/-])|@subetha\/)`),
  // PyPI: subetha, subetha-*, anywhere among the packages named. A path (sdk/python, a wheel) is fine.
  /\b(?:pip3?|pipx|uv|uvx|poetry)\b(?: pip)?(?: (?:install|add|run))?(?:\s+[^\s`&|;]+)*?\s+["']?subetha(?:[-_][a-z-]+)?(?![\w/.-])/,
  // crates.io and pub.dev
  new RegExp(String.raw`\b(?:cargo (?:add|install)|(?:dart|flutter) pub add)\b${flags}["']?subetha`),
  /\b(?:npmjs\.com\/package\/(?:subetha|@subetha)|pypi\.org\/project\/subetha|crates\.io\/crates\/subetha|pub\.dev\/packages\/subetha)/,
];
// The warnings themselves, the tasks' own notes, and what past releases said.
const allowed = /Don't run `(?:npx|pip install) subetha`/;
const skip = new Set(["TASKS.md", "TASKS-done.md", "scripts/check-package-names.mjs"]);

const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard",
  ...["md", "sh", "mjs", "js", "ts", "html", "txt", "yml", "yaml", "json", "py", "toml", "rs", "dart", "swift", "kt"].map((ext) => `*.${ext}`)], { encoding: "utf8" })
  .split("\n")
  .filter((path) => path && !skip.has(path) && !/(^|\/)(vendor|node_modules|docs-index)\//.test(path));
/** @type {string[]} */
const errors = [];
for (const path of files) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    if (!allowed.test(line) && refused.some((r) => r.test(line))) errors.push(`${path}:${i + 1}: this names a registry package that isn't ours; point to docs/sdks.md`);
  });
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
