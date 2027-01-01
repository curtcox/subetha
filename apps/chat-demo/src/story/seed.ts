// Builds the demo's starting state: both workspaces, their conversations and the viewer's own place
// in them. Encrypted messages are sealed here with real keys, as the members' clients would.
import { base64urlDecode, base64urlEncode, deviceKeyFromSeed } from "@subetha/sdk";
import { encryptEnvelope, ulid } from "@subetha/sdk/protocol";
import { CHAT_MARKDOWN, ChatEncryption, dmTopic, mentionsOf, type ChatMessage, type ChatRoom } from "@subetha/sdk/chat";
import { logKeys } from "../relay/keys.ts";
import { clientOf } from "../relay/network.ts";
import { DemoRelay } from "../relay/relay.ts";
import { byHandle, chatRoom, topicOf, type DemoState, type DemoWorkspace } from "../relay/state.ts";
import { FEATURES } from "./features.ts";
import { addRoom, harborGuild, ME, openTides, tidepool } from "./people.ts";
import { DMS, GUILD, OPEN, PRIVATE, SEALED } from "./private.ts";
import { PREVIEWS } from "./previews.ts";
import { tell, timeOf, type Script } from "./teller.ts";
import { WORK } from "./work.ts";

/** Raise this when the sample data changes, so a visitor's saved copy is replaced. */
export const VERSION = 1;

/** The devices of members who read encrypted rooms: a name for each, by handle. */
const DEVICES: Record<string, string> = { maya: "Maya's laptop", tomas: "Tomás's phone", scout: "Chat bridge" };

/** A sample member's own encryption client, as their browser or bridge would have. */
export async function deviceOf(relay: DemoRelay, ws: DemoWorkspace, handle: string): Promise<ChatEncryption | null> {
  const seed = relay.state.seeds[handle], member = byHandle(ws, handle);
  return seed && member ? new ChatEncryption(clientOf(relay, member.account), ws.name, await deviceKeyFromSeed(base64urlDecode(seed))) : null;
}

/** The sample members with a device who are in a room. */
export const keyHolders = (relay: DemoRelay, ws: DemoWorkspace, members: Record<string, number>) =>
  Object.keys(relay.state.seeds).filter((h) => (byHandle(ws, h)?.account ?? "") in members);

async function seal(relay: DemoRelay, ws: DemoWorkspace, script: Script, now: number) {
  const DAY = 86400_000;
  for (const [handle, name] of Object.entries(DEVICES)) {
    relay.state.seeds[handle] = base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
    await (await deviceOf(relay, ws, handle))!.register(name);
  }
  for (const [id, lines] of Object.entries(script)) {
    const room = ws.rooms.find((r) => r.id === id)!, where: ChatRoom = chatRoom(id);
    const key = (await (await deviceOf(relay, ws, lines[0]!.by))!.ready(where))!;
    let at = 0;
    for (const line of lines) {
      at = timeOf(line.at, now, at);
      const thread = line.under ? relay.state.marks[line.under]! : undefined, mentions = mentionsOf(line.text);
      const envelope = await encryptEnvelope({
        id: ulid(at), time: Math.floor(at / 1000), topic: topicOf(ws.name, id), message: line.text, content_type: CHAT_MARKDOWN,
        chat: { v: 1, kind: thread ? "reply" : "post", ...(thread ? { thread } : {}), ...(mentions.length ? { mentions } : {}) },
      } as unknown as Parameters<typeof encryptEnvelope>[0], key.key, key.kid);
      const { message } = relay.post(ws, room, byHandle(ws, line.by)!, { envelope, at });
      if (line.mark) relay.state.marks[line.mark] = message.id;
    }
  }
  // The devices and the key are as old as the conversation they're for.
  const aged = now - 3 * DAY, log = ws.key_log.splice(0);
  for (const d of ws.devices) d.created_at = aged;
  for (const r of ws.rooms) for (const k of r.keys) k.created_at = aged;
  for (const { seq: _s, prev_hash: _p, entry_hash: _e, ...entry } of log) await logKeys(ws, { ...entry, time: aged });
}

/** Everything read except what should greet the visitor: the last few messages of some rooms. */
function readUpTo(ws: DemoWorkspace, me: string, unread: Record<string, number>) {
  for (const r of ws.rooms) {
    if (!(me in r.members)) continue;
    const main = r.messages.filter((m: ChatMessage) => !m.thread || m.broadcast), left = unread[r.id] ?? 0;
    r.last_read = (left ? main.at(-1 - left) : main.at(-1))?.id ?? null;
  }
}

export async function freshState(now = Date.now()): Promise<DemoState> {
  const state: DemoState = {
    version: VERSION, seeded_at: now, me: ME, workspaces: [], files: {}, subscriptions: [], personal_feeds: [], seeds: {}, marks: {}, scenes: {}, tried: [],
    endpoints: [{ id: "ep_email", kind: "email", address: "sam@tidepool.example", verified_at: now }, { id: "ep_phone", kind: "sms", address: "+1 555 0100", verified_at: now }],
  };
  const relay = new DemoRelay(state), main = tidepool(state, now), guild = harborGuild(now), open = openTides(now);
  state.workspaces.push(main, guild, open);

  const dms: Record<string, string> = {}, script: Script = { ...WORK, ...FEATURES, ...PRIVATE };
  for (const [who, lines] of Object.entries(DMS)) {
    const handles = ["sam", ...who.split(" ")], id = (await dmTopic(main.name, handles.map((h) => byHandle(main, h)!.account))).split("/")[1]!;
    addRoom(main, id, lines[0]!.by, 2, { private: true, who: handles.join(" ") });
    dms[who] = id;
    script[id] = lines;
  }
  tell(relay, main, script, now);
  tell(relay, guild, GUILD, now);
  tell(relay, open, OPEN, now);
  await seal(relay, main, SEALED, now);

  const { marks } = state, me = ME.id;
  readUpTo(main, me, { c_general: 1, "c_release-2-4": 2, c_support: 1, c_agents: 1, [dms.coda!]: 1, [dms.maya!]: 1 });
  readUpTo(guild, me, { c_tides: 1 });
  const note = (room: string, message: string, reason: string, thread?: string) => main.notes.push({ room, message: marks[message] ?? message, reason, read: false, ...(thread ? { thread: marks[thread]! } : {}) });
  note("c_release-2-4", "approval", "mention");
  note("c_support", "regatta-draft", "mention", "regatta");
  for (const id of [dms.coda!, dms.maya!]) note(id, main.rooms.find((r) => r.id === id)!.messages.at(-1)!.id, "dm");

  const time = (mark: string) => Math.floor(now / 1000) - (mark === "decision" ? 86400 : 3600);
  main.later.push({ id: "ltr_decision", room: "c_research", message_id: marks.decision!, text: null, status: "open", created_at: time("decision"), updated_at: time("decision") });
  main.reminders.push({ id: "rem_demo", at: Math.floor(now / 1000) + 3 * 3600, text: "Say why we built automatic offers, at the demo", room: null, message_id: null, target: "inbox", created_at: time(""), state: "pending", fired_at: null });
  main.scheduled.push({ id: "sch_notes", room: "c_general", at: Math.floor(now / 1000) + 5 * 3600, message: "The 2.4 release notes are out. Thank you, everyone!", created_at: time(""), state: "pending", message_id: null, error: null });
  state.subscriptions.push({ id: "sub_phone", topic: `@${main.name}/m-${ME.handle}_inbox`, endpoint_id: "ep_phone", after_s: 900, min_priority: 4, paused: false });
  return state;
}

export const withPreviews = (relay: DemoRelay) => { relay.previews = PREVIEWS; return relay; };
