// The files that go beside the app when it is a site of its own (CHAT_ORIGIN_PLAN.md §4): Cloudflare's static
// assets read `_headers` and `_redirects`, and the deploy reads `version.json` (scripts/chat-site.mjs).
import { TWEMOJI_BASE } from "./src/emoji-images.ts";

/**
 * What the page may load and talk to: its own files, and the relay. Should large files go straight to R2
 * (R2_ACCESS_KEY_ID in workers/api/src/types.ts), connect-src needs that bucket's address, and the bucket's
 * CORS rule needs chat's.
 */
export function contentSecurityPolicy(relay: string): string {
  const live = relay.replace(/^http/, "ws");
  return Object.entries({
    "default-src": "'none'",
    "script-src": "'self'",
    // The composer (CodeMirror) adds its styles to the page as it runs.
    "style-src": "'self' 'unsafe-inline'",
    "img-src": `'self' blob: ${relay} ${TWEMOJI_BASE}/`,
    "media-src": `blob: ${relay}`,
    "connect-src": `${relay} ${live}`,
    "manifest-src": "'self'",
    "worker-src": "'self'",
    "base-uri": "'none'",
    "form-action": "'none'",
    "frame-ancestors": "'none'",
  }).map(([name, value]) => `${name} ${value}`).join("; ");
}

/** File name → contents. `commit` is the one being built, when the deploy builds it. */
export const siteFiles = (relay: string, commit: string | null): Record<string, string> => ({
  _headers: ["/*", `Content-Security-Policy: ${contentSecurityPolicy(relay)}`, "Referrer-Policy: no-referrer", "X-Content-Type-Options: nosniff"].join("\n  ") + "\n",
  _redirects: "/ /chat/ 302\n",
  "version.json": `${JSON.stringify({ commit, relay })}\n`,
});
