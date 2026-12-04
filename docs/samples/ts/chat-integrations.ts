// SubEtha Chat integrations with the TypeScript SDK: an RSS/Atom/JSON feed of a channel, an
// incoming webhook that takes Slack's payloads unchanged, and the lookup API editors use.
import { SubEtha } from "@subetha/sdk";
import { ChatClient } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch: f }: SampleContext) {
  const fetch = f ?? globalThis.fetch; // the tests pass the relay's fetch
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const se = new SubEtha({ baseUrl, token, fetch });
  // #region snippet
  const chat = new ChatClient(se);
  await chat.createWorkspace({ name: "Acme" });

  // An incoming webhook for #general. Its URL is shown once; anything that can POST to a Slack
  // incoming webhook can POST to it.
  const hook = await chat.createWebhook(me, { direction: "incoming", channel: "general", name: "CI" });
  const res = await fetch(hook.url!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Build *passed* for <https://ci.example.com/42|build 42>" }),
  });
  const answer = await res.text(); // "ok", or Slack's error words

  // A feed of #general for a feed reader: read-only, revocable, reads as you.
  const feed = await chat.createFeed(me, { channel: "general", title: "Acme #general" });
  const rss = await (await fetch(feed.urls.rss)).text();

  // What an editor completes for "#gen" (the language server uses this).
  const completions = await chat.complete(me, "#gen");
  // #endregion snippet
  await chat.revokeFeed(me, feed.id);
  return { answer, rss, feed, completions, history: await chat.history(me, { channel: "general" }) };
}
