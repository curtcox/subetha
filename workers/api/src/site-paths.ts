// Which request paths are the site's own pages and files (served from static assets), and which
// of those get special caching or CORS.
import { isBareName, parseTopicPath } from "./ntfy.ts";
import { RESERVED_NAMES } from "./reserved-names.ts";

/** A SubEtha Chat route (not a file under /chat/assets/), served by the app's index page. */
export function isChatPage(path: string): boolean {
  return path === "/chat" || (path.startsWith("/chat/") && !path.startsWith("/chat/assets/") && !/\.[A-Za-z0-9]+$/.test(path));
}

/** Immutable versioned browser SDK bundle path (`/sdk/vX.Y.Z/sdk.js`, `edge.js` or `reports.js`; PRINCIPLES.md §8.3.2). */
export const isImmutableSdkPath = (path: string) => /^\/sdk\/v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\/(?:sdk|edge|reports)\.js$/.test(path);

/**
 * The docs manifest and search index (`/docs/manifest*.json`, `/docs/search-index*.json`), which
 * devicebasedauth.org's, hashbin.org's and cronly.org's docs read cross-origin (dba-docs/1, DX6).
 */
export const isDocsIndexPath = (path: string) => /^\/docs\/(?:manifest|search-index)(?:-[a-z0-9-]+)?\.json$/.test(path);

/** A GET the catch-all route hands to the static assets (site, docs, console, sdk.js). */
export function isAssetRequest(method: string, path: string): boolean {
  if (method !== "GET") return false;
  // Invite links (/join/@ws/<code>) look the invite up, so they're rate-limited like the API.
  if (path.startsWith("/v1/") || path.startsWith("/file/") || path.startsWith("/.well-known/") || path.startsWith("/join/") || path === "/chat-link" || path.startsWith("/chat-link/") || path === "/chat-bridge" || path.startsWith("/chat-bridge/") || path === "/mcp") return false;
  // "/status" has the form of a global topic name, but the site's own pages are reserved names.
  try { const tp = parseTopicPath(path); return tp === null || (isBareName(tp) && RESERVED_NAMES.has(tp.topics[0]!)); } catch { return false; }
}
