// Deleting a topic and everything attached to it: for its owner (DELETE /v1/topics/…), and when a
// global name changes hands (names.ts), so a buyer never gets the seller's messages or devices.
import { deleteTopicAttachments } from "./attachments.ts";
import { syncTopicSubscriptions } from "./control.ts";
import { topicStub } from "./durable/topic.ts";
import { dropTransform } from "./transforms.ts";
import type { Env } from "./types.ts";

export async function deleteTopic(env: Env, owner: string, name: string, wait: (w: Promise<unknown>) => void = () => {}): Promise<void> {
  await dropTransform(env, name, wait);
  await topicStub(env, name).destroy();
  await deleteTopicAttachments(env, name);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM subscriptions WHERE topic = ?").bind(name),
    env.DB.prepare("DELETE FROM slack_bindings WHERE topic = ? AND account_id = ?").bind(name, owner),
    env.DB.prepare("DELETE FROM topic_keys WHERE topic = ?").bind(name),
    env.DB.prepare("DELETE FROM topics WHERE name = ? AND owner_account_id = ?").bind(name, owner),
  ]);
  // Forwards into the deleted topic (topic endpoints, ROUTING_PLAN.md §4) are paused, not deleted.
  const forwards = await env.DB.prepare(
    "SELECT DISTINCT s.topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.kind = 'topic' AND e.address = ? AND e.account_id = ? AND s.paused = 0",
  ).bind(name, owner).all<{ topic: string }>();
  if (!forwards.results.length) return;
  await env.DB.prepare("UPDATE subscriptions SET paused = 1 WHERE paused = 0 AND endpoint_id IN (SELECT id FROM endpoints WHERE kind = 'topic' AND address = ? AND account_id = ?)").bind(name, owner).run();
  for (const f of forwards.results) await syncTopicSubscriptions(env, f.topic);
}
