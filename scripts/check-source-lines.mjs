// Check current source sizes. In CI, --base REV also prevents changes that raise an existing cap.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const baselinePath = "scripts/source-line-budgets.json";
const defaultLimit = 600;
/** @param {string[]} args */
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const { values: { base } } = parseArgs({ options: { base: { type: "string" } } });
const root = git("rev-parse", "--show-toplevel").trim();

/** @param {string} text @returns {Map<string, number>} */
const readBaseline = (text) => new Map(Object.entries(JSON.parse(text)));
const caps = readBaseline(readFileSync(resolve(root, baselinePath), "utf8"));
const baseCommit = base && git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim();
const priorCaps = baseCommit ? readBaseline(git("-C", root, "show", `${baseCommit}:${baselinePath}`)) : caps;
/** @param {string} path */
const isSource = (path) => (/(?:^|\/)(?:src|scripts)\//.test(path) || path.startsWith("apps/site/public/"))
  && /\.(?:[cm]?[jt]sx?|sh|rs|py|swift|kt|java|go)$/.test(path)
  && !path.endsWith(".d.ts")
  && !path.endsWith("/frb_generated.rs")
  && !path.startsWith("sdk/kotlin/subetha-core/src/main/kotlin/us/subetha/core/ffi/")
  && !/\/(?:vendor|generated|__tests__)\//.test(path);

const files = new Set(git("-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(isSource));
const errors = [];
for (const path of files) {
  const absolute = resolve(root, path);
  if (!existsSync(absolute)) continue;
  const source = readFileSync(absolute, "utf8");
  const lines = source ? source.replace(/\n$/, "").split("\n").length : 0;
  const cap = caps.get(path) ?? defaultLimit;
  if (lines > cap) errors.push(`${path}: ${lines} lines exceeds its ${cap}-line cap`);
  if (caps.has(path) && lines < cap) errors.push(`${path}: lower the cap to ${lines} lines or remove it at ${defaultLimit} or fewer`);
  if (lines <= defaultLimit) files.delete(path);
}
for (const [path, cap] of caps) {
  if (!files.has(path) || !existsSync(resolve(root, path))) errors.push(`${path}: remove its unused source line cap`);
  if (!Number.isInteger(cap) || cap <= defaultLimit) errors.push(`${path}: cap must be an integer above ${defaultLimit}`);
  const prior = priorCaps.get(path) ?? defaultLimit;
  if (cap > prior) errors.push(`${path}: cannot raise its source line cap from ${prior} to ${cap}`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
