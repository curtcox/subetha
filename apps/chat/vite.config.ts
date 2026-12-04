// SubEtha Chat builds into the site's static assets, served by the relay worker at /chat/
// (deep links fall back to /chat/index.html in workers/api/src/app.ts).
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/chat/",
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  build: {
    outDir: fileURLToPath(new URL("../site/public/chat", import.meta.url)),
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
