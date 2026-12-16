// App state (Preact signals) and the actions that change it. Components read the signals and
// call the actions; nothing else talks to the relay.
import { batch, computed, signal } from "@preact/signals";
import { SubEtha, base64urlDecode, base64urlEncode, deviceKeyFromSeed, generateDeviceKey, signEnvelope, subscribeWebPush, type DeviceKey, type Envelope, type Subscription } from "@subetha/sdk";
import { ChatClient, ChatEncryption, decryptAttachment, deviceFingerprint, parseCommandLine, parseInviteLink, roomFingerprint, verifyKeyLog, type ChatBookmark, type ChatInvite, type ChatInvitePreview, type ChatLaterItem, type ChatRole, type ChatChannel, type ChatCommand, type ChatCommandResult, type CommandArgsSchema, type EncryptedAttachmentMeta, type KeyLogEntry, type SystemCommand, type ChatDm, type ChatEmoji, type ChatFeed, type PersonalChatFeed, type ChatFeedFormat, type ChatLevel, type ChatMechanismView, type ChatMember, type ChatMessage, type ChatPolicy, type ChatPolicyAuditEntry, type ChatPreview, type ChatReminder, type ChatRoom, type ChatRoomUnread, type ChatSearchAllPage, type ChatSearchPage, type ChatSearchResult, type ChatSearchSkipReason, type ChatUpload, type ChatWebhook, type ChatWebhookDef, type MechanismState } from "@subetha/sdk/chat";
import type { Attachment } from "@subetha/sdk";
import type { PreparedAttachment, UploadedFile } from "./media.ts";
import { bumpReplies, merge, replace, upsert, viewOf as view } from "./messages.ts";
import { firstMessageOnOrAfter, parseLocalDateMs, ulidFloorForDate } from "./list.ts";
import { addOutboxItem, isNetworkError, loadOutbox, removeOutboxItem, saveOutbox, type OutboxItem } from "./outbox.ts";
import { buildSignedChatEnvelope, enrollBrowserSigningDevice, initClerk, loadBrowserDeviceKey, SIGN_POSTS_KEY, type ClerkLike } from "./auth.ts";
import { parseRoute, roomKey, roomTopic, routePath, sameRoom, withoutSearch, type Route, type SearchRoute, type SearchSort } from "./route.ts";

export const TOKEN_KEY = "subetha.token";
/** The console sends people back here after they sign in (apps/site/public/console/console.js). */
export const RETURN_KEY = "subetha.returnTo";

function load(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } }
function store(k: string, v: string | null) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } }

export interface Me { id: string; handle: string | null }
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

let se: SubEtha | null = null;
let chat: ChatClient | null = null;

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

function setOutbox(next: OutboxItem[]) {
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
export const DEPOSIT_URL = "/console/#tab=billing";

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function say(text: string, error = false) {
  toast.value = { text, error };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, error ? 8000 : 3000);
}
const fail = (e: unknown) => say(e instanceof Error ? e.message : String(e), true);

function api(): ChatClient {
  if (!chat) throw new Error("not signed in");
  return chat;
}

// ---------- end-to-end encrypted rooms (spec/chat.md §5) ----------
// This browser profile is a chat device: an Ed25519 key kept in localStorage, registered with each
// workspace whose encrypted rooms it opens. Members' clients seal each room's key to it.

export const DEVICE_KEY = "subetha.chatDevice";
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

let device: Promise<DeviceKey> | null = null;
const crypts = new Map<string, Promise<ChatEncryption>>();
let keyTimer: ReturnType<typeof setTimeout> | undefined;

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

function e2eeFor(ws: string): Promise<ChatEncryption> {
  let p = crypts.get(ws);
  if (!p) {
    p = (async () => {
      const e = new ChatEncryption(api(), ws, await chatDevice());
      await e.register(`Browser (${navigator.platform || "web"})`);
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
async function opened(ws: string, r: ChatRoom, messages: ChatMessage[]): Promise<Shown[]> {
  if (!messages.some((m) => m.enc !== undefined)) return messages;
  const e = await e2eeFor(ws);
  return (await e.decrypt(r, messages)).map((m, i) => (messages[i]!.enc !== undefined && !m.undecryptable ? { ...m, e2ee: true } : m));
}

/**
 * Opens the room's keys (making the first one, or a new one after someone left) and seals them
 * to members' devices that lack them; checks again while the room is open, so members who join
 * get the key and a device still waiting for one gets it.
 */
async function prepareKeys(ws: string, r: ChatRoom): Promise<void> {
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

// ---------- privacy and encryption settings (docs/chat-privacy.md) ----------
// A channel's owner or an admin can turn its encryption off. This browser remembers the rooms it
// saw encrypted, so when one turns plain it shows who turned encryption off and asks before the
// first message goes out in the clear (even if the relay, not a person, flipped the setting).

/** Where the docs explain each setting (the app is served next to them). */
export const PRIVACY_DOCS = "/docs/chat-privacy";
const E2EE_SEEN = "subetha.chat.e2ee-seen";
function readSeen(): Set<string> { try { return new Set(JSON.parse(load(E2EE_SEEN) ?? "[]") as string[]); } catch { return new Set(); } }
const seenEncrypted = signal<ReadonlySet<string>>(readSeen());
function setSeen(next: Set<string>) {
  seenEncrypted.value = next;
  store(E2EE_SEEN, JSON.stringify([...next].slice(-500)));
}
function noteEncrypted(ws: string, r: ChatRoom) {
  const k = roomKey(ws, r);
  if (!seenEncrypted.value.has(k)) setSeen(new Set([...seenEncrypted.value, k]));
}
function forgetEncrypted(ws: string, r: ChatRoom) {
  const k = roomKey(ws, r);
  if (seenEncrypted.value.has(k)) { const next = new Set(seenEncrypted.value); next.delete(k); setSeen(next); }
}

/** The open room was encrypted when this browser last saw it and isn't now: who turned it off, and when. */
export const encryptionTurnedOff = computed(() => {
  const r = room.value;
  if (!r || isEncrypted(r.room) || !seenEncrypted.value.has(roomKey(r.ws, r.room))) return null;
  const ch = currentChannel.value;
  return { by: ch?.encryption_changed_by ?? null, at: ch?.encryption_changed_at ?? null };
});
/** The viewer read the notice and will post in the clear here. */
export function acknowledgeEncryptionOff() {
  const r = room.value;
  if (r) forgetEncrypted(r.ws, r.room);
}

/** Who may change a channel's privacy and encryption: its creator or an admin; never #general. */
export function canChangeChannel(ch: ChatChannel | null): boolean {
  const w = workspace.value;
  return !!ch && !!w && ch.name !== "general" && (ch.created_by === w.you.handle || canAdmin.value);
}

/** Changes the open channel's privacy and/or encryption, after the viewer confirmed what that means. */
export async function changeChannelPrivacy(name: string, patch: { private?: boolean; encrypted?: boolean }): Promise<boolean> {
  const w = workspace.value;
  if (!w) return false;
  try {
    const res = await api().updateChannel(w.ws, name, patch);
    await refreshWorkspace();
    const where = { channel: name };
    if (res.encrypted) noteEncrypted(w.ws, where);
    else forgetEncrypted(w.ws, where); // the person who turned it off has already confirmed
    const r = room.value;
    if (r && r.ws === w.ws && "channel" in r.room && r.room.channel === name) await prepareKeys(w.ws, r.room);
    const c = res.changed ?? {};
    const off = [c.feeds_revoked ? `${c.feeds_revoked} feed${c.feeds_revoked === 1 ? "" : "s"}` : "", c.webhooks_disabled ? `${c.webhooks_disabled} webhook${c.webhooks_disabled === 1 ? "" : "s"}` : ""].filter(Boolean);
    say(c.encrypted === undefined && c.private === undefined ? "Nothing changed."
      : `#${name} is now ${res.private ? "private" : "public"}${res.encrypted ? " and end-to-end encrypted" : ""}.${off.length ? ` Turned off ${off.join(" and ")}.` : ""}`);
    return true;
  } catch (e) { fail(e); return false; }
}

/** After a settings announcement in the open room, or a refusal that shows the client missed one. */
async function settingsChanged(ws: string, r: ChatRoom) {
  await refreshWorkspace().catch(() => {});
  if (room.value && roomKey(room.value.ws, room.value.room) === roomKey(ws, r)) await prepareKeys(ws, r);
}

// ---------- session ----------

export async function start() {
  addEventListener("popstate", () => void applyRoute(parseRoute(location.pathname, location.search)));
  addEventListener("online", () => { online.value = true; void flushOutbox(); });
  addEventListener("offline", () => { online.value = false; });
  browserDevice.value = await loadBrowserDeviceKey();
  try {
    if (token.value) {
      await connect(token.value);
    } else {
      const ck = await initClerk(() => { if (!token.value) location.reload(); });
      clerkInstance.value = ck.clerk;
      clerkRestricted.value = ck.restricted;
      clerkError.value = ck.error ?? null;
      if (ck.clerk?.session) {
        const jwt = await ck.clerk.session.getToken();
        if (jwt) await connect(() => ck.clerk?.session?.getToken() ?? Promise.resolve(null));
      }
    }
  } finally {
    booting.value = false;
  }
  await applyRoute(parseRoute(location.pathname, location.search));
  if (online.value && outbox.value.length && chat) void flushOutbox();
}

async function connect(t: string | (() => Promise<string | null>)): Promise<boolean> {
  se = new SubEtha({ baseUrl: location.origin, token: t, ...(browserDevice.value ? { deviceKey: browserDevice.value } : {}) });
  chat = new ChatClient(se);
  crypts.clear();
  try {
    const a = await se.account();
    // SubEtha is prepaid: an account with no credit can sign in, but chat answers 402 until it tops up.
    let list: { workspaces: WorkspaceEntry[] } = { workspaces: [] };
    try {
      list = await chat.workspaces();
      needsCredit.value = false;
    } catch (e) {
      if ((e as { status?: number }).status !== 402) throw e;
      needsCredit.value = true;
    }
    batch(() => {
      me.value = { id: a.id, handle: a.handle };
      workspaces.value = list.workspaces;
    });
    return true;
  } catch (e) {
    se = chat = null;
    me.value = null;
    if ((e as { status?: number }).status === 401) {
      if (typeof t === "string") {
        store(TOKEN_KEY, null);
        token.value = null;
        say("That token wasn't accepted. Sign in again.", true);
      }
    } else fail(e);
    return false;
  }
}

export async function signIn(t: string) {
  t = t.trim();
  if (!t) return;
  store(TOKEN_KEY, t);
  token.value = t;
  if (await connect(t)) await applyRoute(route.value, true);
}

export function signOut() {
  closeLive();
  clearTimeout(keyTimer);
  crypts.clear();
  store(TOKEN_KEY, null);
  const ck = clerkInstance.value;
  if (ck?.session) void ck.signOut().catch(() => {});
  batch(() => {
    token.value = null;
    me.value = null;
    workspaces.value = [];
    workspace.value = null;
    room.value = null;
    thread.value = null;
    customEmoji.value = new Map();
    customEmojiList.value = [];
    unreads.value = new Map();
    inboxTopic.value = null;
    reminders.value = [];
    laterItems.value = [];
    panel.value = null;
  });
  se = chat = null;
}

/** Hands sign-in to the console (devicebasedauth.org, or a token), which sends people back here. */
export function signInWithConsole() {
  try { sessionStorage.setItem(RETURN_KEY, location.pathname + location.search); } catch { /* ignore */ }
  location.assign("/console/");
}

// ---------- navigation ----------

/** `keepPanel`: leave an open side panel open (the redirect from a workspace to its first room). */
export function navigate(r: Route | string, replaceState = false, o: { keepPanel?: boolean } = {}) {
  const next = typeof r === "string" ? parseRoute(new URL(r, location.origin).pathname, new URL(r, location.origin).search) : r;
  const path = routePath(next);
  if (path !== location.pathname + location.search) history[replaceState ? "replaceState" : "pushState"](null, "", path);
  void applyRoute(next, false, o.keepPanel);
}

let routeSeq = 0;
/** Counts panels the user opened, so a route change that ends after one leaves it open. */
let panelOpens = 0;
async function applyRoute(r: Route, force = false, keepPanel = false) {
  const seq = ++routeSeq;
  const opens = panelOpens;
  route.value = r;
  highlight.value = r.view === "room" ? (r.reply ?? r.id ?? null) : null;
  if (r.view === "join") {
    if (invite.value?.ws !== r.ws || invite.value.code !== r.code) await loadInvite(r.ws, r.code);
    return;
  }
  if (!chat) return;
  try {
    if (r.view === "home") {
      closeLive();
      closeInbox();
      batch(() => { workspace.value = null; room.value = null; thread.value = null; unreads.value = new Map(); inboxTopic.value = null; panel.value = null; });
      if (r.search) showSearch(r.search);
      return;
    }
    if (force || workspace.value?.ws !== r.ws) await openWorkspace(r.ws);
    if (seq !== routeSeq || !workspace.value) return;
    if (r.view === "workspace") {
      // A search on the workspace's page (search feeds link to /chat/@ws?search=…) opens over #general.
      const general = workspace.value.channels.find((c) => c.name === "general" && c.member) ?? workspace.value.channels.find((c) => c.member);
      // A panel opened while the workspace loaded (the sidebar shows first) stays open.
      if (general) navigate({ view: "room", ws: r.ws, room: { channel: general.name }, ...(r.search ? { search: r.search } : {}) }, true, { keepPanel: true });
      else {
        batch(() => { room.value = null; thread.value = null; });
        if (r.search) showSearch(r.search);
      }
      return;
    }
    // Moving to a room closes the side panel, unless the user opened one while the move loaded
    // (opening a room's address shows the sidebar before the unread counts and the room arrive).
    if (!keepPanel && panelOpens === opens) panel.value = null;
    if (r.search) showSearch(r.search);
    const cur = room.value;
    const fresh = force || !cur || cur.ws !== r.ws || !sameRoom(cur.room, r.room);
    if (fresh || (r.id && !cur!.messages.some((m) => m.id === r.id))) await openRoom(r.ws, r.room, r.id);
    if (seq !== routeSeq) return;
    if (r.id && r.reply) await openThread(r.id);
    else if (r.id) {
      // A permalink to a reply opens its thread.
      const target = room.value?.messages.find((m) => m.id === r.id);
      if (target?.thread && !target.broadcast) return navigate({ ...r, id: target.thread, reply: target.id }, true);
      if (fresh) thread.value = null;
    } else if (fresh) thread.value = null;
  } catch (e) {
    if (seq === routeSeq) fail(e);
  }
}

// ---------- workspaces ----------

async function openWorkspace(ws: string) {
  closeLive();
  closeInbox();
  batch(() => { room.value = null; thread.value = null; unreads.value = new Map(); inboxTopic.value = null; reminders.value = []; panel.value = null; wsPolicy.value = null; roomPolicy.value = null; feeds.value = null; webhooks.value = null; revealed.value = null; ephemerals.value = []; commands.value = { registered: [], system: [] }; });
  const c = api();
  const [info, channels, dms, members, emoji] = await Promise.all([c.workspace(ws), c.channels(ws), c.dms(ws), c.members(ws), c.emoji(ws).catch(() => ({ emoji: [] }))]);
  batch(() => {
    workspace.value = { ws, name: info.name, description: info.description, you: info.you, channels: channels.channels, dms: dms.dms, members: members.members, semantic_search: !!info.semantic_search };
    setEmoji(emoji.emoji);
  });
  await refreshUnreads();
  goInbox(ws);
  void loadPolicy();
  void loadCommands();
}

export async function loadCommands() {
  const w = workspace.value;
  if (!w) return;
  try {
    const r = await api().commands(w.ws);
    if (workspace.value?.ws === w.ws) commands.value = { registered: r.commands, system: r.system };
  } catch { /* older relays have none */ }
}

/** Commands that run in a room: built-ins (channel-only ones in channels) and registered ones (channel-limited ones in their channel). */
export function commandsFor(r: ChatRoom | null): { name: string; usage: string; description: string; args?: CommandArgsSchema | null }[] {
  const ch = r && "channel" in r ? r.channel : null;
  const { registered, system } = commands.value;
  return [
    ...registered.filter((c) => !c.channel || c.channel === ch).map((c) => ({ name: c.name, usage: c.usage, description: c.description, args: c.args })),
    ...system.filter((c) => c.where === "any" || ch).map((c) => ({ name: c.name, usage: c.usage, description: c.description })),
  ].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- custom emoji ----------

function setEmoji(list: ChatEmoji[]) {
  customEmojiList.value = list;
  customEmoji.value = new Map(list.map((e) => [e.name, e.url]));
}

async function reloadEmoji() {
  const w = workspace.value;
  if (!w) return;
  const { emoji } = await api().emoji(w.ws);
  if (workspace.value?.ws === w.ws) setEmoji(emoji);
}

const askedFor = new Set<string>();
let emojiTimer: ReturnType<typeof setTimeout> | undefined;
/** A message used a shortcode nobody knows: someone may have added it since the list loaded. */
export function unknownEmoji(name: string) {
  const key = `${workspace.value?.ws}:${name}`;
  if (askedFor.has(key)) return;
  askedFor.add(key);
  clearTimeout(emojiTimer);
  emojiTimer = setTimeout(() => void reloadEmoji().catch(() => {}), 300);
}

export async function addCustomEmoji(name: string, bytes: Uint8Array, type: string): Promise<boolean> {
  const w = workspace.value;
  if (!w) return false;
  try {
    await api().addEmoji(w.ws, name, bytes, type);
    await reloadEmoji();
    say(`Added :${name.replace(/^:|:$/g, "")}:`);
    return true;
  } catch (e) { fail(e); return false; }
}

export async function removeCustomEmoji(name: string) {
  const w = workspace.value;
  if (!w) return;
  try {
    await api().removeEmoji(w.ws, name);
    await reloadEmoji();
  } catch (e) { fail(e); }
}

// ---------- uploads and link previews ----------

/** Uploads a file for the next message in the open workspace. */
export async function upload(file: { name: string; bytes: Uint8Array; type?: string }): Promise<ChatUpload> {
  const w = workspace.value;
  if (!w) throw new Error("open a workspace first");
  return api().upload(w.ws, file);
}

/** Encrypts a file locally (AES-256-GCM) and uploads opaque ciphertext for an encrypted room. */
export async function uploadEncrypted(file: { name: string; bytes: Uint8Array; type?: string }): Promise<UploadedFile> {
  const w = workspace.value;
  if (!w) throw new Error("open a workspace first");
  const att = await (await e2eeFor(w.ws)).uploadEncrypted(file);
  return { name: att.enc.name, url: att.url!, type: att.enc.type, size: att.enc.size, enc: att.enc };
}

const decryptedUrls = new Map<string, Promise<string | null>>();
/** Downloads and decrypts an E2EE attachment into a local blob URL (cached per URL + digest). */
export function decryptAttachmentUrl(a: Pick<PreparedAttachment, "url" | "type" | "enc">): Promise<string | null> {
  if (!a.url || !a.enc) return Promise.resolve(null);
  const enc: EncryptedAttachmentMeta = a.enc;
  const cacheKey = `${a.url}#${enc.sha256}`;
  let p = decryptedUrls.get(cacheKey);
  if (!p) {
    p = (async () => {
      try {
        const res = await fetch(a.url);
        if (!res.ok) return null;
        const plain = await decryptAttachment(new Uint8Array(await res.arrayBuffer()), enc);
        if (!plain) return null;
        return URL.createObjectURL(new Blob([plain.slice().buffer as ArrayBuffer], { type: a.type || enc.type || "application/octet-stream" }));
      } catch {
        return null;
      }
    })();
    decryptedUrls.set(cacheKey, p);
  }
  return p;
}

let unfurlOff = false;
let unfurlProbe: Promise<unknown> | null = null;
const previews = new Map<string, Promise<ChatPreview | null>>();
/**
 * A link's preview, or null. The relay answers 403 when previews are off (mechanism
 * `link_unfurl`); after that the app stops asking.
 */
export function linkPreview(url: string): Promise<ChatPreview | null> {
  const w = workspace.value;
  if (!w || unfurlOff) return Promise.resolve(null);
  const lu = mechanism("link_unfurl");
  if (lu && !lu.applies) return Promise.resolve(null);
  const key = `${w.ws} ${url}`;
  let p = previews.get(key);
  if (!p) {
    const run = async () => {
      if (unfurlOff) return null;
      try {
        const r = await api().unfurl(w.ws, url);
        return r.unavailable || !r.title ? null : r;
      } catch (e) {
        if ((e as { status?: number }).status === 403) unfurlOff = true;
        return null;
      }
    };
    // The first request finds out whether previews are on; the rest wait for it.
    p = unfurlProbe ? unfurlProbe.then(run) : run();
    unfurlProbe ??= p;
    previews.set(key, p);
  }
  return p;
}

async function refreshWorkspace() {
  const w = workspace.value;
  if (!w) return;
  const c = api();
  const [channels, dms, members] = await Promise.all([c.channels(w.ws), c.dms(w.ws), c.members(w.ws)]);
  if (workspace.value?.ws === w.ws) workspace.value = { ...workspace.value, channels: channels.channels, dms: dms.dms, members: members.members };
}

async function refreshWorkspaces() {
  workspaces.value = (await api().workspaces()).workspaces;
}

export async function createWorkspace(o: { workspace: string; name?: string }) {
  try {
    const r = await api().createWorkspace({ workspace: o.workspace.replace(/^@/, "").trim().toLowerCase(), ...(o.name ? { name: o.name } : {}) });
    await refreshWorkspaces();
    navigate({ view: "room", ws: r.workspace.workspace.replace(/^@/, ""), room: { channel: r.general.name } });
  } catch (e) { fail(e); }
}

/** The opt-ins in a consent_required answer, or null for any other error. */
function optInsOf(e: unknown): OptIn[] | null {
  const err = e as { code?: string; body?: { mechanisms?: OptIn[] } };
  return err.code === "consent_required" && Array.isArray(err.body?.mechanisms) ? err.body!.mechanisms! : null;
}

export async function joinWorkspace(o: { workspace: string; code: string; handle?: string; accept?: string[] }) {
  // The code field takes a whole invite link too.
  const link = parseInviteLink(o.code);
  const ws = link?.workspace ?? o.workspace.replace(/^@/, "").trim().toLowerCase();
  try {
    await api().join(ws, link?.code ?? o.code.trim(), { ...(o.handle ? { handle: o.handle.trim() } : {}), ...(o.accept ? { accept: o.accept } : {}) });
    pendingOptIns.value = null;
    await refreshWorkspaces();
    navigate({ view: "workspace", ws });
  } catch (e) {
    const list = optInsOf(e);
    if (list) pendingOptIns.value = { scope: "workspace", target: ws, list };
    else fail(e);
  }
}

// ---------- invite links (spec/chat.md §3.2) ----------

export interface InviteOptions { role: ChatRole; kind: "human" | "agent" | "bot"; max_uses: number | null; expires_in_s: number; credit_usd: number }

/** Makes an invite and returns it with its link (`url`), or null after saying why it failed. */
export async function createInvite(o: InviteOptions): Promise<(ChatInvite & { url: string }) | null> {
  const w = workspace.value;
  if (!w) return null;
  try {
    const inv = await api().invite(w.ws, { role: o.role, kind: o.kind, expires_in_s: o.expires_in_s, ...(o.max_uses !== null ? { max_uses: o.max_uses } : {}), ...(o.credit_usd > 0 ? { credit_usd: o.credit_usd } : {}) });
    void loadInvites();
    return inv;
  } catch (e) { fail(e); return null; }
}

/** Invites in the open workspace (all of them for admins, your own for members). */
export const invites = signal<ChatInvite[] | null>(null);
export async function loadInvites() {
  const w = workspace.value;
  if (!w) return;
  try { invites.value = (await api().invites(w.ws)).invites; } catch (e) { fail(e); }
}
export async function revokeInvite(id: string) {
  const w = workspace.value;
  if (!w) return;
  try {
    const r = await api().revokeInvite(w.ws, id);
    say(r.refunded_usd_micros ? `Revoked; ${usd(r.refunded_usd_micros)} of unclaimed credit is back in your balance.` : "Revoked.");
    await loadInvites();
  } catch (e) { fail(e); }
}

export const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

/** The invite link being looked at (/join/@ws/<code>), and what the relay says about it. */
export const invite = signal<{ ws: string; code: string; preview: ChatInvitePreview | null; dead: string | null } | null>(null);
/** After joining through a link: where, as whom, the credit it brought, and a new account's token (shown once). */
export const joined = signal<{ ws: string; handle: string; credit: number; token: string | null } | null>(null);

/** A client with no credential: reading an invite, and joining as a new account. */
const anonymous = () => new ChatClient(new SubEtha({ baseUrl: location.origin }));

export async function loadInvite(ws: string, code: string) {
  batch(() => { invite.value = { ws, code, preview: null, dead: null }; joined.value = null; pendingOptIns.value = null; });
  try {
    const preview = await anonymous().invitePreview(ws, code);
    invite.value = { ws, code, preview, dead: null };
  } catch (e) {
    const status = (e as { status?: number }).status;
    invite.value = { ws, code, preview: null, dead: status === 404 ? "This invite link doesn't work: it's invalid, used up, revoked or expired. Ask whoever sent it for a new one." : e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Joins through the open invite link: as the signed-in account, or (signed out) as a new account
 * named `handle`, whose token the relay returns once and this browser then signs in with.
 */
export async function joinWithLink(o: { handle?: string; name?: string; agent?: string; accept?: string[] }): Promise<boolean> {
  const inv = invite.value;
  if (!inv) return false;
  try {
    const r = await (chat ?? anonymous()).joinWithLink(inv.ws, inv.code, o);
    if (r.token) {
      store(TOKEN_KEY, r.token);
      token.value = r.token;
      await connect(r.token);
    } else if (chat) await refreshWorkspaces().catch(() => undefined);
    joined.value = { ws: inv.ws, handle: r.member.handle, credit: r.credit_usd_micros, token: r.token ?? null };
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/** Leaves the join page for the workspace just joined. */
export function enterWorkspace(ws: string) {
  batch(() => { joined.value = null; invite.value = null; });
  navigate(needsCredit.value ? { view: "home" } : { view: "workspace", ws });
}

export async function createChannel(o: { name: string; private: boolean; encrypted?: boolean; description?: string }) {
  const w = workspace.value;
  if (!w) return;
  try {
    const ch = await api().createChannel(w.ws, { name: o.name.replace(/^#/, "").trim().toLowerCase(), private: o.private || !!o.encrypted, ...(o.encrypted ? { encrypted: true } : {}), ...(o.description ? { description: o.description } : {}) });
    await refreshWorkspace();
    navigate({ view: "room", ws: w.ws, room: { channel: ch.name } });
  } catch (e) { fail(e); }
}

// ---------- channel members ----------

/** Loads who is in the open channel, for the members panel. */
export async function loadChannelMembers() {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) { channelMembers.value = null; return; }
  try {
    const r = await api().channelMembers(w.ws, ch);
    if (workspace.value?.ws === w.ws && openChannel() === ch) channelMembers.value = r.members;
  } catch (e) { fail(e); }
}

/**
 * Adds workspace members to the open channel: any member of a private channel may, and admins add
 * guests. Returns the handles that were added; the rest are reported.
 */
export async function addToChannel(handles: string[]): Promise<string[]> {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) return [];
  const added: string[] = [], failed: string[] = [];
  for (const h of handles) {
    try { await api().addToChannel(w.ws, ch, h); added.push(h); }
    catch (e) { failed.push(`@${h}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  await Promise.all([refreshWorkspace().catch(() => {}), loadChannelMembers()]);
  // In an encrypted channel, share the keys with their devices now rather than at the next check.
  if (added.length && isEncrypted({ channel: ch })) await prepareKeys(w.ws, { channel: ch });
  if (failed.length) say(`Couldn't add ${failed.join("; ")}`, true);
  else if (added.length) say(`Added ${added.map((h) => `@${h}`).join(", ")} to #${ch}`);
  return added;
}

/** Removes someone from the open channel (admins). */
export async function removeFromChannel(handle: string) {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) return;
  try {
    await api().removeFromChannel(w.ws, ch, handle);
    await Promise.all([refreshWorkspace().catch(() => {}), loadChannelMembers()]);
    say(`Removed @${handle} from #${ch}`);
  } catch (e) { fail(e); }
}

/** Joins a public channel; one with opt-ins asks the viewer to accept them first (`accept`). */
export async function joinChannel(name: string, accept?: string[]) {
  const w = workspace.value;
  if (!w) return;
  try {
    await api().addToChannel(w.ws, name, undefined, accept ? { accept } : {});
    pendingOptIns.value = null;
    await refreshWorkspace();
    await applyRoute(route.value, true);
  } catch (e) {
    const list = optInsOf(e);
    if (list) pendingOptIns.value = { scope: "channel", target: name, list };
    else fail(e);
  }
}

export async function leaveChannel(name: string) {
  const w = workspace.value;
  if (!w) return;
  try {
    await api().removeFromChannel(w.ws, name, w.you.handle);
    await refreshWorkspace();
    navigate({ view: "workspace", ws: w.ws });
  } catch (e) { fail(e); }
}

export async function openDm(handles: string[], o: { encrypted?: boolean } = {}) {
  const w = workspace.value;
  if (!w) return;
  try {
    const dm = await api().openDm(w.ws, handles.map((h) => h.replace(/^@/, "").trim().toLowerCase()).filter(Boolean), o.encrypted ? { encrypted: true } : {});
    await refreshWorkspace();
    navigate({ view: "room", ws: w.ws, room: { dm: dm.id } });
  } catch (e) { fail(e); }
}

// ---------- rooms ----------

const PAGE = 50;

async function openRoom(ws: string, r: ChatRoom, around?: string) {
  closeLive();
  clearTimeout(keyTimer);
  roomKeyState.value = "none";
  const key = roomKey(ws, r);
  const initialUnread = unreads.value.get(roomName(r));
  const unreadMarker = initialUnread && initialUnread.unread > 0 && initialUnread.last_read ? initialUnread.last_read : null;
  room.value = { ws, room: r, messages: [], hasMore: false, hasNewer: false, unreadMarker, loading: true, live: false };
  roomPolicy.value = null; webhooks.value = null; bookmarks.value = [];
  void loadPolicy();
  if ("channel" in r) void loadBookmarks(ws, r.channel);
  const isMember = "dm" in r || !!workspace.value?.channels.find((c) => c.name === r.channel)?.member;
  if (!isMember) {
    // A public channel the viewer hasn't joined: they can read it once they join.
    room.value = { ...room.value, loading: false };
    return;
  }
  const c = api();
  let messages: ChatMessage[];
  let hasMore: boolean, hasNewer = false;
  if (around) {
    const target = await c.message(ws, r, around).catch(() => null);
    if (!target) {
      say("That message is gone (deleted or past the channel's retention).", true);
      const page = await c.history(ws, r, { limit: PAGE });
      messages = page.messages;
      hasMore = page.has_more;
    } else {
      const anchor = target.thread && !target.broadcast ? target.thread : target.id;
      const [before, after, root] = await Promise.all([
        c.history(ws, r, { before: anchor, limit: PAGE / 2 }),
        c.history(ws, r, { after: anchor, limit: PAGE }),
        anchor === target.id ? Promise.resolve(target) : c.message(ws, r, anchor),
      ]);
      messages = merge(before.messages, [root, ...after.messages]);
      if (anchor !== target.id) messages = upsert(messages, target);
      hasMore = before.has_more;
      hasNewer = after.has_more;
    }
  } else {
    const page = await c.history(ws, r, { limit: PAGE });
    messages = page.messages;
    hasMore = page.has_more;
  }
  if (isEncrypted(r)) {
    await prepareKeys(ws, r);
    messages = await opened(ws, r, messages).catch(() => messages);
  }
  if (roomKey(room.value?.ws ?? "", room.value?.room ?? r) !== key) return;
  room.value = { ...room.value!, messages, hasMore, hasNewer, loading: false };
  goLive(ws, r);
  void markSeen();
}

export async function loadOlder() {
  const r = room.value;
  if (!r || !r.hasMore || !r.messages.length) return;
  try {
    const page = await api().history(r.ws, r.room, { before: r.messages[0]!.id, limit: PAGE });
    const older = await opened(r.ws, r.room, page.messages);
    if (room.value !== r && room.value?.messages[0]?.id !== r.messages[0]?.id) return;
    room.value = { ...room.value!, messages: merge(older, room.value!.messages), hasMore: page.has_more };
  } catch (e) { fail(e); }
}

export function jumpToLatest() {
  const r = room.value;
  if (!r) return;
  navigate({ view: "room", ws: r.ws, room: r.room });
  void openRoom(r.ws, r.room);
}

/** Jumps the open room to the first message on or after a YYYY-MM-DD local date. */
export async function jumpToDate(dateStr: string): Promise<boolean> {
  const r = room.value;
  if (!r) return false;
  const targetMs = parseLocalDateMs(dateStr);
  const floor = ulidFloorForDate(dateStr);
  if (targetMs === null || !floor) { say("Enter a valid date.", true); return false; }
  const targetSec = Math.floor(targetMs / 1000);
  // If loaded history already spans this date, scroll right to it.
  if (r.messages.length && (r.messages[0]!.time <= targetSec || !r.hasMore)) {
    const found = firstMessageOnOrAfter(r.messages, dateStr);
    if (found) {
      highlight.value = found.id;
      return true;
    }
  }
  try {
    const page = await api().history(r.ws, r.room, { after: floor, limit: 1 });
    const first = page.messages[0];
    if (!first) {
      say(`No messages on or after ${dateStr}.`);
      return false;
    }
    navigate({ view: "room", ws: r.ws, room: r.room, id: first.id });
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

// ---------- threads ----------

export async function openThread(root: string) {
  const r = room.value;
  if (!r) return;
  if (thread.value?.root !== root) {
    thread.value = { root, messages: r.messages.filter((m) => m.id === root), loading: true };
    threadFollowing.value = null;
  }
  try {
    let messages: ChatMessage[] = [];
    let before: string | undefined;
    // Threads are short; page through them oldest-last until the root comes back.
    for (let i = 0; i < 10; i++) {
      const page = await api().history(r.ws, r.room, { thread: root, limit: 100, ...(before ? { before } : {}) });
      messages = merge(await opened(r.ws, r.room, page.messages), messages);
      if (!page.has_more || !page.messages.length) break;
      before = page.messages[0]!.id;
    }
    if (thread.value?.root === root) thread.value = { root, messages: merge(thread.value.messages, messages), loading: false };
    void loadThreadFollow(root);
    void markThreadSeen();
  } catch (e) {
    if (thread.value?.root === root) thread.value = { ...thread.value, loading: false };
    fail(e);
  }
}

/** Opens a thread pane without changing the URL (a permalink names one reply, not a pane). */
export function showThread(root: string) {
  highlight.value = null;
  void openThread(root);
}

export function closeThread() {
  const r = room.value;
  thread.value = null;
  if (r && route.value.view === "room" && route.value.reply) navigate({ view: "room", ws: r.ws, room: r.room });
}

// ---------- live updates ----------

let sub: Subscription | null = null;

function closeLive() {
  sub?.close();
  sub = null;
}

function goLive(ws: string, r: ChatRoom) {
  if (!se) return;
  const key = roomKey(ws, r);
  sub = se.subscribe(roomTopic(ws, r), (env) => onLive(key, env), {
    autoAck: false,
    raw: true,
    onOpen: () => { if (room.value && roomKey(room.value.ws, room.value.room) === key) room.value = { ...room.value, live: true }; },
    onError: () => { if (room.value && roomKey(room.value.ws, room.value.room) === key) room.value = { ...room.value, live: false }; },
  });
}

async function onLive(key: string, env: Envelope) {
  let r = room.value;
  const c = env.chat;
  if (!r || roomKey(r.ws, r.room) !== key || !c || !env.id) return;
  let e2ee = false;
  if (env.enc !== undefined && (c.kind === "post" || c.kind === "reply")) {
    // Encrypted: open it with this device's keys (a key made since needs fetching first).
    const e = await e2eeFor(r.ws);
    let open = await e.decryptEnvelope(env);
    if (!open) { await e.refresh(r.room).catch(() => {}); open = await e.decryptEnvelope(env); }
    if (open) { env = open; e2ee = true; }
    r = room.value;
    if (!r || roomKey(r.ws, r.room) !== key) return;
  }
  const viewOf = (x: Envelope): Shown => (e2ee ? { ...view(x), e2ee: true } : view(x));
  switch (c.kind) {
    case "post":
    case "system":
      if (!r.hasNewer) room.value = { ...r, messages: upsert(r.messages, viewOf(env)) };
      void markSeen();
      // System messages announce policy changes, among others: what applies here may have moved.
      if (c.kind === "system") void loadPolicy();
      // …and privacy or encryption changes: the room may now need (or refuse) encryption.
      if (c.kind === "system" && env.tags?.includes("settings")) void settingsChanged(r.ws, r.room);
      return;
    case "reply": {
      const v = viewOf(env);
      let messages = bumpReplies(r.messages, c.thread!, v.time);
      if (c.broadcast && !r.hasNewer) messages = upsert(messages, v);
      room.value = { ...r, messages };
      const t = thread.value;
      if (t && t.root === c.thread) {
        thread.value = { ...t, messages: upsert(bumpReplies(t.messages, t.root, v.time), v) };
        void markThreadSeen();
      }
      if (c.broadcast) void markSeen();
      return;
    }
    default:
      if (c.target) await refreshMessage(c.target);
  }
}

/** Re-reads a message after an edit, reaction, pin or delete changed it. */
async function refreshMessage(id: string) {
  const r = room.value;
  if (!r) return;
  const inRoom = r.messages.some((m) => m.id === id);
  const inThread = !!thread.value?.messages.some((m) => m.id === id);
  if (!inRoom && !inThread) return;
  try {
    const [m] = await opened(r.ws, r.room, [await api().message(r.ws, r.room, id)]);
    if (!m) return;
    if (room.value && roomKey(room.value.ws, room.value.room) === roomKey(r.ws, r.room)) room.value = { ...room.value, messages: replace(room.value.messages, m) };
    if (thread.value) thread.value = { ...thread.value, messages: replace(thread.value.messages, m) };
  } catch { /* gone past retention */ }
}

// ---------- messages ----------

/** Posts to the open room, or replies in the open thread. Returns false if it failed. */
export async function send(text: string, o: { thread?: string; broadcast?: boolean; attachments?: Attachment[] } = {}): Promise<boolean> {
  const r = room.value;
  const files = o.attachments?.length ? o.attachments : undefined;
  if (!r || (!text.trim() && !files)) return false;
  const encrypted = isEncrypted(r.room);
  // A message starting with /name runs a command (Slack-style); "//" posts a literal slash.
  if (!files && parseCommandLine(text.trim())) {
    if (encrypted) { say("Commands are off in encrypted rooms: the relay would read them. Start with // to post a slash.", true); return false; }
    return runCommand(text.trim(), o.thread);
  }
  if (text.startsWith("//")) text = text.slice(1);
  const queueOffline = () => {
    setOutbox(addOutboxItem(outbox.value, {
      ws: r.ws,
      room: r.room,
      text,
      encrypted,
      ...(o.thread ? { thread: o.thread } : {}),
      ...(o.broadcast ? { broadcast: true } : {}),
      ...(files ? { attachments: files as PreparedAttachment[] } : {}),
    }));
    say("Offline: message queued and will send when you reconnect.");
    return true;
  };
  if (!online.value) return queueOffline();
  const signingKey = signPosts.value ? browserDevice.value : null;
  if (encrypted) {
    try {
      const e2ee = await e2eeFor(r.ws);
      let env: Envelope;
      if (signingKey) {
        const encEnv = await e2ee.encryptEvent(r.room, { message: text, ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
        env = await api().postEnvelope(r.ws, r.room, await signEnvelope(encEnv, signingKey));
      } else {
        env = await e2ee.post(r.room, text, { ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
      }
      void onLive(roomKey(r.ws, r.room), env);
      return true;
    } catch (e) {
      if (isNetworkError(e, online.value)) return queueOffline();
      // Encryption was turned off while this room was open: nothing was sent; show the notice first.
      if (/isn't end-to-end encrypted/.test(e instanceof Error ? e.message : "")) {
        await settingsChanged(r.ws, r.room);
        say("End-to-end encryption was turned off here while you had it open. Nothing was sent: read the notice before you send it in the clear.", true);
        return false;
      }
      fail(e); return false;
    }
  }
  // The relay enforces policy; this only explains it before a round trip.
  const blocked = broadMentions(text).map((id) => mechanism(id)).find((m) => m && !m.applies);
  if (blocked) { say(blocked.reason ?? `${blocked.title} is off here`, true); return false; }
  try {
    const env = signingKey
      ? await api().postEnvelope(r.ws, r.room, await buildSignedChatEnvelope({ ws: r.ws, room: r.room, text, device: signingKey, ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) }))
      : await api().post(r.ws, r.room, text, { ...(o.thread ? { thread: o.thread } : {}), ...(o.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
    // The live stream brings it too; show it now in case the stream is reconnecting.
    void onLive(roomKey(r.ws, r.room), env);
    return true;
  } catch (e) {
    if (isNetworkError(e, online.value)) return queueOffline();
    // Encryption was turned on while this room was open: nothing was sent in the clear.
    if ((e as { code?: string }).code === "encryption_required") {
      await settingsChanged(r.ws, r.room);
      say("This room is now end-to-end encrypted. Nothing was sent: send it again to send it encrypted.", true);
      return false;
    }
    fail(e); return false;
  }
}

/** Replays queued offline messages in FIFO order once back online. */
export async function flushOutbox(): Promise<number> {
  if (flushingOutbox.value || !chat || !outbox.value.length || !online.value) return 0;
  flushingOutbox.value = true;
  let sent = 0;
  try {
    for (const item of [...outbox.value]) {
      if (!online.value) break;
      try {
        const files = item.attachments?.length ? item.attachments : undefined;
        const env = item.encrypted
          ? await (await e2eeFor(item.ws)).post(item.room, item.text, { ...(item.thread ? { thread: item.thread } : {}), ...(item.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) })
          : await api().post(item.ws, item.room, item.text, { ...(item.thread ? { thread: item.thread } : {}), ...(item.broadcast ? { broadcast: true } : {}), ...(files ? { attachments: files } : {}) });
        setOutbox(removeOutboxItem(outbox.value, item.id));
        void onLive(roomKey(item.ws, item.room), env);
        sent++;
      } catch (e) {
        if (isNetworkError(e, online.value)) break;
        const msg = e instanceof Error ? e.message : String(e);
        setOutbox(outbox.value.map((x) => (x.id === item.id ? { ...x, lastError: msg } : x)));
      }
    }
    if (sent > 0) say(`Sent ${sent} queued ${sent === 1 ? "message" : "messages"}`);
  } finally {
    flushingOutbox.value = false;
  }
  return sent;
}

let ephemeralSeq = 0;
function addEphemeral(e: Omit<Ephemeral, "time" | "key"> & { key?: string }) {
  const key = e.key ?? `local:${++ephemeralSeq}`;
  // One handler answer can arrive twice: in the run's result and through the inbox.
  if (ephemerals.value.some((x) => x.key === key || (e.command && x.command === e.command && x.text === e.text))) return;
  ephemerals.value = [...ephemerals.value.slice(-19), { ...e, key, time: Math.floor(Date.now() / 1000) }];
}
export function dismissEphemeral(key: string) {
  ephemerals.value = ephemerals.value.filter((e) => e.key !== key);
}

/** Runs a slash command in the open room (or thread). Returns false if the relay refused it. */
export async function runCommand(line: string, threadId?: string): Promise<boolean> {
  const r = room.value;
  if (!r) return false;
  const where = { ws: r.ws, room: roomName(r.room), ...(threadId ? { thread: threadId } : {}) };
  let res: ChatCommandResult;
  try {
    res = await api().run(r.ws, r.room, line, threadId ? { thread: threadId } : {});
  } catch (e) {
    addEphemeral({ ...where, title: line.split(/\s/)[0]!, text: e instanceof Error ? e.message : String(e), contentType: "text/plain", error: true });
    return true; // the line is spent: its error shows under it
  }
  const title = `/${res.command}`;
  if (res.ephemeral) addEphemeral({ ...where, title, text: res.ephemeral });
  if (res.response && res.response.visibility === "ephemeral") addEphemeral({ ...where, title, text: res.response.message, contentType: res.response.content_type, command: res.id });
  if (res.error) addEphemeral({ ...where, title, text: res.error, contentType: "text/plain", error: true });
  if (res.message && (res.message as Envelope).chat) void onLive(roomKey(r.ws, r.room), res.message as Envelope);
  if (["topic", "describe", "join", "leave", "invite", "kick"].includes(res.command)) void refreshWorkspace();
  if (res.command === "dm" && res.dm) { void refreshWorkspace(); const id = res.dm.id; if (id) navigate({ view: "room", ws: r.ws, room: { dm: id } }); }
  if (res.command === "remind") void loadReminders();
  return true;
}

export async function edit(id: string, text: string): Promise<boolean> {
  const r = room.value;
  if (!r) return false;
  try {
    if (isEncrypted(r.room)) await (await e2eeFor(r.ws)).edit(r.room, id, text);
    else await api().edit(r.ws, r.room, id, text);
    await refreshMessage(id);
    return true;
  } catch (e) { fail(e); return false; }
}

export async function remove(id: string) {
  const r = room.value;
  if (!r) return;
  try { await api().delete(r.ws, r.room, id); await refreshMessage(id); } catch (e) { fail(e); }
}

export async function toggleReaction(m: ChatMessage, emoji: string) {
  const r = room.value, mine = me.value;
  if (!r || !mine) return;
  const reacted = m.reactions.some((x) => x.emoji === emoji && x.accounts.includes(mine.id));
  try {
    if (reacted) await api().unreact(r.ws, r.room, m.id, emoji);
    else await api().react(r.ws, r.room, m.id, emoji);
    await refreshMessage(m.id);
  } catch (e) { fail(e); }
}

export async function togglePin(m: ChatMessage) {
  const r = room.value;
  if (!r) return;
  try {
    if (m.pinned_at) await api().unpin(r.ws, r.room, m.id);
    else await api().pin(r.ws, r.room, m.id);
    await refreshMessage(m.id);
  } catch (e) { fail(e); }
}

/** The permalink of a message (a reply links into its root's thread). */
export function messageLink(m: ChatMessage): string {
  const r = room.value;
  if (!r) return location.href;
  const target: Route = m.thread && !m.broadcast
    ? { view: "room", ws: r.ws, room: r.room, id: m.thread, reply: m.id }
    : { view: "room", ws: r.ws, room: r.room, id: m.id };
  return location.origin + routePath(target);
}

export async function copyLink(m: ChatMessage) {
  const link = messageLink(m);
  try {
    await navigator.clipboard.writeText(link);
    say("Link copied");
  } catch {
    say(link);
  }
}

// ---------- attention: unreads, levels, follows, reminders (spec/chat.md §8) ----------

let unreadSeq = 0;
/** Re-reads every room's unread counts (on open, on inbox events, on focus, and every minute). */
export async function refreshUnreads() {
  const w = workspace.value;
  if (!w || !chat) return;
  const seq = ++unreadSeq;
  try {
    const u = await chat.unreads(w.ws);
    if (seq !== unreadSeq || workspace.value?.ws !== w.ws) return;
    batch(() => {
      unreads.value = new Map(u.rooms.map((x) => [x.room, x]));
      inboxTopic.value = u.inbox;
    });
  } catch { /* the next refresh tries again */ }
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refreshUnreads(), 250);
}

let inbox: Subscription | null = null;
let poller: ReturnType<typeof setInterval> | undefined;
const onFocus = () => { if (document.visibilityState === "visible") { refreshSoon(); void markSeen(); } };

function closeInbox() {
  inbox?.close();
  inbox = null;
  clearInterval(poller);
  removeEventListener("focus", onFocus);
  document.removeEventListener("visibilitychange", onFocus);
}

/** Follows the viewer's inbox live: each notification refreshes the counts (and is shown, unless it's about what they're looking at). */
function goInbox(ws: string) {
  closeInbox();
  const topic = inboxTopic.value;
  if (!se || !topic) return;
  inbox = se.subscribe(topic, (env) => onNotification(ws, env), { autoAck: false, raw: true });
  poller = setInterval(() => void refreshUnreads(), 60_000);
  addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onFocus);
}

function onNotification(ws: string, env: Envelope) {
  if (workspace.value?.ws !== ws || env.chat?.kind !== "notify") return;
  refreshSoon();
  const reason = env.chat.reason as string | undefined;
  if (reason === "reminder") void loadReminders();
  if (reason === "response") {
    // A command's answer meant only for you: shown under the room it ran in.
    addEphemeral({
      key: `resp:${String(env.chat.response ?? env.id)}`, ws, room: String(env.chat.room ?? ""), ...(typeof env.chat.thread === "string" ? { thread: env.chat.thread } : {}),
      title: env.title ?? "Command", text: env.message ?? "", ...(env.content_type ? { contentType: env.content_type } : {}), ...(typeof env.chat.command === "string" ? { command: env.chat.command } : {}),
    });
  }
  const r = room.value;
  const here = r && typeof env.chat.room === "string" && roomName(r.room) === env.chat.room && document.visibilityState === "visible";
  if (!here && env.title && !(reason === "response" && r && workspace.value?.ws === ws)) say(`${env.title}${env.message ? `: ${env.message}` : ""}`);
}

const seenSent = new Map<string, string>();
/** Marks the open room read up to its newest message, while the viewer can see it. */
export async function markSeen() {
  const r = room.value, w = workspace.value;
  if (!r || !w || !chat || r.loading || r.hasNewer || document.visibilityState !== "visible") return;
  const last = [...r.messages].reverse().find((m) => !m.thread || m.broadcast);
  if (!last) return;
  const key = roomName(r.room);
  const u = unreads.value.get(key);
  if (!u) return; // not a room the viewer has joined
  if ((u.last_read && u.last_read >= last.id && !u.mentions) || seenSent.get(`${w.ws}/${key}`) === last.id) return;
  seenSent.set(`${w.ws}/${key}`, last.id);
  try {
    await chat.markRead(w.ws, r.room, last.id);
    const next = new Map(unreads.value);
    next.set(key, { ...u, unread: 0, mentions: 0, last_read: last.id > (u.last_read ?? "") ? last.id : u.last_read });
    unreads.value = next;
  } catch { seenSent.delete(`${w.ws}/${key}`); }
}

/** Marks the open thread read, acknowledging its notifications. */
async function markThreadSeen() {
  const r = room.value, w = workspace.value, t = thread.value;
  if (!r || !w || !t || !chat || document.visibilityState !== "visible") return;
  const last = t.messages[t.messages.length - 1];
  if (!last) return;
  try {
    const { acked } = await chat.markRead(w.ws, r.room, last.id, t.root);
    if (acked) refreshSoon();
  } catch { /* not important */ }
}

export async function setLevel(level: ChatLevel) {
  const r = room.value, w = workspace.value;
  if (!r || !w) return;
  try {
    await api().setLevel(w.ws, r.room, level);
    await refreshUnreads();
    say(level === "follow" ? "You'll be notified about @channel and @here here." : level === "mute" ? "Muted: you'll be notified only when mentioned by name." : "Ignored: no unreads or notifications from here.");
  } catch (e) { fail(e); }
}

async function loadThreadFollow(root: string) {
  const r = room.value, w = workspace.value;
  if (!r || !w || !chat) return;
  try {
    const f = await chat.follow(w.ws, r.room, root);
    if (thread.value?.root === root) threadFollowing.value = f.following;
  } catch { /* unknown */ }
}

export async function toggleThreadFollow() {
  const r = room.value, w = workspace.value, t = thread.value;
  if (!r || !w || !t) return;
  try {
    const f = await api().follow(w.ws, r.room, t.root, !threadFollowing.value);
    threadFollowing.value = f.following;
  } catch (e) { fail(e); }
}

/** "Remind me about this" on a message: in `inS` seconds. */
export async function remindAbout(m: ChatMessage, inS: number) {
  const r = room.value, w = workspace.value;
  if (!r || !w) return;
  try {
    const rem = await api().remind(w.ws, { in_s: inS }, { room: r.room, message_id: m.id });
    say(`I'll remind you ${new Date(rem.at * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}`);
    await loadReminders();
  } catch (e) { fail(e); }
}

export async function loadReminders() {
  const w = workspace.value;
  if (!w || !chat) return;
  try {
    const { reminders: list } = await chat.reminders(w.ws, { all: true });
    if (workspace.value?.ws === w.ws) reminders.value = list;
  } catch (e) { fail(e); }
}

export async function snoozeReminder(id: string, inS: number) {
  const w = workspace.value;
  if (!w) return;
  try { await api().updateReminder(w.ws, id, { in_s: inS }); await loadReminders(); } catch (e) { fail(e); }
}

export async function deleteReminder(id: string) {
  const w = workspace.value;
  if (!w) return;
  try { await api().deleteReminder(w.ws, id); await loadReminders(); } catch (e) { fail(e); }
}

/** The reminders' calendar feed URL (carries the signed-in token, so treat it like a password). */
export function calendarUrl(): string | null {
  const w = workspace.value;
  if (!w || !chat || !token.value) return null;
  const auth = btoa(`Bearer ${token.value}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${location.origin}${chat.calendarPath(w.ws)}?auth=${auth}`;
}

/** The link a reminder opens: its message, or its room. */
export function reminderLink(r: Pick<ChatReminder, "room" | "message_id">): string | null {
  const w = workspace.value;
  if (!w || !r.room) return null;
  const roomRef: ChatRoom = r.room.startsWith("c_") ? { channel: r.room.slice(2) } : { dm: r.room.slice(2) };
  return routePath({ view: "room", ws: w.ws, room: roomRef, ...(r.message_id ? { id: r.message_id } : {}) });
}

export async function loadLater() {
  const w = workspace.value;
  if (!w || !chat) return;
  try {
    const { items } = await chat.later(w.ws, { all: true });
    if (workspace.value?.ws === w.ws) laterItems.value = items;
  } catch (e) { fail(e); }
}

export async function saveForLater(m: ChatMessage) {
  const r = room.value, w = workspace.value;
  if (!r || !w) return;
  try {
    const preview = m.enc ? undefined : m.message?.trim().slice(0, 200);
    await api().saveLater(w.ws, r.room, m.id, preview);
    say("Saved for later");
    void loadLater();
  } catch (e) { fail(e); }
}

export async function setLaterStatus(id: string, status: "open" | "done") {
  const w = workspace.value;
  if (!w) return;
  try { await api().updateLater(w.ws, id, { status }); await loadLater(); } catch (e) { fail(e); }
}

export async function deleteLaterItem(id: string) {
  const w = workspace.value;
  if (!w) return;
  try { await api().deleteLater(w.ws, id); await loadLater(); } catch (e) { fail(e); }
}

// ---------- channel bookmarks (^chat-app-bookmarks-files) ----------

export async function loadBookmarks(wsName = workspace.value?.ws, chName = openChannel()) {
  if (!wsName || !chName || !chat) { bookmarks.value = []; return; }
  try {
    const res = await chat.bookmarks(wsName, chName);
    if (workspace.value?.ws === wsName && openChannel() === chName) bookmarks.value = res.bookmarks;
  } catch { /* non-members or older relays */ }
}

export async function addBookmark(title: string, url: string): Promise<boolean> {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) return false;
  try {
    await api().addBookmark(w.ws, ch, { title, url });
    await loadBookmarks(w.ws, ch);
    say("Bookmark added");
    return true;
  } catch (e) { fail(e); return false; }
}

export async function deleteBookmark(id: string) {
  const w = workspace.value, ch = openChannel();
  if (!w || !ch) return;
  try {
    await api().deleteBookmark(w.ws, ch, id);
    await loadBookmarks(w.ws, ch);
    say("Bookmark removed");
  } catch (e) { fail(e); }
}

export function openPanel(p: Panel) {
  // Another panel (or none) in place of the search: the page's address stops naming the search.
  if (p !== "search" && panel.value === "search") setSearchUrl(null, false);
  panelOpens++;
  panel.value = p;
  if (p === "reminders") void loadReminders();
  if (p === "later") void loadLater();
  if (p === "policy" || p === "notifications") void loadPolicy();
  if (p === "policy") void loadPolicyAudit();
  if (p === "integrations") void loadIntegrations();
  if (p === "invite") void loadInvites();
  if (p === "members") { channelMembers.value = null; void loadChannelMembers(); }
  if (p === "settings") { roomVerification.value = null; void loadRoomVerification(); }
}

// ---------- policies (spec/chat.md §6): the relay decides; the app explains ----------

/** The open channel's name, if a channel is open. */
const openChannel = () => {
  const r = room.value?.room;
  return r && "channel" in r ? r.channel : null;
};

export async function loadPolicy() {
  const w = workspace.value;
  if (!w) return;
  const ch = openChannel();
  try {
    const [wp, rp] = await Promise.all([api().policy(w.ws), ch && currentChannel.value?.member ? api().policy(w.ws, ch) : Promise.resolve(null)]);
    if (workspace.value?.ws !== w.ws) return;
    batch(() => { wsPolicy.value = wp; if (openChannel() === ch) roomPolicy.value = rp; });
  } catch { /* an older relay: no policies */ }
}

/** A mechanism as it applies to the viewer here (the open channel, else the workspace). */
export function mechanism(id: string): ChatMechanismView | undefined {
  return (roomPolicy.value ?? wsPolicy.value)?.mechanisms.find((m) => m.id === id);
}

/** Mechanisms a message's mention keywords use. */
export function broadMentions(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[^\w@])@(here|channel|everyone)\b/gi)) out.add(m[1]!.toLowerCase() === "here" ? "mention_here" : "mention_channel");
  return [...out];
}

export const semanticBusy = signal(false);
/** Turns search by meaning on or off (the owner's choice, and theirs to pay for). */
export async function setSemanticSearch(on: boolean) {
  const w = workspace.value;
  if (!w || semanticBusy.value) return;
  if (!on && !confirm("Turn off search by meaning? What it stored is deleted, and turning it on again costs the same as the first time.")) return;
  semanticBusy.value = true;
  try {
    const r = await api().updateWorkspace(w.ws, { semantic_search: on });
    const now = workspace.value;
    if (now?.ws === w.ws) workspace.value = { ...now, semantic_search: !!r.semantic_search };
    say(on ? "Search by meaning is on. Messages already here are being added." : "Search by meaning is off.");
  } catch (e) { fail(e); } finally { semanticBusy.value = false; }
}

export async function setMechanism(id: string, state: MechanismState, channel: string | null) {
  const w = workspace.value;
  if (!w) return;
  try {
    const r = await api().setPolicy(w.ws, { [id]: state }, channel ?? undefined);
    if (channel) roomPolicy.value = r.policy; else wsPolicy.value = r.policy;
    say(r.changes.length ? `${id} set to ${state}` : "No change");
    await loadPolicy();
    void loadPolicyAudit();
  } catch (e) { fail(e); }
}

export async function acceptMechanisms(ids: string[], channel: string | null) {
  const w = workspace.value;
  if (!w) return;
  try {
    const p = await api().consent(w.ws, ids, channel ?? undefined);
    if (channel) roomPolicy.value = p; else wsPolicy.value = p;
    say("Accepted");
    await loadPolicy();
  } catch (e) { fail(e); }
}

export async function withdrawMechanism(id: string, channel: string | null) {
  const w = workspace.value;
  if (!w) return;
  try {
    const p = await api().withdrawConsent(w.ws, id, channel ?? undefined);
    if (channel) roomPolicy.value = p; else wsPolicy.value = p;
    say("Consent withdrawn");
    await loadPolicy();
  } catch (e) { fail(e); }
}

export async function loadPolicyAudit() {
  const w = workspace.value;
  if (!w || !canAdmin.value) { policyAudit.value = null; return; }
  try { policyAudit.value = (await api().policyAudit(w.ws, { limit: 50 })).entries; } catch { policyAudit.value = null; }
}

// ---------- notification routing (the viewer's own endpoints on their inbox) ----------

export interface EndpointRow { id: string; kind: string; address: string; verified: boolean }
export interface InboxRoute { id: string; endpoint_id: string; after_s: number; min_priority: number | null; paused: boolean }

/** The viewer's endpoints and which of them their inbox goes to. */
export async function loadRouting(): Promise<{ endpoints: EndpointRow[]; routes: InboxRoute[] } | null> {
  if (!se) return null;
  const topic = inboxTopic.value;
  const [eps, subs] = await Promise.all([se.listEndpoints(), se.listSubscriptions()]);
  return {
    endpoints: eps.endpoints.map((e) => ({ id: String(e.id), kind: String(e.kind), address: String(e.address ?? ""), verified: !!e.verified_at || e.verified === true })),
    routes: subs.subscriptions.filter((x) => x.topic === topic).map((x) => ({ id: String(x.id), endpoint_id: String(x.endpoint_id), after_s: Number(x.after_s ?? 0), min_priority: (x.min_priority as number | null) ?? null, paused: !!x.paused })),
  };
}

/** Routes the inbox to an endpoint: after `afterS` seconds unread, for notifications of at least `minPriority`. */
export async function routeInbox(endpointId: string, afterS: number, minPriority: number | null): Promise<boolean> {
  const topic = inboxTopic.value;
  if (!se || !topic) return false;
  try {
    await se.createSubscription({ topic, endpoint_id: endpointId, after_s: afterS, min_priority: minPriority });
    say("Notifications routed");
    return true;
  } catch (e) { fail(e); return false; }
}

export async function unrouteInbox(id: string): Promise<boolean> {
  if (!se) return false;
  try { await se.deleteSubscription(id); return true; } catch (e) { fail(e); return false; }
}

/**
 * Enables Web Push on this browser directly from inside SubEtha Chat: registers `/sw.js`,
 * subscribes with the relay's VAPID key, creates the `webpush` endpoint, and routes the viewer's
 * chat inbox topic to it.
 */
export async function enableBrowserPush(): Promise<{ ok: boolean; message: string }> {
  const topic = inboxTopic.value;
  if (!se || !topic) return { ok: false, message: "Open a workspace first." };
  try {
    const cfg = await fetch("/v1/config").then((r) => r.json()) as { vapid_public_key?: string };
    if (!cfg.vapid_public_key) return { ok: false, message: "Web Push isn't configured on this server." };
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) {
      const ios = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
      const standalone = typeof navigator !== "undefined" && Boolean((navigator as { standalone?: boolean }).standalone);
      return {
        ok: false,
        message: ios && !standalone
          ? "On iPhone and iPad, add SubEtha Chat to the Home Screen (Share → Add to Home Screen), open it from there, and try again."
          : "This browser doesn't support Web Push.",
      };
    }
    if ((await Notification.requestPermission()) !== "granted") {
      return { ok: false, message: "Notification permission was not granted." };
    }
    const reg = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    const address = await subscribeWebPush(reg, cfg.vapid_public_key);
    const existing = await se.listEndpoints();
    const match = existing.endpoints.find((e) => e.kind === "webpush" && e.address === address);
    const ep = match ?? await se.request<{ id: string }>("POST", "/v1/endpoints", {
      kind: "webpush",
      address,
      name: `Chat (${navigator.userAgent.slice(0, 50)})`,
    });
    const epId = String(ep.id);
    const subs = await se.listSubscriptions();
    if (!subs.subscriptions.some((s) => s.topic === topic && String(s.endpoint_id) === epId)) {
      await se.createSubscription({ topic, endpoint_id: epId, after_s: 0, min_priority: 4 });
    }
    say("Browser push enabled for this device");
    return { ok: true, message: "Browser push is on for this device." };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say(msg, true);
    return { ok: false, message: msg };
  }
}

/** Disables browser push routing for this workspace inbox (and unsubscribes PushManager if present). */
export async function disableBrowserPush(routeId: string): Promise<boolean> {
  const ok = await unrouteInbox(routeId);
  if (ok) {
    try {
      const reg = typeof navigator !== "undefined" && "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration("/sw.js") : undefined;
      const sub = await reg?.pushManager.getSubscription();
      await sub?.unsubscribe();
    } catch { /* best-effort browser unsubscribe */ }
    say("Browser push turned off for this device");
  }
  return ok;
}

// ---------- integrations (spec/chat.md §9): feeds and webhooks ----------

/** Your feeds in the open workspace, and the open channel's webhooks. */
export const feeds = signal<ChatFeed[] | null>(null);
export const webhooks = signal<ChatWebhook[] | null>(null);
/** Your feeds over every workspace you're in. */
export const personalFeeds = signal<PersonalChatFeed[] | null>(null);
/** A secret the relay shows once: a new feed's URLs, an incoming hook's URL, an outgoing hook's signing secret. */
export interface Revealed { kind: "feed" | "incoming" | "outgoing"; id: string; urls?: Partial<Record<ChatFeedFormat, string>>; url?: string; secret?: string }
export const revealed = signal<Revealed | null>(null);

export async function loadIntegrations() {
  const w = workspace.value;
  if (!w) return;
  const ch = openChannel();
  try {
    const [f, h, p] = await Promise.all([api().feeds(w.ws), ch && currentChannel.value?.member ? api().webhooks(w.ws, ch) : Promise.resolve(null), api().personalFeeds()]);
    if (workspace.value?.ws !== w.ws) return;
    batch(() => { feeds.value = f.feeds; webhooks.value = h?.webhooks ?? null; personalFeeds.value = p.feeds; });
  } catch (e) { fail(e); }
}

/** A feed of the open room, the open thread, your inbox, or the current search. */
export async function createFeed(scope: "room" | "thread" | "inbox" | "search") {
  const w = workspace.value, r = room.value;
  if (!w) return;
  try {
    const at = r && scope !== "inbox" && scope !== "search" ? ("channel" in r.room ? { channel: r.room.channel } : { dm: r.room.dm }) : {};
    const t = scope === "thread" ? thread.value?.root : undefined;
    if (scope === "thread" && !t) return;
    const query = scope === "search" ? searchQuery.value.trim() : undefined;
    if (scope === "search" && !query) return;
    const f = await api().createFeed(w.ws, { ...at, scope, ...(t ? { thread: t } : {}), ...(query ? { query } : {}) });
    if (scope === "search") panel.value = "integrations";
    revealed.value = { kind: "feed", id: f.id, urls: f.urls };
    await loadIntegrations();
  } catch (e) { fail(e); }
}

/** A feed over every workspace: your notifications, or the current search. */
export async function createPersonalFeed(scope: "inbox" | "search") {
  const query = scope === "search" ? searchQuery.value.trim() : undefined;
  if (scope === "search" && !query) return;
  try {
    const f = await api().createPersonalFeed({ scope, ...(query ? { query } : {}) });
    if (scope === "search") panel.value = "integrations";
    revealed.value = { kind: "feed", id: f.id, urls: f.urls };
    await loadIntegrations();
  } catch (e) { fail(e); }
}

export async function revokePersonalFeed(id: string) {
  try {
    await api().revokePersonalFeed(id);
    if (revealed.value?.id === id) revealed.value = null;
    say("Feed revoked");
    await loadIntegrations();
  } catch (e) { fail(e); }
}

export async function revokeFeed(id: string) {
  const w = workspace.value;
  if (!w) return;
  try {
    await api().revokeFeed(w.ws, id);
    if (revealed.value?.id === id) revealed.value = null;
    say("Feed revoked");
    await loadIntegrations();
  } catch (e) { fail(e); }
}

export async function createWebhook(def: ChatWebhookDef) {
  const w = workspace.value;
  if (!w) return false;
  try {
    const h = await api().createWebhook(w.ws, def);
    revealed.value = def.direction === "incoming" ? { kind: "incoming", id: h.id, url: h.url } : { kind: "outgoing", id: h.id, secret: h.secret };
    await loadIntegrations();
    return true;
  } catch (e) { fail(e); return false; }
}

export async function setWebhook(id: string, patch: { disabled?: boolean; rotate?: boolean }) {
  const w = workspace.value;
  if (!w) return;
  try {
    const h = await api().updateWebhook(w.ws, id, patch);
    if (patch.rotate) revealed.value = h.direction === "incoming" ? { kind: "incoming", id: h.id, url: h.url } : { kind: "outgoing", id: h.id, secret: h.secret };
    else say(patch.disabled ? "Webhook disabled" : "Webhook enabled");
    await loadIntegrations();
  } catch (e) { fail(e); }
}

export async function deleteWebhook(id: string) {
  const w = workspace.value;
  if (!w) return;
  try {
    await api().deleteWebhook(w.ws, id);
    if (revealed.value?.id === id) revealed.value = null;
    say("Webhook deleted");
    await loadIntegrations();
  } catch (e) { fail(e); }
}

// ---------- search (spec/chat.md §10.2) ----------

const SCOPE_KEY = "subetha.chat.searchScope";
function loadScope(): boolean { try { return sessionStorage.getItem(SCOPE_KEY) === "all"; } catch { return false; } }

export const searchQuery = signal("");
export const searchSort = signal<SearchSort>("recent");
/**
 * Whether searches cover every workspace (CHAT_PLAN.md S4): the panel's toggle, remembered
 * for the browser tab. Search from Home always covers every workspace.
 */
export const searchAll = signal(loadScope());
/** The current search's results (null before one runs), and the cursor of the next page. */
export const searchResults = signal<ChatSearchResult[] | null>(null);
export const searchCursor = signal<string | null>(null);
export const searchBusy = signal(false);
export const searchError = signal<string | null>(null);
/** Across workspaces: those the search covers, and those it couldn't search and why. */
export const searchSearched = signal<string[]>([]);
export const searchSkipped = signal<{ workspace: string; reason: ChatSearchSkipReason }[]>([]);
/** What the shown results are for (scope, order, text), so returning to a search doesn't run it again. */
let searchShown: string | null = null;
let searchSeq = 0;
const searchKey = (q: string, sort: string, all: boolean) => `${all ? "all" : workspace.value?.ws ?? ""}|${sort}|${q}`;

/** Sets the search scope and remembers it for this tab. */
export function setSearchAll(all: boolean) {
  searchAll.value = all;
  try { sessionStorage.setItem(SCOPE_KEY, all ? "all" : "workspace"); } catch { /* ignore */ }
}

/**
 * Names the search in the page's address (or stops naming it, with null) without reloading the
 * page: a new search is a new history entry, so Back returns to the one before.
 */
function setSearchUrl(s: SearchRoute | null, push: boolean) {
  const cur = route.value;
  if (cur.view === "join") return;
  const base = withoutSearch(cur) as Exclude<Route, { view: "join" }>;
  const next: Route = s ? { ...base, search: cur.view === "home" ? { ...s, all: true } : s } : base;
  const path = routePath(next);
  if (path !== location.pathname + location.search) history[push ? "pushState" : "replaceState"](null, "", path);
  route.value = next;
}

/** A search named by the page's address: shows its results, running it only if they aren't the ones shown. */
function showSearch(s: SearchRoute) {
  const all = s.all || route.value.view === "home";
  if (searchShown === searchKey(s.q, s.sort, all) && searchResults.value !== null) {
    batch(() => { searchQuery.value = s.q; searchSort.value = s.sort; searchAll.value = all; panel.value = "search"; });
    return;
  }
  void runSearch(s.q, s.sort, false, all, { fromAddress: true });
}

/** Closes the search panel (and takes the search out of the page's address). */
export function closeSearch() {
  const r = route.value;
  if (r.view !== "join" && r.search) navigate(withoutSearch(r), true);
  else panel.value = null;
}

/**
 * Searches the open workspace, or every workspace (`all`, and always from Home), opening the
 * search panel; `more` fetches the next page.
 */
export async function runSearch(q = searchQuery.value, sort = searchSort.value, more = false, all = searchAll.value, o: { fromAddress?: boolean } = {}) {
  const w = workspace.value;
  if (route.value.view === "home" || !w) all = true;
  // By meaning is for one workspace, where its owner turned it on.
  if (sort === "semantic" && (all || !w?.semantic_search)) sort = "recent";
  const seq = ++searchSeq;
  batch(() => {
    searchQuery.value = q;
    searchSort.value = sort;
    searchAll.value = all;
    panel.value = "search";
    searchBusy.value = true;
    searchError.value = null;
    if (!more) { searchResults.value = null; searchCursor.value = null; searchSearched.value = []; searchSkipped.value = []; }
  });
  if (!more && !o.fromAddress) {
    const r = route.value;
    const same = r.view !== "join" && r.search?.q === q && r.search.all === all;
    setSearchUrl({ q, all, sort }, !same);
  }
  try {
    const cursor = more ? searchCursor.value : null;
    const opts = { sort, limit: 25, ...(cursor ? { cursor } : {}) };
    const page: ChatSearchPage & Partial<Pick<ChatSearchAllPage, "searched" | "skipped">> = all ? await api().searchAll(q, { ...opts, sort: sort === "semantic" ? "recent" : sort }) : await api().search(w!.ws, q, opts);
    if (seq !== searchSeq) return;
    searchShown = searchKey(q, sort, all);
    batch(() => {
      searchResults.value = more ? [...(searchResults.value ?? []), ...page.results] : page.results;
      searchCursor.value = page.has_more ? page.cursor ?? null : null;
      if (page.searched) { searchSearched.value = page.searched; searchSkipped.value = page.skipped ?? []; }
    });
  } catch (e) {
    if (seq !== searchSeq) return;
    batch(() => { searchError.value = e instanceof Error ? e.message.replace(/^[a-z_]+: /, "") : String(e); searchResults.value = more ? searchResults.value : []; });
  } finally {
    if (seq === searchSeq) searchBusy.value = false;
  }
}
