// Integrations (spec/chat.md §9): feeds and webhooks.
import { batch, signal } from "@preact/signals";
import { type ChatFeed, type PersonalChatFeed, type ChatFeedFormat, type ChatWebhook, type ChatWebhookDef } from "@subetha/sdk/chat";
import { openChannel } from "./policy.ts";
import { searchQuery } from "./search.ts";
import { api, currentChannel, fail, panel, room, say, thread, workspace } from "./state.ts";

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
