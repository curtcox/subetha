// End-to-end encrypted chat rooms (spec/chat.md §5, §5.1). A member registers a device (an
// Ed25519 key) with the workspace; the room's key is a 32-byte topic key sealed to every member
// device (README §5.1), and messages are encrypted with it (README §5). The relay keeps the
// sealed keys and the ciphertext; it can read neither.
import { base64urlEncode, utf8 } from "../protocol/encoding.ts";
import { decryptEnvelope, encryptEnvelope, type Envelope } from "../protocol/envelope.ts";
import { unwrapTopicKey, wrapTopicKey, type WrappedKey } from "../protocol/keywrap.ts";
import type { DeviceKey } from "../protocol/sign.ts";
import { ulid } from "../protocol/ulid.ts";
import type { ChatClient, ChatMessage, ChatRoom, ChatRoomKeys } from "./client.ts";
import { CHAT_MARKDOWN } from "./events.ts";
import { mentionsOf } from "./markdown.ts";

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
   * given yet (another member's client shares it when it next gets ready).
   */
  async ready(room: ChatRoom): Promise<RoomKey | null> {
    let dir = await this.refresh(room);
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
  async encryptEvent(room: ChatRoom, o: { message: string; kind?: "post" | "reply" | "edit"; thread?: string; target?: string; broadcast?: boolean; contentType?: string }): Promise<Envelope> {
    const { topic, key } = await this.current(room);
    const kind = o.kind ?? (o.thread ? "reply" : "post");
    const ct = o.contentType ?? CHAT_MARKDOWN;
    const mentions = ct === CHAT_MARKDOWN ? mentionsOf(o.message) : [];
    const env = {
      id: ulid(), time: Math.floor(Date.now() / 1000), topic, message: o.message, content_type: ct,
      chat: {
        v: 1, kind,
        ...(kind === "reply" ? { thread: o.thread!.toUpperCase(), ...(o.broadcast ? { broadcast: true } : {}) } : {}),
        ...(kind === "edit" ? { target: o.target!.toUpperCase() } : {}),
        ...(mentions.length ? { mentions } : {}),
      },
    } as unknown as Envelope;
    return encryptEnvelope(env, key.key, key.kid);
  }

  /** Posts (or, with `thread`, replies) encrypted. */
  async post(room: ChatRoom, message: string, o: { thread?: string; broadcast?: boolean } = {}) {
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
