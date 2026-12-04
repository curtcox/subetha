// Telegram delivery via the Bot API (PLAN §6), plus webhook secret verification for inbound
// messages and /ack commands (handled in control.ts).
import type { Envelope } from "@subetha/sdk/protocol";
import { timingSafeEqual } from "../crypto.ts";
import type { Env } from "../types.ts";
import { httpFailure, loadEndpoint, PermanentError, registerSender, renderText } from "./senders.ts";

/** Numeric chat id (DM, group, supergroup, channel) or public @channel username. */
export const TELEGRAM_ADDR_RE = /^-?\d{5,20}$|^@[A-Za-z][A-Za-z0-9_]{3,31}$/;
/** Standard Telegram Bot API token shape: `<bot_id>:<secret>`. */
export const TELEGRAM_BOT_TOKEN_RE = /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/;

export function escapeTelegramHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Formats an envelope as Telegram HTML (safe against markup injection). */
export function telegramHtml(topic: string, m: Envelope): string {
  const parts: string[] = [];
  if (m.title) parts.push(`<b>${escapeTelegramHtml(m.title.slice(0, 256))}</b>`);
  parts.push(escapeTelegramHtml(renderText(m, 3400)));
  const click = typeof m.click === "string" && /^https:\/\/[^\s<>]+$/.test(m.click) ? m.click : null;
  if (click) parts.push(`<a href="${escapeTelegramHtml(click)}">Open</a>`);
  if (m.attachment && typeof m.attachment.url === "string" && /^https:\/\/[^\s<>]+$/.test(m.attachment.url)) {
    parts.push(`Attachment: <a href="${escapeTelegramHtml(m.attachment.url)}">${escapeTelegramHtml((m.attachment.name || "file").slice(0, 100))}</a>`);
  }
  const tagNote = m.tags?.length ? ` · ${escapeTelegramHtml(m.tags.join(", ").slice(0, 120))}` : "";
  parts.push(`<code>${escapeTelegramHtml(topic)}</code>${tagNote}`);
  return parts.join("\n").slice(0, 4096);
}

/** Verifies Telegram's X-Telegram-Bot-Api-Secret-Token webhook header. */
export function verifyTelegramSecret(expected: string | undefined, provided: string | null): boolean {
  if (!expected || !provided) return false;
  return timingSafeEqual(expected, provided);
}

export async function sendTelegramMessage(env: Env, token: string, chatId: string, html: string): Promise<{ message_id: number }> {
  const base = (env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
  const r = await fetch(`${base}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw httpFailure(r.status, await r.text());
  const j = (await r.json()) as { ok: boolean; result?: { message_id: number }; error_code?: number; description?: string };
  if (!j.ok) {
    const code = j.error_code ?? 500;
    throw httpFailure(code, j.description ?? "telegram error");
  }
  return { message_id: j.result?.message_id ?? 0 };
}

registerSender("telegram", async (job, env) => {
  const ep = await loadEndpoint(env, job.sub.endpoint);
  const token = String(ep.cfg.bot_token ?? env.TELEGRAM_BOT_TOKEN ?? "");
  if (!token) throw new PermanentError("no Telegram bot token for this endpoint");
  const detail = await sendTelegramMessage(env, token, ep.address, telegramHtml(job.topic, job.message));
  return { detail };
});
