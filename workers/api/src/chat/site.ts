// Where people are sent for chat, and every link to it. The app runs at the relay's own /chat/, and may run
// on an origin of its own too, CHAT_ORIGIN. CHAT_MOVED makes that one chat's address (CHAT_ORIGIN_PLAN.md §6):
// links point there, and /chat/ and invite links lead browsers on to it.
import type { App } from "../http.ts";
import { isChatPage } from "../site-paths.ts";
import type { Env } from "../types.ts";

type Site = Pick<Env, "BASE_URL" | "CHAT_ORIGIN" | "CHAT_MOVED">;

/** The origin of chat's address. */
export const chatOrigin = (env: Site): string => (env.CHAT_MOVED === "1" && env.CHAT_ORIGIN) || env.BASE_URL;
/** Whether chat's address is an origin other than the relay's. */
export const chatMoved = (env: Site): boolean => chatOrigin(env) !== env.BASE_URL;

/** The link to a room: `/chat/@ws/channel`, `~id` for DMs. `base` is chatOrigin(), except in ids that must not change. */
export const roomUrl = (base: string, ws: string, room: string): string => `${base}/chat/@${ws}/${room.startsWith("c_") ? room.slice(2) : `~${room.slice(2)}`}`;
/** The link to a message, `?reply=ID` for a thread reply. */
export const messageUrl = (base: string, ws: string, room: string, id: string, thread?: string): string => `${roomUrl(base, ws, room)}/${thread ? `${thread}?reply=${id}` : id}`;

/** Leads /chat/ and the app's pages on to chat's address. Its files stay, for tabs that are still open. */
export function registerChatSiteRoutes(app: App) {
  app.use("/chat/*", async (c, next) => {
    const { pathname, search } = new URL(c.req.url);
    if (!chatMoved(c.env) || !isChatPage(pathname) || !["GET", "HEAD"].includes(c.req.method)) return next();
    // Temporary until there is no going back: browsers remember a permanent redirect.
    return new Response(null, { status: 302, headers: { location: `${chatOrigin(c.env)}${pathname === "/chat" ? "/chat/" : pathname}${search}`, "cache-control": "no-store" } });
  });
}
