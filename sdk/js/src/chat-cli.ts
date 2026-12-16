// `subetha chat …`: run a SubEtha Chat workspace from the terminal (CHAT_PLAN.md §8).
import { ChatClient, parseInviteLink, type ChatMessage, type ChatRoom, type ChatSearchAllPage, type ChatSearchPage } from "./chat/client.ts";
import { ChatEncryption } from "./chat/e2ee.ts";
import { SubEthaError, type SubEtha } from "./client.ts";
import { deviceKeyFromSeed, type Envelope } from "./protocol/index.ts";

export const CHAT_HELP = `subetha chat — SubEtha Chat workspaces, channels and messages

  ROOM is WORKSPACE/CHANNEL (acme/general, @acme/#general) or WORKSPACE/dm:ID.

  subetha chat workspaces                         workspaces you belong to
  subetha chat create [--name N] [--description D] make your handle a workspace (with #general)
  subetha chat invite WS [--role member|guest|admin|bot] [--kind human|bot|agent] [--max-uses N]
                     [--expires 7d] [--credit USD]    prints the invite link to share; --credit gives
                                                  each joiner credit (up to $25, held from you now)
  subetha chat invites WS | invite revoke WS ID   open invites; revoking returns unclaimed credit
  subetha chat join LINK|WS CODE [--handle H] [--name N] [--agent A] [--accept MECH[,MECH…]]
                                                  with no token, LINK and --handle create an account
  subetha chat members WS
  subetha chat channels WS
  subetha chat channel create WS NAME [--private | --encrypted] [--description D] [--topic-line T]
  subetha chat channel join|leave ROOM [--accept MECH,…] | channel add ROOM HANDLE | channel archive ROOM
  subetha chat dm WS HANDLE[,HANDLE…] [MESSAGE] [--encrypted]   open (and post to) a DM
  subetha chat post ROOM [MESSAGE] [--thread ID] [--broadcast] [--plain] [--file PATH[,PATH…]]
  subetha chat reply ROOM ID [MESSAGE]
  subetha chat history ROOM [--limit N] [--before ID] [--after ID] [--json]
  subetha chat thread ROOM ID [--json]
  subetha chat edit ROOM ID MESSAGE | chat delete ROOM ID
  subetha chat react ROOM ID EMOJI [--remove] | chat pin ROOM ID [--remove]
  subetha chat tail ROOM                         follow a room live (its topic's stream)
  subetha chat upload WS FILE                     upload a file to attach to a later post
  subetha chat emoji WS | emoji add WS NAME FILE | emoji remove WS NAME   custom emoji

  End-to-end encrypted rooms (spec/chat.md §5): post, reply, edit, history and thread encrypt and
  decrypt with this machine's chat device key (made on first use, kept in the config).
  subetha chat keys ROOM                          get the room's key, and share it with members' devices
  subetha chat devices WS | device remove WS ID   devices registered for encrypted rooms
  subetha chat bridge …                           run an MCP bridge so a linked AI client (ChatGPT) can
                                                  read and post in encrypted rooms (subetha chat bridge help)

  Search and export (spec/chat.md §10):
  subetha chat search WS QUERY… [--relevant | --meaning] [--limit N] [--cursor C] [--json]
  subetha chat search --all QUERY…               every workspace you're in (same flags)
                      words, "phrases", -word, pre*, in:#c, in:@ws, from:@h|me, with:@h, mentions:@h|me,
                      to:me, on:|before:|after:|during:DATE, has:link|file|image|video|audio|pdf,
                      is:thread|root|system|dm|channel
  subetha chat export ROOM                        every message, oldest first, archive included (NDJSON)

  Attention (WHEN is 30s, 10m, 2h, 1d, an RFC 3339 time or Unix seconds):
  subetha chat unreads WS                         unread counts, mentions, levels, your inbox topic
  subetha chat read ROOM ID [--thread ID]         mark read up to ID (acknowledges notifications)
  subetha chat level ROOM follow|mute|ignore
  subetha chat follow ROOM ID [--remove]          follow (or stop following) a message's thread
  subetha chat remind WS WHEN [TEXT] [--room ROOM [--message ID]]
  subetha chat reminders WS [--all] | reminder snooze WS ID WHEN | reminder delete WS ID
  subetha chat post ROOM MESSAGE --at WHEN        schedule a post (text only)
  subetha chat scheduled WS [--all] | scheduled cancel WS ID

  Policies (TARGET is WS for the workspace, or a channel ROOM; spec/chat.md §6):
  subetha chat policy TARGET [--all]              mechanisms: state, who decided, whether they apply to you
  subetha chat policy set TARGET MECH=STATE …     forbid|deny|allow|inherit (admins; a channel's creator)
  subetha chat policy accept TARGET MECH[,MECH…] | policy withdraw TARGET MECH   your consent
  subetha chat policy audit WS [--channel C]      changes and consents (admins)
  subetha chat mechanisms                         the registry and the operator's states

  Slash commands (spec/chat.md §3.5):
  subetha chat run ROOM /COMMAND [TEXT…] [--thread ID]   run one, e.g. run acme/ops /deploy prod
  subetha chat commands WS [--channel C]          registered and built-in commands
  subetha chat command set WS NAME --description D [--webhook URL | --mcp URL --tool T [--token T]]
       [--args JSON] [--bot HANDLE] [--channel C] [--rotate-secret]   register (admins)
  subetha chat command delete WS NAME
  subetha chat respond WS NAME ID [MESSAGE] [--in-channel]   answer a command as its bot

  Feeds and webhooks (spec/chat.md §9):
  subetha chat feed ROOM [--thread ID] [--title T] | feed WS --inbox | feed WS --search QUERY
                                                  RSS, Atom and JSON Feed URLs
  subetha chat feeds WS [--all] | feed revoke WS ID
  subetha chat webhook add ROOM --incoming [--bot H] [--name N]        a URL taking Slack payloads
  subetha chat webhook add ROOM --url URL [--slack] [--trigger W,…] [--kinds post,reply] [--bot H]
  subetha chat webhooks WS [--channel C] | webhook delete|enable|disable|rotate WS ID
  subetha chat complete WS TEXT                   what @…, #…, :…: or /… completes to

  MESSAGE defaults to stdin (or is empty with --file); -e (--edit) writes it in $EDITOR.
  Messages are SubEtha Markdown unless --plain.`;

type Flags = Record<string, string | true>;
interface ChatIo {
  out: (s: string) => void;
  /** A persistent 32-byte seed for this machine's chat device key (encrypted rooms). */
  chatSeed?: () => Promise<Uint8Array>;
  readFile?: (path: string) => Promise<{ name: string; bytes: Uint8Array }>;
  editText?: (initial: string) => Promise<string>;
}

/** Parses ROOM: `acme/general`, `@acme/#general`, `acme/dm:<id>`. */
export function parseRoom(ref: string | undefined): { ws: string; room: ChatRoom; topic: string } {
  const m = ref ? /^@?([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/(?:#?([a-z](?:[a-z0-9_-]{0,60}[a-z0-9])?)|dm:([a-z2-7]{26}))$/.exec(ref) : null;
  if (!m) throw new Error(`expected a room like acme/general or acme/dm:<id>, got ${JSON.stringify(ref ?? "")}`);
  const [, ws, channel, dm] = m as unknown as [string, string, string | undefined, string | undefined];
  return channel ? { ws, room: { channel }, topic: `@${ws}/c_${channel}` } : { ws, room: { dm: dm! }, topic: `@${ws}/d_${dm}` };
}

/** A duration like `90m`, `7d` (`--expires`), in seconds. */
function durationS(s: string): number {
  const w = parseWhen(s);
  if (!("in_s" in w)) throw new Error(`expected a duration like 12h or 7d, got ${JSON.stringify(s)}`);
  return w.in_s;
}
const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

/** WHEN: `30s`, `10m`, `2h`, `1d`, an RFC 3339 time or Unix seconds. */
export function parseWhen(s: string | undefined): { in_s: number } | { at: number | string } {
  const d = s ? /^(\d+)([smhd])$/.exec(s) : null;
  if (d) return { in_s: Number(d[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[d[2] as "s"] };
  if (s && /^\d{9,}$/.test(s)) return { at: Number(s) };
  if (s && !Number.isNaN(Date.parse(s))) return { at: s };
  throw new Error(`expected a time like 30m, 2h, 1d or 2026-12-24T09:00:00Z, got ${JSON.stringify(s ?? "")}`);
}

const when = (t: number) => new Date(t * 1000).toISOString().replace(/:\d{2}\.\d{3}Z$/, "Z").replace("T", " ");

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
  if (e.enc !== undefined) e = { ...e, message: "(encrypted)" };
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
  const text = async () => {
    if (!flags.edit) return pos.length ? pos.join(" ") : await readStdin();
    if (!io.editText) throw new Error("-e needs a terminal with $EDITOR");
    const written = (await io.editText(pos.join(" "))).replace(/\s+$/, "");
    if (!written.trim()) throw new Error("aborted: the message is empty");
    return written;
  };
  const contentType = flags.plain ? "text/plain" as const : undefined;
  const readFile = async (path: string) => {
    if (!io.readFile) throw new Error("files need filesystem access");
    return io.readFile(path);
  };
  const accept = () => str("accept")?.split(",").map((x) => x.trim()).filter(Boolean);
  /** TARGET: a workspace (`acme`) or a channel room (`acme/ops`). */
  const target = (t: string | undefined, usage: string) => {
    const v = need(t, usage);
    if (!v.includes("/")) return { ws: v, channel: undefined as string | undefined };
    const { ws, room } = parseRoom(v);
    if (!("channel" in room)) throw new Error("policies are set on a workspace or a channel, not a DM");
    return { ws, channel: room.channel };
  };
  const need = <T>(v: T | undefined, usage: string): T => { if (v === undefined || v === "") throw new Error(`usage: subetha chat ${usage}`); return v; };
  /** This machine as a device of the workspace's encrypted rooms (registered on first use). */
  const crypt = new Map<string, Promise<ChatEncryption>>();
  const e2ee = (ws: string) => {
    let p = crypt.get(ws);
    if (!p) {
      p = (async () => {
        if (!io.chatSeed) throw new Error("encrypted rooms need a chat device key: this CLI can't keep one");
        const e = new ChatEncryption(chat, ws.replace(/^@/, ""), await deviceKeyFromSeed(await io.chatSeed()));
        await e.register("cli");
        return e;
      })();
      crypt.set(ws, p);
    }
    return p;
  };
  const encryptedRoom = (e: unknown) => e instanceof SubEthaError && e.code === "encryption_required";
  /** History with encrypted messages opened (those this device holds no key for say so). */
  const opened = async (ws: string, room: ChatRoom, messages: ChatMessage[]) => {
    if (!messages.some((m) => m.enc !== undefined)) return messages;
    return (await e2ee(ws)).decrypt(room, messages).catch(() => messages);
  };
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
      if (pos[0] === "revoke") {
        pos.shift();
        const ws = need(pos.shift(), "invite revoke WS ID"), id = need(pos.shift(), "invite revoke WS ID");
        const r = await chat.revokeInvite(ws, id);
        io.out(flags.json ? JSON.stringify(r) : `revoked ${id}${r.refunded_usd_micros ? `; ${usd(r.refunded_usd_micros)} of unclaimed credit returned` : ""}`);
        return 0;
      }
      const ws = need(pos.shift(), "invite WS");
      const expires = str("expires") ? durationS(str("expires")!) : undefined;
      const inv = await chat.invite(ws, {
        ...(str("role") ? { role: str("role") as "member" } : {}), ...(str("kind") ? { kind: str("kind") } : {}), ...(str("max-uses") ? { max_uses: Number(str("max-uses")) } : {}),
        ...(expires ? { expires_in_s: expires } : {}), ...(str("credit") ? { credit_usd: Number(str("credit")) } : {}),
      });
      io.out(flags.json ? JSON.stringify(inv) : inv.url ?? inv.code);
      return 0;
    }
    case "invites": {
      const ws = need(pos.shift(), "invites WS");
      const { invites } = await chat.invites(ws);
      if (flags.json) json(invites);
      else for (const i of invites) io.out(`${i.id}  ${i.state ?? (i.revoked ? "revoked" : "open")}  ${i.role}/${i.kind}  ${i.uses}${i.max_uses === null ? "" : `/${i.max_uses}`} used${i.credit_usd_micros ? `  ${usd(i.credit_usd_micros)} each` : ""}${i.expires ? `  expires ${new Date(i.expires * 1000).toISOString().slice(0, 16)}Z` : ""}`);
      return 0;
    }
    case "join": {
      const first = need(pos.shift(), "join LINK | join WS CODE");
      const link = parseInviteLink(first);
      const o = { ...(str("handle") ? { handle: str("handle") } : {}), ...(str("name") ? { name: str("name") } : {}), ...(str("agent") ? { agent: str("agent") } : {}), ...(accept() ? { accept: accept() } : {}) };
      if (link) {
        const r = await chat.joinWithLink(link.workspace, link.code, o);
        if (flags.json) { io.out(JSON.stringify(r)); return 0; }
        io.out(`joined @${link.workspace} as @${r.member.handle} (${r.member.role})${r.credit_usd_micros ? `, with ${usd(r.credit_usd_micros)} of credit` : ""}`);
        if (r.token) io.out(`created account @${r.account!.handle}; its token (shown once): ${r.token}\nsave it with: subetha login ${r.token}`);
        return 0;
      }
      const code = need(pos.shift(), "join WS CODE");
      const m = await chat.join(first, code, o);
      io.out(flags.json ? JSON.stringify(m) : `joined @${first.replace(/^@/, "")} as @${m.handle} (${m.role})`);
      return 0;
    }
    case "members": {
      const { members } = await chat.members(need(pos.shift(), "members WS"));
      if (flags.json) json(members);
      else for (const m of members) io.out(`@${m.handle}${m.name ? ` (${m.name})` : ""}  ${m.role}${m.kind !== "human" ? ` ${m.kind}` : ""}${m.agent ? `  ${m.agent}` : ""}${m.invited_by ? `  ${m.kind === "agent" ? "brought" : "invited"} by @${m.invited_by}` : ""}`);
      return 0;
    }
    case "channels": {
      const { channels } = await chat.channels(need(pos.shift(), "channels WS"));
      if (flags.json) json(channels);
      else for (const c of channels) io.out(`#${c.name}${c.encrypted ? " (encrypted)" : c.private ? " (private)" : ""}${c.archived ? " (archived)" : ""}  ${c.member_count} members${c.topic_line ? `  — ${c.topic_line}` : ""}`);
      return 0;
    }
    case "channel": {
      const action = pos.shift();
      if (action === "create") {
        const ws = need(pos.shift(), "channel create WS NAME"), name = need(pos.shift(), "channel create WS NAME");
        const c = await chat.createChannel(ws, { name, private: !!flags.private || !!flags.encrypted, ...(flags.encrypted ? { encrypted: true } : {}), ...(str("description") ? { description: str("description") } : {}), ...(str("topic-line") ? { topic_line: str("topic-line") } : {}) });
        if (c.encrypted) await (await e2ee(ws)).ready({ channel: c.name });
        io.out(flags.json ? JSON.stringify(c) : `created #${c.name} (${c.topic})${c.encrypted ? ", end-to-end encrypted" : ""}`);
        return 0;
      }
      const { ws, room } = parseRoom(pos.shift());
      if (!("channel" in room)) throw new Error("channel commands take a channel, not a DM");
      if (action === "join") { await chat.addToChannel(ws, room.channel, undefined, accept() ? { accept: accept() } : {}); io.out(`joined #${room.channel}`); return 0; }
      if (action === "leave") { const me = await chat.workspace(ws); await chat.removeFromChannel(ws, room.channel, me.you.handle); io.out(`left #${room.channel}`); return 0; }
      if (action === "add") { const h = need(pos.shift(), "channel add ROOM HANDLE"); await chat.addToChannel(ws, room.channel, h.replace(/^@/, "")); io.out(`added @${h.replace(/^@/, "")} to #${room.channel}`); return 0; }
      if (action === "archive") { await chat.updateChannel(ws, room.channel, { archived: !flags.undo }); io.out(`${flags.undo ? "unarchived" : "archived"} #${room.channel}`); return 0; }
      throw new Error("usage: subetha chat channel create|join|leave|add|archive …");
    }
    case "dm": {
      const ws = need(pos.shift(), "dm WS HANDLE[,HANDLE…] [MESSAGE]");
      const handles = need(pos.shift(), "dm WS HANDLE[,HANDLE…] [MESSAGE]").split(",").map((h) => h.trim().replace(/^@/, "")).filter(Boolean);
      const dm = await chat.openDm(ws, handles, flags.encrypted ? { encrypted: true } : {});
      if (pos.length) {
        const m = dm.encrypted ? await (await e2ee(ws)).post({ dm: dm.id }, pos.join(" ")) : await chat.post(ws, { dm: dm.id }, pos.join(" "), { contentType });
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
      if (str("at")) {
        if (attachments.length) throw new Error("scheduled posts are text only");
        const w = parseWhen(str("at"));
        const sch = await chat.schedule(ws, room, message, "in_s" in w ? { delay_s: w.in_s } : { send_at: w.at }, { ...(thread ? { thread } : {}), broadcast: !!flags.broadcast, contentType });
        io.out(flags.json ? JSON.stringify(sch) : `scheduled ${sch.id} for ${when(sch.at)}`);
        return 0;
      }
      let m: Envelope;
      try {
        m = await chat.post(ws, room, message, { ...(thread ? { thread } : {}), broadcast: !!flags.broadcast, contentType, ...(attachments.length ? { attachments } : {}), ...(str("idem") ? { idempotencyKey: str("idem") } : {}) });
      } catch (e) {
        if (!encryptedRoom(e)) throw e;
        if (attachments.length) throw new Error("this CLI sends text only to encrypted rooms");
        m = await (await e2ee(ws)).post(room, message, { ...(thread ? { thread } : {}), broadcast: !!flags.broadcast });
      }
      io.out(flags.json ? JSON.stringify(m) : `posted ${m.id}`);
      return 0;
    }
    case "history": case "thread": {
      const { ws, room } = parseRoom(pos.shift());
      const thread = sub === "thread" ? need(pos.shift(), "thread ROOM ID") : str("thread");
      const raw = await chat.history(ws, room, { ...(thread ? { thread } : {}), ...(str("limit") ? { limit: Number(str("limit")) } : {}), ...(str("before") ? { before: str("before") } : {}), ...(str("after") ? { after: str("after") } : {}) });
      const page = { ...raw, messages: await opened(ws, room, raw.messages) };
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
      const body = await text();
      let m: Envelope;
      try {
        m = await chat.edit(ws, room, id, body, { contentType });
      } catch (e) {
        if (!encryptedRoom(e)) throw e;
        m = await (await e2ee(ws)).edit(room, id, body);
      }
      io.out(flags.json ? JSON.stringify(m) : `edited ${id}`);
      return 0;
    }
    case "keys": {
      const { ws, room } = parseRoom(pos.shift());
      const e = await e2ee(ws);
      const k = await e.ready(room);
      const dir = await chat.roomKeys(ws, room);
      if (flags.json) { json({ kid: k?.kid ?? null, members: dir.members }); return 0; }
      io.out(k ? `key ${k.kid} (this device holds ${e.roomKeys(room).length})` : "no key for this device yet: a member who has it shares it when their client next opens the room");
      for (const m of dir.members) io.out(`  @${m.handle}: ${m.devices.length ? m.devices.map((d) => `${d.name || d.device.slice(0, 12)}${k && d.kids.includes(k.kid) ? " ✓" : " (waiting)"}`).join(", ") : "no devices"}`);
      return 0;
    }
    case "devices": {
      const { devices } = await chat.devices(need(pos.shift(), "devices WS"));
      if (flags.json) json(devices);
      else for (const d of devices) io.out(`${d.device}  ${d.name}  ${when(Math.floor(d.created_at / 1000))}`);
      return 0;
    }
    case "device": {
      if (pos.shift() !== "remove") throw new Error("usage: subetha chat device remove WS ID");
      const ws = need(pos.shift(), "device remove WS ID");
      await chat.removeDevice(ws, need(pos.shift(), "device remove WS ID"));
      io.out("removed");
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
    case "unreads": {
      const u = await chat.unreads(need(pos.shift(), "unreads WS"));
      if (flags.json) { json(u); return 0; }
      for (const r of u.rooms) {
        const name = r.channel ? `#${r.channel}` : `dm:${r.dm}`;
        const bits = [r.unread ? `${r.unread} unread` : "", r.mentions ? `${r.mentions} mentions` : "", r.threads ? `${r.threads} thread replies` : "", r.level !== "follow" ? r.level : ""].filter(Boolean);
        io.out(`${name}${bits.length ? `  ${bits.join(" · ")}` : ""}`);
      }
      io.out(`inbox: ${u.inbox}`);
      return 0;
    }
    case "read": {
      const { ws, room } = parseRoom(pos.shift());
      const r = await chat.markRead(ws, room, need(pos.shift(), "read ROOM ID [--thread ID]"), str("thread"));
      io.out(flags.json ? JSON.stringify(r) : `read (${r.acked} notification${r.acked === 1 ? "" : "s"} acknowledged)`);
      return 0;
    }
    case "level": {
      const { ws, room } = parseRoom(pos.shift());
      const level = need(pos.shift(), "level ROOM follow|mute|ignore") as "follow";
      await chat.setLevel(ws, room, level);
      io.out(`${level === "follow" ? "following" : level === "mute" ? "muted" : "ignoring"} ${"channel" in room ? `#${room.channel}` : `dm:${room.dm}`}`);
      return 0;
    }
    case "follow": {
      const { ws, room } = parseRoom(pos.shift());
      const r = await chat.follow(ws, room, need(pos.shift(), "follow ROOM ID [--remove]"), !flags.remove);
      io.out(`${r.following ? "following" : "not following"} thread ${r.thread}`);
      return 0;
    }
    case "remind": {
      const ws = need(pos.shift(), "remind WS WHEN [TEXT]");
      const w = parseWhen(need(pos.shift(), "remind WS WHEN [TEXT]"));
      const ref = str("room") ? parseRoom(str("room")) : undefined;
      if (str("message") && !ref) throw new Error("--message needs --room");
      const r = await chat.remind(ws, w as { in_s: number }, { ...(pos.length ? { text: pos.join(" ") } : {}), ...(ref ? { room: ref.room } : {}), ...(str("message") ? { message_id: str("message") } : {}) });
      io.out(flags.json ? JSON.stringify(r) : `reminder ${r.id} at ${when(r.at)}: ${r.text}`);
      return 0;
    }
    case "reminders": {
      const { reminders } = await chat.reminders(need(pos.shift(), "reminders WS [--all]"), { all: !!flags.all });
      if (flags.json) json(reminders);
      else for (const r of reminders) io.out(`${when(r.at)}  ${r.text}${r.state !== "pending" ? `  (${r.state})` : ""}   ${r.id}`);
      return 0;
    }
    case "reminder": {
      const action = pos.shift();
      const ws = need(pos.shift(), "reminder snooze|delete WS ID …"), id = need(pos.shift(), "reminder snooze|delete WS ID …");
      if (action === "delete") { await chat.deleteReminder(ws, id); io.out(`deleted ${id}`); return 0; }
      if (action === "snooze") { const r = await chat.updateReminder(ws, id, parseWhen(need(pos.shift(), "reminder snooze WS ID WHEN"))); io.out(`snoozed to ${when(r.at)}`); return 0; }
      throw new Error("usage: subetha chat reminder snooze WS ID WHEN | reminder delete WS ID");
    }
    case "scheduled": {
      if (pos[0] === "cancel") {
        pos.shift();
        const ws = need(pos.shift(), "scheduled cancel WS ID"), id = need(pos.shift(), "scheduled cancel WS ID");
        await chat.cancelScheduled(ws, id);
        io.out(`canceled ${id}`);
        return 0;
      }
      const { scheduled } = await chat.scheduled(need(pos.shift(), "scheduled WS [--all]"), { all: !!flags.all });
      if (flags.json) json(scheduled);
      else for (const x of scheduled) io.out(`${when(x.at)}  ${x.room.startsWith("c_") ? `#${x.room.slice(2)}` : `dm:${x.room.slice(2)}`}: ${x.message}${x.state !== "pending" ? `  (${x.state}${x.error ? `: ${x.error}` : ""})` : ""}   ${x.id}`);
      return 0;
    }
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
    case "mechanisms": {
      const r = await chat.mechanisms();
      if (flags.json) { json(r); return 0; }
      for (const m of r.mechanisms) io.out(`${m.id.padEnd(24)} ${m.operator.padEnd(7)} ${m.title}${m.reason ? `  (${m.reason})` : ""}`);
      return 0;
    }
    case "policy": {
      const action = ["set", "accept", "withdraw", "audit"].includes(pos[0] ?? "") ? pos.shift() : undefined;
      if (action === "audit") {
        const ws = need(pos.shift(), "policy audit WS [--channel C]");
        const r = await chat.policyAudit(ws, { ...(str("channel") ? { channel: str("channel")!.replace(/^#/, "") } : {}), ...(str("limit") ? { limit: Number(str("limit")) } : {}) });
        if (flags.json) { json(r); return 0; }
        for (const e of r.entries) {
          const where = e.scope === "workspace" ? "workspace" : `#${e.scope.slice(2)}`;
          const what = e.action === "policy.set" ? `set ${e.mechanism} ${(e.detail as { from?: string })?.from ?? ""} → ${(e.detail as { to?: string })?.to ?? ""}` : `${e.action === "consent.accept" ? "accepted" : "withdrew"} ${e.mechanism}`;
          io.out(`${new Date(e.time).toISOString()}  @${e.actor_handle ?? "?"}  ${where}: ${what}`);
        }
        return 0;
      }
      const usage = action ? `policy ${action} TARGET …` : "policy TARGET";
      const { ws, channel } = target(pos.shift(), usage);
      if (action === "set") {
        if (!pos.length) throw new Error("usage: subetha chat policy set TARGET MECH=STATE …");
        const patch: Record<string, "forbid"> = {};
        for (const kv of pos) {
          const [k, v] = kv.split("=");
          if (!k || !v) throw new Error(`expected MECH=STATE, got ${kv}`);
          patch[k] = v as "forbid";
        }
        const r = await chat.setPolicy(ws, patch, channel);
        if (flags.json) json(r);
        else io.out(r.changes.length ? r.changes.map((c) => `${c.mechanism}: ${c.from} → ${c.to}`).join("\n") : "no change");
        return 0;
      }
      if (action === "accept") {
        const ids = need(pos.shift(), "policy accept TARGET MECH[,MECH…]").split(",").map((x) => x.trim()).filter(Boolean);
        await chat.consent(ws, ids, channel);
        io.out(`accepted ${ids.join(", ")}${channel ? ` in #${channel}` : ""}`);
        return 0;
      }
      if (action === "withdraw") {
        const id = need(pos.shift(), "policy withdraw TARGET MECH");
        await chat.withdrawConsent(ws, id, channel);
        io.out(`withdrew ${id}${channel ? ` in #${channel}` : ""}`);
        return 0;
      }
      const p = await chat.policy(ws, channel);
      if (flags.json) { json(p); return 0; }
      for (const m of p.mechanisms) {
        const e = m.effective;
        // Without --all, only what differs from the defaults or needs you.
        const interesting = flags.all || m.operator || m.workspace || m.channel || e.consent_scope;
        if (!interesting) continue;
        const state = e.locked ? "forbidden" : e.enabled ? (e.consent_scope ? `opt-in (${e.consent_rule}, ${m.accepted_count}/${m.of} accepted)` : "on") : "off";
        io.out(`${m.id.padEnd(24)} ${state}  [${e.decided_by}]${m.applies ? "" : `  — ${m.reason}`}`);
      }
      return 0;
    }
    case "search": {
      const usage = "search WS QUERY… [--meaning] | search --all QUERY… [--relevant] [--limit N] [--cursor C] [--json]";
      const ws = flags.all ? null : need(pos.shift(), usage);
      // `--all walrus` and `--relevant walrus` read the next word as the flag's value: it's the query's.
      const words = [flags.all, flags.relevant, flags.meaning].filter((v): v is string => typeof v === "string");
      if (flags.meaning && ws === null) throw new Error("--meaning searches one workspace at a time");
      const q = need([...words, ...pos].join(" ").trim() || undefined, usage);
      const o = { ...(flags.relevant ? { sort: "relevant" as const } : {}), ...(str("limit") ? { limit: Number(str("limit")) } : {}), ...(str("cursor") ? { cursor: str("cursor") } : {}) };
      const r: ChatSearchPage & { skipped?: ChatSearchAllPage["skipped"] } = ws === null ? await chat.searchAll(q, o) : await chat.search(ws, q, flags.meaning ? { ...o, sort: "semantic" } : o);
      if (flags.json) { json(r); return 0; }
      if (!r.results.length) io.out(`nothing found for ${q}`);
      for (const x of r.results) io.out(`${when(x.time)}  ${x.workspace ? `@${x.workspace} ` : ""}${x.channel ? `#${x.channel}` : "DM"}  ${x.from.handle ? `@${x.from.handle}` : "?"}: ${x.snippet.replace(/\s+/g, " ")}\n    ${x.permalink}`);
      for (const s of r.skipped ?? []) io.out(`(@${s.workspace} not searched: ${s.reason.replace(/_/g, " ")})`);
      if (r.has_more && r.cursor) io.out(`… more: --cursor ${r.cursor}`);
      return 0;
    }
    case "export": {
      const { ws, room } = parseRoom(pos.shift());
      for await (const m of chat.exportRoom(ws, room)) io.out(JSON.stringify(m));
      return 0;
    }
    case "import": {
      const ws = need(pos.shift(), "import WS [FILE] [--channel C] [--no-create] [--no-attribution] [--dry-run] [--json]");
      const filePath = pos.shift();
      const ndjson = filePath ? new TextDecoder().decode((await readFile(filePath)).bytes) : await readStdin();
      const r = await chat.importExport(ws, ndjson, {
        ...(str("channel") ? { channel: str("channel") } : {}),
        ...(flags["no-create"] ? { createChannels: false } : {}),
        ...(flags["no-attribution"] ? { preserveAttribution: false } : {}),
        ...(flags["dry-run"] ? { dryRun: true } : {}),
      });
      if (flags.json) { json(r); return 0; }
      const ch = r.created_channels.length ? ` (created #${r.created_channels.join(", #")})` : "";
      io.out(`${r.dry_run ? "[dry-run] would import" : "imported"} ${r.imported} message(s) into @${r.workspace}${ch}; ${r.threads_restored} thread reply/replies restored`);
      return 0;
    }
    case "feed": {
      if (pos[0] === "revoke") {
        pos.shift();
        const ws = need(pos.shift(), "feed revoke WS ID"), id = need(pos.shift(), "feed revoke WS ID");
        await chat.revokeFeed(ws, id);
        io.out(`revoked ${id}`);
        return 0;
      }
      const usage = "feed ROOM [--thread ID] [--title T] | feed WS --inbox | feed WS --search QUERY";
      const ref = need(pos.shift(), usage);
      const o: Parameters<ChatClient["createFeed"]>[1] = {};
      let ws = ref;
      if (flags.inbox || flags.search) {
        if (ref.includes("/")) throw new Error(`usage: subetha chat ${usage}`);
        if (flags.search) { o.scope = "search"; o.query = need(str("search"), usage); } else o.scope = "inbox";
      }
      else {
        const r = parseRoom(ref);
        ws = r.ws;
        Object.assign(o, "channel" in r.room ? { channel: r.room.channel } : { dm: r.room.dm });
        if (str("thread")) o.thread = str("thread");
      }
      if (str("title")) o.title = str("title");
      const f = await chat.createFeed(ws, o);
      if (flags.json) { json(f); return 0; }
      io.out(`${f.title} (${f.id}); keep these URLs private, they read as you:`);
      for (const [k, v] of Object.entries(f.urls)) io.out(`  ${k.padEnd(4)} ${v}`);
      return 0;
    }
    case "feeds": {
      const ws = need(pos.shift(), "feeds WS [--all]");
      const r = await chat.feeds(ws, { all: !!flags.all });
      if (flags.json) { json(r); return 0; }
      for (const f of r.feeds) io.out(`${f.id}  ${f.scope.padEnd(6)} ${f.title}${f.revoked ? "  (revoked)" : ""}${f.last_read_at ? `  last read ${when(f.last_read_at)}` : ""}`);
      return 0;
    }
    case "webhook": {
      const action = pos.shift();
      if (action === "add") {
        const usage = "webhook add ROOM --incoming [--bot H] | webhook add ROOM --url URL [--slack] [--trigger W,…] [--kinds post,reply] [--bot H]";
        const { ws, room } = parseRoom(need(pos.shift(), usage));
        if (!("channel" in room)) throw new Error("webhooks belong to channels");
        const common = { channel: room.channel, ...(str("name") ? { name: str("name") } : {}), ...(str("bot") ? { bot: str("bot")!.replace(/^@/, "") } : {}) };
        const list = (k: string) => str(k)?.split(",").map((x) => x.trim()).filter(Boolean);
        const w = flags.incoming
          ? await chat.createWebhook(ws, { direction: "incoming", ...common })
          : await chat.createWebhook(ws, {
            direction: "outgoing", ...common, url: need(str("url"), usage), ...(flags.slack ? { format: "slack" as const } : {}),
            ...(list("trigger") ? { triggers: list("trigger") } : {}), ...(list("kinds") ? { kinds: list("kinds") as ("post" | "reply")[] } : {}),
          });
        if (flags.json) { json(w); return 0; }
        if (w.direction === "incoming") io.out(`${w.id}: POST Slack-format JSON to\n  ${w.url}\n(posts in #${w.channel} as @${w.bot}; the URL is shown once)`);
        else io.out(`${w.id}: #${w.channel} → ${w.url} (${w.format})\nsecret: ${w.secret}  (signs each delivery; shown once)`);
        return 0;
      }
      const ws = need(pos.shift(), "webhook delete|enable|disable|rotate WS ID"), id = need(pos.shift(), "webhook delete|enable|disable|rotate WS ID");
      if (action === "delete") { await chat.deleteWebhook(ws, id); io.out(`deleted ${id}`); return 0; }
      if (action !== "enable" && action !== "disable" && action !== "rotate") throw new Error("usage: subetha chat webhook add|delete|enable|disable|rotate …");
      const w = await chat.updateWebhook(ws, id, action === "rotate" ? { rotate: true } : { disabled: action === "disable" });
      if (flags.json) { json(w); return 0; }
      io.out(action === "rotate" ? (w.url ? `new URL: ${w.url}` : `new secret: ${w.secret}`) : `${action}d ${id}`);
      return 0;
    }
    case "webhooks": {
      const ws = need(pos.shift(), "webhooks WS [--channel C]");
      const r = await chat.webhooks(ws, str("channel")?.replace(/^#/, ""));
      if (flags.json) { json(r); return 0; }
      for (const w of r.webhooks) {
        const what = w.direction === "incoming" ? `→ #${w.channel} as @${w.bot}` : `#${w.channel} → ${w.url} (${w.format}${w.triggers?.length ? `, triggers ${w.triggers.join(" ")}` : ""})`;
        io.out(`${w.id}  ${w.direction.padEnd(8)} ${w.name}: ${what}${w.disabled ? "  [disabled]" : ""}${w.last_status ? `  last: ${w.last_status}` : ""}`);
      }
      return 0;
    }
    case "complete": {
      const ws = need(pos.shift(), "complete WS TEXT");
      const r = await chat.complete(ws, need(pos.join(" ") || undefined, "complete WS TEXT"));
      if (flags.json) { json(r); return 0; }
      for (const i of r.items) io.out(`${i.insert.trim().padEnd(24)} ${i.detail ?? ""}${i.description ? `  ${i.description}` : ""}`.trimEnd());
      return 0;
    }
    default:
      throw new Error(`unknown chat command: ${sub}\n\n${CHAT_HELP}`);
  }
}
