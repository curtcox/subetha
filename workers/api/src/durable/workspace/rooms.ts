// WorkspaceDO operations: channels, their membership, and direct messages.
import { CHANNEL_NAME_RE, dmTopic } from "@subetha/sdk/chat";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import type { ChatRole, MemberKind } from "../../chat/types.ts";
import { recordConsent, requireAccepted } from "../workspace-policy.ts";
import { chatLimits } from "../../chat/limits.ts";
import { forgetRoomKeys } from "../workspace-e2ee.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { MAX_ROOMS, ADMIN, type ChannelView, type ChannelChange, channelChangeNotice, type DmView, type RoomRow, text } from "./model.ts";
import * as policy from "./policy.ts";
import * as profile from "./profile.ts";

export async function createChannel(wdo: WorkspaceDO, actor: string, o: { name?: unknown; private?: unknown; public_read?: unknown; encrypted?: unknown; description?: unknown; topic_line?: unknown; guidelines?: unknown }): Promise<RpcResult<ChannelView>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    if (me.role === "guest") throw rpcError("forbidden", "guests can't create channels");
    if (typeof o.name !== "string" || !CHANNEL_NAME_RE.test(o.name)) throw rpcError("bad_request", "channel name must match [a-z]([a-z0-9_-]{0,60}[a-z0-9])?");
    if (o.private !== undefined && typeof o.private !== "boolean") throw rpcError("bad_request", "private must be a boolean");
    if (o.public_read !== undefined && typeof o.public_read !== "boolean") throw rpcError("bad_request", "public_read must be a boolean");
    if (o.encrypted !== undefined && typeof o.encrypted !== "boolean") throw rpcError("bad_request", "encrypted must be a boolean");
    // An encrypted channel's members are exactly the people added to it: they hold its key.
    if (o.encrypted && o.private === false) throw rpcError("bad_request", "an encrypted channel is private");
    const encrypted = o.encrypted === true;
    const priv = o.private === true || encrypted;
    const publicRead = o.public_read === true;
    if (publicRead && (priv || encrypted)) throw rpcError("bad_request", "a private or encrypted channel cannot be world-readable");
    const room = `c_${o.name}`;
    if (wdo.room(room)) throw rpcError("conflict", `#${o.name} already exists`);
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms").one().n >= MAX_ROOMS) throw rpcError("conflict", `this workspace has reached ${MAX_ROOMS} channels and DMs`);
    const description = o.description === undefined ? "" : text("description", o.description);
    const topicLine = o.topic_line === undefined ? "" : text("topic_line", o.topic_line);
    const guidelines = o.guidelines === undefined ? "" : text("guidelines", o.guidelines);
    await createTopicFor(wdo, room, "channel", () => {
      const now = Date.now();
      wdo.sql.exec("INSERT INTO rooms (room, kind, name, private, public_read, encrypted, description, topic_line, guidelines, created_by, created_at) VALUES (?, 'channel', ?, ?, ?, ?, ?, ?, ?, ?, ?)", room, o.name, priv ? 1 : 0, publicRead ? 1 : 0, encrypted ? 1 : 0, description, topicLine, guidelines, actor, now);
      wdo.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", room, actor, actor, now);
    });
    return wdo.channelView(me, wdo.room(room)!);
  });
}

/** Creates the room's topic, then records the room; a failure leaves no half-made room. */
async function createTopicFor(wdo: WorkspaceDO, room: string, kind: "channel" | "dm", record: () => void) {
  await wdo.createTopic(room, kind);
  wdo.storage.transactionSync(record);
  await wdo.syncRoom(room);
}

export async function listChannels(wdo: WorkspaceDO, actor: string): Promise<RpcResult<ChannelView[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    await policy.opLayer(wdo);
    return wdo.sql.exec<RoomRow>("SELECT * FROM rooms WHERE kind = 'channel' ORDER BY name").toArray().filter((r) => wdo.canSee(me, r)).map((r) => wdo.channelView(me, r));
  });
}

export async function getChannel(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<ChannelView>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    await policy.opLayer(wdo);
    return wdo.channelView(me, wdo.visibleChannel(me, name));
  });
}

/** Public metadata for a world-readable channel (unauthenticated callers and anonymous feeds). */
export async function publicChannel(wdo: WorkspaceDO, name: string): Promise<RpcResult<{ workspace: string; name: string; topic: string; description: string; topic_line: string; guidelines: string; archived: boolean; public_read: true }>> {
  return asResult(async () => {
    if (!wdo.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) throw rpcError("not_found", "no such channel");
    const r = wdo.room(`c_${name}`);
    if (!r || r.kind !== "channel" || !r.public_read || r.private || r.encrypted) throw rpcError("not_found", "no such public channel");
    return {
      workspace: wdo.info().workspace,
      name: r.name!,
      topic: wdo.topicOf(r.room),
      description: r.description,
      topic_line: r.topic_line,
      guidelines: r.guidelines,
      archived: !!r.archived,
      public_read: true as const,
    };
  });
}

/**
 * Channel resources (description, topic line, guidelines), archiving, privacy and end-to-end
 * encryption: its creator (the channel's owner) or an admin. Privacy and encryption changes are
 * announced in the channel (docs/chat-privacy.md says what each means and what changing it does):
 * - turning encryption on makes the channel private, turns off its feeds and webhooks, and makes
 *   the next member client make a new key for the current members; earlier messages stay as they
 *   were (in the clear on the relay);
 * - turning it off keeps the room's sealed keys so members can still read the encrypted history;
 *   new messages are in the clear;
 * - an encrypted channel stays private, and #general's privacy and encryption don't change.
 */
export async function updateChannel(wdo: WorkspaceDO, actor: string, name: string, patch: { description?: unknown; topic_line?: unknown; guidelines?: unknown; archived?: unknown; private?: unknown; public_read?: unknown; encrypted?: unknown }): Promise<RpcResult<ChannelView & { changed?: ChannelChange }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = wdo.visibleChannel(me, name);
    if (r.created_by !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only the channel's creator or an admin can change it");
    if (patch.archived !== undefined && typeof patch.archived !== "boolean") throw rpcError("bad_request", "archived must be a boolean");
    if (patch.private !== undefined && typeof patch.private !== "boolean") throw rpcError("bad_request", "private must be a boolean");
    if (patch.public_read !== undefined && typeof patch.public_read !== "boolean") throw rpcError("bad_request", "public_read must be a boolean");
    if (patch.encrypted !== undefined && typeof patch.encrypted !== "boolean") throw rpcError("bad_request", "encrypted must be a boolean");
    if (patch.archived === true && r.room === "c_general") throw rpcError("forbidden", "#general can't be archived");
    const wasPrivate = !!r.private, wasEncrypted = !!r.encrypted, wasPublicRead = !!r.public_read;
    const encrypted = patch.encrypted === undefined ? wasEncrypted : patch.encrypted;
    // Turning encryption on makes the channel private unless the request says otherwise (which it can't).
    const priv = patch.private === undefined ? (encrypted && !wasEncrypted ? true : wasPrivate) : patch.private;
    if (encrypted && !priv) throw rpcError("bad_request", wasEncrypted && patch.encrypted === undefined ? "an encrypted channel is private: turn encryption off first (\"encrypted\": false)" : "an encrypted channel is private", { code: "encrypted_is_private" });
    if (r.room === "c_general" && (priv !== wasPrivate || encrypted !== wasEncrypted)) throw rpcError("forbidden", "#general is everyone's channel: its privacy and encryption don't change");
    const publicRead = patch.public_read === undefined ? (priv || encrypted ? false : wasPublicRead) : patch.public_read;
    if (publicRead && (priv || encrypted)) throw rpcError("bad_request", "a private or encrypted channel cannot be world-readable");
    const next = {
      description: patch.description === undefined ? r.description : text("description", patch.description),
      topic_line: patch.topic_line === undefined ? r.topic_line : text("topic_line", patch.topic_line),
      guidelines: patch.guidelines === undefined ? r.guidelines : text("guidelines", patch.guidelines),
      archived: patch.archived === undefined ? r.archived : patch.archived ? 1 : 0,
    };
    const now = Date.now();
    const changed: ChannelChange = {};
    wdo.storage.transactionSync(() => {
      wdo.sql.exec("UPDATE rooms SET description = ?, topic_line = ?, guidelines = ?, archived = ? WHERE room = ?", next.description, next.topic_line, next.guidelines, next.archived, r.room);
      if (priv !== wasPrivate) {
        wdo.sql.exec("UPDATE rooms SET private = ? WHERE room = ?", priv ? 1 : 0, r.room);
        changed.private = priv;
      }
      if (publicRead !== wasPublicRead) {
        wdo.sql.exec("UPDATE rooms SET public_read = ? WHERE room = ?", publicRead ? 1 : 0, r.room);
        changed.public_read = publicRead;
      }
      if (encrypted !== wasEncrypted) {
        changed.encrypted = encrypted;
        if (encrypted) {
          // The next member client to open the room makes a new key for the members now in it;
          // copies sealed to anyone else (from an earlier encrypted period) go.
          wdo.sql.exec("UPDATE rooms SET encrypted = 1, key_reset_at = ?, encryption_changed_at = ?, encryption_changed_by = ? WHERE room = ?", now, now, actor, r.room);
          wdo.sql.exec("DELETE FROM room_keys WHERE room = ? AND account NOT IN (SELECT account FROM room_members WHERE room = ?)", r.room, r.room);
          // The relay can't read what feeds and webhooks would carry: they stop.
          changed.feeds_revoked = wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM feeds WHERE room = ? AND revoked = 0", r.room).one().n;
          wdo.sql.exec("UPDATE feeds SET revoked = 1 WHERE room = ? AND revoked = 0", r.room);
          changed.webhooks_disabled = wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhooks WHERE room = ? AND disabled = 0", r.room).one().n;
          wdo.sql.exec("UPDATE webhooks SET disabled = 1 WHERE room = ?", r.room);
          wdo.sql.exec("DELETE FROM hook_queue WHERE hook IN (SELECT id FROM webhooks WHERE room = ?)", r.room);
        } else {
          // Members keep reading the encrypted history with the keys they were sealed; no new key is made.
          wdo.sql.exec("UPDATE rooms SET encrypted = 0, key_reset_at = NULL, encryption_changed_at = ?, encryption_changed_by = ? WHERE room = ?", now, actor, r.room);
        }
      }
    });
    if (next.archived !== r.archived || changed.private !== undefined || changed.public_read !== undefined || changed.encrypted !== undefined) await wdo.syncRoom(r.room);
    if (changed.private !== undefined || changed.public_read !== undefined || changed.encrypted !== undefined) await policy.announce(wdo, r.room, channelChangeNotice(me.handle, changed, wasPrivate, `${wdo.env.BASE_URL}/docs/chat-privacy`), ["chat", "settings"]);
    const view = wdo.channelView(me, wdo.room(r.room)!);
    return Object.keys(changed).length ? { ...view, changed } : view;
  });
}

/** Deletes a channel and its history. Admins only; #general stays. */
export async function deleteChannel(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    const me = wdo.requireAdmin(actor);
    const r = wdo.visibleChannel(me, name);
    if (r.room === "c_general") throw rpcError("forbidden", "#general can't be deleted");
    await profile.dropTopic(wdo, r.room);
    for (const { name } of wdo.sql.exec<{ name: string }>("SELECT name FROM commands WHERE room = ?", r.room).toArray()) await profile.dropTopic(wdo, `k_${name}`);
    wdo.sql.exec("DELETE FROM commands WHERE room = ?", r.room);
    wdo.storage.transactionSync(() => {
      wdo.sql.exec("DELETE FROM room_members WHERE room = ?", r.room);
      wdo.sql.exec("DELETE FROM rooms WHERE room = ?", r.room);
      for (const t of ["room_prefs", "read_cursors", "room_log", "thread_follows", "notifications", "scheduled", "saved_later", "bookmarks", "room_keys"]) wdo.sql.exec(`DELETE FROM ${t} WHERE room = ?`, r.room);
      for (const t of ["policy", "consents"]) wdo.sql.exec(`DELETE FROM ${t} WHERE scope = ?`, r.room);
    });
    return { deleted: true as const };
  });
}

export async function channelMembers(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<{ handle: string; role: ChatRole; kind: MemberKind; joined_at: number }[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = wdo.visibleChannel(me, name);
    return wdo.sql.exec<{ handle: string; role: ChatRole; kind: MemberKind; joined_at: number }>(
      "SELECT m.handle, m.role, m.kind, rm.joined_at FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", r.room,
    ).toArray();
  });
}

/**
 * Adds a member to a channel (`handle` omitted: yourself, joining a public channel). Private
 * channels: any of their members may add others. Guests are added only by admins.
 */
export async function addChannelMember(wdo: WorkspaceDO, actor: string, name: string, handle?: string | null, accept?: unknown): Promise<RpcResult<{ added: true }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = wdo.room(`c_${name}`);
    if (!r) throw rpcError("not_found", `no channel #${name}`);
    const who = handle ? wdo.memberByHandle(handle) : me;
    const self = who.account === actor;
    if (r.private && !wdo.inRoom(r.room, actor)) throw rpcError("not_found", `no channel #${name}`);
    if (!r.private && !self && !wdo.canSee(me, r)) throw rpcError("not_found", `no channel #${name}`);
    if (self && me.role === "guest" && !wdo.inRoom(r.room, actor)) throw rpcError("forbidden", "guests are added to channels by admins");
    if (who.role === "guest" && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins add guests to channels");
    if (who.role === "guest") await policy.need(wdo, "guests", actor, r.room);
    await policy.opLayer(wdo);
    // Joining a channel yourself means accepting its opt-ins; someone added by others accepts later, or not.
    const accepted = self && !wdo.inRoom(r.room, actor) ? requireAccepted(policy.optIns(wdo, r.room), r.room, accept) : [];
    const now = Date.now();
    wdo.storage.transactionSync(() => {
      wdo.sql.exec("INSERT OR IGNORE INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", r.room, who.account, actor, now);
      for (const id of accepted) recordConsent(wdo.sql, who.account, r.room, id, now);
    });
    // The snapshot carries unanimity among the channel's members, so a join can change it.
    await wdo.syncRoom(r.room);
    return { added: true as const };
  });
}

/** Leave a channel, or (admins, and members of a private channel) remove someone from it. */
export async function removeChannelMember(wdo: WorkspaceDO, actor: string, name: string, handle?: string | null): Promise<RpcResult<{ removed: true }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = wdo.visibleChannel(me, name);
    const who = handle ? wdo.memberByHandle(handle) : me;
    if (who.account !== actor && !ADMIN.has(me.role)) throw rpcError("forbidden", "only admins remove others from a channel");
    if (r.room === "c_general" && who.role !== "guest") throw rpcError("forbidden", "everyone stays in #general");
    wdo.storage.transactionSync(() => {
      wdo.sql.exec("DELETE FROM room_members WHERE room = ? AND account = ?", r.room, who.account);
      // Their copies of the key go, and the next key the members make leaves them out.
      forgetRoomKeys(wdo.sql, r.room, who.account);
      if (r.encrypted) wdo.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE room = ?", Date.now(), r.room);
    });
    await wdo.syncRoom(r.room);
    return { removed: true as const };
  });
}

/** The DM topic shared by the caller and `handles` (1–31 others), created on first use. */
export async function openDm(wdo: WorkspaceDO, actor: string, handles: unknown, encrypted: unknown = false): Promise<RpcResult<DmView>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    if (!Array.isArray(handles) || handles.length > 31 || !handles.every((h) => typeof h === "string")) throw rpcError("bad_request", "members must be 0–31 member handles");
    const others = (handles as string[]).map((h) => wdo.memberByHandle(h));
    const accounts = [...new Set([actor, ...others.map((m) => m.account)])].sort();
    const ws = wdo.info().workspace;
    if (typeof encrypted !== "boolean") throw rpcError("bad_request", "encrypted must be a boolean");
    // An encrypted DM is another room with the same people (spec/chat.md §2).
    const topic = await dmTopic(ws, accounts, { encrypted });
    const room = topic.slice(topic.indexOf("/") + 1);
    if (!wdo.room(room)) {
      const L = chatLimits(wdo.env);
      if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms WHERE kind = 'dm' AND created_by = ? AND created_at > ?", actor, Date.now() - 86_400_000).one().n >= L.dmsPerDay) {
        throw rpcError("rate_limited", `at most ${L.dmsPerDay} new direct messages a day each`, { retry_after_s: 3600 });
      }
      if (me.role === "guest" && others.some((o) => o.role !== "guest" && !ADMIN.has(o.role))) {
        // Guests may DM admins and other guests only.
        throw rpcError("forbidden", "guests can only message admins");
      }
      await createTopicFor(wdo, room, "dm", () => {
        const now = Date.now();
        wdo.sql.exec("INSERT INTO rooms (room, kind, name, private, encrypted, created_by, created_at) VALUES (?, 'dm', NULL, 1, ?, ?, ?)", room, encrypted ? 1 : 0, actor, now);
        for (const a of accounts) wdo.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES (?, ?, ?, ?)", room, a, actor, now);
      });
    }
    return dmView(wdo, room);
  });
}

function dmView(wdo: WorkspaceDO, room: string): DmView {
  const r = wdo.room(room)!;
  const members = wdo.sql.exec<{ handle: string }>("SELECT m.handle FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", room).toArray().map((x) => x.handle);
  return { id: room.slice(2), topic: wdo.topicOf(room), members, created_at: r.created_at, encrypted: !!r.encrypted };
}

export async function listDms(wdo: WorkspaceDO, actor: string): Promise<RpcResult<DmView[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec<{ room: string }>("SELECT r.room FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE r.kind = 'dm' AND rm.account = ? ORDER BY r.created_at", actor).toArray().map((x) => dmView(wdo, x.room));
  });
}
