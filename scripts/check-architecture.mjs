import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { base: { type: "string" } } });
const base = values.base ?? process.env.ARCHITECTURE_BASE;
const commit = base && !/^0+$/.test(base)
  ? execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], { encoding: "utf8" }).trim()
  : undefined;

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} [baseline] the check's baseline file, compared with the base commit's when it has one
 */
function run(command, args, baseline) {
  const baseHasBaseline = commit && baseline
    && execFileSync("git", ["ls-tree", "--name-only", commit, "--", baseline], { encoding: "utf8" }).trim();
  const result = spawnSync(command, baseHasBaseline ? [...args, "--base", commit] : args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run("depcruise", ["--config", ".dependency-cruiser.cjs", "workers/api/src", "apps/site/public/console"]);
run(process.execPath, ["scripts/check-d1-owners.mjs"]);
run(process.execPath, ["scripts/check-core-boundary.mjs"], "scripts/core-boundary.json");
run(process.execPath, ["scripts/check-markup-escape.mjs"]);
run(process.execPath, ["scripts/check-package-names.mjs"]);
run(process.execPath, ["scripts/check-source-lines.mjs"], "scripts/source-line-budgets.json");
run(process.execPath, ["scripts/check-source-clones.mjs"], "scripts/source-clones.json");
run("pnpm", ["check:exports"]);
