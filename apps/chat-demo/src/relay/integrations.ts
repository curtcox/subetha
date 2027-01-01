// The rest of what the app asks the relay for: the account, where notifications go, feeds,
// webhooks and invites. Their addresses are made up and lead nowhere.
import type { ChatFeed, ChatWebhook, PersonalChatFeed } from "@subetha/sdk/chat";
import { inviteRoutes, joinWithLink, previewInvite } from "./invites.ts";
import { requireMechanism } from "./policy.ts";
import type { Request } from "./routes.ts";
import { isAdmin, newId, nowS, RELAY, RelayError, roomIdOf, type DemoWorkspace } from "./state.ts";
import type { ChatMember } from "@subetha/sdk/chat";

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const feedUrls = (path: string) => ({ rss: `${path}/rss`, atom: `${path}/atom`, json: `${path}/json` });
const signedIn = (r: Request) => { if (!r.account) throw new RelayError("unauthorized"); };

/** Routes of the account rather than of a workspace. */
export function accountRoutes(r: Request): unknown {
  const { relay: { state }, method, path, body } = r, id = path.split("/").at(-1)!;
  const join = /^\/join\/@([^/]+)\/([^/]+)$/.exec(decodeURIComponent(path));
  if (join) return method === "POST" ? joinWithLink(r.relay, r.account, join[1]!, join[2]!, body) : previewInvite(r.relay, join[1]!, join[2]!);
  // No problem reports, and no push to this browser: both need a real relay.
  if (path === "/v1/config") return {};
  signedIn(r);
  if (path === "/v1/app-sessions") return { id: "demo", app: "chat-site", scopes: [], expires_at: Date.now() + 30 * 86400_000, account: { ...state.me, former_handle: null, other_handles: [] } };
  if (path === "/v1/ack" || path === "/v1/devices" || path === "/v1/dba/signin/end") return {};
  if (path === "/v1/endpoints") return { endpoints: state.endpoints };
  if (path.startsWith("/v1/subscriptions")) {
    if (method === "GET") return { subscriptions: state.subscriptions };
    if (method === "DELETE") { state.subscriptions = state.subscriptions.filter((s) => s.id !== id); return { deleted: true }; }
    const s = { id: newId("sub_"), topic: String(body.topic), endpoint_id: String(body.endpoint_id), after_s: Number(body.after_s ?? 0), min_priority: (body.min_priority as number | null) ?? null, paused: false };
    state.subscriptions.push(s);
    return s;
  }
  if (path === "/v1/chat/me/feeds" && method === "GET") return { feeds: state.personal_feeds };
  if (path === "/v1/chat/me/feeds") {
    const query = str(body.query);
    const f: PersonalChatFeed = { id: newId("feed_"), scope: query ? "search" : "inbox", ...(query ? { query } : {}), title: query ? `Search: ${query}` : "All your notifications", created_at: nowS(), last_read_at: null, revoked: false };
    state.personal_feeds.push(f);
    const token = newId("pf_", 32);
    return { ...f, token, urls: feedUrls(`${RELAY}/v1/chat/me/feeds/${token}`) };
  }
  if (path.startsWith("/v1/chat/me/feeds/")) return Object.assign(state.personal_feeds.find((f) => f.id === id) ?? {}, { revoked: true });
  throw new RelayError("not_found", `the demo's relay has no ${method} ${path}`);
}

/** A workspace's invites, feeds and webhooks. */
export function integrationRoutes(r: Request & { ws: DemoWorkspace; you: ChatMember }, what: string, id: string | undefined): unknown {
  const { method, body, ws, you } = r;
  if (what === "invites") return inviteRoutes(ws, you, method, id, body);
  if (what === "feeds") {
    if (method === "GET") return { feeds: ws.feeds.filter((f) => f.created_by === you.handle) };
    if (method === "DELETE") return Object.assign(ws.feeds.find((f) => f.id === id) ?? {}, { revoked: true });
    const channel = str(body.channel), dm = str(body.dm), thread = str(body.thread), query = str(body.query), scope = (str(body.scope) ?? "room") as ChatFeed["scope"];
    const room = channel ? ws.rooms.find((x) => x.id === roomIdOf({ channel })) ?? null : null;
    requireMechanism(ws, room, "feeds", you.account);
    if (room?.encrypted) throw new RelayError("bad_request", "feeds are off in encrypted rooms");
    const title = query ? `Search: ${query}` : scope === "inbox" ? "Your inbox" : `${channel ? `#${channel}` : "Direct message"}${thread ? " thread" : ""}`;
    const f: ChatFeed = { id: newId("feed_"), scope, ...(query ? { query } : {}), ...(channel ? { channel } : {}), ...(dm ? { dm } : {}), ...(thread ? { thread } : {}), title, created_by: you.handle, created_at: nowS(), last_read_at: null, revoked: false };
    ws.feeds.push(f);
    const token = newId("fd_", 32);
    return { ...f, token, urls: feedUrls(`${RELAY}/v1/chat/${ws.name}/feeds/${token}`) };
  }
  if (what === "webhooks") return webhooks(r, id);
  throw new RelayError("not_found", `the demo's relay has no ${method} ${r.path}`);
}

function webhooks({ relay, method, body, ws, you, query }: Parameters<typeof integrationRoutes>[0], id: string | undefined) {
  if (method === "GET") return { webhooks: ws.webhooks.filter((h) => !query.get("channel") || h.channel === query.get("channel")) };
  const secrets = (h: ChatWebhook) => (h.direction === "incoming" ? { url: `${RELAY}/v1/chat/${ws.name}/hooks/${newId("hk_", 32)}` } : { secret: newId("whsec_", 32) });
  if (id) {
    const h = ws.webhooks.find((x) => x.id === id);
    if (!h) throw new RelayError("not_found", "no such webhook");
    if (method === "DELETE") { ws.webhooks = ws.webhooks.filter((x) => x !== h); return { deleted: true }; }
    if (typeof body.disabled === "boolean") h.disabled = body.disabled;
    return { ...h, ...(body.rotate ? secrets(h) : {}) };
  }
  const channel = String(body.channel), room = relay.room(ws, `c_${channel}`, you.account), direction = body.direction === "outgoing" ? "outgoing" : "incoming";
  if (!isAdmin(you) && room.created_by !== you.handle) throw new RelayError("forbidden", "only the channel's creator or an admin can add webhooks");
  requireMechanism(ws, room, `${direction}_webhooks`, you.account);
  const h: ChatWebhook = { id: newId("hook_"), direction, name: str(body.name) ?? (direction === "incoming" ? "Incoming webhook" : "Outgoing webhook"), channel, bot: ws.members.find((m) => m.kind === "bot")?.handle ?? null, ...(direction === "outgoing" ? { url: String(body.url), format: body.format === "slack" ? "slack" as const : "subetha" as const, ...(body.triggers ? { triggers: body.triggers as string[] } : {}) } : {}), created_by: you.handle, created_at: nowS(), last_at: null, last_status: null, failures: 0, disabled: false };
  ws.webhooks.push(h);
  return { ...h, ...secrets(h) };
}
