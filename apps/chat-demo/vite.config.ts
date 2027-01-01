// The chat demo is a page of static files that works at any path: it builds the chat app with its
// routes after "#", for a relay that exists only inside the page.
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

process.env.VITE_RELAY_URL = "https://subetha.us";
process.env.VITE_ROUTES_IN_FRAGMENT = "1";

const icon = (): Plugin => ({
  name: "subetha-chat-demo-icon",
  closeBundle() { copyFileSync(fileURLToPath(new URL("../site/public/static/chat-icon.svg", import.meta.url)), fileURLToPath(new URL("./dist/chat-icon.svg", import.meta.url))); },
});

export default defineConfig({
  base: "./",
  plugins: [icon()],
  esbuild: { jsx: "automatic", jsxImportSource: "preact" },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", sourcemap: false, chunkSizeWarningLimit: 800 },
  test: { environment: "node" },
} as import("vite").UserConfig);
