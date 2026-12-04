// Discord delivery via channel incoming webhook URLs (PLAN §6).
// Zero operator secrets required: each Discord channel webhook URL carries its own capability
// token, so we strictly pin the host/path, mask the token on readback, and set allowed_mentions
// to `{ parse: [] }` so untrusted message bodies can never trigger @everyone or role pings.
import type { Envelope } from "@subetha/sdk/protocol";
import { httpFailure, loadEndpoint, PermanentError, registerSender, renderText } from "./senders.ts";

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"]);
const WEBHOOK_PATH_RE = /^\/api\/(?:v\d+\/)?webhooks\/(\d{17,22})\/([A-Za-z0-9_-]{20,})$/;
const PRIORITY_COLORS: Record<number, number> = {
  1: 0x94a3b8, // min
  2: 0x64748b, // low
  3: 0x3b82f6, // default
  4: 0xf59e0b, // high
  5: 0xef4444, // urgent
};

/** Returns a human-readable problem if `address` is not a valid Discord incoming webhook URL. */
export function discordUrlProblem(address: string): string | null {
  let url: URL;
  try { url = new URL(address); } catch { return "invalid Discord webhook URL"; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    return "Discord webhook URL must be https without credentials or fragment";
  }
  if (url.port && url.port !== "443") return "Discord webhook URL must use the default HTTPS port";
  if (!DISCORD_HOSTS.has(url.hostname.toLowerCase())) {
    return "Discord webhook URL must be on discord.com";
  }
  if (!WEBHOOK_PATH_RE.test(url.pathname)) {
    return "Discord webhook URL must match https://discord.com/api/webhooks/<id>/<token>";
  }
  for (const [k, v] of url.searchParams) {
    if (k === "thread_id") {
      if (!/^\d{17,22}$/.test(v)) return "Discord thread_id must be a numeric snowflake";
    } else if (k !== "wait") {
      return `unsupported Discord webhook query parameter: ${k}`;
    }
  }
  return null;
}

/** Masks the webhook token so it is never returned after endpoint creation. */
export function maskDiscordUrl(address: string): string {
  try {
    const u = new URL(address);
    const m = WEBHOOK_PATH_RE.exec(u.pathname);
    if (!m) return "https://discord.com/api/webhooks/…";
    const thread = u.searchParams.get("thread_id");
    return `${u.origin}/api/webhooks/${m[1]}/…${thread ? `?thread_id=${thread}` : ""}`;
  } catch {
    return "https://discord.com/api/webhooks/…";
  }
}

/** Builds a Discord webhook JSON payload with embeds and mentions disabled. */
export function discordPayload(topic: string, m: Envelope): Record<string, unknown> {
  const description = renderText(m, 3500);
  const click = typeof m.click === "string" && /^https:\/\/[^\s<>]+$/.test(m.click) ? m.click : undefined;
  const footerText = m.tags?.length ? `${topic} · ${m.tags.join(", ").slice(0, 120)}` : topic;
  const embed: Record<string, unknown> = {
    ...(m.title ? { title: m.title.slice(0, 256) } : {}),
    description,
    color: PRIORITY_COLORS[m.priority ?? 3] ?? PRIORITY_COLORS[3],
    ...(click ? { url: click } : {}),
    footer: { text: footerText.slice(0, 2048) },
    ...(typeof m.time === "number" ? { timestamp: new Date(m.time * 1000).toISOString() } : {}),
  };
  if (m.attachment && typeof m.attachment.url === "string" && /^https:\/\/[^\s<>]+$/.test(m.attachment.url)) {
    if (m.attachment.type?.startsWith("image/")) {
      embed.image = { url: m.attachment.url };
    } else {
      embed.fields = [{ name: "Attachment", value: `[${(m.attachment.name || "file").slice(0, 100)}](${m.attachment.url})` }];
    }
  }
  return {
    embeds: [embed],
    allowed_mentions: { parse: [] },
  };
}

registerSender("discord", async (job, env) => {
  const ep = await loadEndpoint(env, job.sub.endpoint);
  if (discordUrlProblem(ep.address)) throw new PermanentError("invalid Discord webhook URL");
  const r = await fetch(ep.address, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "SubEtha/1.0 (+https://subetha.us)" },
    body: JSON.stringify(discordPayload(job.topic, job.message)),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw httpFailure(r.status, await r.text());
  return { detail: { status: r.status } };
});
