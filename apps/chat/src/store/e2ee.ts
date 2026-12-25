// Actions for end-to-end encrypted rooms (spec/chat.md §5): this browser's chat device, room keys
// and safety numbers.
import { signal } from "@preact/signals";
import { base64urlDecode, base64urlEncode, browserName, deviceKeyFromSeed, generateDeviceKey, type DeviceKey } from "@subetha/sdk";
import { ChatEncryption, deviceFingerprint, roomFingerprint, verifyKeyLog, type KeyLogEntry, type ChatMessage, type ChatRoom } from "@subetha/sdk/chat";
import { roomKey } from "../route.ts";
import { noteEncrypted } from "./privacy.ts";
import { api, fail, load, room, store, thread, workspace } from "./state.ts";

// This browser profile is a chat device: an Ed25519 key kept in localStorage, registered with each
// workspace whose encrypted rooms it opens. Members' clients seal each room's key to it.

const DEVICE_KEY = "subetha.chatDevice";
const VERIFIED_DEVICES_KEY = "subetha.chat.verifiedDevices";
const KEY_LOG_HEAD_PREFIX = "subetha.chat.keyLogHead.";
/** A message shown decrypted (it came encrypted), or one this device holds no key for. */
export type Shown = ChatMessage & { e2ee?: boolean; undecryptable?: boolean };
/** The open room's key: none (not encrypted), waiting (not given one yet) or ready. */
export const roomKeyState = signal<"none" | "waiting" | "ready">("none");

export interface VerifiedDeviceInfo {
  device: string;
  name: string | null;
  safetyNumber: string;
  hex: string;
  self: boolean;
}
export interface RoomVerification {
  ws: string;
  room: ChatRoom;
  roomSafetyNumber: string;
  roomHex: string;
  selfDeviceId: string;
  members: { handle: string; devices: VerifiedDeviceInfo[] }[];
  log: { ok: boolean; reason?: string; head: { seq: number; hash: string } | null; entries: KeyLogEntry[] };
}

function readVerifiedDevices(): Set<string> {
  try { return new Set(JSON.parse(load(VERIFIED_DEVICES_KEY) ?? "[]") as string[]); } catch { return new Set(); }
}
export const verifiedDevices = signal<ReadonlySet<string>>(readVerifiedDevices());
export const roomVerification = signal<RoomVerification | null>(null);
export const roomVerificationBusy = signal(false);

export function toggleVerifiedDevice(deviceId: string, verified: boolean) {
  const next = new Set(verifiedDevices.value);
  if (verified) next.add(deviceId); else next.delete(deviceId);
  verifiedDevices.value = next;
  store(VERIFIED_DEVICES_KEY, JSON.stringify([...next].slice(-500)));
}

function readPinnedKeyLog(ws: string): { seq: number; hash: string } | null {
  try {
    const raw = load(`${KEY_LOG_HEAD_PREFIX}${ws}`);
    if (!raw) return null;
    const v = JSON.parse(raw) as { seq?: unknown; hash?: unknown };
    return typeof v.seq === "number" && typeof v.hash === "string" ? { seq: v.seq, hash: v.hash } : null;
  } catch { return null; }
}

function writePinnedKeyLog(ws: string, head: { seq: number; hash: string }) {
  store(`${KEY_LOG_HEAD_PREFIX}${ws}`, JSON.stringify(head));
}

/** Loads room member devices, safety numbers, and verifies the workspace key transparency log. */
export async function loadRoomVerification() {
  const r = room.value;
  if (!r || !isEncrypted(r.room)) { roomVerification.value = null; return; }
  const ws = r.ws, target = r.room, key = roomKey(ws, target);
  roomVerificationBusy.value = true;
  try {
    const e = await e2eeFor(ws);
    const [dir, logRes] = await Promise.all([
      e.refresh(target),
      api().keyLog(ws, { limit: 500 }).catch(() => ({ entries: [] as KeyLogEntry[], head: null })),
    ]);
    const allDeviceIds = dir.members.flatMap((m) => m.devices.map((d) => d.device));
    const [roomFp, members] = await Promise.all([
      roomFingerprint(allDeviceIds),
      Promise.all(dir.members.map(async (m) => ({
        handle: m.handle,
        devices: await Promise.all(m.devices.map(async (d) => {
          const fp = await deviceFingerprint(d.device);
          return { device: d.device, name: d.name, safetyNumber: fp.safetyNumber, hex: fp.hex, self: d.device === e.device.deviceId };
        })),
      }))),
    ]);
    const pinned = readPinnedKeyLog(ws);
    const verified = await verifyKeyLog(logRes.entries, pinned);
    if (verified.ok && verified.head && (!pinned || verified.head.seq >= pinned.seq)) {
      writePinnedKeyLog(ws, verified.head);
    }
    if (!room.value || roomKey(room.value.ws, room.value.room) !== key) return;
    roomVerification.value = {
      ws,
      room: target,
      roomSafetyNumber: roomFp.safetyNumber,
      roomHex: roomFp.hex,
      selfDeviceId: e.device.deviceId,
      members,
      log: verified.ok
        ? { ok: true, head: verified.head, entries: logRes.entries }
        : { ok: false, reason: verified.reason, head: logRes.head, entries: logRes.entries },
    };
  } catch (err) {
    fail(err);
  } finally {
    roomVerificationBusy.value = false;
  }
}

/** Removes another of your own devices, such as a lost one: this one then makes keys that leave it out. */
export async function removeOwnDevice(id: string) {
  const r = room.value;
  if (!r) return;
  try {
    await api().removeDevice(r.ws, id);
    await prepareKeys(r.ws, r.room);
  } catch (err) { fail(err); }
  await loadRoomVerification();
}

let device: Promise<DeviceKey> | null = null;
export const crypts = new Map<string, Promise<ChatEncryption>>();
export let keyTimer: ReturnType<typeof setTimeout> | undefined;

function chatDevice(): Promise<DeviceKey> {
  device ??= (async () => {
    const saved = load(DEVICE_KEY);
    if (saved) { try { return await deviceKeyFromSeed(base64urlDecode(saved)); } catch { /* replaced below */ } }
    const k = await generateDeviceKey();
    store(DEVICE_KEY, base64urlEncode(k.seed!));
    return k;
  })();
  return device;
}

export function e2eeFor(ws: string): Promise<ChatEncryption> {
  let p = crypts.get(ws);
  if (!p) {
    p = (async () => {
      const e = new ChatEncryption(api(), ws, await chatDevice());
      await e.register(browserName(navigator.userAgent) ?? "Browser");
      return e;
    })();
    p.catch(() => crypts.delete(ws));
    crypts.set(ws, p);
  }
  return p;
}

/** Whether a room is end-to-end encrypted (from the workspace's directory). */
export function isEncrypted(r: ChatRoom): boolean {
  const w = workspace.value;
  if (!w) return false;
  return "channel" in r ? !!w.channels.find((c) => c.name === r.channel)?.encrypted : !!w.dms.find((d) => d.id === r.dm)?.encrypted;
}

/** Messages as the viewer reads them: encrypted ones decrypted with the keys this device holds. */
export async function opened(ws: string, r: ChatRoom, messages: ChatMessage[]): Promise<Shown[]> {
  if (!messages.some((m) => m.enc !== undefined)) return messages;
  const e = await e2eeFor(ws);
  return (await e.decrypt(r, messages)).map((m, i) => (messages[i]!.enc !== undefined && !m.undecryptable ? { ...m, e2ee: true } : m));
}

/**
 * Opens the room's keys (making the first one, or a new one after someone left) and seals them
 * to members' devices that lack them; checks again while the room is open, so members who join
 * get the key and a device still waiting for one gets it.
 */
export async function prepareKeys(ws: string, r: ChatRoom): Promise<void> {
  clearTimeout(keyTimer);
  if (!isEncrypted(r)) { if (room.value && roomKey(room.value.ws, room.value.room) === roomKey(ws, r)) roomKeyState.value = "none"; return; }
  noteEncrypted(ws, r);
  const key = roomKey(ws, r);
  const here = () => !!room.value && roomKey(room.value.ws, room.value.room) === key;
  let state: "waiting" | "ready" = "waiting";
  try {
    state = (await (await e2eeFor(ws)).ready(r)) ? "ready" : "waiting";
  } catch (e) { fail(e); }
  if (!here()) return;
  const was = roomKeyState.value;
  roomKeyState.value = state;
  // A key arrived: read what was waiting for it.
  if (was === "waiting" && state === "ready") await redecrypt(ws, r);
  keyTimer = setTimeout(() => { if (here()) void prepareKeys(ws, r); }, state === "waiting" ? 3000 : 30_000);
}

async function redecrypt(ws: string, r: ChatRoom) {
  const cur = room.value;
  if (!cur) return;
  const open = async (list: Shown[]) => Promise.all(list.map(async (m) => (m.undecryptable ? (await api().message(ws, r, m.id).then((x) => opened(ws, r, [x])).catch(() => [m]))[0]! : m)));
  room.value = { ...cur, messages: await open(cur.messages) };
  if (thread.value) thread.value = { ...thread.value, messages: await open(thread.value.messages) };
}
