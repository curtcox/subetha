import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createHash, randomBytes } from "node:crypto";

// A throwaway bridge: its seed and connect code, as `subetha chat bridge init --cloudflare` makes them.
const CONNECT_CODE = "ABCDE-FGHJK-LMNPQ-RSTUV";
const seed = randomBytes(32).toString("base64url");
const codeHash = createHash("sha256").update(CONNECT_CODE.replace(/[^A-Z0-9]/g, "")).digest("hex");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // A stand-in relay (outboundService below) that hasn't enrolled this bridge's device.
          BRIDGE_RELAY: "https://relay.test",
          BRIDGE_WORKSPACE: "curtcox",
          BRIDGE_HANDLE: "dot",
          BRIDGE_ENDPOINT: "https://dot-bridge.curt.workers.dev/mcp",
          BRIDGE_NAME: "dot-worker",
          BRIDGE_SEED: seed,
          BRIDGE_CONNECT_CODE_HASH: codeHash,
          TEST_CONNECT_CODE: CONNECT_CODE,
        },
        // Every outbound request is the bridge calling its relay: answer as a relay that doesn't know it.
        outboundService: (req: Request) => {
          const signed = req.headers.has("signature") || req.headers.has("signature-input");
          return new Response(JSON.stringify({ error: "unauthorized", message: "device not enrolled", signed }), { status: 401, headers: { "content-type": "application/json" } });
        },
      },
    }),
  ],
});
