// The chat scale test (test-scale/, CHAT_PLAN.md Phase 8): the main test setup with its own
// files. CHAT_SCALE_MESSAGES sets the channel's size (default 1,000,000). Run: pnpm test:scale
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

export default defineConfig(async (env) => mergeConfig(await base(env), {
  test: { include: ["test-scale/**/*.scale.ts"], testTimeout: 3_600_000, hookTimeout: 600_000 },
}));
