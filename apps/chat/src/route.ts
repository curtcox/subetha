// Client-side routes. Channel permalinks follow spec/chat.md §7:
//   /chat/@acme/general            a channel
//   /chat/@acme/general/<ID>       a message
//   /chat/@acme/general/<ID>?reply=<ID>  a reply in that message's thread
// DMs, which the spec doesn't give permalinks, use `~<dm id>` in place of the channel name
// (`~` can't appear in a channel name, so the two never collide).
// Invite links, /join/@acme/inv_…, open the join page (spec/chat.md §3.2); the relay serves the app there.
import type { ChatRoom } from "@subetha/sdk/chat";

export type Route =
  | { view: "home" }
  | { view: "workspace"; ws: string }
  | { view: "room"; ws: string; room: ChatRoom; id?: string; reply?: string }
  | { view: "join"; ws: string; code: string };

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
  const w = WS_RE.exec(path);
  if (w) return { view: "workspace", ws: w[1]! };
  const j = JOIN_RE.exec(path);
  if (j) return { view: "join", ws: j[1]!, code: j[2]! };
  const m = ROOM_RE.exec(path);
  if (!m) return { view: "home" };
  const [, ws, name, id] = m as unknown as [string, string, string, string | undefined];
  const room: ChatRoom = name.startsWith("~") ? { dm: name.slice(1) } : { channel: name };
  const route: Route = { view: "room", ws, room };
  if (id) {
    route.id = id.toUpperCase();
    const reply = new URLSearchParams(search).get("reply");
    if (reply && ULID_RE.test(reply)) route.reply = reply.toUpperCase();
  }
  return route;
}

export const roomSegment = (room: ChatRoom) => ("channel" in room ? room.channel : `~${room.dm}`);
export const roomKey = (ws: string, room: ChatRoom) => `${ws}/${roomSegment(room)}`;
export const sameRoom = (a: ChatRoom, b: ChatRoom) => roomSegment(a) === roomSegment(b);

/** The path of a route (no origin). */
export function routePath(r: Route): string {
  if (r.view === "home") return "/chat/";
  if (r.view === "workspace") return `/chat/@${r.ws}`;
  if (r.view === "join") return `/join/@${r.ws}/${r.code}`;
  let p = `/chat/@${r.ws}/${roomSegment(r.room)}`;
  if (r.id) {
    p += `/${r.id}`;
    if (r.reply) p += `?reply=${r.reply}`;
  }
  return p;
}

/** The topic a room's messages are published on (spec/chat.md §2). */
export const roomTopic = (ws: string, room: ChatRoom) => ("channel" in room ? `@${ws}/c_${room.channel}` : `@${ws}/d_${room.dm}`);

/**
 * A chat link on this site, as a route: the absolute or relative URL of a /chat/ page.
 * Returns null for anything else, so callers leave those links alone.
 */
export function internalRoute(href: string, origin: string): Route | null {
  let u: URL;
  try { u = new URL(href, origin); } catch { return null; }
  if (u.origin !== origin || !(u.pathname.startsWith("/chat/") || u.pathname.startsWith("/join/"))) return null;
  return parseRoute(u.pathname, u.search);
}
