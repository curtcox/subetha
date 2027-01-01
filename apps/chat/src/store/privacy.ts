// Privacy and encryption settings (docs/chat-privacy.md): what changed in a room, and noticing
// encrypted rooms the first time.
import { computed, signal } from "@preact/signals";
import { type ChatChannel, type ChatRoom } from "@subetha/sdk/chat";
import { relayUrl } from "../relay.ts";
import { roomKey } from "../route.ts";
import { isEncrypted, prepareKeys } from "./e2ee.ts";
import { api, canAdmin, currentChannel, fail, load, room, say, store, workspace } from "./state.ts";
import { refreshWorkspace } from "./uploads.ts";

// A channel's owner or an admin can turn its encryption off. This browser remembers the rooms it
// saw encrypted, so when one turns plain it shows who turned encryption off and asks before the
// first message goes out in the clear (even if the relay, not a person, flipped the setting).

/** Where the docs explain each setting (the app is served next to them). */
export const PRIVACY_DOCS = relayUrl("/docs/chat-privacy");
const E2EE_SEEN = "subetha.chat.e2ee-seen";
function readSeen(): Set<string> { try { return new Set(JSON.parse(load(E2EE_SEEN) ?? "[]") as string[]); } catch { return new Set(); } }
const seenEncrypted = signal<ReadonlySet<string>>(readSeen());
function setSeen(next: Set<string>) {
  seenEncrypted.value = next;
  store(E2EE_SEEN, JSON.stringify([...next].slice(-500)));
}
export function noteEncrypted(ws: string, r: ChatRoom) {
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
export async function settingsChanged(ws: string, r: ChatRoom) {
  await refreshWorkspace().catch(() => {});
  if (room.value && roomKey(room.value.ws, room.value.room) === roomKey(ws, r)) await prepareKeys(ws, r);
}
