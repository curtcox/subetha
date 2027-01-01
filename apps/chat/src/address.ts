// Where the app keeps its route in the page's address. Its own hosts answer any path with the app, so
// the route is the path. A plain static host (GitHub Pages) can't: an app built with
// VITE_ROUTES_IN_FRAGMENT=1 keeps the same route after a "#" instead (apps/chat-demo does).
import { parseRoute, type Route } from "./route.ts";

const inFragment = import.meta.env.VITE_ROUTES_IN_FRAGMENT === "1";

/** The route in an address's fragment, as a path: `#/chat/@acme/general` → `/chat/@acme/general`. */
const pathInFragment = (hash: string) => (/^#\/(chat|join)\//.test(hash) ? hash.slice(1) : null);

/** The route's path and query string, as the address has them now. */
export const currentPath = (): string => (inFragment ? pathInFragment(location.hash) ?? "/chat/" : location.pathname + location.search);

/** The route a path (`/chat/@acme/general?search=x`) names. */
export function routeAt(path: string): Route {
  const u = new URL(path, "https://app.invalid");
  return parseRoute(u.pathname, u.search);
}

/** The route in the address now. */
export const currentRoute = (): Route => routeAt(currentPath());

/** Puts a route's path in the address, as a new history entry or in place of the current one. */
export function setPath(path: string, replace: boolean) {
  if (path !== currentPath()) history[replace ? "replaceState" : "pushState"](null, "", inFragment ? `#${path}` : path);
}

/** A whole link to a route's path in this app. */
export const linkTo = (path: string): string => (inFragment ? `${location.href.split("#")[0]}#${path}` : location.origin + path);

/** A link into this app with its route as the path, as links to a chat on its own host have it; other links unchanged. */
export function plainLink(href: string): string {
  if (!inFragment) return href;
  const at = href.indexOf("#"), page = href.slice(0, Math.max(at, 0));
  const path = at >= 0 && (page === "" || page === location.href.split("#")[0]) ? pathInFragment(href.slice(at)) : null;
  return path ? location.origin + path : href;
}
