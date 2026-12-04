// The chat scale and load tests (test-scale/, CHAT_PLAN.md Phases 8 and 9): the main test setup with its own
// files. CHAT_SCALE_MESSAGES sets the big channel's size (default 1,000,000); CHAT_LOAD_MEMBERS,
// CHAT_LOAD_SUBSCRIBERS, CHAT_LOAD_MESSAGES and CHAT_LOAD_RATE the busy one's. Run: pnpm test:scale
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

export default defineConfig(async (env) => mergeConfig(await base(env), {
  test: { include: ["test-scale/**/*.scale.ts"], testTimeout: 3_600_000, hookTimeout: 600_000 },
}));
