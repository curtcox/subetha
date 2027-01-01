// What the relay does beyond plain topics (CORE_BOUNDARY_PLAN.md). Each profile is the relay's own
// code, and this is the only file that names them all. A function, so that modules which import
// each other can load in any order.
import { chatRelayProfile } from "./chat/profile.ts";
import { chatProfile } from "./durable/topic-chat/profile.ts";
import { reportsProfile } from "./durable/topic/reports.ts";
import type { TopicProfile } from "./durable/topic/profile.ts";
import type { RelayProfile } from "./relay-profile.ts";

export const topicProfiles = (): readonly TopicProfile[] => [chatProfile, reportsProfile];
export const relayProfiles = (): readonly RelayProfile[] => [chatRelayProfile];
