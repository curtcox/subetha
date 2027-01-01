// Turns written conversations into a room's history. Times are relative to when the demo starts,
// so the sample workspace always looks like this week's.
import { ulid } from "@subetha/sdk/protocol";
import { fileUrl } from "../relay/files.ts";
import { DemoRelay } from "../relay/relay.ts";
import { reactionCode } from "../relay/reactions.ts";
import { bareName, byHandle, type DemoRoom, type DemoWorkspace } from "../relay/state.ts";
import { drawnId, sampleFile } from "./files.ts";

export interface Line {
  /** `3d 09:12` (that many working days ago), `42m` ago, or `+3m` / `+20s` after the line before. */
  at: string;
  /** A handle, or "relay" for a system message. */
  by: string;
  /** In it, `[[mark]]` is a link to the message of that mark. */
  text: string;
  mark?: string;
  /** The mark of the thread's first message this replies to. */
  under?: string;
  /** A reply shown in the channel too. */
  also?: boolean;
  react?: Record<string, string>;
  files?: string[];
  pinned?: string;
  edited?: boolean;
}
export type Script = Record<string, Line[]>;

const MINUTE = 60_000;

/** When a line was said (ms). */
export function timeOf(at: string, now: number, before: number): number {
  const day = /^(\d+)d (\d\d):(\d\d)$/.exec(at);
  if (day) {
    const d = new Date(now);
    for (let left = Number(day[1]); left > 0;) {
      d.setDate(d.getDate() - 1);
      if (d.getDay() % 6) left--;
    }
    return d.setHours(Number(day[2]), Number(day[3]), 0, 0);
  }
  const ago = /^(\d+)m$/.exec(at);
  if (ago) return now - Number(ago[1]) * MINUTE;
  const after = /^\+(\d+)([ms])$/.exec(at);
  if (after) return before + Number(after[1]) * (after[2] === "m" ? MINUTE : 1000);
  throw new Error(`no such time: ${at}`);
}

/** Publishes a workspace's conversations, and notes the marked messages in the demo's state. */
export function tell(relay: DemoRelay, ws: DemoWorkspace, script: Script, now: number) {
  const lines: { room: DemoRoom; line: Line; at: number }[] = [];
  for (const [id, said] of Object.entries(script)) {
    const room = ws.rooms.find((r) => r.id === id);
    if (!room) throw new Error(`no room ${id}`);
    let at = 0;
    for (const line of said) {
      at = timeOf(line.at, now, at);
      if (at >= now) throw new Error(`${id}: "${line.text.slice(0, 40)}" would be said in the future`);
      lines.push({ room, line, at });
    }
  }
  lines.sort((a, b) => a.at - b.at);
  // Ids first: a message may point at a later one (an edit would add such a link).
  const { marks } = relay.state, ids = lines.map((l) => ulid(l.at)), links: Record<string, string> = {};
  lines.forEach(({ room, line }, i) => {
    if (!line.mark) return;
    if (marks[line.mark]) throw new Error(`two messages are marked ${line.mark}`);
    marks[line.mark] = ids[i]!;
    links[line.mark] = `#${bareName(room.id)}/${ids[i]!}`;
  });
  const known = <T>(map: Record<string, T>, name: string): T => map[name] ?? (() => { throw new Error(`nothing is marked ${name}`); })();

  lines.forEach(({ room, line, at }, i) => {
    const text = line.text.replace(/\[\[([^\]]+)\]\]/g, (_, mark: string) => known(links, mark));
    if (line.by === "relay") { relay.system(ws, room, text, { at }); return; }
    const by = byHandle(ws, line.by);
    if (!by) throw new Error(`no member @${line.by}`);
    const attachments = line.files?.map((name) => {
      const { file, about } = sampleFile(name), id = drawnId(name);
      relay.state.files[id] = file;
      return { ...about, url: fileUrl(id) };
    });
    const { message } = relay.post(ws, room, by, { id: ids[i]!, at, message: text, ...(line.under ? { thread: known(marks, line.under) } : {}), ...(line.also ? { broadcast: true } : {}), ...(attachments ? { attachments } : {}) });
    for (const [emoji, who] of Object.entries(line.react ?? {})) {
      const accounts = who.split(" ").map((h) => byHandle(ws, h)?.account ?? known<string>({}, h));
      message.reactions.push({ emoji: reactionCode(emoji), count: accounts.length, accounts });
    }
    if (line.pinned) { message.pinned_at = Math.floor(at / 1000) + 60; message.pinned_by = line.pinned; }
    if (line.edited) message.edited_at = Math.floor(at / 1000) + 240;
  });
}
