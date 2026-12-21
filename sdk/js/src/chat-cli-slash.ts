// `subetha chat` commands: running, registering and answering slash commands.
import { ChatClient } from "./chat/client.ts";
import { parseRoom, type ChatCli } from "./chat-cli-shared.ts";

/** Runs `sub` if it is one of these commands; undefined if it isn't. */
export async function slashCommands(sub: string | undefined, x: ChatCli): Promise<number | undefined> {
  const { chat, pos, flags, io, str, json, text, contentType, need } = x;
  switch (sub) {
    case "run": {
      const { ws, room } = parseRoom(pos.shift());
      const line = need(pos.join(" ").trim(), "run ROOM /COMMAND [TEXT…]");
      const r = await chat.run(ws, room, line.startsWith("/") ? line : `/${line}`, str("thread") ? { thread: str("thread") } : {});
      if (flags.json) { json(r); return 0; }
      if (r.ephemeral) io.out(r.ephemeral);
      if (r.response) io.out(r.response.message);
      if (r.error) { io.out(r.error); return 1; }
      if (!r.ephemeral && !r.response) io.out(r.id ? `/${r.command} sent (${r.id}); its handler answers in chat` : `/${r.command} done`);
      return 0;
    }
    case "commands": {
      const ws = need(pos.shift(), "commands WS [--channel C]");
      const r = await chat.commands(ws, str("channel")?.replace(/^#/, ""));
      if (flags.json) { json(r); return 0; }
      for (const c of r.commands) io.out(`/${c.name}${c.usage ? ` ${c.usage}` : ""}  — ${c.description}  [${c.handler.type}${c.channel ? `, #${c.channel}` : ""}, @${c.bot ?? "?"}]`);
      if (flags.all) for (const c of r.system) io.out(`/${c.name}${c.usage ? ` ${c.usage}` : ""}  — ${c.description}  [built in]`);
      return 0;
    }
    case "command": {
      const action = pos.shift();
      const ws = need(pos.shift(), "command set|delete WS NAME …"), name = need(pos.shift(), "command set|delete WS NAME …").replace(/^\//, "");
      if (action === "delete") { await chat.deleteCommand(ws, name); io.out(`deleted /${name}`); return 0; }
      if (action !== "set") throw new Error("usage: subetha chat command set WS NAME … | command delete WS NAME");
      const def: Parameters<ChatClient["setCommand"]>[2] = {};
      if (str("description")) def.description = str("description");
      if (str("usage") !== undefined) def.usage = str("usage");
      if (str("args")) def.args = JSON.parse(str("args")!);
      if (str("bot")) def.bot = str("bot")!.replace(/^@/, "");
      if (str("channel")) def.channel = str("channel")!.replace(/^#/, "");
      if (flags["rotate-secret"]) def.rotate_secret = true;
      if (str("webhook")) def.handler = { type: "webhook", url: str("webhook")! };
      else if (str("mcp")) def.handler = { type: "mcp", url: str("mcp")!, tool: need(str("tool"), "command set WS NAME --mcp URL --tool T"), ...(str("token") ? { token: str("token") } : {}) };
      else if (flags.topic) def.handler = { type: "topic" };
      const c = await chat.setCommand(ws, name, def.handler ? def : { handler: { type: "topic" }, ...def });
      if (flags.json) { json(c); return 0; }
      io.out(`/${c.name} ${c.usage}`.trim() + `  → ${c.handler.type}${c.handler.url ? ` ${c.handler.url}` : ""}; invocations on ${c.topic}`);
      if (c.secret) io.out(`secret: ${c.secret}  (signs webhook calls and response URLs; shown once)`);
      return 0;
    }
    case "respond": {
      const ws = need(pos.shift(), "respond WS NAME ID [MESSAGE]"), name = need(pos.shift(), "respond WS NAME ID [MESSAGE]"), id = need(pos.shift(), "respond WS NAME ID [MESSAGE]");
      const r = await chat.respond(ws, name, id, await text(), { visibility: flags["in-channel"] ? "in_channel" : "ephemeral", ...(contentType ? { contentType } : {}) });
      io.out(flags.json ? JSON.stringify(r) : `answered ${r.command} (${r.visibility})`);
      return 0;
    }
  }
  return undefined;
}
