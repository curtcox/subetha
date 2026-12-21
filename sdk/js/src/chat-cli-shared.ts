// Shared parts of `subetha chat` (chat-cli.ts): flags, room and time parsing, message formatting, and the command context.
import { ChatClient, type ChatMessage, type ChatRoom } from "./chat/client.ts";
import { ChatEncryption } from "./chat/e2ee.ts";
import { SubEthaError, type SubEtha } from "./client.ts";
import { deviceKeyFromSeed, type Envelope } from "./protocol/index.ts";

export type Flags = Record<string, string | true>;
export interface ChatIo {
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
export function durationS(s: string): number {
  const w = parseWhen(s);
  if (!("in_s" in w)) throw new Error(`expected a duration like 12h or 7d, got ${JSON.stringify(s)}`);
  return w.in_s;
}
export const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

/** WHEN: `30s`, `10m`, `2h`, `1d`, an RFC 3339 time or Unix seconds. */
export function parseWhen(s: string | undefined): { in_s: number } | { at: number | string } {
  const d = s ? /^(\d+)([smhd])$/.exec(s) : null;
  if (d) return { in_s: Number(d[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[d[2] as "s"] };
  if (s && /^\d{9,}$/.test(s)) return { at: Number(s) };
  if (s && !Number.isNaN(Date.parse(s))) return { at: s };
  throw new Error(`expected a time like 30m, 2h, 1d or 2026-12-24T09:00:00Z, got ${JSON.stringify(s ?? "")}`);
}

export const when = (t: number) => new Date(t * 1000).toISOString().replace(/:\d{2}\.\d{3}Z$/, "Z").replace("T", " ");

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

export function envLine(e: Envelope): string {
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


/** What every `subetha chat` command group shares: the chat client, flags, output and helpers. */
export function chatCli(client: SubEtha, pos: string[], flags: Flags, io: ChatIo, readStdin: () => Promise<string>) {
  const chat = new ChatClient(client);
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
  return { client, readStdin, chat, pos, flags, io, str, json, text, contentType, readFile, accept, target, need, e2ee, encryptedRoom, opened };
}

export type ChatCli = ReturnType<typeof chatCli>;
