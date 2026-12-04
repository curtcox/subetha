// An end-to-end encrypted SubEtha Chat channel with the TypeScript SDK: this device registers
// with the workspace, makes the room's key (sealed to every member device, never to the relay),
// posts encrypted, and reads the channel back decrypted.
import { SubEtha } from "@subetha/sdk";
import { ChatClient, ChatEncryption } from "@subetha/sdk/chat";
import { generateDeviceKey } from "@subetha/sdk/protocol";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const chat = new ChatClient(new SubEtha({ baseUrl, token, ...(fetch ? { fetch } : {}) }));
  await chat.createWorkspace({ name: "Acme" });
  // #region snippet
  // Encrypted rooms are chosen at creation (and are private). Keep the device key's seed: it's
  // what opens the room keys sealed to this device (deviceKeyFromSeed restores it).
  await chat.createChannel(me, { name: "board", encrypted: true });
  const e2ee = new ChatEncryption(chat, me, await generateDeviceKey());
  await e2ee.register("laptop");

  const room = { channel: "board" };
  await e2ee.ready(room); // opens, makes or shares the room key as needed
  await e2ee.post(room, "Q3 numbers are **in**: revenue +18%");

  // The relay holds ciphertext; members' devices decrypt.
  const { messages } = await chat.history(me, room);
  const readable = await e2ee.decrypt(room, messages);
  for (const m of readable) console.log(m.from?.handle, m.message);
  // #endregion snippet
  return { stored: messages, readable };
}
