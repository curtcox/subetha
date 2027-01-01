// src/profiles.ts of a relay without chat, for vitest.core.config.ts.
import { reportsProfile } from "../src/durable/topic/reports.ts";
import type { TopicProfile } from "../src/durable/topic/profile.ts";
import type { RelayProfile } from "../src/relay-profile.ts";

export const topicProfiles = (): readonly TopicProfile[] => [reportsProfile];
export const relayProfiles = (): readonly RelayProfile[] => [];
