// What the demo's relay knows: one JSON value, kept in this browser's storage. The records are the
// relay's own answers (the SDK's types) wherever it has one, so the chat client reads them as they are.
import type { DeviceKey, WrappedKey } from "@subetha/sdk";
import { channelTopic, type ChatBookmark, type ChatCommand, type ChatDevice, type ChatEmoji, type ChatFeed, type ChatInvite, type ChatLaterItem, type ChatLevel, type ChatMember, type ChatMessage, type ChatPolicyAuditEntry, type ChatReminder, type ChatRoom, type ChatScheduled, type ChatWebhook, type KeyLogEntry, type LayerPolicy, type PersonalChatFeed } from "@subetha/sdk/chat";
import errors from "../../../../spec/errors.json";

/** The relay this page stands in for. Nothing is ever sent there: fetch and WebSocket are replaced. */
export const RELAY = "https://subetha.us";

export type Scope = "workspace" | "channel";
/** What a room keeps sealed to one device. */
export interface SealedKey { wrapped: WrappedKey; account: string; by: string; created_at: number }

export interface DemoRoom {
  /** `c_<channel>` or `d_<id>`, as the relay names it. */
  id: string;
  private: boolean; public_read: boolean; encrypted: boolean; archived: boolean;
  description: string; topic_line: string; guidelines: string;
  created_by: string; created_at: number;
  encryption_changed_at: number | null; encryption_changed_by: string | null;
  key_reset_at: number | null;
  /** Account → when it joined (ms). */
  members: Record<string, number>;
  /** In id order, replies included. */
  messages: ChatMessage[];
  /** Thread root → the accounts that follow it. */
  follows: Record<string, string[]>;
  bookmarks: ChatBookmark[];
  keys: SealedKey[];
  policy: LayerPolicy;
  consent: Record<string, string[]>;
  /** The viewer's own: how far they have read, and how much they want to hear. */
  last_read: string | null;
  level: ChatLevel;
}

/** Something the viewer's inbox was told of. */
export interface DemoNote { room: string; message: string; thread?: string; reason: string; read: boolean }

export interface DemoWorkspace {
  name: string; title: string; description: string; owner: string; created_at: number; semantic_search: boolean;
  members: ChatMember[];
  rooms: DemoRoom[];
  invites: (ChatInvite & { code: string })[];
  emoji: ChatEmoji[];
  commands: ChatCommand[];
  policy: LayerPolicy;
  consent: Record<string, string[]>;
  audit: ChatPolicyAuditEntry[];
  devices: (ChatDevice & { account: string })[];
  key_log: KeyLogEntry[];
  reminders: ChatReminder[];
  scheduled: ChatScheduled[];
  later: ChatLaterItem[];
  feeds: ChatFeed[];
  webhooks: ChatWebhook[];
  notes: DemoNote[];
}

/** An uploaded file's bytes as base64, or the name of one the demo draws itself (story/files.ts). */
export interface DemoFile { name: string; type: string; size: number; data?: string; drawn?: string }

/** How far a conversation that plays out live has got (agents/scenes.ts). */
export interface SceneState { step: number; waiting?: boolean; done?: boolean; vars: Record<string, string> }

export interface DemoState {
  version: number;
  /** When the sample data was made (ms): its times are relative to this. */
  seeded_at: number;
  me: { id: string; handle: string };
  workspaces: DemoWorkspace[];
  files: Record<string, DemoFile>;
  endpoints: { id: string; kind: string; address: string; verified_at: number }[];
  subscriptions: { id: string; topic: string; endpoint_id: string; after_s: number; min_priority: number | null; paused: boolean }[];
  personal_feeds: PersonalChatFeed[];
  /** Seeds of the sample members' device keys, by device holder. */
  seeds: Record<string, string>;
  /** Messages and threads the tour and the agents point at, by a name of their own. */
  marks: Record<string, string>;
  scenes: Record<string, SceneState>;
  /** Things to try that the visitor has done. */
  tried: string[];
}

export type DeviceKeys = Map<string, DeviceKey>;

/** An error the relay answers with (spec/errors.json). */
export class RelayError extends Error {
  readonly code: keyof typeof errors;
  readonly extra: Record<string, unknown>;
  constructor(code: keyof typeof errors, message?: string, extra: Record<string, unknown> = {}) {
    super(message ?? errors[code].description);
    this.code = code;
    this.extra = extra;
  }
  get status(): number { return errors[this.code].http; }
  get body() { return { error: this.code, http: this.status, message: this.message, ...this.extra }; }
}

export const nowS = () => Math.floor(Date.now() / 1000);

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** A random id as the relay makes them: a prefix and base32. */
export const newId = (prefix: string, length = 20) => prefix + [...crypto.getRandomValues(new Uint8Array(length))].map((b) => BASE32[b % 32]).join("");

export const roomIdOf = (r: ChatRoom) => ("channel" in r ? `c_${r.channel}` : `d_${r.dm}`);
export const isChannel = (r: DemoRoom) => r.id.startsWith("c_");
/** A channel's name or a DM's id. */
export const bareName = (roomId: string) => roomId.slice(2);
export const chatRoom = (roomId: string): ChatRoom => (roomId.startsWith("c_") ? { channel: bareName(roomId) } : { dm: bareName(roomId) });
export const topicOf = (ws: string, roomId: string) => (roomId.startsWith("c_") ? channelTopic(ws, bareName(roomId)) : `@${ws}/${roomId}`);

export const memberOf = (w: DemoWorkspace, account: string) => w.members.find((m) => m.account === account);
export const byHandle = (w: DemoWorkspace, handle: string) => w.members.find((m) => m.handle === handle.replace(/^@/, "").toLowerCase());
export const isAdmin = (m: ChatMember | undefined) => m?.role === "owner" || m?.role === "admin";

/** A room with nothing in it yet. */
export function emptyRoom(id: string, created_by: string, created_at: number, o: Partial<DemoRoom> = {}): DemoRoom {
  return {
    id, private: false, public_read: false, encrypted: false, archived: false, description: "", topic_line: "", guidelines: "",
    created_by, created_at, encryption_changed_at: null, encryption_changed_by: null, key_reset_at: null,
    members: {}, messages: [], follows: {}, bookmarks: [], keys: [], policy: {}, consent: {}, last_read: null, level: "follow", ...o,
  };
}
