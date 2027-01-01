// Tests of chat in files that are mostly about something else. `pnpm test:core` runs those files on
// a relay without chat (vitest.core.config.ts), which skips these.
import { describe, it } from "vitest";
import { topicProfiles } from "../src/profiles.ts";

export const hasChat = topicProfiles().some((p) => p.field === "chat");
export const chatIt = it.skipIf(!hasChat);
export const chatDescribe = describe.skipIf(!hasChat);
