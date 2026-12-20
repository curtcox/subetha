// Policies (spec/chat.md §6): the relay decides; the app explains.
import { batch, signal } from "@preact/signals";
import { type ChatMechanismView, type MechanismState } from "@subetha/sdk/chat";
import { api, canAdmin, currentChannel, fail, policyAudit, room, roomPolicy, say, workspace, wsPolicy } from "./state.ts";

/** The open channel's name, if a channel is open. */
export const openChannel = () => {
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
