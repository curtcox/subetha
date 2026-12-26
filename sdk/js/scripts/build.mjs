// Builds dist/ (ESM library, subpaths, .d.ts declarations, CLI) and the browser bundles served at
// immutable subetha.us/sdk/vX.Y.Z/{sdk,edge,reports}.js (with SRI in /sdk/manifest.json) plus /sdk.js & /edge.js.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildSdkManifest } from "./sri.mjs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
/** @satisfies {import("esbuild").BuildOptions} */
const common = { bundle: true, target: "es2022", legalComments: "none" };
await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/index.js", format: "esm", platform: "neutral" });
await build({ ...common, entryPoints: ["src/protocol/index.ts"], outfile: "dist/protocol.js", format: "esm", platform: "neutral" });
await build({ ...common, entryPoints: ["src/edge/index.ts"], outfile: "dist/edge-lib.js", format: "esm", platform: "neutral" });
await build({ ...common, entryPoints: ["src/chat/index.ts"], outfile: "dist/chat.js", format: "esm", platform: "neutral" });
await build({ ...common, entryPoints: ["src/chat/bridge.ts"], outfile: "dist/chat-bridge.js", format: "esm", platform: "neutral" });
await build({ ...common, entryPoints: ["src/mcp/server.ts"], outfile: "dist/mcp.js", format: "esm", platform: "neutral" });
await build({ ...common, entryPoints: ["src/edge/lan-node.ts"], outfile: "dist/edge-lan-node.js", format: "esm", platform: "node" });
await build({ ...common, entryPoints: ["src/node-cli.ts"], outfile: "dist/cli.js", format: "esm", platform: "node" });
await build({ ...common, entryPoints: ["src/web.ts"], outfile: "dist/sdk.js", format: "iife", platform: "browser", minify: true });
await build({ ...common, entryPoints: ["src/edge/browser.ts"], outfile: "dist/edge.js", format: "iife", platform: "browser", minify: true });
await build({ ...common, entryPoints: ["src/reports/index.ts"], outfile: "dist/reports.js", format: "esm", platform: "browser", minify: true });
execFileSync("pnpm", ["exec", "tsc", "--project", "tsconfig.build.json"], { stdio: "inherit" });

const sdkBytes = readFileSync("dist/sdk.js");
const edgeBytes = readFileSync("dist/edge.js");
const reportsBytes = readFileSync("dist/reports.js");
const pubDir = "../../apps/site/public";
const verDir = `${pubDir}/sdk/v${version}`;
const manifestPath = `${pubDir}/sdk/manifest.json`;
const existing = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : null;
const manifest = buildSdkManifest({ version, sdkBytes, edgeBytes, reportsBytes, existing });
const manifestJson = JSON.stringify(manifest, null, 2) + "\n";

mkdirSync(verDir, { recursive: true });
copyFileSync("dist/sdk.js", `${verDir}/sdk.js`);
copyFileSync("dist/edge.js", `${verDir}/edge.js`);
copyFileSync("dist/reports.js", `${verDir}/reports.js`);
writeFileSync(manifestPath, manifestJson);
writeFileSync("dist/sdk-manifest.json", manifestJson);
// Keep legacy unversioned paths for backward compatibility; docs and console recommend /sdk/vX.Y.Z/sdk.js with SRI.
copyFileSync("dist/sdk.js", `${pubDir}/sdk.js`);
copyFileSync("dist/edge.js", `${pubDir}/edge.js`);
// The console's own copy: it is deployed with the relay, so it needs no version.
copyFileSync("dist/reports.js", `${pubDir}/sdk/reports.js`);
console.log(`built dist/{index,protocol,edge-lib,chat,chat-bridge,mcp,reports,edge-lan-node,cli,sdk,edge}.js + dist/types/ + /sdk/v${version}/{sdk,edge,reports}.js (${manifest.versions[version]?.sdk.integrity})`);
