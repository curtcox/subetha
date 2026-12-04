// SubEtha Chat with the TypeScript SDK: make your handle a workspace, open a channel, post,
// reply in a thread, react, and read the history back.
import { SubEtha } from "@subetha/sdk";
import { ChatClient } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  // #region snippet
  const chat = new ChatClient(new SubEtha({ baseUrl, token, fetch }));
  await chat.createWorkspace({ name: "Acme" });              // @acme, with #general
  await chat.createChannel(me, { name: "deploys", description: "Release notes" });

  const room = { channel: "deploys" };
  const root = await chat.post(me, room, "Deploying **v2.4** to production :rocket:");
  await chat.reply(me, room, root.id!, "Smoke tests green");
  await chat.react(me, room, root.id!, ":tada:");

  const { messages } = await chat.history(me, room);
  for (const m of messages) console.log(`@${m.from?.handle}: ${m.message} (${m.reply_count} replies)`);
  const thread = await chat.history(me, room, { thread: root.id });
  // #endregion snippet
  return { root, messages, thread: thread.messages };
}
