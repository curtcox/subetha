// The sample members as actors: each says, edits and reacts through the demo's relay, under the
// same rules as the visitor. What they say is in rules.ts, scenes.ts and commands.ts.
import { chatOf } from "./place.ts";
import type { ChatEncryption, ChatMessage } from "@subetha/sdk/chat";
import { requireMechanism } from "../relay/policy.ts";
import type { DemoRelay } from "../relay/relay.ts";
import { byHandle, chatRoom, type DemoRoom, type DemoWorkspace } from "../relay/state.ts";
import { drawnId, sampleFile } from "../story/files.ts";
import { fileUrl } from "../relay/files.ts";
import { deviceOf } from "../story/seed.ts";

/** Where something is said. Rooms are looked up each time, since another tab may have replaced the state. */
export interface Place { ws: string; room: string; thread?: string }
export interface Said { files?: string[]; also?: boolean }

export class Cast {
  readonly relay: DemoRelay;
  /** How long a second lasts (ms); tests shorten it. */
  readonly second: number;
  private readonly devices = new Map<string, ChatEncryption>();

  constructor(relay: DemoRelay, second = 1000) {
    this.relay = relay;
    this.second = second;
  }

  get me() { return this.relay.state.me; }
  wait(seconds: number) { return new Promise<void>((done) => setTimeout(done, seconds * this.second)); }

  at(p: Place): { ws: DemoWorkspace; room: DemoRoom } | null {
    const ws = this.relay.state.workspaces.find((w) => w.name === p.ws), room = ws?.rooms.find((r) => r.id === p.room);
    return ws && room ? { ws, room } : null;
  }

  /** `[[mark]]` in a text becomes a link to the sample message of that mark. */
  linked(ws: string, text: string): string {
    return text.replace(/\[\[([^\]]+)\]\]/g, (_, mark: string) => chatOf(this.relay.state, ws, mark) ?? "an earlier message");
  }

  private async device(ws: DemoWorkspace, handle: string): Promise<ChatEncryption | null> {
    const known = this.devices.get(handle) ?? await deviceOf(this.relay, ws, handle);
    if (known) this.devices.set(handle, known);
    return known;
  }

  /** Posts as a member; null when the room doesn't let them (the policy is the visitor's to change). */
  async say(p: Place, handle: string, text: string, o: Said = {}): Promise<string | null> {
    const here = this.at(p), by = here && byHandle(here.ws, handle);
    if (!here || !by) return null;
    const message = this.linked(p.ws, text), to = p.thread ? { thread: p.thread, ...(o.also ? { broadcast: true } : {}) } : {};
    try {
      if (here.room.encrypted) return (await (await this.device(here.ws, handle))?.post(chatRoom(p.room), message, to))?.id ?? null;
      const attachments = o.files?.map((name) => {
        const { file, about } = sampleFile(name);
        this.relay.state.files[drawnId(name)] = file;
        return { ...about, url: fileUrl(drawnId(name)) };
      });
      return this.relay.post(here.ws, here.room, by, { message, ...to, ...(attachments ? { attachments } : {}) }).message.id;
    } catch { return null; }
  }

  async edit(p: Place, handle: string, id: string | null, text: string) {
    const here = this.at(p), by = here && byHandle(here.ws, handle);
    if (!here || !by || !id) return;
    try { this.relay.edit(here.ws, here.room, by, id, { message: this.linked(p.ws, text) }); } catch { /* deleted, or edits are off */ }
  }

  /** Whether the room's policy lets this agent post: where it doesn't, the agent stays silent. */
  mayPost(p: Place, handle: string): boolean {
    const here = this.at(p), by = here && byHandle(here.ws, handle);
    if (!here || !by) return false;
    try { requireMechanism(here.ws, here.room, "agents_post", by.account); return true; } catch { return false; }
  }

  react(p: Place, handle: string, id: string | null | undefined, emoji: string, on = true) {
    const here = this.at(p), by = here && byHandle(here.ws, handle);
    if (!here || !by || !id) return;
    try { this.relay.react(here.ws, here.room, by, id, emoji, on); } catch { /* deleted meanwhile */ }
  }

  /** What a message says, as `handle` reads it: null when it's encrypted and they hold no key. */
  async read(ws: DemoWorkspace, room: DemoRoom, m: ChatMessage, handle: string): Promise<string | null> {
    if (m.enc === undefined) return m.message ?? "";
    const device = await this.device(ws, handle);
    if (!device) return null;
    await device.ready(chatRoom(room.id));
    const [open] = await device.decrypt(chatRoom(room.id), [m]);
    return open?.undecryptable ? null : open?.message ?? null;
  }
}
