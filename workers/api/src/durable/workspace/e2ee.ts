// WorkspaceDO operations for end-to-end encrypted rooms (spec/chat.md §5.1): chat devices,
// bridge devices, wrapped room keys and the key log.
import type { ChatDevice, ChatRoomKeys, ChatMember } from "@subetha/sdk/chat";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { MAX_CHAT_DEVICES, appendKeyLog, checkDeviceProof, checkWrappedKeys, pruneRoomKids, readKeyLog, type KeyLogHead } from "../workspace-e2ee.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { type RoomRow, text } from "./model.ts";

/** Registers one of the caller's devices for encrypted rooms, with its signature as proof of holding the key. */
export async function addChatDevice(wdo: WorkspaceDO, actor: string, o: { device?: unknown; proof?: unknown; name?: unknown }): Promise<RpcResult<ChatDevice>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    const device = await checkDeviceProof(wdo.info().workspace, actor, o.device, o.proof);
    const name = o.name === undefined ? "" : text("name", o.name);
    const known = wdo.sql.exec("SELECT 1 FROM chat_devices WHERE account = ? AND device = ?", actor, device).toArray().length > 0;
    if (!known && wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_devices WHERE account = ?", actor).one().n >= MAX_CHAT_DEVICES) {
      throw rpcError("conflict", `at most ${MAX_CHAT_DEVICES} devices each: remove one first`);
    }
    const now = Date.now();
    wdo.sql.exec("INSERT INTO chat_devices (account, device, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account, device) DO UPDATE SET name = excluded.name", actor, device, name, now);
    if (!known) await appendKeyLog(wdo.sql, { action: "device.add", actor, account: actor, device, detail: name || null, time: now });
    return wdo.sql.exec<Pick<ChatDevice, keyof ChatDevice>>("SELECT device, name, created_at FROM chat_devices WHERE account = ? AND device = ?", actor, device).one();
  });
}

export async function listChatDevices(wdo: WorkspaceDO, actor: string): Promise<RpcResult<ChatDevice[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec<Pick<ChatDevice, keyof ChatDevice>>("SELECT device, name, created_at FROM chat_devices WHERE account = ? ORDER BY created_at", actor).toArray();
  });
}

/**
 * Takes a device out of the key directory: its sealed keys go, and every encrypted room it held a
 * key for rotates (the next member client to get ready makes a new key that leaves it out), because
 * it saw those rooms' keys. Older messages stay readable to members.
 */
async function dropDevice(wdo: WorkspaceDO, account: string, device: string, action: "device.remove" | "bridge.remove"): Promise<string[]> {
  const rooms = wdo.sql.exec<{ room: string }>("SELECT DISTINCT room FROM room_keys WHERE account = ? AND device = ?", account, device).toArray().map((r) => r.room);
  const now = Date.now();
  wdo.storage.transactionSync(() => {
    wdo.sql.exec("DELETE FROM chat_devices WHERE account = ? AND device = ?", account, device);
    wdo.sql.exec("DELETE FROM room_keys WHERE account = ? AND device = ?", account, device);
    for (const room of rooms) wdo.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE room = ? AND encrypted = 1", now, room);
  });
  await appendKeyLog(wdo.sql, { action, actor: account, account, device, detail: rooms.length ? `rotated:${rooms.join(",")}` : null, time: now });
  return rooms;
}

/** Removes one of the caller's devices, such as a lost one. */
export async function removeChatDevice(wdo: WorkspaceDO, actor: string, device: string): Promise<RpcResult<{ removed: true }>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    if (!wdo.sql.exec("SELECT 1 FROM chat_devices WHERE account = ? AND device = ?", actor, device).toArray().length) throw rpcError("not_found", "no such device");
    await dropDevice(wdo, actor, device, "device.remove");
    return { removed: true as const };
  });
}

/**
 * Registers a chat bridge's device for a member (chat/bridges.ts): the member approved it from
 * its own session and the bridge proved it holds the key, so no registration proof is needed here.
 */
export async function addBridgeDevice(wdo: WorkspaceDO, actor: string, device: string, name: string): Promise<RpcResult<ChatDevice>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    const known = wdo.sql.exec("SELECT 1 FROM chat_devices WHERE account = ? AND device = ?", actor, device).toArray().length > 0;
    if (!known && wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_devices WHERE account = ?", actor).one().n >= MAX_CHAT_DEVICES) {
      throw rpcError("conflict", `at most ${MAX_CHAT_DEVICES} devices each: remove one first`);
    }
    const now = Date.now();
    wdo.sql.exec("INSERT INTO chat_devices (account, device, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(account, device) DO UPDATE SET name = excluded.name", actor, device, name.slice(0, 80), now);
    if (!known) await appendKeyLog(wdo.sql, { action: "bridge.add", actor, account: actor, device, detail: name.slice(0, 80) || null, time: now });
    return wdo.sql.exec<Pick<ChatDevice, keyof ChatDevice>>("SELECT device, name, created_at FROM chat_devices WHERE account = ? AND device = ?", actor, device).one();
  });
}

/** Removes a revoked bridge's device, whether or not the member is still here (it may have left). */
export async function removeBridgeDevice(wdo: WorkspaceDO, account: string, device: string): Promise<{ rotated: string[] }> {
  if (!wdo.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return { rotated: [] };
  return { rotated: await dropDevice(wdo, account, device, "bridge.remove") };
}

/** Whether a room is end-to-end encrypted (false for no such room). */
export async function isEncrypted(wdo: WorkspaceDO, room: string): Promise<boolean> {
  return !!wdo.room(room)?.encrypted;
}

/** An encrypted room the actor is in. */
function encryptedRoom(wdo: WorkspaceDO, me: ChatMember, room: string): RoomRow {
  const r = wdo.room(room);
  if (!r || !wdo.inRoom(room, me.account)) throw rpcError("not_found", room.startsWith("c_") ? `no channel #${room.slice(2)}` : "no such DM");
  // A room whose encryption was turned off keeps its keys, for reading its encrypted history.
  if (!r.encrypted && r.encryption_changed_at === null) throw rpcError("bad_request", "this room isn't end-to-end encrypted");
  return r;
}

/** The room's keys sealed to the caller's devices, and everyone's devices to seal keys to. */
export async function roomKeys(wdo: WorkspaceDO, actor: string, room: string): Promise<RpcResult<ChatRoomKeys>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = encryptedRoom(wdo, me, room);
    const keys = wdo.sql.exec<{ wrapped: string; by: string; created_at: number }>(
      "SELECT k.wrapped, k.by, k.created_at FROM room_keys k JOIN chat_devices d ON d.account = k.account AND d.device = k.device WHERE k.room = ? AND k.account = ? ORDER BY k.created_at DESC", r.room, actor,
    ).toArray().map((k): ChatRoomKeys["keys"][number] => ({ ...JSON.parse(k.wrapped), by: wdo.member(k.by)?.handle ?? null, created_at: k.created_at }));
    const devs = wdo.sql.exec<{ handle: string; device: string; name: string }>(
      "SELECT m.handle, d.device, d.name FROM room_members rm JOIN members m ON m.account = rm.account JOIN chat_devices d ON d.account = rm.account WHERE rm.room = ? ORDER BY m.handle, d.created_at", r.room,
    ).toArray();
    const held = new Map<string, string[]>();
    for (const k of wdo.sql.exec<{ device: string; kid: string }>("SELECT device, kid FROM room_keys WHERE room = ? ORDER BY created_at", r.room).toArray()) held.set(k.device, [...(held.get(k.device) ?? []), k.kid]);
    const members = new Map<string, ChatRoomKeys["members"][number]>();
    for (const h of wdo.sql.exec<{ handle: string }>("SELECT m.handle FROM room_members rm JOIN members m ON m.account = rm.account WHERE rm.room = ? ORDER BY m.handle", r.room).toArray()) members.set(h.handle, { handle: h.handle, devices: [] });
    for (const d of devs) members.get(d.handle)?.devices.push({ device: d.device, name: d.name, kids: held.get(d.device) ?? [] });
    return { room: r.room, topic: wdo.topicOf(r.room), rotate_after: r.key_reset_at, keys, members: [...members.values()], ...(r.encrypted ? {} : { encrypted: false }) };
  });
}

/** Stores keys a member sealed to room members' devices (the relay can't open them). */
export async function putRoomKeys(wdo: WorkspaceDO, actor: string, room: string, keys: unknown): Promise<RpcResult<{ stored: number }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = encryptedRoom(wdo, me, room);
    const list = checkWrappedKeys(keys, wdo.topicOf(r.room));
    const owners = new Map(wdo.sql.exec<{ account: string; device: string }>(
      "SELECT d.account, d.device FROM chat_devices d JOIN room_members rm ON rm.account = d.account WHERE rm.room = ?", r.room,
    ).toArray().map((d) => [d.device, d.account]));
    list.forEach((k, i) => { if (!owners.has(k.to)) throw rpcError("forbidden", `keys[${i}] is sealed to ${k.to}, which isn't a device of a member of this room`); });
    const now = Date.now();
    wdo.storage.transactionSync(() => {
      for (const k of list) {
        wdo.sql.exec("INSERT INTO room_keys (room, kid, device, account, wrapped, by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(room, kid, device) DO UPDATE SET wrapped = excluded.wrapped, by = excluded.by, created_at = excluded.created_at",
          r.room, k.kid, k.to, owners.get(k.to)!, JSON.stringify(k), actor, now);
      }
      pruneRoomKids(wdo.sql, r.room);
    });
    const kids = [...new Set(list.map((k) => k.kid))].sort();
    const targets = [...new Set(list.map((k) => k.to))].sort();
    await appendKeyLog(wdo.sql, { action: "room.keys", actor, account: actor, room: r.room, detail: `kids=${kids.join(",")};devices=${targets.length}`, time: now });
    return { stored: list.length };
  });
}

/** Returns hash-chained key transparency log entries after `after` plus the current head. */
export async function keyLog(wdo: WorkspaceDO, actor: string, after = 0, limit = 200): Promise<RpcResult<{ entries: import("@subetha/sdk/chat").KeyLogEntry[]; head: KeyLogHead }>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return readKeyLog(wdo.sql, Math.max(0, Math.floor(after)), limit);
  });
}

/** The topic of a channel the actor can see (for the message routes). */
export async function channelTopic(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<string>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    return wdo.topicOf(wdo.visibleChannel(me, name).room);
  });
}
