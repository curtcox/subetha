// `subetha chat …`: run a SubEtha Chat workspace from the terminal (CHAT_PLAN.md §8).
import { ChatClient, type ChatMessage, type ChatRoom } from "./chat/client.ts";
import type { SubEtha } from "./client.ts";
import type { Envelope } from "./protocol/index.ts";

export const CHAT_HELP = `subetha chat — SubEtha Chat workspaces, channels and messages

  ROOM is WORKSPACE/CHANNEL (acme/general, @acme/#general) or WORKSPACE/dm:ID.

  subetha chat workspaces                         workspaces you belong to
  subetha chat create [--name N] [--description D] make your handle a workspace (with #general)
  subetha chat invite WS [--role member|guest|admin|bot] [--kind human|bot|agent] [--max-uses N]
  subetha chat join WS CODE [--handle H] [--name N] [--agent A]
  subetha chat members WS
  subetha chat channels WS
  subetha chat channel create WS NAME [--private] [--description D] [--topic-line T]
  subetha chat channel join|leave ROOM | channel add ROOM HANDLE | channel archive ROOM
  subetha chat dm WS HANDLE[,HANDLE…] [MESSAGE]   open (and post to) a DM
  subetha chat post ROOM [MESSAGE] [--thread ID] [--broadcast] [--plain] [--file PATH[,PATH…]]
  subetha chat reply ROOM ID [MESSAGE]
  subetha chat history ROOM [--limit N] [--before ID] [--after ID] [--json]
  subetha chat thread ROOM ID [--json]
  subetha chat edit ROOM ID MESSAGE | chat delete ROOM ID
  subetha chat react ROOM ID EMOJI [--remove] | chat pin ROOM ID [--remove]
  subetha chat tail ROOM                         follow a room live (its topic's stream)
  subetha chat upload WS FILE                     upload a file to attach to a later post
  subetha chat emoji WS | emoji add WS NAME FILE | emoji remove WS NAME   custom emoji

  MESSAGE defaults to stdin (or is empty with --file). Messages are SubEtha Markdown unless --plain.`;

type Flags = Record<string, string | true>;
interface ChatIo {
  out: (s: string) => void;
  readFile?: (path: string) => Promise<{ name: string; bytes: Uint8Array }>;
}

/** Parses ROOM: `acme/general`, `@acme/#general`, `acme/dm:<id>`. */
export function parseRoom(ref: string | undefined): { ws: string; room: ChatRoom; topic: string } {
  const m = ref ? /^@?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/(?:#?([a-z](?:[a-z0-9_-]{0,60}[a-z0-9])?)|dm:([a-z2-7]{26}))$/.exec(ref) : null;
  if (!m) throw new Error(`expected a room like acme/general or acme/dm:<id>, got ${JSON.stringify(ref ?? "")}`);
  const [, ws, channel, dm] = m as unknown as [string, string, string | undefined, string | undefined];
  return channel ? { ws, room: { channel }, topic: `@${ws}/c_${channel}` } : { ws, room: { dm: dm! }, topic: `@${ws}/d_${dm}` };
}

const hhmm = (t: number) => new Date(t * 1000).toISOString().slice(11, 16);

/** One history line: `[12:03] @bob: Deployed :rocket: (edited) · 2 replies · :tada: 1   01JD…`. */
export function formatMessage(m: ChatMessage): string {
  const who = m.from?.handle ? `@${m.from.handle}${m.from.kind && m.from.kind !== "human" ? ` [${m.from.kind}]` : ""}` : "?";
  const files = (m.attachments ?? []).map((a) => (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string" ? `[${(a as { name: string }).name}]` : "")).filter(Boolean).join(" ");
  const body = m.deleted_at !== undefined ? "(message deleted)" : m.enc ? "(encrypted)" : [(m.message ?? "").replace(/\n/g, "\n    "), files].filter(Boolean).join(" ");
  const bits = [
    m.edited_at !== undefined && m.deleted_at === undefined ? "(edited)" : "",
    m.thread && !m.broadcast ? "" : m.reply_count ? `${m.reply_count} ${m.reply_count === 1 ? "reply" : "replies"}` : "",
    m.reactions.map((r) => `${r.emoji} ${r.count}`).join(" "),
    m.pinned_by ? "pinned" : "",
  ].filter(Boolean);
  return `[${hhmm(m.time)}] ${m.thread ? "  ↳ " : ""}${who}: ${body}${bits.length ? `  · ${bits.join(" · ")}` : ""}   ${m.id}`;
}

function envLine(e: Envelope): string {
  const who = typeof e.from?.handle === "string" ? `@${e.from.handle}` : "?";
  const c = e.chat;
  if (!c) return `${who}: ${e.message ?? ""}`;
  switch (c.kind) {
    case "post": return `${who}: ${e.message ?? ""}   ${e.id}`;
    case "reply": return `  ↳ ${who} (thread ${c.thread}): ${e.message ?? ""}   ${e.id}`;
    case "edit": return `${who} edited ${c.target}: ${e.message ?? ""}`;
    case "delete": return `${who} deleted ${c.target}`;
    case "react": return `${who} reacted ${e.message} to ${c.target}`;
    case "unreact": return `${who} removed ${e.message} from ${c.target}`;
    default: return `${who} ${c.kind} ${c.target ?? ""}`.trim();
  }
}

export async function chatCommand(client: SubEtha, pos: string[], flags: Flags, io: ChatIo, readStdin: () => Promise<string>): Promise<number> {
  const chat = new ChatClient(client);
  const sub = pos.shift();
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const json = (v: unknown) => io.out(JSON.stringify(v, null, 2));
  const text = async () => (pos.length ? pos.join(" ") : await readStdin());
  const contentType = flags.plain ? "text/plain" as const : undefined;
  const readFile = async (path: string) => {
    if (!io.readFile) throw new Error("files need filesystem access");
    return io.readFile(path);
  };
  const need = <T>(v: T | undefined, usage: string): T => { if (v === undefined || v === "") throw new Error(`usage: subetha chat ${usage}`); return v; };
  switch (sub) {
    case undefined: case "help":
      io.out(CHAT_HELP);
      return sub ? 0 : 1;
    case "workspaces": {
      const { workspaces } = await chat.workspaces();
      if (flags.json) json(workspaces);
      else for (const w of workspaces) io.out(`@${w.workspace}  as @${w.handle} (${w.role})`);
      return 0;
    }
    case "create": {
      const r = await chat.createWorkspace({ ...(str("name") ? { name: str("name") } : {}), ...(str("description") ? { description: str("description") } : {}) });
      io.out(flags.json ? JSON.stringify(r) : `created workspace @${r.workspace.workspace} with #${r.general.name}`);
      return 0;
    }
    case "invite": {
      const ws = need(pos.shift(), "invite WS");
      const inv = await chat.invite(ws, { ...(str("role") ? { role: str("role") as "member" } : {}), ...(str("kind") ? { kind: str("kind") } : {}), ...(str("max-uses") ? { max_uses: Number(str("max-uses")) } : {}) });
      io.out(flags.json ? JSON.stringify(inv) : inv.code);
      return 0;
    }
    case "join": {
      const ws = need(pos.shift(), "join WS CODE"), code = need(pos.shift(), "join WS CODE");
      const m = await chat.join(ws, code, { ...(str("handle") ? { handle: str("handle") } : {}), ...(str("name") ? { name: str("name") } : {}), ...(str("agent") ? { agent: str("agent") } : {}) });
      io.out(flags.json ? JSON.stringify(m) : `joined @${ws.replace(/^@/, "")} as @${m.handle} (${m.role})`);
      return 0;
    }
    case "members": {
      const { members } = await chat.members(need(pos.shift(), "members WS"));
      if (flags.json) json(members);
      else for (const m of members) io.out(`@${m.handle}${m.name ? ` (${m.name})` : ""}  ${m.role}${m.kind !== "human" ? ` ${m.kind}` : ""}`);
      return 0;
    }
    case "channels": {
      const { channels } = await chat.channels(need(pos.shift(), "channels WS"));
      if (flags.json) json(channels);
      else for (const c of channels) io.out(`#${c.name}${c.private ? " (private)" : ""}${c.archived ? " (archived)" : ""}  ${c.member_count} members${c.topic_line ? `  — ${c.topic_line}` : ""}`);
      return 0;
    }
    case "channel": {
      const action = pos.shift();
      if (action === "create") {
        const ws = need(pos.shift(), "channel create WS NAME"), name = need(pos.shift(), "channel create WS NAME");
        const c = await chat.createChannel(ws, { name, private: !!flags.private, ...(str("description") ? { description: str("description") } : {}), ...(str("topic-line") ? { topic_line: str("topic-line") } : {}) });
        io.out(flags.json ? JSON.stringify(c) : `created #${c.name} (${c.topic})`);
        return 0;
      }
      const { ws, room } = parseRoom(pos.shift());
      if (!("channel" in room)) throw new Error("channel commands take a channel, not a DM");
      if (action === "join") { await chat.addToChannel(ws, room.channel); io.out(`joined #${room.channel}`); return 0; }
      if (action === "leave") { const me = await chat.workspace(ws); await chat.removeFromChannel(ws, room.channel, me.you.handle); io.out(`left #${room.channel}`); return 0; }
      if (action === "add") { const h = need(pos.shift(), "channel add ROOM HANDLE"); await chat.addToChannel(ws, room.channel, h.replace(/^@/, "")); io.out(`added @${h.replace(/^@/, "")} to #${room.channel}`); return 0; }
      if (action === "archive") { await chat.updateChannel(ws, room.channel, { archived: !flags.undo }); io.out(`${flags.undo ? "unarchived" : "archived"} #${room.channel}`); return 0; }
      throw new Error("usage: subetha chat channel create|join|leave|add|archive …");
    }
    case "dm": {
      const ws = need(pos.shift(), "dm WS HANDLE[,HANDLE…] [MESSAGE]");
      const handles = need(pos.shift(), "dm WS HANDLE[,HANDLE…] [MESSAGE]").split(",").map((h) => h.trim().replace(/^@/, "")).filter(Boolean);
      const dm = await chat.openDm(ws, handles);
      if (pos.length) {
        const m = await chat.post(ws, { dm: dm.id }, pos.join(" "), { contentType });
        io.out(flags.json ? JSON.stringify(m) : `posted ${m.id} to ${ws.replace(/^@/, "")}/dm:${dm.id}`);
      } else io.out(flags.json ? JSON.stringify(dm) : `${ws.replace(/^@/, "")}/dm:${dm.id}  (${dm.members.map((h) => `@${h}`).join(", ")})`);
      return 0;
    }
    case "post": case "reply": {
      const { ws, room } = parseRoom(pos.shift());
      const thread = sub === "reply" ? need(pos.shift(), "reply ROOM ID [MESSAGE]") : str("thread");
      const attachments = [];
      for (const path of (str("file") ?? "").split(",").filter(Boolean)) {
        const u = await chat.upload(ws, await readFile(path));
        attachments.push({ name: u.name, url: u.url, type: u.type, size: u.size, ...(u.width ? { width: u.width, height: u.height } : {}) });
      }
      const message = attachments.length && !pos.length ? "" : await text();
      const m = await chat.post(ws, room, message, { ...(thread ? { thread } : {}), broadcast: !!flags.broadcast, contentType, ...(attachments.length ? { attachments } : {}), ...(str("idem") ? { idempotencyKey: str("idem") } : {}) });
      io.out(flags.json ? JSON.stringify(m) : `posted ${m.id}`);
      return 0;
    }
    case "history": case "thread": {
      const { ws, room } = parseRoom(pos.shift());
      const thread = sub === "thread" ? need(pos.shift(), "thread ROOM ID") : str("thread");
      const page = await chat.history(ws, room, { ...(thread ? { thread } : {}), ...(str("limit") ? { limit: Number(str("limit")) } : {}), ...(str("before") ? { before: str("before") } : {}), ...(str("after") ? { after: str("after") } : {}) });
      if (flags.json) json(page);
      else {
        for (const m of page.messages) io.out(formatMessage(m));
        if (page.has_more && page.messages[0]) io.out(`… older: --before ${page.messages[0].id}`);
      }
      return 0;
    }
    case "edit": {
      const { ws, room } = parseRoom(pos.shift());
      const id = need(pos.shift(), "edit ROOM ID MESSAGE");
      const m = await chat.edit(ws, room, id, await text(), { contentType });
      io.out(flags.json ? JSON.stringify(m) : `edited ${id}`);
      return 0;
    }
    case "delete": {
      const { ws, room } = parseRoom(pos.shift());
      const id = need(pos.shift(), "delete ROOM ID");
      await chat.delete(ws, room, id);
      io.out(`deleted ${id}`);
      return 0;
    }
    case "react": {
      const { ws, room } = parseRoom(pos.shift());
      const id = need(pos.shift(), "react ROOM ID EMOJI"), emoji = need(pos.shift(), "react ROOM ID EMOJI");
      await (flags.remove ? chat.unreact(ws, room, id, emoji) : chat.react(ws, room, id, emoji));
      io.out(`${flags.remove ? "removed" : "reacted"} ${emoji}`);
      return 0;
    }
    case "pin": {
      const { ws, room } = parseRoom(pos.shift());
      const id = need(pos.shift(), "pin ROOM ID");
      await (flags.remove ? chat.unpin(ws, room, id) : chat.pin(ws, room, id));
      io.out(`${flags.remove ? "unpinned" : "pinned"} ${id}`);
      return 0;
    }
    case "tail": {
      const { topic } = parseRoom(pos.shift());
      await new Promise<void>(() => {
        client.subscribe(topic, (e) => io.out(flags.json ? JSON.stringify(e) : envLine(e)), { since: str("since"), autoAck: false });
      });
      return 0;
    }
    case "upload": {
      const ws = need(pos.shift(), "upload WS FILE");
      const u = await chat.upload(ws, await readFile(need(pos.shift(), "upload WS FILE")));
      io.out(flags.json ? JSON.stringify(u) : `${u.url}  (${u.type}, ${u.size} bytes; attach within an hour)`);
      return 0;
    }
    case "emoji": {
      const action = pos[0] === "add" || pos[0] === "remove" ? pos.shift() : undefined;
      const ws = need(pos.shift(), "emoji WS | emoji add WS NAME FILE | emoji remove WS NAME");
      if (action === "add") {
        const name = need(pos.shift(), "emoji add WS NAME FILE"), file = await readFile(need(pos.shift(), "emoji add WS NAME FILE"));
        const e = await chat.addEmoji(ws, name, file.bytes);
        io.out(flags.json ? JSON.stringify(e) : `added :${e.name}:`);
      } else if (action === "remove") {
        const name = need(pos.shift(), "emoji remove WS NAME");
        await chat.removeEmoji(ws, name);
        io.out(`removed :${name.replace(/^:|:$/g, "")}:`);
      } else {
        const { emoji } = await chat.emoji(ws);
        if (flags.json) json(emoji);
        else for (const e of emoji) io.out(`:${e.name}:  ${e.url}`);
      }
      return 0;
    }
    default:
      throw new Error(`unknown chat command: ${sub}\n\n${CHAT_HELP}`);
  }
}
