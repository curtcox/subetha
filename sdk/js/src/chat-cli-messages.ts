// `subetha chat` commands: posting, reading, editing, keys and devices, reactions, pins, tail, uploads and emoji.
import { type Envelope } from "./protocol/index.ts";
import { parseRoom, parseWhen, when, formatMessage, envLine, type ChatCli } from "./chat-cli-shared.ts";

/** Runs `sub` if it is one of these commands; undefined if it isn't. */
export async function messageCommands(sub: string | undefined, x: ChatCli): Promise<number | undefined> {
  const { client, chat, pos, flags, io, str, json, text, contentType, readFile, need, e2ee, encryptedRoom, opened } = x;
  switch (sub) {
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
  }
  return undefined;
}
