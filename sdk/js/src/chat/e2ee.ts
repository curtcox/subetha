// End-to-end encrypted chat rooms (spec/chat.md §5, §5.1). A member registers a device (an
// Ed25519 key) with the workspace; the room's key is a 32-byte topic key sealed to every member
// device (README §5.1), and messages are encrypted with it (README §5). The relay keeps the
// sealed keys and the ciphertext; it can read neither.
import { base64urlDecode, base64urlEncode, hexEncode, utf8 } from "../protocol/encoding.ts";
import { decryptEnvelope, encryptEnvelope, type Envelope } from "../protocol/envelope.ts";
import { unwrapTopicKey, wrapTopicKey, type WrappedKey } from "../protocol/keywrap.ts";
import type { DeviceKey } from "../protocol/sign.ts";
import { ulid } from "../protocol/ulid.ts";
import type { ChatClient, ChatMessage, ChatRoom, ChatRoomKeys } from "./client.ts";
import { CHAT_MARKDOWN } from "./events.ts";
import { mentionsOf } from "./markdown.ts";

/** Encryption metadata stored inside an E2EE message's encrypted attachment object (never seen by the relay). */
export interface EncryptedAttachmentMeta {
  alg: "aes-256-gcm";
  key: string;
  iv: string;
  sha256: string;
  name: string;
  type: string;
  size: number;
}

/** An append-only, hash-chained key transparency log entry (GET /v1/chat/:ws/e2ee/log). */
export interface KeyLogEntry {
  seq: number;
  prev_hash: string;
  entry_hash: string;
  time: number;
  action: string;
  actor: string;
  account: string;
  device: string | null;
  room: string | null;
  detail: string | null;
}

export const KEY_LOG_GENESIS = "0".repeat(64);

async function sha256Hex(data: Uint8Array): Promise<string> {
  return hexEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice().buffer as ArrayBuffer)));
}

/** Deterministic 30-digit safety number (6 groups of 5 digits) from a SHA-256 digest. */
function formatSafetyNumber(digest: Uint8Array): string {
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const n = (((digest[o]! << 24) | (digest[o + 1]! << 16) | (digest[o + 2]! << 8) | digest[o + 3]!) >>> 0) % 100000;
    groups.push(String(n).padStart(5, "0"));
  }
  return groups.join(" ");
}

/** Deterministic safety number and short hex fingerprint for an E2EE device id. */
export async function deviceFingerprint(deviceId: string): Promise<{ safetyNumber: string; hex: string }> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(`subetha-device-fp-v1\n${deviceId}`).slice().buffer as ArrayBuffer));
  return { safetyNumber: formatSafetyNumber(digest), hex: hexEncode(digest.subarray(0, 4)) };
}

/** Combined safety number across all active device ids in an encrypted room (order-independent). */
export async function roomFingerprint(deviceIds: string[]): Promise<{ safetyNumber: string; hex: string }> {
  const sorted = [...new Set(deviceIds)].sort().join("\n");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(`subetha-room-fp-v1\n${sorted}`).slice().buffer as ArrayBuffer));
  return { safetyNumber: formatSafetyNumber(digest), hex: hexEncode(digest.subarray(0, 4)) };
}

/** Canonical SHA-256 hash of a key transparency log entry (shared between server and clients). */
export async function computeKeyLogHash(e: Omit<KeyLogEntry, "entry_hash">): Promise<string> {
  const canonical = [e.prev_hash, String(e.seq), String(e.time), e.action, e.actor, e.account, e.device ?? "", e.room ?? "", e.detail ?? ""].join("\n");
  return sha256Hex(utf8.encode(canonical));
}

/**
 * Verifies the hash chain of a key transparency log and checks consistency against a client's
 * pinned head `{ seq, hash }` (if any). Detects tampering, rollback, or forked history.
 */
export async function verifyKeyLog(
  entries: KeyLogEntry[],
  pinned?: { seq: number; hash: string } | null,
): Promise<{ ok: true; head: { seq: number; hash: string } | null } | { ok: false; reason: string }> {
  if (!entries.length) {
    if (pinned && pinned.seq > 0) return { ok: false, reason: `log shrank: expected at least seq ${pinned.seq}, got empty log` };
    return { ok: true, head: null };
  }
  let expectedPrev = entries[0]!.seq === 1 ? KEY_LOG_GENESIS : entries[0]!.prev_hash;
  let expectedSeq = entries[0]!.seq;
  let matchedPinned = !pinned || pinned.seq === 0;
  for (const e of entries) {
    if (e.seq !== expectedSeq) return { ok: false, reason: `non-contiguous seq: expected ${expectedSeq}, got ${e.seq}` };
    if (e.prev_hash !== expectedPrev) return { ok: false, reason: `broken hash chain at seq ${e.seq}` };
    const want = await computeKeyLogHash(e);
    if (e.entry_hash !== want) return { ok: false, reason: `invalid entry_hash at seq ${e.seq}` };
    if (pinned && e.seq === pinned.seq) {
      if (e.entry_hash !== pinned.hash) return { ok: false, reason: `history fork at seq ${e.seq}: pinned ${pinned.hash.slice(0, 12)} != ${e.entry_hash.slice(0, 12)}` };
      matchedPinned = true;
    }
    expectedPrev = e.entry_hash;
    expectedSeq++;
  }
  const last = entries[entries.length - 1]!;
  if (pinned && pinned.seq > last.seq) return { ok: false, reason: `log rollback: pinned seq ${pinned.seq} > head seq ${last.seq}` };
  if (pinned && entries[0]!.seq > pinned.seq) {
    // Incremental fetch starting right after pinned.seq: prev_hash of first new entry must link to pinned.hash.
    if (entries[0]!.seq !== pinned.seq + 1 || entries[0]!.prev_hash !== pinned.hash) {
      return { ok: false, reason: `incremental log does not chain from pinned seq ${pinned.seq}` };
    }
    matchedPinned = true;
  }
  if (!matchedPinned) return { ok: false, reason: `pinned seq ${pinned?.seq} not found in log` };
  return { ok: true, head: { seq: last.seq, hash: last.entry_hash } };
}

/** Encrypts raw file bytes with a fresh AES-256-GCM key before uploading to the relay as opaque ciphertext. */
export async function encryptAttachment(
  bytes: Uint8Array,
  meta: { name: string; type?: string },
): Promise<{ ciphertext: Uint8Array; enc: EncryptedAttachmentMeta }> {
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", keyBytes.slice().buffer as ArrayBuffer, { name: "AES-GCM" }, false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv.slice().buffer as ArrayBuffer }, key, bytes.slice().buffer as ArrayBuffer));
  const digest = await sha256Hex(bytes);
  return {
    ciphertext: ct,
    enc: {
      alg: "aes-256-gcm",
      key: base64urlEncode(keyBytes),
      iv: base64urlEncode(iv),
      sha256: digest,
      name: meta.name,
      type: meta.type || "application/octet-stream",
      size: bytes.length,
    },
  };
}

/** Decrypts ciphertext uploaded for an encrypted room and verifies its SHA-256 digest; returns null if invalid. */
export async function decryptAttachment(ciphertext: Uint8Array, enc: EncryptedAttachmentMeta): Promise<Uint8Array | null> {
  if (enc.alg !== "aes-256-gcm") return null;
  try {
    const keyBytes = base64urlDecode(enc.key);
    const iv = base64urlDecode(enc.iv);
    const key = await crypto.subtle.importKey("raw", keyBytes.slice().buffer as ArrayBuffer, { name: "AES-GCM" }, false, ["decrypt"]);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv.slice().buffer as ArrayBuffer }, key, ciphertext.slice().buffer as ArrayBuffer));
    if ((await sha256Hex(plain)) !== enc.sha256) return null;
    return plain;
  } catch {
    return null;
  }
}

export const CHAT_DEVICE_PROOF_DOMAIN = "subetha-chat-device-v1\n";
/** Protected fields an encrypted message carries (README §5). */
const PROTECTED = ["title", "message", "attachment", "attachments", "click", "actions", "content_type"] as const;

/** What a device signs to register for a workspace's encrypted rooms: the domain, workspace, account and device id on lines. */
export function chatDeviceProofMessage(workspace: string, account: string, deviceId: string): Uint8Array {
  return utf8.encode(`${CHAT_DEVICE_PROOF_DOMAIN}${workspace}\n${account}\n${deviceId}`);
}

/** The device's registration signature (base64url), for PUT /v1/chat/{ws}/me/devices/{device}. */
export async function chatDeviceProof(workspace: string, account: string, device: DeviceKey): Promise<string> {
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, device.privateKey, chatDeviceProofMessage(workspace, account, device.deviceId).slice().buffer as ArrayBuffer);
  return base64urlEncode(new Uint8Array(sig));
}

/** The encrypted event a history message came from: `{ ...sealed, enc, message }`, or null if it isn't encrypted. */
export function sealedEnvelope(m: ChatMessage): Envelope | null {
  if (m.enc === undefined || !m.sealed || typeof m.message !== "string") return null;
  return { ...m.sealed, enc: m.enc, message: m.message } as unknown as Envelope;
}

/**
 * A history message with its content decrypted by `key`; null if it isn't encrypted under it
 * (or was tampered with). Thread, reactions, pins and the rest are as the relay keeps them.
 */
export async function decryptChatMessage(m: ChatMessage, key: Uint8Array): Promise<ChatMessage | null> {
  const env = sealedEnvelope(m);
  if (!env) return null;
  const open = await decryptEnvelope(env, key);
  if (!open) return null;
  const { enc: _e, sealed: _s, message: _m, ...rest } = m;
  const out: ChatMessage = { ...rest };
  for (const k of PROTECTED) if (open[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = open[k];
  return out;
}

/** A room key: its id, the key, and when it was shared (ms). */
export interface RoomKey { kid: string; key: Uint8Array; created_at: number }

const kidOf = (k: { enc?: unknown }) => (k.enc as { kid?: unknown } | undefined)?.kid;

/**
 * One member device's view of a workspace's encrypted rooms: registers the device, opens the
 * room keys sealed to it, makes and shares new ones, and encrypts and decrypts messages.
 *
 *   const e2ee = new ChatEncryption(chat, "acme", await deviceKeyFromSeed(seed));
 *   await e2ee.register("laptop");
 *   await e2ee.post({ channel: "secret" }, "the launch date is **Friday**");
 *   const plain = await e2ee.decrypt({ channel: "secret" }, (await chat.history("acme", { channel: "secret" })).messages);
 */
export class ChatEncryption {
  private readonly keys = new Map<string, RoomKey[]>();
  private readonly topics = new Map<string, string>();

  readonly chat: ChatClient;
  readonly workspace: string;
  readonly device: DeviceKey;

  constructor(chat: ChatClient, workspace: string, device: DeviceKey) {
    this.chat = chat;
    this.workspace = workspace;
    this.device = device;
  }

  /** Registers this device with the workspace (again is fine: it renames it). */
  async register(name?: string) {
    const me = await this.chat.workspace(this.workspace);
    return this.chat.addDevice(this.workspace, this.device.deviceId, await chatDeviceProof(this.workspace, me.you.account, this.device), name === undefined ? {} : { name });
  }

  private roomId(room: ChatRoom) { return "channel" in room ? `c_${room.channel}` : `d_${room.dm}`; }

  /** Fetches the room's directory and opens every key sealed to this device. */
  async refresh(room: ChatRoom): Promise<ChatRoomKeys> {
    const dir = await this.chat.roomKeys(this.workspace, room);
    this.topics.set(this.roomId(room), dir.topic);
    const known = new Map((this.keys.get(dir.topic) ?? []).map((k) => [k.kid, k]));
    for (const w of dir.keys) {
      if (w.to !== this.device.deviceId || known.has(w.kid)) continue;
      const { by: _b, created_at, ...wrapped } = w;
      const key = await unwrapTopicKey(wrapped as WrappedKey, this.device);
      if (key) known.set(w.kid, { kid: w.kid, key, created_at });
    }
    this.keys.set(dir.topic, [...known.values()].sort((a, b) => b.created_at - a.created_at));
    return dir;
  }

  /** The keys this device holds for a room, newest first (after refresh or ready). */
  roomKeys(room: ChatRoom): RoomKey[] {
    const t = this.topics.get(this.roomId(room));
    return t ? this.keys.get(t) ?? [] : [];
  }

  /**
   * Gets the room ready to post: opens its keys; makes a new one if there is none or someone left
   * since the newest was made (when a member's device holds no key at all, the room has never had
   * one it can read, so a new one is made too); and seals the keys it holds to members' devices
   * that lack them. Returns the current key, or null when the room has a key this device wasn't
   * given yet (another device of a member shares it when it next gets ready), or this device was
   * removed: it must not make or share the key that leaves it out.
   */
  async ready(room: ChatRoom): Promise<RoomKey | null> {
    let dir = await this.refresh(room);
    if (!dir.members.some((m) => m.devices.some((d) => d.device === this.device.deviceId))) return null;
    const mine = this.keys.get(dir.topic) ?? [];
    const anyKey = dir.members.some((m) => m.devices.some((d) => d.kids.length > 0));
    const stale = mine.length > 0 && dir.rotate_after !== null && mine[0]!.created_at < dir.rotate_after;
    if ((!anyKey && mine.length === 0) || stale) {
      const kid = ulid().toLowerCase();
      const key = crypto.getRandomValues(new Uint8Array(32));
      await this.seal(room, dir, [{ kid, key, created_at: Date.now() }], true);
      dir = await this.refresh(room);
    } else if (mine.length) {
      await this.seal(room, dir, mine, false);
    }
    return (this.keys.get(dir.topic) ?? [])[0] ?? null;
  }

  /** Seals keys to every member device that lacks them (all of them, for a new key). */
  private async seal(room: ChatRoom, dir: ChatRoomKeys, keys: RoomKey[], fresh: boolean) {
    const out: WrappedKey[] = [];
    for (const m of dir.members) for (const d of m.devices) for (const k of keys) {
      if (!fresh && d.kids.includes(k.kid)) continue;
      out.push(await wrapTopicKey(k.key, { topic: dir.topic, kid: k.kid, to: d.device }));
    }
    for (let i = 0; i < out.length; i += 200) await this.chat.putRoomKeys(this.workspace, room, out.slice(i, i + 200));
  }

  private async current(room: ChatRoom): Promise<{ topic: string; key: RoomKey }> {
    const key = this.roomKeys(room)[0] ?? (await this.ready(room));
    if (!key) throw new Error("no key for this room yet: a member who has it shares it when their client next opens the room");
    return { topic: this.topics.get(this.roomId(room))!, key };
  }

  /** Builds an encrypted chat event. Mentions stay in the clear so the relay can notify (spec/chat.md §5). */
  async encryptEvent(room: ChatRoom, o: { message: string; kind?: "post" | "reply" | "edit"; thread?: string; target?: string; broadcast?: boolean; contentType?: string; attachments?: Envelope["attachments"] }): Promise<Envelope> {
    const { topic, key } = await this.current(room);
    const kind = o.kind ?? (o.thread ? "reply" : "post");
    const ct = o.contentType ?? CHAT_MARKDOWN;
    const mentions = ct === CHAT_MARKDOWN ? mentionsOf(o.message) : [];
    const env = {
      id: ulid(), time: Math.floor(Date.now() / 1000), topic, message: o.message, content_type: ct,
      ...(o.attachments?.length ? { attachments: o.attachments } : {}),
      chat: {
        v: 1, kind,
        ...(kind === "reply" ? { thread: o.thread!.toUpperCase(), ...(o.broadcast ? { broadcast: true } : {}) } : {}),
        ...(kind === "edit" ? { target: o.target!.toUpperCase() } : {}),
        ...(mentions.length ? { mentions } : {}),
      },
    } as unknown as Envelope;
    return encryptEnvelope(env, key.key, key.kid);
  }

  /**
   * Encrypts a file locally with a random AES-256-GCM key and uploads opaque ciphertext (`encrypted.bin`),
   * returning an attachment descriptor whose `enc` key stays inside the encrypted message envelope.
   */
  async uploadEncrypted(file: { name: string; bytes: Uint8Array; type?: string }): Promise<NonNullable<Envelope["attachments"]>[number] & { enc: EncryptedAttachmentMeta }> {
    const { ciphertext, enc } = await encryptAttachment(file.bytes, { name: file.name, type: file.type });
    const uploaded = await this.chat.upload(this.workspace, { name: "encrypted.bin", bytes: ciphertext, type: "application/octet-stream" });
    return { name: enc.name, type: enc.type, size: enc.size, url: uploaded.url, enc } as NonNullable<Envelope["attachments"]>[number] & { enc: EncryptedAttachmentMeta };
  }

  /** Downloads and decrypts an encrypted attachment descriptor returned in a decrypted message. */
  async downloadEncrypted(att: { url?: string; enc?: EncryptedAttachmentMeta }, fetcher: typeof fetch = fetch): Promise<Uint8Array | null> {
    if (!att.url || !att.enc) return null;
    const r = await fetcher(att.url);
    if (!r.ok) return null;
    return decryptAttachment(new Uint8Array(await r.arrayBuffer()), att.enc);
  }

  /** Posts (or, with `thread`, replies) encrypted, optionally with encrypted attachments. */
  async post(room: ChatRoom, message: string, o: { thread?: string; broadcast?: boolean; attachments?: Envelope["attachments"] } = {}) {
    return this.chat.postEnvelope(this.workspace, room, await this.encryptEvent(room, { message, ...o }));
  }

  /** Edits one of your messages, encrypted. */
  async edit(room: ChatRoom, id: string, message: string) {
    return this.chat.postEnvelope(this.workspace, room, await this.encryptEvent(room, { message, kind: "edit", target: id }), { edit: id });
  }

  /** History messages with their content decrypted; ones no held key opens get `undecryptable: true`. */
  async decrypt(room: ChatRoom, messages: ChatMessage[]): Promise<(ChatMessage & { undecryptable?: boolean })[]> {
    if (!this.roomKeys(room).length) await this.refresh(room);
    const keys = this.roomKeys(room);
    return Promise.all(messages.map(async (m) => {
      if (m.enc === undefined) return m;
      const k = keys.find((x) => x.kid === kidOf(m));
      const open = k ? await decryptChatMessage(m, k.key) : null;
      if (open) return open;
      const { message: _m, ...rest } = m;
      return { ...rest, undecryptable: true };
    }));
  }

  /** A live event (from a subscription) decrypted, or null if no held key opens it. */
  async decryptEnvelope(env: Envelope): Promise<Envelope | null> {
    const k = (this.keys.get(env.topic) ?? []).find((x) => x.kid === kidOf(env));
    return k ? decryptEnvelope(env, k.key) : null;
  }
}
