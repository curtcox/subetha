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

const ROOTS = [
  "workers/api/src",
  "workers/chat-bridge/src",
  "sdk/js/src",
  "sdk/react-native/src",
  "apps/chat/src",
  "apps/site/src",
  "apps/site/public/console",
  "pricing/src",
  "editors/chat-lsp/src",
  "editors/vscode/src",
  "gateways/apns-relay/src",
];

const result = spawnSync("jscpd", [
  ...ROOTS, "--format", "typescript,tsx,javascript", "--ignore", "**/vendor/**,**/generated/**,**/*.d.ts",
  "--min-tokens", "80", "--min-lines", "12", "--fail-on-empty", "--baseline", baseline,
  "--fail-on-new-clones", "--new-only",
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
