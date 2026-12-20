// The viewer's workspaces and the open workspace's custom emoji.
import { batch } from "@preact/signals";
import { type CommandArgsSchema, type ChatEmoji, type ChatRoom } from "@subetha/sdk/chat";
import { closeInbox, goInbox, refreshUnreads } from "./attention.ts";
import { feeds, revealed, webhooks } from "./integrations.ts";
import { closeLive } from "./live.ts";
import { loadPolicy } from "./policy.ts";
import { api, commands, customEmoji, customEmojiList, ephemerals, fail, inboxTopic, panel, reminders, room, roomPolicy, say, thread, unreads, workspace, wsPolicy } from "./state.ts";

export async function openWorkspace(ws: string) {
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
