// SubEtha Chat's shared state: the signed-in clients, the signals components read, and the
// small helpers every action uses. It imports no action module, so any of them can import it.
import { computed, signal } from "@preact/signals";
import type { DeviceKey, SubEtha } from "@subetha/sdk";
import { ChatClient, type ChatBookmark, type ChatLaterItem, type ChatRole, type ChatChannel, type ChatCommand, type SystemCommand, type ChatDm, type ChatEmoji, type ChatMember, type ChatMessage, type ChatPolicy, type ChatPolicyAuditEntry, type ChatReminder, type ChatRoom, type ChatRoomUnread } from "@subetha/sdk/chat";
import { loadOutbox, removeOutboxItem, saveOutbox, type OutboxItem } from "../outbox.ts";
import { enrollBrowserSigningDevice, SIGN_POSTS_KEY, type ClerkLike } from "../auth.ts";
import { relayUrl } from "../relay.ts";
import { parseRoute, type Route } from "../route.ts";

export const TOKEN_KEY = "subetha.token";
/** The console sends people back here after they sign in (apps/site/public/console/console.js). */
export const RETURN_KEY = "subetha.returnTo";

export function load(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } }
export function store(k: string, v: string | null) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } }

export interface Me { id: string; handle: string | null; /** Its handle before that moved to another account. */ former_handle?: string | null; other_handles?: string[] }
export interface WorkspaceEntry { workspace: string; handle: string; role: string }
export interface WorkspaceState { ws: string; name: string; description: string; you: ChatMember; channels: ChatChannel[]; dms: ChatDm[]; members: ChatMember[]; semantic_search?: boolean }
export interface RoomState {
  ws: string;
  room: ChatRoom;
  messages: ChatMessage[];
  /** Older messages exist before the first one shown. */
  hasMore: boolean;
  /** Newer messages exist after the last one shown (a permalink opened a window into history). */
  hasNewer: boolean;
  /** The last-read message ID when the room was opened, used to place the "New messages" line. */
  unreadMarker: string | null;
  loading: boolean;
  live: boolean;
}
export interface ThreadState { root: string; messages: ChatMessage[]; loading: boolean }

export let se: SubEtha | null = null;
/** The signed-in relay client, or null when signed out. */
export const relay = () => se;
export let chat: ChatClient | null = null;
/** Signs the clients in (a relay client) or out (null); returns the chat client. */
export function setClients(next: SubEtha | null): ChatClient | null {
  se = next;
  chat = next ? new ChatClient(next) : null;
  return chat;
}

export const token = signal<string | null>(load(TOKEN_KEY));
export const clerkInstance = signal<ClerkLike | null>(null);
export const clerkRestricted = signal(false);
export const clerkError = signal<string | null>(null);
export const browserDevice = signal<DeviceKey | null>(null);
export const signPosts = signal<boolean>(load(SIGN_POSTS_KEY) === "1");
export const me = signal<Me | null>(null);

export function setSignPosts(on: boolean) {
  signPosts.value = on;
  store(SIGN_POSTS_KEY, on ? "1" : null);
}

/** Enrolls this browser's Ed25519 DBA device key on the signed-in account and turns on signed posts. */
export async function enableDeviceSigning(): Promise<boolean> {
  if (!se) return false;
  try {
    const key = await enrollBrowserSigningDevice(se);
    browserDevice.value = key;
    setSignPosts(true);
    say(`Device signing enabled (${key.deviceId.slice(0, 12)}…)`);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}
// Known from the address at once, so an invite link shows its page rather than the sign-in screen.
export const route = signal<Route>(typeof location === "undefined" ? { view: "home" } : parseRoute(location.pathname, location.search));
export const workspaces = signal<WorkspaceEntry[]>([]);
export const workspace = signal<WorkspaceState | null>(null);
export const room = signal<RoomState | null>(null);
export const thread = signal<ThreadState | null>(null);
/** The message (or reply) a permalink points at, highlighted until the next navigation. */
export const highlight = signal<string | null>(null);
export const toast = signal<{ text: string; error: boolean } | null>(null);
export const booting = signal(true);
/** The open workspace's custom emoji: name → image URL. */
export const customEmoji = signal<ReadonlyMap<string, string>>(new Map());
export const customEmojiList = signal<ChatEmoji[]>([]);
/** Unread state per room (`c_general`, `d_<id>`), and the viewer's inbox topic (spec/chat.md §8). */
export const unreads = signal<ReadonlyMap<string, ChatRoomUnread>>(new Map());
export const inboxTopic = signal<string | null>(null);
/** Whether the viewer follows the open thread (null: not known yet). */
export const threadFollowing = signal<boolean | null>(null);
export const reminders = signal<ChatReminder[]>([]);
export const laterItems = signal<ChatLaterItem[]>([]);
export const bookmarks = signal<ChatBookmark[]>([]);
export const online = signal(typeof navigator === "undefined" ? true : navigator.onLine);
export const outbox = signal<OutboxItem[]>(loadOutbox());
export const flushingOutbox = signal(false);

export function setOutbox(next: OutboxItem[]) {
  outbox.value = next;
  saveOutbox(next);
}

export function discardOutboxItem(id: string) {
  setOutbox(removeOutboxItem(outbox.value, id));
}
/** Room/thread draft keys currently holding unsent text in localStorage. */
function scanDraftKeys(): Set<string> {
  const out = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith("subetha.chat.draft:") && localStorage.getItem(k)?.trim()) {
        out.add(k.slice("subetha.chat.draft:".length));
      }
    }
  } catch { /* ignore */ }
  return out;
}
export const draftKeys = signal<ReadonlySet<string>>(scanDraftKeys());
export function noteDraft(key: string, hasDraft: boolean) {
  const cur = draftKeys.value;
  if (cur.has(key) === hasDraft) return;
  const next = new Set(cur);
  if (hasDraft) next.add(key); else next.delete(key);
  draftKeys.value = next;
}
/** A side panel in place of the room: the viewer's reminders, later list, files gallery, or where their notifications go. */
export type Panel = null | "reminders" | "later" | "files" | "notifications" | "policy" | "integrations" | "search" | "invite" | "members" | "settings";
export const panel = signal<Panel>(null);
/** Who is in the open channel (the members panel); null while loading. */
export interface ChannelMember { handle: string; role: ChatRole; kind: string; joined_at: number }
export const channelMembers = signal<ChannelMember[] | null>(null);
/** The workspace's policy as the viewer sees it, and the open channel's (spec/chat.md §6). */
export const wsPolicy = signal<ChatPolicy | null>(null);
export const roomPolicy = signal<ChatPolicy | null>(null);
/** Opt-ins to accept before joining (the relay answered consent_required). */
export interface OptIn { id: string; title: string; description: string; risk: string; consent: "member" | "unanimous" }
export const pendingOptIns = signal<{ scope: "workspace" | "channel"; target: string; list: OptIn[] } | null>(null);
export const policyAudit = signal<ChatPolicyAuditEntry[] | null>(null);

/** Slash commands in the open workspace (spec/chat.md §3.5). */
export const commands = signal<{ registered: ChatCommand[]; system: readonly SystemCommand[] }>({ registered: [], system: [] });
/** What only you see, under a room or thread: built-in commands' output and handlers' ephemeral answers. */
export interface Ephemeral { key: string; ws: string; room: string; thread?: string; title: string; text: string; contentType?: string; error?: boolean; time: number; command?: string }
export const ephemerals = signal<Ephemeral[]>([]);

export const currentChannel = computed(() => {
  const r = room.value, w = workspace.value;
  if (!r || !w || !("channel" in r.room)) return null;
  const name = r.room.channel;
  return w.channels.find((c) => c.name === name) ?? null;
});
export const currentDm = computed(() => {
  const r = room.value, w = workspace.value;
  if (!r || !w || !("dm" in r.room)) return null;
  const id = r.room.dm;
  return w.dms.find((d) => d.id === id) ?? null;
});
/** The open room's name as the relay keys it (`c_<name>`, `d_<id>`). */
export const roomName = (r: ChatRoom) => ("channel" in r ? `c_${r.channel}` : `d_${r.dm}`);
export const currentUnread = computed(() => {
  const r = room.value;
  return r ? unreads.value.get(roomName(r.room)) ?? null : null;
});
export const canAdmin = computed(() => ["owner", "admin"].includes(workspace.value?.you.role ?? ""));
/** Owners, admins and members can invite; guests and bots can't. */
export const canInvite = computed(() => ["owner", "admin", "member"].includes(workspace.value?.you.role ?? ""));
/** The account's balance is empty, so the relay refuses chat requests (402) until it tops up. */
export const needsCredit = signal(false);
export const CONSOLE_URL = relayUrl("/console/");
export const DEPOSIT_URL = relayUrl("/console/#tab=billing");

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function say(text: string, error = false) {
  toast.value = { text, error };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, error ? 8000 : 3000);
}
export const fail = (e: unknown) => say(e instanceof Error ? e.message : String(e), true);

export function api(): ChatClient {
  if (!chat) throw new Error("not signed in");
  return chat;
}
