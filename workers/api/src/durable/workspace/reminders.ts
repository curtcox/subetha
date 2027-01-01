// WorkspaceDO operations on a schedule: reminders, scheduled posts, the server-side "Later" list,
// channel bookmarks, and the alarm that fires what is due.
import { NO_ROOM, type ChatRelay } from "../../chat/types.ts";
import { CHAT_MARKDOWN, type ChatReminder, type ChatScheduled, type ChatLaterItem } from "@subetha/sdk/chat";
import { ULID_RE, ulid, type Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { topicStub } from "../topic.ts";
import { accountOfKey } from "../../caller-key.ts";
import type { Caller } from "../../types.ts";
import { MAX_REMINDERS, MAX_SAVED_LATER, MAX_SCHEDULED, REASON_PRIORITY, laterView, reminderView, scheduledTime, scheduledView, messageUrl, nextDue, notificationTitle, remindersIcs } from "../workspace-attention.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { ADMIN, type InviteRow } from "./model.ts";
import * as attention from "./attention.ts";
import * as integrations from "./integrations.ts";
import * as members from "./members.ts";
import * as policy from "./policy.ts";

export async function rearm(wdo: WorkspaceDO) {
  const now = Math.floor(Date.now() / 1000);
  // Funded invites expire (their unclaimed credit goes back), and unpaid gifts are retried in a minute.
  const expires = wdo.sql.exec<{ due: number | null }>("SELECT MIN(expires) AS due FROM invites WHERE fund_micros > 0 AND settled = 0").one().due;
  // A second after it expires; one already overdue (its refund failed) is retried in a minute.
  const invites = expires === null ? null : expires < now ? now + 60 : expires + 1;
  const gifts = wdo.sql.exec("SELECT 1 FROM invite_gifts WHERE paid = 0 LIMIT 1").toArray().length ? now + 60 : null;
  const due = [nextDue(wdo.sql), wdo.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM hook_queue").one().due, invites, gifts]
    .reduce<number | null>((a, b) => (b === null ? a : a === null ? b : Math.min(a, b)), null);
  if (due === null) await wdo.storage.deleteAlarm();
  else await wdo.storage.setAlarm(Math.max(due * 1000, Date.now()));
}

export async function addReminder(wdo: WorkspaceDO, actor: string, o: { at?: unknown; in_s?: unknown; text?: unknown; room?: string | null; message_id?: string | null; target?: unknown }): Promise<RpcResult<ChatReminder>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const at = scheduledTime(o);
    if (typeof o.text !== "string" || !o.text.trim() || [...o.text].length > 1000) throw rpcError("bad_request", "text must be 1–1000 characters");
    const target: "inbox" | "channel" = o.target === undefined || o.target === "inbox" ? "inbox" : o.target === "channel" ? "channel" : (() => { throw rpcError("bad_request", "target must be inbox or channel"); })();
    if (o.room) attention.readableRoom(wdo, me, o.room);
    if (target === "channel") {
      if (!o.room || !o.room.startsWith("c_")) throw rpcError("bad_request", "channel reminders require a channel");
      const ch = wdo.room(o.room);
      if (!ch || ch.archived) throw rpcError("conflict", "channel is archived");
      await policy.need(wdo, "reminders_to_channel", actor, o.room);
    }
    if (o.message_id && (!o.room || !ULID_RE.test(o.message_id))) throw rpcError("bad_request", "message_id needs its room");
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM reminders WHERE account = ? AND state = 'pending'", actor).one().n >= MAX_REMINDERS) throw rpcError("conflict", `at most ${MAX_REMINDERS} pending reminders`);
    const id = `rem_${ulid()}`;
    const now = Math.floor(Date.now() / 1000);
    wdo.sql.exec("INSERT INTO reminders (id, account, at, text, room, message_id, target, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')", id, actor, at, o.text, o.room ?? null, o.message_id?.toUpperCase() ?? null, target, now);
    await rearm(wdo);
    return reminderView(wdo.sql.exec("SELECT * FROM reminders WHERE id = ?", id).one());
  });
}

export async function listReminders(wdo: WorkspaceDO, actor: string, all = false): Promise<RpcResult<ChatReminder[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec(`SELECT * FROM reminders WHERE account = ? ${all ? "" : "AND state = 'pending'"} ORDER BY at`, actor).toArray().map(reminderView);
  });
}

/** Changes a reminder's text or time; a new time on a fired reminder snoozes it (pending again). */
export async function updateReminder(wdo: WorkspaceDO, actor: string, id: string, patch: { at?: unknown; in_s?: unknown; text?: unknown }): Promise<RpcResult<ChatReminder>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    const r = wdo.sql.exec("SELECT * FROM reminders WHERE id = ? AND account = ?", id, actor).toArray()[0];
    if (!r) throw rpcError("not_found", "no such reminder");
    if (patch.text !== undefined && (typeof patch.text !== "string" || !patch.text.trim() || [...patch.text].length > 1000)) throw rpcError("bad_request", "text must be 1–1000 characters");
    const at = patch.at !== undefined || patch.in_s !== undefined ? scheduledTime(patch) : (r.at as number);
    const state = patch.at !== undefined || patch.in_s !== undefined ? "pending" : (r.state as string);
    wdo.sql.exec("UPDATE reminders SET at = ?, text = ?, state = ?, fired_at = CASE WHEN ? = 'pending' THEN NULL ELSE fired_at END WHERE id = ?", at, (patch.text as string | undefined) ?? (r.text as string), state, state, id);
    await rearm(wdo);
    return reminderView(wdo.sql.exec("SELECT * FROM reminders WHERE id = ?", id).one());
  });
}

export async function deleteReminder(wdo: WorkspaceDO, actor: string, id: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    if (!wdo.sql.exec("SELECT 1 FROM reminders WHERE id = ? AND account = ?", id, actor).toArray().length) throw rpcError("not_found", "no such reminder");
    wdo.sql.exec("DELETE FROM reminders WHERE id = ?", id);
    await rearm(wdo);
    return { deleted: true as const };
  });
}

/** The member's pending reminders as an iCalendar feed. */
export async function remindersCalendar(wdo: WorkspaceDO, actor: string): Promise<RpcResult<string>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    const ws = wdo.info().workspace;
    const list = wdo.sql.exec("SELECT * FROM reminders WHERE account = ? AND state = 'pending' ORDER BY at", actor).toArray().map(reminderView);
    return remindersIcs(ws, list, (r) => (r.room && r.message_id ? messageUrl(wdo.env.BASE_URL, ws, r.room, r.message_id) : r.room ? `${wdo.env.BASE_URL}/chat/@${ws}/${r.room.startsWith("c_") ? r.room.slice(2) : `~${r.room.slice(2)}`}` : null));
  });
}

export async function listLater(wdo: WorkspaceDO, actor: string, all = false): Promise<RpcResult<ChatLaterItem[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec(
      `SELECT * FROM saved_later WHERE account = ? ${all ? "" : "AND status = 'open'"} ORDER BY created_at DESC`,
      actor,
    ).toArray().map(laterView);
  });
}

export async function saveLater(wdo: WorkspaceDO, actor: string, o: { room: string; message_id: string; text?: string | null }): Promise<RpcResult<ChatLaterItem>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    attention.readableRoom(wdo, me, o.room);
    const mid = o.message_id.toUpperCase();
    const text = typeof o.text === "string" && o.text.trim() ? [...o.text.trim()].slice(0, 500).join("") : null;
    const now = Math.floor(Date.now() / 1000);
    const existing = wdo.sql.exec("SELECT * FROM saved_later WHERE account = ? AND room = ? AND message_id = ?", actor, o.room, mid).toArray()[0];
    if (existing) {
      wdo.sql.exec("UPDATE saved_later SET status = 'open', text = COALESCE(?, text), updated_at = ? WHERE id = ?", text, now, existing.id);
      return laterView(wdo.sql.exec("SELECT * FROM saved_later WHERE id = ?", existing.id).one());
    }
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM saved_later WHERE account = ?", actor).one().n >= MAX_SAVED_LATER) {
      throw rpcError("conflict", `at most ${MAX_SAVED_LATER} saved items`);
    }
    const id = `lat_${ulid().toLowerCase()}`;
    wdo.sql.exec("INSERT INTO saved_later (id, account, room, message_id, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)", id, actor, o.room, mid, text, now, now);
    return laterView(wdo.sql.exec("SELECT * FROM saved_later WHERE id = ?", id).one());
  });
}

export async function updateLater(wdo: WorkspaceDO, actor: string, id: string, patch: { status?: unknown; text?: unknown }): Promise<RpcResult<ChatLaterItem>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    const r = wdo.sql.exec("SELECT * FROM saved_later WHERE id = ? AND account = ?", id, actor).toArray()[0];
    if (!r) throw rpcError("not_found", "no such saved item");
    let status = r.status as string;
    if (patch.status !== undefined) {
      if (patch.status !== "open" && patch.status !== "done") throw rpcError("bad_request", "status must be open or done");
      status = patch.status;
    }
    let text = (r.text as string | null) ?? null;
    if (patch.text !== undefined) {
      if (patch.text === null) text = null;
      else if (typeof patch.text === "string") text = [...patch.text.trim()].slice(0, 500).join("") || null;
      else throw rpcError("bad_request", "text must be a string or null");
    }
    const now = Math.floor(Date.now() / 1000);
    wdo.sql.exec("UPDATE saved_later SET status = ?, text = ?, updated_at = ? WHERE id = ?", status, text, now, id);
    return laterView(wdo.sql.exec("SELECT * FROM saved_later WHERE id = ?", id).one());
  });
}

export async function deleteLater(wdo: WorkspaceDO, actor: string, id: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    if (!wdo.sql.exec("SELECT 1 FROM saved_later WHERE id = ? AND account = ?", id, actor).toArray().length) throw rpcError("not_found", "no such saved item");
    wdo.sql.exec("DELETE FROM saved_later WHERE id = ?", id);
    return { deleted: true as const };
  });
}

function bookmarkView(wdo: WorkspaceDO, r: Record<string, SqlStorageValue>) {
  const adder = r.added_by ? wdo.member(r.added_by as string)?.handle ?? null : null;
  return {
    id: r.id as string,
    room: r.room as string,
    title: r.title as string,
    url: r.url as string,
    added_by: adder,
    created_at: r.created_at as number,
  };
}

export async function listBookmarks(wdo: WorkspaceDO, actor: string, room: string): Promise<RpcResult<{ id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    attention.readableRoom(wdo, me, room);
    return wdo.sql.exec("SELECT * FROM bookmarks WHERE room = ? ORDER BY created_at ASC", room).toArray().map((r) => bookmarkView(wdo, r));
  });
}

export async function addBookmark(wdo: WorkspaceDO, actor: string, room: string, o: { title?: unknown; url?: unknown }): Promise<RpcResult<{ id: string; room: string; title: string; url: string; added_by: string | null; created_at: number }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = attention.readableRoom(wdo, me, room);
    if (r.archived) throw rpcError("conflict", "channel is archived");
    if (me.role === "guest" || me.role === "bot") throw rpcError("forbidden", "members and admins can add bookmarks");
    const title = typeof o.title === "string" ? o.title.trim() : "";
    if (!title || [...title].length > 120) throw rpcError("bad_request", "title must be 1–120 characters");
    const rawUrl = typeof o.url === "string" ? o.url.trim() : "";
    const safe = rawUrl.startsWith("/chat/")
      ? rawUrl
      : (() => { try { const u = new URL(rawUrl); return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null; } catch { return null; } })();
    if (!safe || safe.length > 2048) throw rpcError("bad_request", "url must be http(s) or a /chat/ path");
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM bookmarks WHERE room = ?", room).one().n >= 50) {
      throw rpcError("conflict", "at most 50 bookmarks per channel");
    }
    const id = `bmk_${ulid().toLowerCase()}`;
    const now = Math.floor(Date.now() / 1000);
    wdo.sql.exec("INSERT INTO bookmarks (id, room, title, url, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, room, title, safe, actor, now);
    return bookmarkView(wdo, wdo.sql.exec("SELECT * FROM bookmarks WHERE id = ?", id).one());
  });
}

export async function deleteBookmark(wdo: WorkspaceDO, actor: string, room: string, id: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = attention.readableRoom(wdo, me, room);
    const row = wdo.sql.exec("SELECT * FROM bookmarks WHERE id = ? AND room = ?", id, room).toArray()[0];
    if (!row) throw rpcError("not_found", "no such bookmark");
    if (row.added_by !== actor && !ADMIN.has(me.role) && r.created_by !== actor) {
      throw rpcError("forbidden", "only the author, channel creator or a workspace admin can remove this bookmark");
    }
    wdo.sql.exec("DELETE FROM bookmarks WHERE id = ?", id);
    return { deleted: true as const };
  });
}

/** Holds a post (already checked by a dry run) to publish as its author at `at`. */
export async function schedulePost(wdo: WorkspaceDO, actor: string, o: { room: string; at?: unknown; in_s?: unknown; envelope: Envelope }): Promise<RpcResult<ChatScheduled>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    attention.readableRoom(wdo, me, o.room);
    await policy.need(wdo, "scheduled_messages", actor, o.room);
    const at = scheduledTime(o);
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM scheduled WHERE account = ? AND state = 'pending'", actor).one().n >= MAX_SCHEDULED) throw rpcError("conflict", `at most ${MAX_SCHEDULED} scheduled messages`);
    const id = `sched_${ulid()}`;
    wdo.sql.exec("INSERT INTO scheduled (id, account, room, at, body, created_at, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')", id, actor, o.room, at, JSON.stringify(o.envelope), Math.floor(Date.now() / 1000));
    await rearm(wdo);
    return scheduledView(wdo.sql.exec("SELECT * FROM scheduled WHERE id = ?", id).one());
  });
}

export async function listScheduled(wdo: WorkspaceDO, actor: string, all = false): Promise<RpcResult<ChatScheduled[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec(`SELECT * FROM scheduled WHERE account = ? ${all ? "" : "AND state = 'pending'"} ORDER BY at`, actor).toArray().map(scheduledView);
  });
}

export async function cancelScheduled(wdo: WorkspaceDO, actor: string, id: string): Promise<RpcResult<ChatScheduled>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    const r = wdo.sql.exec("SELECT * FROM scheduled WHERE id = ? AND account = ?", id, actor).toArray()[0];
    if (!r) throw rpcError("not_found", "no such scheduled message");
    if (r.state !== "pending") throw rpcError("conflict", `already ${r.state as string}`);
    wdo.sql.exec("UPDATE scheduled SET state = 'canceled' WHERE id = ?", id);
    await rearm(wdo);
    return scheduledView(wdo.sql.exec("SELECT * FROM scheduled WHERE id = ?", id).one());
  });
}

/** Fires due reminders (to the member's inbox) and publishes due scheduled posts (as their authors). */
export async function alarm(wdo: WorkspaceDO) {
  if (!wdo.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return;
  const now = Math.floor(Date.now() / 1000);
  const ws = wdo.info().workspace;
  await members.payGifts(wdo);
  for (const r of wdo.sql.exec<InviteRow>("SELECT * FROM invites WHERE fund_micros > 0 AND settled = 0 AND expires < ? LIMIT 50", now).toArray()) {
    await members.settleInvite(wdo, r).catch((e) => console.error("chat invite refund", r.id, e));
  }
  for (const r of wdo.sql.exec("SELECT * FROM reminders WHERE state = 'pending' AND at <= ? ORDER BY at LIMIT 50", now).toArray()) {
    const m = wdo.member(r.account as string);
    wdo.sql.exec("UPDATE reminders SET state = 'fired', fired_at = ? WHERE id = ?", now, r.id);
    if (!m) continue;
    const room = r.room as string | null, msg = r.message_id as string | null;
    const target = r.target === "channel" ? "channel" : "inbox";
    if (target === "channel" && room && room.startsWith("c_")) {
      let error: string | null = null;
      try {
        const ch = wdo.room(room);
        if (!ch || ch.archived) throw new Error("channel is archived");
        await policy.need(wdo, "reminders_to_channel", m.account, room);
        const topic = wdo.topicOf(room);
        const caller: Caller = { accountId: accountOfKey(m.account), member: m.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
        const envelope: Envelope = {
          topic,
          message: `Reminder: ${r.text as string}`,
          content_type: CHAT_MARKDOWN,
          tags: ["chat", "reminder"],
          chat: { v: 1, kind: "post" },
        };
        const pub = await topicStub(wdo.env, topic).publish({ envelope, caller, autoCreateOwner: null, mustExist: NO_ROOM, relay: { as: "scheduled" } satisfies ChatRelay, idempotencyKey: `crem:${r.id as string}:${r.at as number}`, bodyHash: r.id as string, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null } });
        if (pub.ok) {
          if (pub.value.message.id) wdo.sql.exec("UPDATE reminders SET inbox_id = ? WHERE id = ?", pub.value.message.id, r.id);
        } else {
          error = pub.error.message ?? pub.error.code;
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (error !== null) {
        await attention.publishToInbox(wdo, m, {
          title: `Your channel reminder to #${room.slice(2)} wasn't posted`,
          message: `${r.text as string} (${error})`,
          content_type: "text/plain",
          priority: REASON_PRIORITY.reminder,
          tags: ["chat", "reminder", "warning"],
          chat: { v: 1, kind: "notify", reason: "reminder", reminder: r.id as string, room },
        }, `r:${r.id as string}:${r.at as number}`, await policy.paidFor(wdo, m.account, wdo.room(room) ? room : null)).catch((e) => console.error("chat channel reminder notice", r.id, e));
      }
      continue;
    }
    try {
      const inboxId = await attention.publishToInbox(wdo, m, {
        title: notificationTitle("reminder", undefined, room ?? ""), message: r.text as string, content_type: "text/plain", priority: REASON_PRIORITY.reminder, tags: ["chat", "reminder"],
        ...(room ? { click: msg ? messageUrl(wdo.env.BASE_URL, ws, room, msg) : `${wdo.env.BASE_URL}/chat/@${ws}/${room.startsWith("c_") ? room.slice(2) : `~${room.slice(2)}`}` } : {}),
        chat: { v: 1, kind: "notify", reason: "reminder", reminder: r.id as string, ...(room ? { room } : {}), ...(msg ? { target: msg } : {}) },
      }, `r:${r.id as string}:${r.at as number}`, await policy.paidFor(wdo, m.account, room && wdo.room(room) ? room : null));
      if (inboxId) {
        wdo.sql.exec("UPDATE reminders SET inbox_id = ? WHERE id = ?", inboxId, r.id);
        wdo.sql.exec("INSERT OR IGNORE INTO notifications (account, inbox_id, room, message_id, thread, reason, time) VALUES (?, ?, ?, ?, NULL, 'reminder', ?)", m.account, inboxId, room ?? "", msg ?? "", now);
      }
    } catch (e) {
      console.error("chat reminder", r.id, e);
    }
  }
  for (const s of wdo.sql.exec("SELECT * FROM scheduled WHERE state = 'pending' AND at <= ? ORDER BY at LIMIT 20", now).toArray()) {
    const id = s.id as string;
    const m = wdo.member(s.account as string);
    // A retried alarm publishes again with the same idempotency key, so nothing posts twice.
    if (!m) { wdo.sql.exec("UPDATE scheduled SET state = 'failed', error = 'no longer a member' WHERE id = ?", id); continue; }
    const envelope = JSON.parse(s.body as string) as Envelope;
    const caller: Caller = { accountId: accountOfKey(m.account), member: m.account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    let error: string | null = null;
    try {
      const r = await topicStub(wdo.env, envelope.topic).publish({ envelope, caller, autoCreateOwner: null, mustExist: NO_ROOM, relay: { as: "scheduled" } satisfies ChatRelay, idempotencyKey: `sched:${id}`, bodyHash: id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null } });
      if (r.ok) wdo.sql.exec("UPDATE scheduled SET state = 'sent', message_id = ? WHERE id = ?", r.value.message.id ?? null, id);
      else error = r.error.message ?? r.error.code;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (error !== null) {
      wdo.sql.exec("UPDATE scheduled SET state = 'failed', error = ? WHERE id = ?", error, id);
      const room = s.room as string;
      await attention.publishToInbox(wdo, m, {
        title: `Your scheduled message to ${room.startsWith("c_") ? `#${room.slice(2)}` : "a direct message"} wasn't sent`, message: error, content_type: "text/plain",
        priority: 4, tags: ["chat", "scheduled", "warning"], chat: { v: 1, kind: "notify", reason: "scheduled", room, scheduled: id },
      }, `s:${id}`, await policy.paidFor(wdo, m.account, wdo.room(room) ? room : null)).catch((e) => console.error("chat scheduled notice", id, e));
    }
  }
  await integrations.deliverHooks(wdo);
}
