// Deleting a topic and everything attached to it: for its owner (DELETE /v1/topics/…), and when a
// global name changes hands (names.ts), so a buyer never gets the seller's messages or devices.
import { slackQueries } from "./slack-routes.ts";
import { topicKeyQueries } from "./keys.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { topicQueries } from "./topic-queries.ts";
import { deleteTopicAttachments } from "./attachments.ts";
import { syncTopicSubscriptions } from "./endpoint-model.ts";
import { topicStub } from "./durable/topic.ts";
import { dropTransform } from "./transforms.ts";
import type { Env } from "./types.ts";

export async function deleteTopic(env: Env, owner: string, name: string, wait: (w: Promise<unknown>) => void = () => {}): Promise<void> {
  await dropTransform(env, name, wait);
  await topicStub(env, name).destroy(owner);
  await deleteTopicAttachments(env, name);
  await env.DB.batch([
    endpointQueries.deleteSubscriptionsByTopic(env.DB).bind(name),
    slackQueries.deleteBindingsForTopic(env.DB).bind(name, owner),
    topicKeyQueries.deleteForTopic(env.DB).bind(name),
    topicQueries.deleteOwned(env.DB).bind(name, owner),
  ]);
  // Forwards into the deleted topic (topic endpoints, ROUTING_PLAN.md §4) are paused, not deleted.
  const forwards = await endpointQueries.topicsForTarget(env.DB).bind(name, owner).all<{ topic: string }>();
  if (!forwards.results.length) return;
  await endpointQueries.pauseSubscriptionsForTarget(env.DB).bind(name, owner).run();
  for (const f of forwards.results) await syncTopicSubscriptions(env, f.topic);
}
