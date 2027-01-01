// Client-side routes. Channel permalinks follow spec/chat.md §7:
//   /chat/@acme/general            a channel
//   /chat/@acme/general/<ID>       a message
//   /chat/@acme/general/<ID>?reply=<ID>  a reply in that message's thread
// DMs, which the spec doesn't give permalinks, use `~<dm id>` in place of the channel name
// (`~` can't appear in a channel name, so the two never collide).
// Invite links, /join/@acme/inv_…, open the join page (spec/chat.md §3.2); the relay serves the app there.
// A search rides on any chat page: `?search=<query>`, with `&scope=all` (every workspace; always so
// on /chat/) and `&sort=relevant` or `&sort=semantic`. Search feeds link to /chat/@acme?search=…
import type { ChatRoom } from "@subetha/sdk/chat";

/** An open search: its text, whether it covers every workspace, and its order. */
export type SearchSort = "recent" | "relevant" | "semantic";
export interface SearchRoute { q: string; all: boolean; sort: SearchSort }

export type Route =
  | { view: "home"; search?: SearchRoute }
  | { view: "workspace"; ws: string; search?: SearchRoute }
  | { view: "room"; ws: string; room: ChatRoom; id?: string; reply?: string; search?: SearchRoute }
  | { view: "join"; ws: string; code: string };

/** The search a page's query string carries, if any. */
function searchOf(params: URLSearchParams, home: boolean): SearchRoute | undefined {
  const q = params.get("search")?.trim();
  if (!q || q.length > 1000) return undefined;
  const all = home || params.get("scope") === "all", sort = params.get("sort");
  return { q, all, sort: sort === "relevant" || (sort === "semantic" && !all) ? sort : "recent" };
}
const withSearch = <R extends Route>(r: R, s: SearchRoute | undefined): R => (s ? { ...r, search: s } : r);

const WS = "[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?";
const CHANNEL = "[a-z](?:[a-z0-9_-]{0,60}[a-z0-9])?";
const DM = "~[a-z2-7]{26}";
const ULID = "[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}";
const ROOM_RE = new RegExp(`^/chat/@(${WS})/(${CHANNEL}|${DM})(?:/(${ULID}))?/?$`);
const WS_RE = new RegExp(`^/chat/@(${WS})/?$`);
const JOIN_RE = new RegExp(`^/join/@?(${WS})/(inv_[a-z2-7]+)/?$`);
const ULID_RE = new RegExp(`^${ULID}$`);

export function parseRoute(pathname: string, search = ""): Route {
  let path: string;
  try { path = decodeURIComponent(pathname); } catch { return { view: "home" }; }
  const params = new URLSearchParams(search);
  const w = WS_RE.exec(path);
  if (w) return withSearch({ view: "workspace", ws: w[1]! }, searchOf(params, false));
  const j = JOIN_RE.exec(path);
  if (j) return { view: "join", ws: j[1]!, code: j[2]! };
  const m = ROOM_RE.exec(path);
  if (!m) return withSearch({ view: "home" }, searchOf(params, true));
  const [, ws, name, id] = m as unknown as [string, string, string, string | undefined];
  const room: ChatRoom = name.startsWith("~") ? { dm: name.slice(1) } : { channel: name };
  const route: Route = { view: "room", ws, room };
  if (id) {
    route.id = id.toUpperCase();
    const reply = params.get("reply");
    if (reply && ULID_RE.test(reply)) route.reply = reply.toUpperCase();
  }
  return withSearch(route, searchOf(params, false));
}

const roomSegment = (room: ChatRoom) => ("channel" in room ? room.channel : `~${room.dm}`);
export const roomKey = (ws: string, room: ChatRoom) => `${ws}/${roomSegment(room)}`;
export const sameRoom = (a: ChatRoom, b: ChatRoom) => roomSegment(a) === roomSegment(b);

/** The path of a route (no origin), with its query string. */
export function routePath(r: Route): string {
  if (r.view === "join") return `/join/@${r.ws}/${r.code}`;
  const params = new URLSearchParams();
  let p: string;
  if (r.view === "home") p = "/chat/";
  else if (r.view === "workspace") p = `/chat/@${r.ws}`;
  else {
    p = `/chat/@${r.ws}/${roomSegment(r.room)}`;
    if (r.id) {
      p += `/${r.id}`;
      if (r.reply) params.set("reply", r.reply);
    }
  }
  if (r.search) {
    params.set("search", r.search.q);
    if (r.search.all && r.view !== "home") params.set("scope", "all");
    if (r.search.sort !== "recent") params.set("sort", r.search.sort);
  }
  const qs = params.toString();
  return qs ? `${p}?${qs}` : p;
}

/** The route without its search. */
export function withoutSearch(r: Route): Route {
  if (r.view === "join" || !r.search) return r;
  const { search: _, ...rest } = r;
  return rest as Route;
}

/** The topic a room's messages are published on (spec/chat.md §2). */
export const roomTopic = (ws: string, room: ChatRoom) => ("channel" in room ? `@${ws}/c_${room.channel}` : `@${ws}/d_${room.dm}`);

/**
 * A chat link this app opens itself, as a route: a relative URL, or one on any of `origins`, of a
 * /chat/ page. Returns null for anything else, so callers leave those links alone.
 */
export function internalRoute(href: string, origins: readonly string[]): Route | null {
  let u: URL;
  try { u = new URL(href, origins[0]); } catch { return null; }
  if (!origins.includes(u.origin) || !(u.pathname.startsWith("/chat/") || u.pathname.startsWith("/join/"))) return null;
  return parseRoute(u.pathname, u.search);
}
