// The workspace's own slash commands, each answered by the agent it's registered to.
import type { ChatCommandResult } from "@subetha/sdk/chat";
import { harborTide } from "./tides.ts";
import { isChannel } from "../relay/state.ts";
import type { Cast, Place } from "./cast.ts";
import type { Director } from "./scenes.ts";

export function serveCommands(cast: Cast, director: Director) {
  cast.relay.runCommand = async ({ ws, room, thread, you }, command, args): Promise<ChatCommandResult> => {
    const place: Place = { ws: ws.name, room: room.id, ...(thread ? { thread } : {}) };
    const privately = (ephemeral: string): ChatCommandResult => ({ command: command.name, ephemeral: cast.linked(ws.name, ephemeral) });
    /** Posted where the command was run, or shown to whoever ran it when the agent isn't a member there. */
    const inRoom = async (text: string, after?: [number, string][]): Promise<ChatCommandResult> => {
      const bot = command.bot!, agent = ws.members.find((m) => m.handle === bot);
      if (!agent || !(agent.account in room.members)) return privately(after?.at(-1)?.[1] ?? text);
      const id = await cast.say(place, bot, text);
      if (!id) return privately(after?.at(-1)?.[1] ?? text);
      void (async () => { for (const [seconds, next] of after ?? []) { await cast.wait(seconds); await cast.edit(place, bot, id, next); } })();
      return { command: command.name };
    };
    switch (command.name) {
      case "tide":
        if (director.waitingAt("tour") === 3) director.go("tour");
        return inRoom(harborTide(String(args.harbor)));
      case "oncall":
        if (args.what === "drill") {
          director.start("drill", true);
          return privately("Starting a drill in #incidents. Nothing is broken and nobody gets paged.");
        }
        return privately("@leo is on call until Monday, then @maya. Joining #on-call puts you on the list.");
      case "deploy": {
        if (args.target === "production") {
          return director.waitingAt("release") === null && !cast.relay.state.scenes.release
            ? privately("Not yet: sending 2.4 to production needs your yes on [[approval]]. React to it with 👍 and I'll start.")
            : privately("2.4 is already on its way to production: see #release-2-4.");
        }
        const version = String(args.version ?? "2.4.0"), by = isChannel(room) ? `, asked by @${you.handle}` : "";
        return inRoom(`Deploying ${version} to staging${by}: building…`, [[2, `Deploying ${version} to staging${by}: building ✅ testing…`], [2.5, `✅ **${version} is on staging**${by}. 412 tests passed in 38 seconds.`]]);
      }
    }
    return { command: command.name, error: `nobody answers /${command.name} in this demo` };
  };
}
