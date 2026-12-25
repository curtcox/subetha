import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values: { base } } = parseArgs({ options: { base: { type: "string" } } });
const baseline = "scripts/source-clones.json";
if (base) {
  const commit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], { encoding: "utf8" }).trim();
  const previous = JSON.parse(execFileSync("git", ["show", `${commit}:${baseline}`], { encoding: "utf8" }));
  const current = JSON.parse(readFileSync(baseline, "utf8"));
  const raised = Object.entries(current.fingerprints).filter(([hash, count]) =>
    count > (Object.hasOwn(previous.fingerprints, hash) ? previous.fingerprints[hash] : 0));
  if (raised.length) {
    console.error(`Clone baseline gained fingerprints or occurrences: ${raised.map(([hash]) => hash).join(", ")}`);
    process.exit(1);
  }
}

// Everything in the repository but other people's code, what tools write, and (until ^clones-tests) tests
// and scripts.
const ignore = [
  "vendor", "generated", "dist", "build", "target", "ffi", "SubEthaCoreFFI", "cargokit",
  "scripts", "test", "tests", "Tests", "test-scale", "__tests__",
].map((dir) => `**/${dir}/**`).concat("**/*.d.ts", "**/frb_generated*");

const result = spawnSync("jscpd", [
  ".", "--format", "typescript,tsx,javascript,python,rust,swift,kotlin,java,dart", "--ignore", ignore.join(","),
  "--min-tokens", "80", "--min-lines", "12", "--fail-on-empty", "--baseline", baseline,
  "--fail-on-new-clones", "--new-only",
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
