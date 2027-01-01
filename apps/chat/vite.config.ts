// SubEtha Chat is built in one of two ways:
//   - with no VITE_RELAY_URL, into the site's static assets, served by the relay worker at /chat/
//     (deep links fall back to /chat/index.html in workers/api/src/app.ts);
//   - with VITE_RELAY_URL=https://relay.example, into dist/, a whole site of its own that uses that
//     relay from another origin (CHAT_ORIGIN_PLAN.md). Paths are the same in both.
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { siteFiles } from "./site-files.ts";

/** The relay's origin, or "" when the relay serves the app. Anything but a bare origin is refused. */
function relayOrigin(value: string | undefined): string {
  if (!value) return "";
  const u = new URL(value);
  if (!/^https?:$/.test(u.protocol) || u.origin !== value.replace(/\/$/, "")) throw new Error(`VITE_RELAY_URL must be an origin such as https://subetha.us, not ${value}`);
  return u.origin;
}
// Vite reads VITE_ names from here, for src/relay.ts and index.html alike.
const relay = (process.env.VITE_RELAY_URL = relayOrigin(process.env.VITE_RELAY_URL));

const site = fileURLToPath(new URL("../site/public/", import.meta.url));
const dist = fileURLToPath(new URL("./dist/", import.meta.url));

/** What the relay's site has at its root and the app needs at its own: icons, the push worker, a page for any path, its headers. */
const standalone = (): Plugin => ({
  name: "subetha-chat-standalone",
  closeBundle() {
    mkdirSync(`${dist}static`, { recursive: true });
    for (const icon of ["chat-icon.svg", "chat-icon-180.png", "chat-icon-192.png", "chat-icon-512.png"]) copyFileSync(`${site}static/${icon}`, `${dist}static/${icon}`);
    copyFileSync(`${site}sw.js`, `${dist}sw.js`);
    copyFileSync(`${dist}chat/index.html`, `${dist}index.html`);
    for (const [name, text] of Object.entries(siteFiles(relay, process.env.GITHUB_SHA ?? null))) writeFileSync(dist + name, text);
  },
});

export default defineConfig({
  base: "/chat/",
  plugins: relay ? [standalone()] : [],
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  build: {
    outDir: relay ? `${dist}chat` : `${site}chat`,
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    // CodeMirror plus the system emoji set (~150 KB of JSON) make one ~560 KB chunk (~170 KB gzipped).
    chunkSizeWarningLimit: 700,
  },
  // `pnpm --filter @subetha/chat dev` proxies the API to a local relay (wrangler dev on :8787).
  server: {
    proxy: Object.fromEntries(["/v1", "/@", "/console", "/style.css"].map((p) => [p, { target: process.env.SUBETHA_URL ?? "http://localhost:8787", ws: true, changeOrigin: true }])),
  },
  test: { environment: "node" },
} as import("vite").UserConfig);
