// Matrix delivery via the Client-Server API v3 (PLAN §6).
// Uses PUT /_matrix/client/v3/rooms/{roomId}/send/m.room.message/{txnId} with a deterministic
// transaction id per (message, subscription) so retries are idempotent on the homeserver.
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { httpFailure, loadEndpoint, PermanentError, registerSender, renderText } from "./senders.ts";

/** Matrix room id: `!localpart:server` (optional port). */
export const MATRIX_ROOM_RE = /^![A-Za-z0-9._=\/-]{1,200}:[A-Za-z0-9.-]+(?::\d{1,5})?$/;

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Validates a Matrix homeserver base URL (HTTPS origin only, no credentials/query/fragment). */
export function matrixHomeserverOrigin(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== "" && u.pathname !== "/") return null;
  return u.origin;
}

/** Builds an m.room.message payload with plain fallback and HTML formatted_body. */
export function matrixEventContent(topic: string, m: Envelope): Record<string, unknown> {
  const bodyText = renderText(m, 3500);
  const click = typeof m.click === "string" && /^https:\/\/[^\s<>]+$/.test(m.click) ? m.click : null;
  const plainParts: string[] = [];
  if (m.title) plainParts.push(m.title.slice(0, 256));
  plainParts.push(bodyText);
  if (click) plainParts.push(click);
  plainParts.push(`[${topic}]`);

  const htmlParts: string[] = [];
  if (m.title) htmlParts.push(`<strong>${escapeHtml(m.title.slice(0, 256))}</strong>`);
  htmlParts.push(escapeHtml(bodyText).replace(/\n/g, "<br/>"));
  if (click) htmlParts.push(`<a href="${escapeHtml(click)}">Open</a>`);
  if (m.attachment && typeof m.attachment.url === "string" && /^https:\/\/[^\s<>]+$/.test(m.attachment.url)) {
    htmlParts.push(`Attachment: <a href="${escapeHtml(m.attachment.url)}">${escapeHtml((m.attachment.name || "file").slice(0, 100))}</a>`);
  }
  htmlParts.push(`<code>${escapeHtml(topic)}</code>`);

  return {
    msgtype: (m.priority ?? 3) >= 4 ? "m.text" : "m.notice",
    body: plainParts.join("\n"),
    format: "org.matrix.custom.html",
    formatted_body: htmlParts.join("<br/>"),
  };
}

registerSender("matrix", async (job, env) => {
  const ep = await loadEndpoint(env, job.sub.endpoint);
  const homeserver = String(ep.cfg.homeserver ?? env.MATRIX_HOMESERVER_URL ?? "").replace(/\/$/, "");
  const token = String(ep.cfg.access_token ?? env.MATRIX_ACCESS_TOKEN ?? "");
  if (!homeserver || !token) throw new PermanentError("Matrix homeserver or access token is not configured");
  const txnId = `subetha-${job.message.id ?? ulid()}-${job.sub.id}`;
  const url = `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(ep.address)}/send/m.room.message/${encodeURIComponent(txnId)}`;
  const r = await fetch(url, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(matrixEventContent(job.topic, job.message)),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw httpFailure(r.status, await r.text());
  const j = (await r.json().catch(() => ({}))) as { event_id?: string };
  return { detail: j.event_id ? { event_id: j.event_id } : undefined };
});
