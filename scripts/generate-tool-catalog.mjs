// Writes spec/tools.json, subetha's MCP tool catalog (devicebasedauth.org STATUS B17 VX8), from
// workers/api/src/mcp.ts. Node 22.18+ (TypeScript type stripping). workers/api/test/mcp-catalog.test.ts
// fails on drift.
import { writeFile } from "node:fs/promises";
const { toolCatalog } = await import("../workers/api/src/mcp.ts");
await writeFile(new URL("../spec/tools.json", import.meta.url), JSON.stringify(toolCatalog(), null, 2) + "\n");
console.log("wrote spec/tools.json");
