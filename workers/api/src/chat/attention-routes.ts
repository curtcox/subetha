// Chat REST routes for attention: unreads, levels, follows, reminders, Later, bookmarks and scheduled posts (spec/chat.md §8).
import type { Hono } from "hono";
import { parse, toPlainText } from "@subetha/sdk/chat";
import { ULID_RE } from "@subetha/sdk/protocol";
import { callerOf } from "../auth.ts";
import { topicStub } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { wsParam, body, roomTopic, roomName, messageId, type ChatRouteKit } from "./route-helpers.ts";
import type { C, Vars } from "../http.ts";
import type { Principal } from "../types.ts";

export function registerAttentionRoutes(app: Hono<Vars>, kit: ChatRouteKit) {
  const { meter, ws, member } = kit;
  /** The room a request names: `channel` (a name) or `dm` (an id), or null. */
  const namedRoom = (b: Record<string, unknown>): string | null =>
    typeof b.channel === "string" ? `c_${b.channel.replace(/^#/, "")}` : typeof b.dm === "string" ? `d_${b.dm.replace(/^~/, "")}` : null;
  /** A message the caller can read, and what a reminder or saved message about it says by default: how it starts. */
  const quoted = async (c: C, p: Principal, room: string, id: string): Promise<{ id: string; text: string }> => {
    const m = unwrap(await topicStub(c.env, `@${wsParam(c)}/${room}`).chatMessage(callerOf(p), id.toUpperCase()));
    const plain = [...(m.enc !== undefined ? "" : m.content_type === "text/plain" ? (m.message ?? "") : toPlainText(parse(m.message ?? "")))];
    const where = room.startsWith("c_") ? `#${room.slice(2)}` : "a direct message";
    return { id: m.id, text: !plain.length ? `A message in ${where}` : plain.length > 200 ? `${plain.slice(0, 199).join("")}…` : plain.join("") };
  };
  // ---------- attention: unreads, levels, follows, reminders, scheduled (spec/chat.md §8) ----------
  app.get("/v1/chat/:ws/me/unreads", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).unreads(id)));
  });

  const markRead = async (c: C) => {
    const { p, id } = await member(c);
    const b = await body(c);
    if (typeof b.id !== "string" || !ULID_RE.test(b.id)) throw new ApiError("bad_request", "id (the last message read) is required");
    if (b.thread !== undefined && b.thread !== null && (typeof b.thread !== "string" || !ULID_RE.test(b.thread))) throw new ApiError("bad_request", "thread must be a message id");
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).markRead(id, roomName(c, wsParam(c)), b.id, (b.thread as string | undefined) ?? null)));
  };
  app.put("/v1/chat/:ws/channels/:c/read", markRead);
  app.put("/v1/chat/:ws/dms/:dm/read", markRead);

  const setLevel = async (c: C) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).setLevel(id, roomName(c, wsParam(c)), b.level)));
  };
  app.put("/v1/chat/:ws/channels/:c/level", setLevel);
  app.put("/v1/chat/:ws/dms/:dm/level", setLevel);

  /** Follow state of the thread a message starts or belongs to. */
  const follow = (on: boolean | undefined) => async (c: C) => {
    const { p, id } = await member(c);
    const topic = roomTopic(c, wsParam(c));
    await meter(c, id, p, on === undefined ? "api_request" : "chat_change");
    const m = unwrap(await topicStub(c.env, topic).chatMessage(callerOf(p), messageId(c)));
    const root = m.thread ?? m.id;
    return c.json({ thread: root, ...unwrap(await ws(c).followThread(id, roomName(c, wsParam(c)), root, on)) });
  };
  app.get("/v1/chat/:ws/channels/:c/messages/:id/follow", follow(undefined));
  app.get("/v1/chat/:ws/dms/:dm/messages/:id/follow", follow(undefined));
  app.put("/v1/chat/:ws/channels/:c/messages/:id/follow", follow(true));
  app.put("/v1/chat/:ws/dms/:dm/messages/:id/follow", follow(true));
  app.delete("/v1/chat/:ws/channels/:c/messages/:id/follow", follow(false));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id/follow", follow(false));

  app.get("/v1/chat/:ws/me/reminders", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ reminders: unwrap(await ws(c).listReminders(id, c.req.query("all") === "1")) });
  });

  app.post("/v1/chat/:ws/me/reminders", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    const room = namedRoom(b);
    let text = b.text;
    let messageIdOf: string | null = null;
    if (b.message_id !== undefined) {
      if (!room || typeof b.message_id !== "string" || !ULID_RE.test(b.message_id)) throw new ApiError("bad_request", "message_id needs channel or dm");
      const m = await quoted(c, p, room, b.message_id);
      messageIdOf = m.id;
      if (text === undefined) text = m.text;
    }
    const target = b.to_channel === true ? "channel" : b.target;
    await meter(c, id, p, "scheduled_publish");
    return c.json(unwrap(await ws(c).addReminder(id, { at: b.at, in_s: b.in_s, text, room, message_id: messageIdOf, ...(target !== undefined ? { target } : {}) })), 201);
  });

  app.patch("/v1/chat/:ws/me/reminders/:rid", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).updateReminder(id, c.req.param("rid"), { at: b.at, in_s: b.in_s, text: b.text })));
  });

  app.delete("/v1/chat/:ws/me/reminders/:rid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).deleteReminder(id, c.req.param("rid"))));
  });

  /** Calendar apps fetch this with the credential in `?auth=` (spec §6.2). */
  app.get("/v1/chat/:ws/me/reminders.ics", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.body(unwrap(await ws(c).remindersCalendar(id)), 200, { "content-type": "text/calendar; charset=utf-8", "cache-control": "private, max-age=300" });
  });

  // Server-side "Later" list (saved messages, ^chat-app-compose).
  app.get("/v1/chat/:ws/me/later", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ items: unwrap(await ws(c).listLater(id, c.req.query("all") === "1")) });
  });

  app.post("/v1/chat/:ws/me/later", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    const room = namedRoom(b);
    if (!room || typeof b.message_id !== "string" || !ULID_RE.test(b.message_id)) {
      throw new ApiError("bad_request", "channel or dm and a valid message_id are required");
    }
    const m = await quoted(c, p, room, b.message_id);
    const text = typeof b.text === "string" ? b.text : m.text;
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).saveLater(id, { room, message_id: m.id, text })), 201);
  });

  app.patch("/v1/chat/:ws/me/later/:lid", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).updateLater(id, c.req.param("lid"), { status: b.status, text: b.text })));
  });

  app.delete("/v1/chat/:ws/me/later/:lid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).deleteLater(id, c.req.param("lid"))));
  });

  // Channel bookmarks (^chat-app-bookmarks-files).
  app.get("/v1/chat/:ws/channels/:c/bookmarks", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ bookmarks: unwrap(await ws(c).listBookmarks(id, `c_${c.req.param("c")}`)) });
  });

  app.post("/v1/chat/:ws/channels/:c/bookmarks", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).addBookmark(id, `c_${c.req.param("c")}`, { title: b.title, url: b.url })), 201);
  });

  app.delete("/v1/chat/:ws/channels/:c/bookmarks/:bid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).deleteBookmark(id, `c_${c.req.param("c")}`, c.req.param("bid"))));
  });

  app.get("/v1/chat/:ws/me/scheduled", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ scheduled: unwrap(await ws(c).listScheduled(id, c.req.query("all") === "1")) });
  });

  app.delete("/v1/chat/:ws/me/scheduled/:sid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).cancelScheduled(id, c.req.param("sid"))));
  });
}
