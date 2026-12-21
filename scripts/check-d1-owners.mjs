import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const root = "workers/api/src";
const owners = { accounts: "accounts.ts", dba_links: "dba-links.ts", devices: "device-queries.ts", endpoints: "endpoint-queries.ts", subscriptions: "endpoint-queries.ts", tokens: "token-queries.ts", topics: "topic-queries.ts", topic_transforms: "transform-queries.ts", files: "file-queries.ts", chat_members: "chat-member-queries.ts" };
const queryTables = new RegExp(`\\b(?:FROM|JOIN|UPDATE(?:\\s+OR\\s+\\w+)?|INTO)\\s+(?:main\\.)?["\`\\[]?(${Object.keys(owners).join("|")})\\b`, "gi");
const errors = [];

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
      // A join touching both tables belongs with either table owner so it can stay atomic.
      if (tables.size && ![...tables].some((table) => path === owners[table])) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const modules = [...tables].map((table) => owners[table]).join(" or ");
        errors.push(`${file}:${line}: move the query to ${modules}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
