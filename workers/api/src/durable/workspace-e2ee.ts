// End-to-end encrypted rooms (spec/chat.md §5, CHAT_PLAN.md C3): the WorkspaceDO's key directory.
// Members register chat devices (Ed25519 keys, README §1.3 ids) with the workspace; members of an
// encrypted room seal the room's topic key to each other's devices (README §5.1) and the relay
// keeps the sealed copies. It never sees a key: it only checks who may hand a copy to whom.
import { computeKeyLogHash, KEY_LOG_GENESIS, type KeyLogEntry } from "@subetha/sdk/chat";
import { DEVICE_ID_RE, base64urlDecode, isWrappedKey, publicKeyFromDeviceId, utf8, type WrappedKey } from "@subetha/sdk/protocol";
import { rpcError } from "../errors.ts";

export const E2EE_SCHEMA = `CREATE TABLE IF NOT EXISTS chat_devices (account TEXT NOT NULL, device TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (account, device));
  CREATE INDEX IF NOT EXISTS chat_devices_device ON chat_devices(device);
  CREATE TABLE IF NOT EXISTS room_keys (room TEXT NOT NULL, kid TEXT NOT NULL, device TEXT NOT NULL, account TEXT NOT NULL, wrapped TEXT NOT NULL, by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (room, kid, device));
  CREATE INDEX IF NOT EXISTS room_keys_account ON room_keys(account, room);
  CREATE TABLE IF NOT EXISTS key_log (seq INTEGER PRIMARY KEY, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, time INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, account TEXT NOT NULL, device TEXT, room TEXT, detail TEXT);`;

/** Chat devices per member (a phone, a laptop, a browser profile). */
export const MAX_CHAT_DEVICES = 10;
/** Wrapped keys per request, and distinct key ids a room keeps (older ones are dropped). */
export const MAX_ROOM_KEYS_PER_REQUEST = 200;
export const MAX_ROOM_KIDS = 50;
export const DEVICE_PROOF_DOMAIN = "subetha-chat-device-v1\n";

export type ChatDeviceView = { device: string; name: string; created_at: number };
export interface RoomKeyView extends WrappedKey { by: string | null; created_at: number }
export interface RoomKeysView {
  room: string;
  topic: string;
  /** Rotate when the newest key is older than this (ms): someone left since it was made. */
  rotate_after: number | null;
  /** Keys sealed to the caller's devices, newest first. */
  keys: RoomKeyView[];
  /** Every member's devices and the key ids each already holds: whom to seal a key to. */
  members: { handle: string; devices: { device: string; name: string; kids: string[] }[] }[];
  /** false when the room's encryption was turned off: the keys only read its encrypted history. */
  encrypted?: false;
}

/** What a device signs to show the member holds its key: the domain, workspace, account and device id, each on a line. */
export function deviceProofMessage(workspace: string, account: string, device: string): Uint8Array {
  return utf8.encode(`${DEVICE_PROOF_DOMAIN}${workspace}\n${account}\n${device}`);
}

export async function checkDeviceProof(workspace: string, account: string, device: unknown, proof: unknown): Promise<string> {
  if (typeof device !== "string" || !DEVICE_ID_RE.test(device)) throw rpcError("bad_request", "device must be a device id (dev_ + 52 base32 characters)");
  if (typeof proof !== "string") throw rpcError("bad_request", "proof must be the device's base64url signature of its registration (spec/chat.md §5.1)");
  let ok = false;
  try {
    const pk = publicKeyFromDeviceId(device);
    const key = await crypto.subtle.importKey("raw", pk.slice().buffer as ArrayBuffer, { name: "Ed25519" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "Ed25519" }, key, base64urlDecode(proof).slice().buffer as ArrayBuffer, deviceProofMessage(workspace, account, device).slice().buffer as ArrayBuffer);
  } catch { ok = false; }
  if (!ok) throw rpcError("bad_signature", "proof isn't this device's signature of the registration");
  return device;
}

export function checkWrappedKeys(keys: unknown, topic: string): WrappedKey[] {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_ROOM_KEYS_PER_REQUEST) throw rpcError("bad_request", `keys must be 1-${MAX_ROOM_KEYS_PER_REQUEST} wrapped keys`);
  keys.forEach((k, i) => {
    if (!isWrappedKey(k)) throw rpcError("bad_request", `keys[${i}] is not a wrapped key (README §5.1)`);
    if (k.topic !== topic) throw rpcError("bad_request", `keys[${i}] is for ${k.topic}, not ${topic}`);
  });
  return keys as WrappedKey[];
}

/** Drops a room's wrapped keys for these accounts (they left), returning whether any went. */
export function forgetRoomKeys(sql: SqlStorage, room: string, account: string): void {
  sql.exec("DELETE FROM room_keys WHERE room = ? AND account = ?", room, account);
}

/** Keeps the newest MAX_ROOM_KIDS key ids of a room. */
export function pruneRoomKids(sql: SqlStorage, room: string): void {
  const kids = sql.exec<{ kid: string }>("SELECT kid, MAX(created_at) AS at FROM room_keys WHERE room = ? GROUP BY kid ORDER BY at DESC", room).toArray();
  for (const { kid } of kids.slice(MAX_ROOM_KIDS)) sql.exec("DELETE FROM room_keys WHERE room = ? AND kid = ?", room, kid);
}

export type KeyLogHead = { seq: number; hash: string } | null;

/** Appends one hash-chained entry to the workspace's key transparency log. */
export async function appendKeyLog(
  sql: SqlStorage,
  e: { action: string; actor: string; account: string; device?: string | null; room?: string | null; detail?: string | null; time?: number },
): Promise<KeyLogEntry> {
  const last = sql.exec<{ seq: number; entry_hash: string }>("SELECT seq, entry_hash FROM key_log ORDER BY seq DESC LIMIT 1").toArray()[0];
  const seq = (last?.seq ?? 0) + 1;
  const prev_hash = last?.entry_hash ?? KEY_LOG_GENESIS;
  const time = e.time ?? Date.now();
  const base = {
    seq,
    prev_hash,
    time,
    action: e.action,
    actor: e.actor,
    account: e.account,
    device: e.device ?? null,
    room: e.room ?? null,
    detail: e.detail ?? null,
  };
  const entry_hash = await computeKeyLogHash(base);
  sql.exec(
    "INSERT INTO key_log (seq, prev_hash, entry_hash, time, action, actor, account, device, room, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    seq, prev_hash, entry_hash, time, base.action, base.actor, base.account, base.device, base.room, base.detail,
  );
  return { ...base, entry_hash };
}

/** Reads entries after `after` (oldest first, capped at `limit`) plus the current log head. */
export function readKeyLog(sql: SqlStorage, after = 0, limit = 200): { entries: KeyLogEntry[]; head: KeyLogHead } {
  const lim = Math.max(1, Math.min(limit, 500));
  const entries = sql.exec(
    "SELECT seq, prev_hash, entry_hash, time, action, actor, account, device, room, detail FROM key_log WHERE seq > ? ORDER BY seq ASC LIMIT ?",
    after, lim,
  ).toArray() as unknown as KeyLogEntry[];
  const last = sql.exec<{ seq: number; entry_hash: string }>("SELECT seq, entry_hash FROM key_log ORDER BY seq DESC LIMIT 1").toArray()[0];
  return { entries, head: last ? { seq: last.seq, hash: last.entry_hash } : null };
}
