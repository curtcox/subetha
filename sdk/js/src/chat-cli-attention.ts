// `subetha chat` commands: unreads, read marks, levels, follows, reminders and scheduled posts.
import { parseRoom, parseWhen, when, type ChatCli } from "./chat-cli-shared.ts";

/** Runs `sub` if it is one of these commands; undefined if it isn't. */
export async function attentionCommands(sub: string | undefined, x: ChatCli): Promise<number | undefined> {
  const { chat, pos, flags, io, str, json, need } = x;
  switch (sub) {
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
  }
  return undefined;
}
