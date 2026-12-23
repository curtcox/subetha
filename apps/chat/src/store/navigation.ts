// Navigation: applying a route, and which side panel is open.
import { batch } from "@preact/signals";
import { step } from "../report.tsx";
import { parseRoute, routePath, sameRoom, type Route } from "../route.ts";
import { closeInbox, loadLater, loadReminders } from "./attention.ts";
import { loadRoomVerification, roomVerification } from "./e2ee.ts";
import { loadIntegrations } from "./integrations.ts";
import { invite, loadInvite, loadInvites } from "./invites.ts";
import { closeLive } from "./live.ts";
import { loadChannelMembers } from "./members.ts";
import { loadPolicy, loadPolicyAudit } from "./policy.ts";
import { openRoom, openThread } from "./rooms.ts";
import { setSearchUrl, showSearch } from "./search.ts";
import { type Panel, channelMembers, chat, fail, highlight, inboxTopic, panel, room, route, thread, unreads, workspace } from "./state.ts";
import { openWorkspace } from "./workspaces.ts";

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
export async function applyRoute(r: Route, force = false, keepPanel = false) {
  const seq = ++routeSeq;
  const opens = panelOpens;
  step("opened a page", { page: r.view });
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

export function openPanel(p: Panel) {
  // Another panel (or none) in place of the search: the page's address stops naming the search.
  if (p !== "search" && panel.value === "search") setSearchUrl(null, false);
  panelOpens++;
  step("opened a panel", { panel: p ?? "none" });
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
