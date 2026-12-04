// SubEtha Chat files and custom emoji with the TypeScript SDK: upload a file and post it, add a
// custom emoji, and react with it.
import { SubEtha } from "@subetha/sdk";
import { ChatClient } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

// A 1×1 PNG; in practice, read the file (fs.readFile, File.arrayBuffer, …).
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const bytes = Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0));
  // #region snippet
  const chat = new ChatClient(new SubEtha({ baseUrl, token, fetch }));
  await chat.createWorkspace({ name: "Acme" });
  const room = { channel: "general" };

  // Upload first (up to 15 MB), then post within the hour: the relay checks the file's type
  // from its bytes and binds it to the message, which it then lives and dies with.
  const chart = await chat.upload(me, { name: "chart.png", bytes });
  const post = await chat.post(me, room, "This week's numbers", { attachments: [chart] });

  // Custom emoji: PNG, GIF or WebP up to 128×128 and 256 KB, for the whole workspace.
  await chat.addEmoji(me, "shipit", bytes);
  await chat.react(me, room, post.id!, ":shipit:");
  const { emoji } = await chat.emoji(me); // [{ name: "shipit", url: "https://…/file/…/shipit.png", … }]
  // #endregion snippet
  return { post, emoji, message: await chat.message(me, room, post.id!) };
}
