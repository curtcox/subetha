// Bundles the server (with @subetha/sdk and vscode-languageserver) into one file for the bin and
// the VS Code extension.
import { build } from "esbuild";

await build({ entryPoints: ["src/main.ts"], outfile: "dist/server.cjs", bundle: true, platform: "node", format: "cjs", target: "node20", legalComments: "none" });
console.log("built dist/server.cjs");
