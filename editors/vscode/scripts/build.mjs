// Bundles the extension and, beside it, the language server (editors/chat-lsp).
import { build } from "esbuild";

/** @satisfies {import("esbuild").BuildOptions} */
const common = { bundle: true, platform: "node", format: "cjs", target: "node20", legalComments: "none" };
await build({ ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.cjs", external: ["vscode"] });
await build({ ...common, entryPoints: ["../chat-lsp/src/main.ts"], outfile: "dist/server.cjs" });
console.log("built dist/extension.cjs and dist/server.cjs (package with: npx @vscode/vsce package --no-dependencies)");
