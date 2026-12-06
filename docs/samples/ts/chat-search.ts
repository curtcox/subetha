// SubEtha Chat search and export with the TypeScript SDK: search a workspace with Slack-style
// modifiers, then export a channel's whole history (archive included) a page at a time.
import { SubEtha } from "@subetha/sdk";
import { ChatClient } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const se = new SubEtha({ baseUrl, token, ...(fetch ? { fetch } : {}) });
  const chat = new ChatClient(se);
  await chat.createWorkspace({ name: "Acme" });
  await chat.post(me, { channel: "general" }, "Deploy of **v2** to staging failed, rolling back");
  // #region snippet
  // Words, "phrases", -exclusions and prefix*, with in:#channel, from:@member (or from:me),
  // mentions:@member, to:me, on:/before:/after:/during: dates, has:link, has:file, has:image and is:thread.
  let page = await chat.search(me, "deploy* in:#general from:me -prod");
  for (let i = 0; i < 20 && page.results.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 50)); // indexing follows a post within about a second
    page = await chat.search(me, "deploy* in:#general from:me -prod");
  }
  for (const r of page.results) console.log(r.channel, r.from.handle, r.snippet, r.permalink);

  // Everything #general ever said, oldest first, including messages past retention.
  const all = [];
  for await (const m of chat.exportRoom(me, { channel: "general" })) all.push(m);
  // #endregion snippet
  return { page, all };
}
