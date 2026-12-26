// Writes spec/tools.json, subetha's MCP tool catalog (devicebasedauth.org STATUS B17 VX8), from
// workers/api/src/mcp-tools.ts. workers/api/test/mcp-catalog.test.ts fails on drift.
// The Worker's source is bundled first, as wrangler does: it imports JSON without import attributes
// and Workers built-ins, neither of which Node can load itself.
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../workers/api/src/mcp-tools.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", logLevel: "error",
  plugins: [{
    // Only the catalog is read, so the runtime's classes are never used beyond being extended.
    name: "workers-builtins",
    setup(b) {
      b.onResolve({ filter: /^cloudflare:/ }, (a) => ({ path: a.path, namespace: "workers" }));
      b.onLoad({ filter: /.*/, namespace: "workers" }, () => ({ contents: "export class DurableObject {}; export class WorkerEntrypoint {}; export class RpcTarget {}; export const env = {};" }));
    },
  }],
});
const { toolCatalog } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0]?.contents ?? []).toString("base64")}`);
await writeFile(new URL("../spec/tools.json", import.meta.url), JSON.stringify(toolCatalog(), null, 2) + "\n");
console.log("wrote spec/tools.json");
