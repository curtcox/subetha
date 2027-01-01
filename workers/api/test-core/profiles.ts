// src/profiles.ts of a relay without chat, for vitest.core.config.ts.
import { reportsProfile } from "../src/durable/topic/reports.ts";
import type { TopicProfile } from "../src/durable/topic/profile.ts";
import type { RelayProfile } from "../src/relay-profile.ts";

export const topicProfiles = (): readonly TopicProfile[] => [reportsProfile];
/** Something to sign in to (app-sessions.ts), as a relay that runs an app has. */
const appProfile: RelayProfile = { apps: (env) => [{ id: "demo", name: "Demo", url: `${env.BASE_URL}/demo/`, scopes: ["topics", "publish", "subscribe", "notify:@*/m-*_inbox"] }] };
export const relayProfiles = (): readonly RelayProfile[] => [appProfile];
