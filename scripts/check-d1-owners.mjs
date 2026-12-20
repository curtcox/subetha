import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";

const { values: { base, "write-baseline": writeBaseline } } = parseArgs({
  options: { base: { type: "string" }, "write-baseline": { type: "boolean" } },
});
const root = "workers/api/src";
const baselinePath = "scripts/d1-query-baseline.json";
const owners = { accounts: "accounts.ts", endpoints: "endpoint-queries.ts" };
const queryTables = /\b(?:FROM|JOIN|UPDATE(?:\s+OR\s+\w+)?|INTO)\s+(?:main\.)?["`\[]?(accounts|endpoints)\b/gi;
const found = new Map();

for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
  const file = join(entry.parentPath, entry.name);
  const path = relative(root, file);
  if (path.startsWith("vendor/")) continue;
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
      const sql = node.arguments[0]?.getText(source) ?? "";
      const tables = new Set([...sql.matchAll(queryTables)].map((match) => match[1].toLowerCase()));
      for (const table of tables) {
        if (path === owners[table]) continue;
        const key = `${table}:${path}`;
        const lines = found.get(key) ?? [];
        lines.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
        found.set(key, lines);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const counts = Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)).map(([key, lines]) => [key, lines.length]));
if (writeBaseline) {
  console.log(JSON.stringify(counts, null, 2));
} else {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const commit = base && execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], { encoding: "utf8" }).trim();
  const previous = commit
    ? JSON.parse(execFileSync("git", ["show", `${commit}:${baselinePath}`], { encoding: "utf8" }))
    : baseline;
  const errors = [];
  for (const [key, lines] of found) {
    if (lines.length > (baseline[key] ?? 0)) {
      const [table, path] = key.split(":");
      errors.push(`${root}/${path}:${lines.join(",")}: move ${table} queries to ${owners[table]}`);
    }
  }
  for (const [key, count] of Object.entries(baseline)) {
    if (count > (previous[key] ?? 0)) errors.push(`${key}: D1 query baseline cannot increase`);
    if (count > (counts[key] ?? 0)) errors.push(`${key}: lower or remove this D1 query baseline entry`);
  }
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}
