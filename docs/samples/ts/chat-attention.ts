// SubEtha Chat attention with the TypeScript SDK: unread counts and your inbox topic, routing
// notifications to an endpoint with a delay, marking a room read, muting it, a reminder and a
// scheduled post.
import { SubEtha } from "@subetha/sdk";
import { ChatClient } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const se = new SubEtha({ baseUrl, token, fetch });
  // #region snippet
  const chat = new ChatClient(se);
  await chat.createWorkspace({ name: "Acme" });
  const room = { channel: "general" };

  // Your unread counts, and your inbox: mentions, DMs, followed threads and reminders land there.
  const { inbox, rooms } = await chat.unreads(me); // inbox = "@acme/m-acme_inbox"

  // Route the inbox like any topic: here a webhook after 5 minutes unread, for priority ≥ 4
  // (mentions, DMs, reminders). Reading the message first acknowledges it, so nothing is sent.
  const hook = await se.createEndpoint({ kind: "webhook", address: "https://example.com/chat-alerts" });
  await se.createSubscription({ topic: inbox, endpoint_id: String(hook.id), after_s: 300, min_priority: 4 });

  const post = await chat.post(me, room, "Release notes are up");
  await chat.markRead(me, room, post.id!);
  await chat.setLevel(me, room, "mute"); // notified only for @you

  // A reminder about a message in two hours, and a post that goes out tomorrow.
  const reminder = await chat.remind(me, { in_s: 7200 }, { room, message_id: post.id! });
  const later = await chat.schedule(me, room, "Standup in 10 minutes", { delay_s: 86_400 });
  // #endregion snippet
  return { inbox, rooms, reminder, later, unreads: await chat.unreads(me) };
}
