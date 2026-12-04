// SubEtha Chat slash commands with the TypeScript SDK: register /deploy, run it, answer it as its
// bot, and run a built-in command. A real bot would subscribe to the command topic (or take a
// webhook or MCP call) and answer from there; docs/samples/python/deploy_bot_mqtt.py does it
// over MQTT.
import { SubEtha } from "@subetha/sdk";
import { ChatClient, commandOf } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const se = new SubEtha({ baseUrl, token, fetch });
  // #region snippet
  const chat = new ChatClient(se);
  await chat.createWorkspace({ name: "Acme" });
  // Registered commands are off until the workspace turns them on (every member must accept).
  await chat.setPolicy(me, { user_commands: "allow" });

  // /deploy <staging|prod> [force], answered by a bot member (here, you).
  const cmd = await chat.setCommand(me, "deploy", {
    description: "Deploy the app",
    args: { type: "object", properties: { env: { type: "string", enum: ["staging", "prod"] }, force: { type: "boolean" } }, required: ["env"] },
    handler: { type: "topic" },
    bot: me,
  });

  // Someone runs it in #general: the relay publishes the invocation on the command topic.
  const ran = await chat.run(me, { channel: "general" }, "/deploy prod force=yes");
  const [event] = await se.poll(cmd.topic, { since: "all" });
  const invocation = commandOf(event!); // { command, text, args: { env: "prod", force: true }, user, … }

  // The bot answers in the channel (or, by default, only to whoever ran it).
  await chat.respond(me, "deploy", ran.id!, `Deploying **${invocation!.args.env}** :rocket:`, { visibility: "in_channel" });

  // Built-in commands run in the relay and answer only you.
  const reminded = await chat.run(me, { channel: "general" }, "/remind in 20m check the deploy");
  // #endregion snippet
  return { cmd, ran, invocation, reminded, history: await chat.history(me, { channel: "general" }) };
}
