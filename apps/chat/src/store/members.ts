// The open channel's members, and adding or removing them.
import { isEncrypted, prepareKeys } from "./e2ee.ts";
import { applyRoute, navigate } from "./navigation.ts";
import { openChannel } from "./policy.ts";
import { api, channelMembers, fail, pendingOptIns, route, say, workspace } from "./state.ts";
import { optInsOf, refreshWorkspace } from "./uploads.ts";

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
