// The relay's chat routes (spec/openapi.yaml) that the app uses, answered from the demo's state.
import { parseCommandArgs, parseCommandLine, parseNaturalTime, SYSTEM_COMMANDS, WORKSPACE_RE, CHANNEL_NAME_RE, dmTopic, type ChatChannel, type ChatDm, type ChatLevel, type ChatMember, type ChatMessage } from "@subetha/sdk/chat";
import type { WrappedKey } from "@subetha/sdk";
import { inboxOf, markRead, unreads } from "./attention.ts";
import { runBuiltIn } from "./commands.ts";
import { storeFile } from "./files.ts";
import { accountRoutes, integrationRoutes } from "./integrations.ts";
import { joinWorkspace } from "./invites.ts";
import { addDevice, putRoomKeys, removeDevice, roomKeys } from "./keys.ts";
import { acceptToJoin, consent, optIns, policyView, requireMechanism, setPolicy } from "./policy.ts";
import { follow, type DemoRelay, type Draft } from "./relay.ts";
import { search, type Sort } from "./search.ts";
import { bareName, byHandle, emptyRoom, isAdmin, isChannel, newId, nowS, RelayError, roomIdOf, topicOf, type DemoRoom, type DemoWorkspace } from "./state.ts";

type Json = Record<string, unknown>;
export interface Request { relay: DemoRelay; account: string | null; method: string; path: string; query: URLSearchParams; body: Json; bytes?: Uint8Array; type?: string }
interface InWorkspace extends Request { ws: DemoWorkspace; you: ChatMember }
interface InRoom extends InWorkspace { room: DemoRoom }

const text = (v: unknown) => (typeof v === "string" ? v : "");
const notFound = (r: Request) => new RelayError("not_found", `the demo's relay has no ${r.method} ${r.path}`);

/** Answers one request as `account` (null: with no credential). */
export async function answer(relay: DemoRelay, account: string | null, method: string, url: string, body: unknown = {}, file: { bytes?: Uint8Array; type?: string } = {}): Promise<unknown> {
  const u = new URL(url, "https://relay.invalid");
  const r: Request = { relay, account, method, path: u.pathname, query: u.searchParams, body: (body ?? {}) as Json, ...file };
  relay.tell({ type: "request", method, path: u.pathname + u.search, account });
  const out = await route(r);
  if (method !== "GET") relay.changed();
  return out;
}

async function route(r: Request): Promise<unknown> {
  const chat = /^\/v1\/chat\/([^/]+)(?:\/(.*))?$/.exec(r.path);
  if (!chat) return accountRoutes(r);
  const [, first, rest = ""] = chat as unknown as [string, string, string | undefined];
  const parts = rest.split("/").filter(Boolean).map(decodeURIComponent);
  if (first === "workspaces" && !rest) return r.method === "POST" ? createWorkspace(r) : listWorkspaces(r);
  if (first === "search" && !rest) return searchAll(r);
  if (first === "me" || first === "mechanisms") return accountRoutes(r);
  if (parts[0] === "join" && r.method === "POST") return joinWorkspace(r.relay, r.account, first, text(r.body.code), r.body);
  const at: InWorkspace = { ...r, ...r.relay.workspace(first, r.account) };
  return workspaceRoutes(at, parts);
}

// ---------- workspaces ----------
const listWorkspaces = (r: Request) => ({
  workspaces: r.relay.state.workspaces.flatMap((w) => w.members.filter((m) => m.account === r.account).map((m) => ({ workspace: w.name, handle: m.handle, role: m.role, joined_at: m.joined_at }))),
});

function createWorkspace(r: Request) {
  const name = (text(r.body.workspace) || r.relay.state.me.handle).replace(/^@/, "");
  if (!WORKSPACE_RE.test(name)) throw new RelayError("bad_request", "a workspace's name is lowercase letters, digits and dashes");
  if (r.relay.state.workspaces.some((w) => w.name === name)) throw new RelayError("conflict", `@${name} already exists`);
  const now = Date.now(), { id, handle } = r.relay.state.me;
  const ws: DemoWorkspace = {
    name, title: text(r.body.name) || name, description: "", owner: handle, created_at: now, semantic_search: false,
    members: [{ account: id, handle, name: null, role: "owner", kind: "human", agent: null, joined_at: now, invited_by: null }],
    rooms: [emptyRoom("c_general", handle, now, { description: "Everyone is here", members: { [id]: now } })],
    invites: [], emoji: [], commands: [], policy: {}, consent: {}, audit: [], devices: [], key_log: [], reminders: [], scheduled: [], later: [], feeds: [], webhooks: [], notes: [],
  };
  r.relay.state.workspaces.push(ws);
  return { workspace: workspaceView(ws), general: channelView(ws, ws.rooms[0]!, id) };
}

const workspaceView = (w: DemoWorkspace) => ({ workspace: w.name, owner: w.owner, name: w.title, description: w.description, created_at: w.created_at, semantic_search: w.semantic_search });

const channelView = (ws: DemoWorkspace, r: DemoRoom, me: string): ChatChannel => ({
  name: bareName(r.id), topic: topicOf(ws.name, r.id), private: r.private, public_read: r.public_read, description: r.description, topic_line: r.topic_line, guidelines: r.guidelines,
  created_by: r.created_by, created_at: r.created_at, archived: r.archived, member: me in r.members, member_count: Object.keys(r.members).length,
  encrypted: r.encrypted, encryption_changed_at: r.encryption_changed_at, encryption_changed_by: r.encryption_changed_by, opt_ins: optIns(ws, r).map((o) => o.id),
});
const dmView = (ws: DemoWorkspace, r: DemoRoom): ChatDm => ({ id: bareName(r.id), topic: topicOf(ws.name, r.id), members: ws.members.filter((m) => m.account in r.members).map((m) => m.handle), created_at: r.created_at, encrypted: r.encrypted });

async function workspaceRoutes(r: InWorkspace, [what, id, ...rest]: string[]): Promise<unknown> {
  const { ws, you, method, body, relay } = r;
  switch (what) {
    case undefined:
      if (method === "PATCH") {
        if (!isAdmin(you) || (body.semantic_search !== undefined && you.role !== "owner")) throw new RelayError("forbidden", "only the owner can change that");
        if (typeof body.semantic_search === "boolean") ws.semantic_search = body.semantic_search;
      }
      return { ...workspaceView(ws), member_count: ws.members.length, you };
    case "members": return members(r, id);
    case "channels": return id ? channel({ ...r, room: relay.room(ws, `c_${id}`, you.account) }, rest) : channels(r);
    case "dms": return id ? inRoom({ ...r, room: relay.room(ws, `d_${id}`, you.account) }, rest) : dms(r);
    case "me": return mine(r, id, rest);
    case "policy": return policy(r, null, [id, ...rest]);
    case "commands": return { commands: ws.commands.filter((c) => !c.channel || c.channel === r.query.get("channel")), system: SYSTEM_COMMANDS };
    case "search":
      requireMechanism(ws, null, "search", you.account);
      return search(relay.state, [ws], r.query.get("q") ?? "", { ...searchPage(r), all: false });
    case "e2ee": {
      const entries = ws.key_log.filter((e) => e.seq > Number(r.query.get("after") ?? 0)).slice(0, Number(r.query.get("limit") ?? 100)), last = ws.key_log.at(-1);
      return { entries, head: last ? { seq: last.seq, hash: last.entry_hash } : null };
    }
    case "emoji": return emoji(r, id);
    case "uploads": {
      if (!r.bytes) throw new RelayError("bad_request", "send the file's bytes");
      const type = r.type ?? "application/octet-stream";
      if (type.startsWith("video/")) requireMechanism(ws, null, "video_upload", you.account);
      return { ...storeFile(relay.state, r.query.get("name") ?? "file", type, r.bytes), expires: nowS() + 3600 };
    }
    case "unfurl": {
      requireMechanism(ws, null, "link_unfurl", you.account);
      const url = r.query.get("url") ?? "";
      return relay.previews[url] ? { url, ...relay.previews[url] } : { url, unavailable: "the demo doesn't fetch pages" };
    }
    default: return integrationRoutes(r, what, id);
  }
}

const searchPage = (r: Request) => ({ sort: (r.query.get("sort") ?? "recent") as Sort, limit: Number(r.query.get("limit") ?? 25), cursor: Number(r.query.get("cursor") ?? 0) });
function searchAll(r: Request) {
  const { searchable, skipped } = r.relay.searchable(r.account);
  return { ...search(r.relay.state, searchable, r.query.get("q") ?? "", { ...searchPage(r), all: true }), searched: searchable.map((w) => w.name), skipped };
}

function members({ ws, you, method, body }: InWorkspace, handle: string | undefined) {
  if (!handle) return { members: ws.members };
  const m = byHandle(ws, handle);
  if (!m) throw new RelayError("not_found", `no member @${handle}`);
  if (!isAdmin(you) && m !== you) throw new RelayError("forbidden", "only admins change other members");
  if (method === "DELETE") {
    if (m.role === "owner") throw new RelayError("forbidden", "the owner can't be removed");
    ws.members = ws.members.filter((x) => x !== m);
    for (const room of ws.rooms) delete room.members[m.account];
    return { removed: true };
  }
  for (const k of ["name", "agent", "role", "kind"] as const) if (k in body) Object.assign(m, { [k]: body[k] });
  return m;
}

function emoji({ relay, ws, you, method, bytes, type }: InWorkspace, name: string | undefined) {
  if (!name) return { emoji: ws.emoji };
  requireMechanism(ws, null, "custom_emoji_upload", you.account);
  ws.emoji = ws.emoji.filter((e) => e.name !== name);
  if (method === "DELETE") return { removed: true };
  const f = storeFile(relay.state, `${name}.png`, type ?? "image/png", bytes ?? new Uint8Array());
  const e = { name, url: f.url, type: f.type, created_by: you.handle, created_at: nowS() };
  ws.emoji.push(e);
  return e;
}

// ---------- channels and DMs ----------
function channels({ ws, you, method, body }: InWorkspace) {
  const me = you.account;
  if (method === "GET") return { channels: ws.rooms.filter((r) => isChannel(r) && (!r.private || me in r.members)).map((r) => channelView(ws, r, me)).sort((a, b) => a.name.localeCompare(b.name)) };
  const name = text(body.name);
  if (!CHANNEL_NAME_RE.test(name)) throw new RelayError("bad_request", "a channel's name is lowercase letters, digits, - and _, starting with a letter");
  if (ws.rooms.some((r) => r.id === `c_${name}`)) throw new RelayError("conflict", `#${name} already exists`);
  const now = Date.now();
  const room = emptyRoom(`c_${name}`, you.handle, now, { private: !!body.private || !!body.encrypted, encrypted: !!body.encrypted, description: text(body.description), topic_line: text(body.topic_line), members: { [me]: now } });
  ws.rooms.push(room);
  return channelView(ws, room, me);
}

async function dms({ relay, ws, you, method, body }: InWorkspace) {
  if (method === "GET") return { dms: ws.rooms.filter((r) => !isChannel(r) && you.account in r.members).map((r) => dmView(ws, r)) };
  const people = [you, ...((body.members ?? []) as string[]).map((h) => {
    const m = byHandle(ws, h);
    if (!m) throw new RelayError("not_found", `no member @${h}`);
    return m;
  })];
  const id = (await dmTopic(ws.name, people.map((m) => m.account), { encrypted: !!body.encrypted })).split("/")[1]!;
  let room = ws.rooms.find((r) => r.id === id);
  if (!room) {
    const now = Date.now();
    room = emptyRoom(id, you.handle, now, { private: true, encrypted: !!body.encrypted, members: Object.fromEntries(people.map((m) => [m.account, now])) });
    ws.rooms.push(room);
    relay.changed();
  }
  return dmView(ws, room);
}

function channel(r: InRoom, parts: string[]): unknown {
  const { relay, ws, you, room, method, body } = r, [what, id] = parts, me = you.account, name = bareName(room.id);
  if (what === "members") return channelMembers(r, id);
  if (what === "policy") return policy(r, room, parts.slice(1));
  if (what === "bookmarks") {
    if (method === "GET") return { bookmarks: room.bookmarks };
    if (method === "DELETE") { room.bookmarks = room.bookmarks.filter((b) => b.id !== id); return { deleted: true }; }
    const b = { id: newId("bm_"), room: room.id, title: text(body.title), url: text(body.url), added_by: you.handle, created_at: nowS() };
    room.bookmarks.push(b);
    return b;
  }
  if (what) return inRoom(r, parts);
  if (method === "GET") return channelView(ws, room, me);
  if (name === "general" && (method === "DELETE" || body.private || body.encrypted)) throw new RelayError("bad_request", "#general stays open to everyone");
  if (method === "DELETE") { ws.rooms = ws.rooms.filter((x) => x !== room); return { deleted: true }; }
  const changed = changeChannel(r);
  if (changed) relay.system(ws, room, changed.notice, { tags: ["settings"] });
  return { ...channelView(ws, room, me), ...(changed ? { changed: changed.change } : {}) };
}

/** Applies a channel update; answers what its privacy or encryption changed to, and the notice of it. */
function changeChannel({ ws, you, room, body }: InRoom) {
  const mayChange = isAdmin(you) || room.created_by === you.handle;
  for (const k of ["description", "topic_line", "guidelines"] as const) if (typeof body[k] === "string") room[k] = body[k];
  const change: { private?: boolean; encrypted?: boolean; feeds_revoked?: number; webhooks_disabled?: number } = {};
  const wasPrivate = room.private;
  if (typeof body.encrypted === "boolean" && body.encrypted !== room.encrypted) change.encrypted = body.encrypted;
  if (change.encrypted && !room.private) change.private = true;
  if (typeof body.private === "boolean" && body.private !== room.private) change.private = body.private;
  if (typeof body.archived === "boolean") room.archived = body.archived;
  if (change.encrypted === undefined && change.private === undefined) return null;
  if (!mayChange) throw new RelayError("forbidden", "only the channel's creator or an admin can change its privacy");
  room.private = change.private ?? room.private;
  const parts: string[] = [];
  if (change.encrypted !== undefined) {
    room.encrypted = change.encrypted;
    room.encryption_changed_at = Date.now();
    room.encryption_changed_by = you.handle;
    if (change.encrypted) {
      const feeds = ws.feeds.filter((f) => f.channel === bareName(room.id) && !f.revoked), hooks = ws.webhooks.filter((h) => h.channel === bareName(room.id) && !h.disabled);
      for (const f of feeds) f.revoked = true;
      for (const h of hooks) h.disabled = true;
      if (feeds.length) change.feeds_revoked = feeds.length;
      if (hooks.length) change.webhooks_disabled = hooks.length;
    }
    parts.push(change.encrypted
      ? `@${you.handle} turned on end-to-end encryption.${wasPrivate ? "" : " The channel is now private: only its members can see it."} From now on messages are encrypted on members' devices and the relay stores only ciphertext. Earlier messages stay as they were: stored in the clear.`
      : `@${you.handle} turned off end-to-end encryption. From now on messages are sent in the clear: the relay can read and store them. Messages sent while it was encrypted stay encrypted, readable only on members' devices.`);
  }
  if (change.private !== undefined && change.encrypted !== true) parts.push(`@${you.handle} made this channel ${change.private ? "private: only its members can see it, read it and add people." : "public: everyone in the workspace can find it, join it and read its history, including what was posted while it was private."}`);
  return { change, notice: `${parts.join(" ")} Details: /docs/chat-privacy` };
}

function channelMembers({ ws, you, room, method, body }: InRoom, handle: string | undefined) {
  if (method === "GET") return { members: ws.members.filter((m) => m.account in room.members).map((m) => ({ handle: m.handle, role: m.role, kind: m.kind, joined_at: room.members[m.account]! })) };
  const h = handle ?? text(body.handle), m = h ? byHandle(ws, h) : you;
  if (!m) throw new RelayError("not_found", `no member @${h}`);
  if (method === "DELETE") {
    if (m !== you && !isAdmin(you) && room.created_by !== you.handle) throw new RelayError("forbidden", "only admins remove others");
    if (bareName(room.id) === "general") throw new RelayError("bad_request", "everyone stays in #general");
    delete room.members[m.account];
    room.key_reset_at = Date.now();
    return { removed: true };
  }
  if (room.private && !(you.account in room.members)) throw new RelayError("not_found", "no such channel");
  // Someone added by another member accepts opt-ins later, for themselves.
  if (m === you) acceptToJoin(ws, room, m.account, body.accept as string[] | undefined);
  room.members[m.account] ??= Date.now();
  return { added: true };
}

// ---------- what channels and DMs share ----------
async function inRoom(r: InRoom, [what, id, sub, arg]: string[]): Promise<unknown> {
  const { relay, ws, you, room, method, body } = r;
  if (!(you.account in room.members)) throw new RelayError("forbidden", "join the channel first");
  const on = method !== "DELETE";
  switch (what) {
    case "messages":
      if (!id) return method === "POST" ? post(r) : history(r);
      if (sub === "reactions") return relay.react(ws, room, you, id, arg ?? "", on);
      if (sub === "pin") return relay.pin(room, you, id, on);
      if (sub === "follow") {
        const m = relay.message(room, id), root = m.thread ?? m.id;
        if (method === "PUT") follow(room, root, you.account);
        if (method === "DELETE") room.follows[root] = (room.follows[root] ?? []).filter((a) => a !== you.account);
        return { thread: root, following: !!room.follows[root]?.includes(you.account) };
      }
      if (method === "PATCH") return relay.edit(ws, room, you, id, body as Parameters<DemoRelay["edit"]>[4]);
      if (method === "DELETE") return relay.remove(ws, room, you, id);
      return structuredClone(relay.message(room, id));
    case "read": return { acked: markRead(ws, room, text(body.id), typeof body.thread === "string" ? body.thread : undefined) };
    case "level": room.level = body.level as ChatLevel; return { level: room.level };
    case "keys": return method === "PUT" ? putRoomKeys(ws, room, you, body.keys as WrappedKey[]) : roomKeys(ws, room, you);
    case "commands": return run(r);
  }
  throw notFound(r);
}

function history({ relay, room, query }: InRoom) {
  const before = query.get("before"), after = query.get("after"), thread = query.get("thread"), limit = Number(query.get("limit") ?? 50);
  if (thread) relay.message(room, thread);
  const all = room.messages.filter((m: ChatMessage) => (thread ? m.id === thread || m.thread === thread : !m.thread || m.broadcast) && (!before || m.id < before) && (!after || m.id > after));
  const page = after ? all.slice(0, limit) : all.slice(-limit);
  return { messages: structuredClone(page), has_more: all.length > page.length };
}

function post({ relay, ws, you, room, body }: InRoom) {
  if (body.send_at === undefined && body.delay_s === undefined) return relay.post(ws, room, you, body as Draft).envelope;
  requireMechanism(ws, room, "scheduled_messages", you.account);
  const s = { id: newId("sch_"), room: room.id, at: body.delay_s === undefined ? whenOf(body.send_at) : nowS() + Number(body.delay_s), message: text(body.message), created_at: nowS(), state: "pending" as const, message_id: null, error: null };
  ws.scheduled.push(s);
  return s;
}

function whenOf(v: unknown): number {
  const at = typeof v === "number" ? v : parseNaturalTime(text(v));
  if (at === null || at <= nowS()) throw new RelayError("bad_request", "give a time in the future");
  return at;
}

async function run({ relay, ws, you, room, body }: InRoom) {
  const line = parseCommandLine(text(body.text));
  if (!line) throw new RelayError("bad_request", "not a command");
  if (room.encrypted) throw new RelayError("bad_request", "commands are off in encrypted rooms");
  const place = { ws, room, you, ...(typeof body.thread === "string" ? { thread: body.thread } : {}) };
  const builtIn = SYSTEM_COMMANDS.find((c) => c.name === line.name);
  if (builtIn) return runBuiltIn(<T>(m: string, p: string, b?: unknown) => answer(relay, you.account, m, p, b) as Promise<T>, place, builtIn, line.text);
  const command = ws.commands.find((c) => c.name === line.name && (!c.channel || c.channel === bareName(room.id)));
  if (!command) throw new RelayError("not_found", `no command /${line.name}: type /help for the list`);
  requireMechanism(ws, room, "user_commands", you.account);
  const parsed = parseCommandArgs(command.args, line.text);
  if ("errors" in parsed) throw new RelayError("bad_request", `${parsed.errors.join("; ")}. Usage: /${command.name} ${command.usage}`);
  return relay.runCommand(place, command, parsed.args);
}

// ---------- the viewer's own ----------
function policy(r: InWorkspace, room: DemoRoom | null, [what, id]: (string | undefined)[]) {
  const { relay, ws, you, method, body } = r;
  if (what === "audit") return { entries: ws.audit.slice(0, Number(r.query.get("limit") ?? 50)), has_more: false };
  if (what === "consent") {
    consent(ws, room, you, id ? [id] : (body.mechanisms as string[]), method === "POST");
    return policyView(ws, room, you);
  }
  if (method !== "PUT") return policyView(ws, room, you);
  const { changes, notices } = setPolicy(ws, room, you, body.mechanisms as Parameters<typeof setPolicy>[3]);
  if (notices.length) relay.system(ws, room ?? ws.rooms.find((x) => x.id === "c_general")!, notices.join("\n"));
  return { changes, policy: policyView(ws, room, you) };
}

async function mine(r: InWorkspace, what: string | undefined, [id]: string[]): Promise<unknown> {
  const { ws, you, method, body } = r, all = r.query.has("all");
  const roomOf = () => (body.channel ? roomIdOf({ channel: text(body.channel) }) : body.dm ? roomIdOf({ dm: text(body.dm) }) : null);
  const found = <T extends { id: string }>(list: T[]): T => list.find((x) => x.id === id) ?? (() => { throw new RelayError("not_found"); })();
  switch (what) {
    case "unreads": return { inbox: inboxOf(ws, you.account), rooms: unreads(ws, you.account) };
    case "reminders": {
      if (method === "GET") return { reminders: ws.reminders.filter((x) => all || x.state === "pending") };
      if (method === "DELETE") { ws.reminders = ws.reminders.filter((x) => x.id !== id); return { deleted: true }; }
      const at = body.in_s !== undefined ? nowS() + Number(body.in_s) : body.at !== undefined ? whenOf(body.at) : undefined;
      if (method === "PATCH") return Object.assign(found(ws.reminders), at !== undefined ? { at, state: "pending", fired_at: null } : {}, body.text !== undefined ? { text: body.text } : {});
      const room = ws.rooms.find((x) => x.id === roomOf()), about = room?.messages.find((m) => m.id === body.message_id);
      if (body.target === "channel") requireMechanism(ws, room ?? null, "reminders_to_channel", you.account);
      const quoted = about?.enc !== undefined ? "An encrypted message" : about?.message?.replace(/\s+/g, " ").slice(0, 120);
      const rem = { id: newId("rem_"), at: at ?? nowS() + 3600, text: text(body.text) || quoted || "Reminder", room: room?.id ?? null, message_id: about?.id ?? null, target: body.target === "channel" ? "channel" as const : "inbox" as const, created_at: nowS(), state: "pending" as const, fired_at: null };
      ws.reminders.push(rem);
      return rem;
    }
    case "later": {
      if (method === "GET") return { items: ws.later.filter((x) => all || x.status === "open") };
      if (method === "DELETE") { ws.later = ws.later.filter((x) => x.id !== id); return { deleted: true }; }
      if (method === "PATCH") return Object.assign(found(ws.later), body, { updated_at: nowS() });
      const item = { id: newId("ltr_"), room: roomOf()!, message_id: text(body.message_id), text: text(body.text) || null, status: "open" as const, created_at: nowS(), updated_at: nowS() };
      ws.later = [item, ...ws.later.filter((x) => x.message_id !== item.message_id)];
      return item;
    }
    case "scheduled": {
      if (method === "DELETE") return Object.assign(found(ws.scheduled), { state: "canceled" });
      return { scheduled: ws.scheduled.filter((x) => all || x.state === "pending") };
    }
    case "devices":
      if (method === "GET") return { devices: ws.devices.filter((d) => d.account === you.account) };
      if (method === "DELETE") { await removeDevice(ws, you.account, id!); return { removed: true }; }
      return addDevice(ws, you, id!, text(body.name));
  }
  throw notFound(r);
}


