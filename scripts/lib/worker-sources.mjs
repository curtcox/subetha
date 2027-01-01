// The relay's own TypeScript sources, parsed, for the checks that read them.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { API } from "typescript/sync";

const root = "workers/api/src";

/**
 * Calls `visit` for every node of every source under workers/api/src (not vendored code or .d.ts):
 * the node, the file's path from there, and how to say where the node is.
 * @param {(node: import("typescript/ast").Node, at: { path: string; source: import("typescript/ast").SourceFile; where: () => string }) => void} visit
 */
export function visitWorkerSources(visit) {
  const api = new API();
  try {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
      const file = join(entry.parentPath, entry.name);
      const path = relative(root, file);
      if (path.startsWith("vendor/")) continue;
      const handle = api.createSourceFile(file, readFileSync(file, "utf8"));
      try {
        const source = handle.sourceFile;
        /** @param {import("typescript/ast").Node} node */
        const each = (node) => {
          visit(node, { path, source, where: () => `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}` });
          node.forEachChild(each);
        };
        each(source);
      } finally {
        handle.dispose();
      }
    }
  } finally {
    api.close();
  }
}
