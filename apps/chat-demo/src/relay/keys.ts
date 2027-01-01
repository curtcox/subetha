// The key directory of encrypted rooms in the demo (spec/chat.md §5.1). As on a real relay, it
// holds only public device ids, keys sealed to them, and the hash-chained log of both.
import type { WrappedKey } from "@subetha/sdk";
import { computeKeyLogHash, KEY_LOG_GENESIS, type ChatMember, type ChatRoomKeys, type KeyLogEntry } from "@subetha/sdk/chat";
import { RelayError, topicOf, type DemoRoom, type DemoWorkspace } from "./state.ts";

export async function logKeys(ws: DemoWorkspace, e: Pick<KeyLogEntry, "action" | "account"> & Partial<Pick<KeyLogEntry, "device" | "room" | "detail" | "time">>) {
  const last = ws.key_log.at(-1);
  const entry = { seq: (last?.seq ?? 0) + 1, prev_hash: last?.entry_hash ?? KEY_LOG_GENESIS, time: Date.now(), actor: e.account, device: null, room: null, detail: null, ...e };
  const entry_hash = await computeKeyLogHash(entry);
  // Another entry may have been added while this one was hashed.
  if (ws.key_log.at(-1) !== last) return logKeys(ws, e);
  ws.key_log.push({ ...entry, entry_hash });
}

export async function addDevice(ws: DemoWorkspace, you: ChatMember, device: string, name: string) {
  const known = ws.devices.find((d) => d.account === you.account && d.device === device);
  if (known) { known.name = name || known.name; return known; }
  const d = { account: you.account, device, name, created_at: Date.now() };
  ws.devices.push(d);
  await logKeys(ws, { action: "device.add", account: you.account, device, detail: name || null });
  return d;
}

export async function removeDevice(ws: DemoWorkspace, account: string, device: string) {
  if (!ws.devices.some((d) => d.account === account && d.device === device)) throw new RelayError("not_found", "no such device");
  ws.devices = ws.devices.filter((d) => d.device !== device);
  for (const r of ws.rooms) if (r.encrypted && account in r.members) r.key_reset_at = Date.now();
  await logKeys(ws, { action: "device.remove", account, device });
}

function encrypted(room: DemoRoom) {
  if (!room.encrypted && room.encryption_changed_at === null) throw new RelayError("bad_request", "this room isn't end-to-end encrypted");
}

export function roomKeys(ws: DemoWorkspace, room: DemoRoom, you: ChatMember): ChatRoomKeys {
  encrypted(room);
  const inRoom = ws.members.filter((m) => m.account in room.members);
  return {
    room: room.id, topic: topicOf(ws.name, room.id), rotate_after: room.key_reset_at,
    keys: room.keys.filter((k) => k.account === you.account).map((k) => ({ ...k.wrapped, by: ws.members.find((m) => m.account === k.by)?.handle ?? null, created_at: k.created_at })),
    members: inRoom.map((m) => ({
      handle: m.handle,
      devices: ws.devices.filter((d) => d.account === m.account).map((d) => ({ device: d.device, name: d.name, kids: room.keys.filter((k) => k.wrapped.to === d.device).map((k) => k.wrapped.kid) })),
    })),
    ...(room.encrypted ? {} : { encrypted: false as const }),
  };
}

export async function putRoomKeys(ws: DemoWorkspace, room: DemoRoom, you: ChatMember, keys: WrappedKey[]): Promise<{ stored: number }> {
  encrypted(room);
  for (const wrapped of keys) {
    const owner = ws.devices.find((d) => d.device === wrapped.to && d.account in room.members);
    if (!owner) throw new RelayError("forbidden", "a key is sealed to a device that isn't a member's of this room");
    room.keys = room.keys.filter((k) => !(k.wrapped.to === wrapped.to && k.wrapped.kid === wrapped.kid));
    room.keys.push({ wrapped, account: owner.account, by: you.account, created_at: Date.now() });
  }
  const kids = [...new Set(keys.map((k) => k.kid))].sort();
  await logKeys(ws, { action: "room.keys", account: you.account, room: room.id, detail: `kids=${kids.join(",")};devices=${new Set(keys.map((k) => k.to)).size}` });
  return { stored: keys.length };
}
