// Channels and threads as MCP resources: Markdown transcripts.
import type { Args, Call } from "../../mcp-call.ts";
import type { McpResource } from "../../mcp-profile.ts";
import { json, room, ws } from "./base.ts";

export const SCHEME = "subetha-chat://";

// resources/list pages these (../../mcp.ts), so the caps are generous.
export async function listChatResources(call: Call, max = 1000): Promise<object[]> {
  const out: object[] = [];
  let workspaces: { workspace: string }[] = [];
  try { workspaces = (await json(call, "/v1/chat/workspaces")).workspaces ?? []; } catch { return out; }
  for (const { workspace: w } of workspaces.slice(0, 50)) {
    let chans: { name: string; description: string; member: boolean }[] = [];
    try { chans = (await json(call, `/v1/chat/${w}/channels`)).channels ?? []; } catch { continue; }
    for (const ch of chans) {
      if (out.length >= max) return out;
      out.push({ uri: `${SCHEME}${w}/${ch.name}`, name: `@${w} #${ch.name}`, ...(ch.description ? { description: ch.description } : {}), mimeType: "text/markdown", annotations: { audience: ["user", "assistant"], priority: ch.member ? 0.8 : 0.3 } });
    }
  }
  return out;
}

/**
 * A resource_link to the thread chat_post or chat_reply just wrote to, so a client can show or
 * read it (resources/read). Null when the answer has no message id.
 */
export function chatLink(name: string, a: Args, data: unknown): Record<string, unknown> | null {
  if (name !== "chat_post" && name !== "chat_reply") return null;
  const d = (data ?? {}) as { id?: unknown; chat?: { thread?: unknown } };
  const thread = name === "chat_reply" ? (d.chat?.thread ?? a.thread) : d.id;
  if (typeof thread !== "string" || !thread) return null;
  const w = ws(a);
  const dm = a.dm !== undefined && a.dm !== null && a.dm !== "" ? String(a.dm).replace(/^~/, "") : null;
  const r = dm ? `~${dm}` : String(a.channel ?? "general").replace(/^#/, "");
  return { type: "resource_link", uri: `${SCHEME}${w}/${r}/${thread}`, name: `Thread ${thread}`, title: `The thread in ${dm ? "a DM" : `#${r}`} (@${w})`, mimeType: "text/markdown" };
}

export const CHAT_RESOURCE_TEMPLATES = [
  { uriTemplate: `${SCHEME}{workspace}/{channel}`, name: "A chat channel", description: "The latest messages in a channel, as Markdown", mimeType: "text/markdown", annotations: { audience: ["user", "assistant"] } },
  { uriTemplate: `${SCHEME}{workspace}/{channel}/{message_id}`, name: "A chat thread", description: "A thread: its first message and replies, as Markdown", mimeType: "text/markdown", annotations: { audience: ["user", "assistant"] } },
];

export async function readChatResource(call: Call, uri: string): Promise<McpResource> {
  const m = new RegExp(`^${SCHEME}([a-z0-9-]+)/(~?[a-z0-9_-]+)(?:/([0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}))?$`).exec(uri);
  if (!m) throw new Error("unknown resource");
  const [, w, r, thread] = m as unknown as [string, string, string, string | undefined];
  const base = r.startsWith("~") ? { workspace: w, dm: r.slice(1) } : { workspace: w, channel: r };
  const page = await json(call, `${room(base)}/messages?limit=50${thread ? `&thread=${thread}` : ""}`);
  const lines = (page.messages as { id: string; time: number; from?: { handle?: string; kind?: string }; message?: string; reply_count?: number; deleted_at?: number }[]).map((x) => {
    const who = x.from?.handle ? `@${x.from.handle}${x.from.kind && x.from.kind !== "human" ? ` (${x.from.kind})` : ""}` : "SubEtha";
    const body = x.deleted_at ? "_(deleted)_" : (x.message ?? "");
    return `**${who}** · ${new Date(x.time * 1000).toISOString().replace(".000Z", "Z")} · \`${x.id}\`${x.reply_count ? ` · ${x.reply_count} replies` : ""}\n${body}`;
  });
  const title = thread ? `# Thread ${thread} in ${r.startsWith("~") ? "a DM" : `#${r}`} (@${w})` : `# ${r.startsWith("~") ? "A DM" : `#${r}`} in @${w}`;
  return { uri, mimeType: "text/markdown", text: [title, "", ...lines].join("\n\n") };
}
