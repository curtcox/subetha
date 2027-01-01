// The built-in slash commands in the demo (workers/api/src/chat/commands.ts on a real relay). Each
// is made of the relay's own requests, so it obeys the same rules as the app's buttons do.
import { CHAT_MARKDOWN, parseNaturalTimePrefix, SYSTEM_COMMANDS, type ChatCommand, type ChatCommandResult, type ChatDm, type ChatEmoji, type ChatMember, type ChatPolicy, type ChatReminder, type ChatSearchPage, type SystemCommand } from "@subetha/sdk/chat";
import { requireMechanism } from "./policy.ts";
import { bareName, isChannel, RelayError, type DemoRoom, type DemoWorkspace } from "./state.ts";

export interface CommandPlace { ws: DemoWorkspace; room: DemoRoom; thread?: string; you: ChatMember }
type Ask = <T>(method: string, path: string, body?: unknown) => Promise<T>;

const usageLine = (c: { name: string; usage: string; description: string }) => `- \`/${c.name}${c.usage ? ` ${c.usage}` : ""}\` ${c.description}`;
const escaped = (s: string) => s.replace(/[\\`*_~[\]<>|]/g, (c) => `\\${c}`);

export async function runBuiltIn(ask: Ask, { ws, room, thread, you }: CommandPlace, def: SystemCommand, text: string): Promise<ChatCommandResult> {
  const base = `/v1/chat/${ws.name}`, name = bareName(room.id), inChannel = isChannel(room);
  const here = `${base}/${inChannel ? "channels" : "dms"}/${name}`;
  if (def.where === "channel" && !inChannel) throw new RelayError("bad_request", `/${def.name} works in channels`);
  const need = () => { if (!text) throw new RelayError("bad_request", `usage: /${def.name} ${def.usage}`); return text; };
  const named = () => need().replace(/^[@#]/, "");
  const say = (ephemeral: string): ChatCommandResult => ({ command: def.name, ephemeral });
  const post = async (message: string, content_type = CHAT_MARKDOWN): Promise<ChatCommandResult> =>
    ({ command: def.name, message: await ask("POST", `${here}/messages`, { message, content_type, ...(thread ? { thread } : {}) }) });

  switch (def.name) {
    case "help": {
      const { commands } = await ask<{ commands: ChatCommand[] }>("GET", `${base}/commands${inChannel ? `?channel=${name}` : ""}`);
      return say(["**Built in**", ...SYSTEM_COMMANDS.filter((c) => c.where === "any" || inChannel).map(usageLine), "", "**This workspace**", ...commands.map(usageLine)].join("\n"));
    }
    case "me": return post(`_${escaped(need())}_`);
    case "shrug": return post(`${text ? `${text} ` : ""}¯\\_(ツ)_/¯`, "text/plain");
    case "join":
      await ask("POST", `${base}/channels/${named()}/members`, {});
      return say(`You joined #${named()}.`);
    case "leave": {
      const channel = text ? named() : name;
      await ask("DELETE", `${base}/channels/${channel}/members/${you.handle}`);
      return say(`You left #${channel}.`);
    }
    case "mute":
      await ask("PUT", `${here}/level`, { level: "mute" });
      return say("Muted: you're notified here only when someone mentions you.");
    case "follow":
      await (thread ? ask("PUT", `${here}/messages/${thread}/follow`) : ask("PUT", `${here}/level`, { level: "follow" }));
      return say(thread ? "You're following this thread." : "You're following this room again.");
    case "topic":
    case "describe": {
      await ask("PATCH", here, { [def.name === "topic" ? "topic_line" : "description"]: text });
      return say(`${def.name === "topic" ? "Topic" : "Description"} ${text ? "set" : "cleared"}.`);
    }
    case "invite":
      await ask("POST", `${here}/members`, { handle: named() });
      return say(`Added @${named()} to #${name}.`);
    case "kick":
      await ask("DELETE", `${here}/members/${named()}`);
      return say(`Removed @${named()} from #${name}.`);
    case "remind": {
      const r = parseNaturalTimePrefix(need().replace(/^me\s+/i, ""));
      if (!r) throw new RelayError("bad_request", `usage: /remind ${def.usage}`);
      const set = await ask<ChatReminder>("POST", `${base}/me/reminders`, { ...r, ...(inChannel ? { channel: name } : { dm: name }) });
      return say(`Reminder set for ${new Date(set.at * 1000).toISOString().replace(".000Z", "Z")}: ${set.text}`);
    }
    case "pin": {
      const id = text || thread;
      if (!id) throw new RelayError("bad_request", "usage: /pin <message id> (or run it in a thread to pin its first message)");
      await ask("PUT", `${here}/messages/${id}/pin`);
      return say("Pinned.");
    }
    case "dm": {
      const [, handle, message] = /^@?([a-z0-9-]+)(?:\s+([\s\S]+))?$/.exec(need()) ?? [];
      if (!handle) throw new RelayError("bad_request", `usage: /dm ${def.usage}`);
      const dm = await ask<ChatDm>("POST", `${base}/dms`, { members: [handle] });
      if (message) await ask("POST", `${base}/dms/${dm.id}/messages`, { message });
      return { command: def.name, dm };
    }
    case "policy": {
      const { mechanisms } = await ask<ChatPolicy>("GET", `${inChannel ? here : base}/policy`);
      const asks = mechanisms.filter((m) => m.effective.consent_scope), off = mechanisms.filter((m) => !m.applies && !m.effective.consent_scope);
      return say([
        `**What applies to you ${inChannel ? `in #${name}` : "here"}**`,
        ...(asks.length ? ["", "Opt-ins:", ...asks.map((m) => `- ${m.title} (\`${m.id}\`): ${m.applies ? "on for you" : m.accepted ? "accepted, waiting for everyone" : "you haven't accepted"}`)] : []),
        "", "Off:", ...off.map((m) => `- ${m.title} (\`${m.id}\`)`),
      ].join("\n"));
    }
    case "emoji": {
      const { emoji } = await ask<{ emoji: ChatEmoji[] }>("GET", `${base}/emoji`);
      return say(emoji.length ? `Custom emoji: ${emoji.map((e) => `:${e.name}:`).join(" ")}` : "This workspace has no custom emoji yet.");
    }
    case "search": {
      const { results, has_more } = await ask<ChatSearchPage>("GET", `${base}/search?limit=10&q=${encodeURIComponent(need())}`);
      if (!results.length) return say(`Nothing found for ${text}.`);
      return say([`**Search: ${escaped(text)}**`, ...results.map((r) => `- [${r.channel ? `#${r.channel}` : "a DM"}](${r.permalink}) @${r.from.handle ?? "someone"}: ${escaped(r.snippet.replace(/\s+/g, " "))}`), ...(has_more ? ["", "More in the search panel."] : [])].join("\n"));
    }
    case "ask": {
      const question = need();
      requireMechanism(ws, room, "ai_transforms", you.account);
      const words = question.replace(/[^\p{L}\p{N}\s]/gu, " ");
      const { results } = await ask<ChatSearchPage>("GET", `${base}/search?limit=3&sort=semantic&q=${encodeURIComponent(`${words} in:#${name} is:channel`)}`);
      return say(results.length
        ? ["_The demo has no model to ask, so these are the messages here that come closest:_", ...results.map((r) => `- @${r.from.handle ?? "someone"} in #${name}/${r.id}: ${escaped(r.snippet.replace(/\s+/g, " "))}`)].join("\n")
        : "_The demo has no model to ask, and nothing here comes close to that question._");
    }
  }
  throw new RelayError("not_found", `no command /${def.name}`);
}
