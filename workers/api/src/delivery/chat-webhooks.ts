// Chat webhooks (device-based-auth STATUS B17, todo/vendor_integrations.md VX11 `webhook` mode):
// a write-only URL the user creates in their chat tool, used as a `webhook` endpoint with a
// `format`. Teams Workflows ("When a Teams webhook request is received"; Microsoft retired Office
// 365 connectors' incoming webhooks in 2026) take an Adaptive Card; Google Chat incoming webhooks
// take `{ text }`. The URL itself is the credential, so it is never shown back in full.
import type { Envelope } from "@subetha/sdk/protocol";
import type { Env } from "../types.ts";
import { ApiError } from "../errors.ts";
import { renderText } from "./units.ts";

export const CHAT_FORMATS = ["teams", "google_chat"] as const;
export type ChatFormat = (typeof CHAT_FORMATS)[number];
export const isChatFormat = (v: unknown): v is ChatFormat => (CHAT_FORMATS as readonly string[]).includes(v as string);

const TEAMS_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(logic\.azure\.com|environment\.api\.powerplatform\.com)$/;

/** The URL's host must be the chat service's own; returns a reason when it is not. */
export function chatUrlProblem(format: ChatFormat, address: string): string | null {
  let url: URL;
  try { url = new URL(address); } catch { return "invalid URL"; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return "the URL must be https, without credentials or a fragment";
  if (format === "google_chat") return url.hostname === "chat.googleapis.com" && /^\/v1\/spaces\/[^/]+\/messages$/.test(url.pathname) ? null : "a Google Chat incoming webhook URL is https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…";
  return TEAMS_HOST.test(url.hostname) && (url.port === "" || url.port === "443") ? null : "a Teams Workflows URL is on *.logic.azure.com or *.environment.api.powerplatform.com (Workflows → \"When a Teams webhook request is received\")";
}

/**
 * The local acceptance stack (device-based-auth's `npm run test:joined`) sends chat deliveries to
 * a fake Teams/Google Chat receiver at LOCAL_CHAT_ORIGIN as `<origin>/<host><path>?<query>`. Only
 * in local mode, only to a separate exact HTTP loopback origin, and only for an address that
 * already passed chatUrlProblem; every other environment posts to the chat service itself.
 */
export function chatTransportUrl(format: ChatFormat, address: string, env: Env): string {
  if (env.ENVIRONMENT !== "local" || !env.LOCAL_CHAT_ORIGIN) return address;
  let origin: URL;
  try { origin = new URL(env.LOCAL_CHAT_ORIGIN); } catch { throw new ApiError("bad_request", "invalid local chat origin"); }
  if (origin.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) || origin.origin !== env.LOCAL_CHAT_ORIGIN || origin.origin === new URL(env.BASE_URL).origin) throw new ApiError("bad_request", "local chat receiver must be a separate HTTP loopback origin");
  if (chatUrlProblem(format, address)) throw new ApiError("bad_request", "invalid chat webhook address");
  const url = new URL(address);
  return `${origin.origin}/${url.host}${url.pathname}${url.search}`;
}

/** The URL with its query (where both services put the secret) hidden. */
export function maskChatUrl(address: string): string {
  try { const u = new URL(address); return `${u.origin}${u.pathname.replace(/\/[^/]{12,}/g, "/…")}${u.search ? "?…" : ""}`; } catch { return "…"; }
}

// Mentions (<users/all>, <at>…</at>) and links must come from the account owner's setup, never
// from a message body: angle brackets become look-alikes and markdown is escaped.
export function neutral(s: string): string {
  return s.replace(/</g, "‹").replace(/>/g, "›").replace(/([\\*_~`[\]()#|])/g, "\\$1");
}

/** The request body for a chat format. */
export function chatPayload(format: ChatFormat, topic: string, m: Envelope): unknown {
  const title = m.title ? neutral(m.title.slice(0, 200)) : "";
  const body = neutral(renderText({ message: m.message, enc: m.enc }, 3500));
  const click = typeof m.click === "string" && /^https:\/\/[^\s<>]+$/.test(m.click) ? m.click : null;
  if (format === "google_chat") {
    return { text: `${title ? `*${title}*\n` : ""}${body}\n_${neutral(topic)}_${click ? `\n${click}` : ""}` };
  }
  const card = {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4",
    body: [
      ...(title ? [{ type: "TextBlock", text: title, weight: "Bolder", wrap: true }] : []),
      { type: "TextBlock", text: body, wrap: true },
      { type: "TextBlock", text: neutral(topic), isSubtle: true, size: "Small", wrap: true },
    ],
    ...(click ? { actions: [{ type: "Action.OpenUrl", title: "Open", url: click }] } : {}),
  };
  return { type: "message", attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", contentUrl: null, content: card }] };
}
