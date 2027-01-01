// The relay without chat (CORE_BOUNDARY_PLAN.md §4): every test that isn't about chat, on a relay
// whose profiles don't include it. Run: pnpm test:core
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.ts";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** What a relay without chat has in place of these. */
const without = new Map([["src/profiles.ts", "test-core/profiles.ts"], ["src/durable/topic-chat/topic.ts", "test-core/topic.ts"]].map(([a, b]) => [file(a!), file(b!)]));

export default defineConfig(async (env) => mergeConfig(await base(env), {
  plugins: [{
    name: "relay-without-chat", enforce: "pre",
    async resolveId(id: string, from: string | undefined) {
      const found = await this.resolve(id, from, { skipSelf: true });
      return found ? (without.get(found.id) ?? found) : null;
    },
  }],
  test: {
    include: ["test/**/*.test.ts", "test-core/**/*.core.ts"],
    // Files that are only about chat. In the others, with-chat.ts marks what is.
    exclude: ["test/chat.test.ts", "test/chat-!(webhooks).test.ts", "test/personal-feeds.test.ts", "test/workspace-device-setup.test.ts"],
  },
}));
