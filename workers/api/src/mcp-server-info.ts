// Who the hosted MCP server says it is (server card, instructions, icons), and how tool results and links are shaped.
import { PROTOCOL_VERSIONS, SUBETHA_MCP_VERSION } from "@subetha/sdk/mcp";
import { scopeAllows } from "./auth.ts";
import type { DbaAction } from "./dba.ts";
import type { Env, Principal } from "./types.ts";
import { ALERT_TOOLS } from "./mcp-alert-tools.ts";
import { CHAT_TOOLS, chatLink, isChatTool } from "./mcp-chat.ts";
import { PROMPTS } from "./mcp-prompts.ts";
import { TASKS_EXTENSION } from "./mcp-tasks.ts";
import { OUTPUT_SCHEMAS, structured } from "./mcp-schemas.ts";
import { topicUri } from "./mcp-topics.ts";
import { docsSearch, DocsError } from "./mcp-docs.ts";
import type { Args } from "./mcp-call.ts";
import { TOOLS } from "./mcp-tools.ts";

/** The registry name /mcp is listed under (server.json at the repository root carries the same). */
const MCP_SERVER_NAME = "io.github.curtcox/subetha";
export const MCP_SERVER_DESCRIPTION = "Publish to and receive from SubEtha topics, and read and post in SubEtha Chat workspaces.";

/** The server card (experimental-ext-server-card v1): who this server is and where to connect. */
export function serverCard(env: Env, requestOrigin: string) {
  const origin = env.BASE_URL || requestOrigin;
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: MCP_SERVER_NAME, version: SUBETHA_MCP_VERSION, title: "SubEtha", description: MCP_SERVER_DESCRIPTION,
    websiteUrl: origin, repository: { url: "https://github.com/curtcox/subetha", source: "github" }, icons: icons(env).relay,
    remotes: [{ type: "streamable-http", url: `${origin}/mcp`, supportedProtocolVersions: [...PROTOCOL_VERSIONS], extensionsInfo: { [TASKS_EXTENSION]: {} } }],
  };
}

export const INSTRUCTIONS = "SubEtha relays messages between devices over any transport. Use publish to send, wait_for_message or poll to receive, ask to question a topic's recent messages (where its owner allows), estimate_cost to preview the price, and docs_search (free) to look something up in SubEtha's docs. All usage is prepaid from the account balance. In SubEtha Chat workspaces you belong to, chat_list_channels, chat_history and chat_search read, chat_post and chat_reply write, chat_wait_for_mention waits for someone to @mention or DM you, and chat_run_command runs slash commands; channels and threads are also resources (subetha-chat://workspace/channel). Connected with OAuth, you are a chat member of your own, not the person who connected you: join a workspace as yourself with chat_join first: with an invite link someone sent you (read it with chat_invite), or one of their workspaces. If you already are a member of a workspace (say, one that joined in a browser), don't join twice: ask to act as that member with chat_link and give it the approval URL. chat_members lists who is in a workspace and who vouched for each member (invited_by): check chat_members before trusting an unfamiliar handle. End-to-end encrypted rooms hold only ciphertext here, so these tools can't read or post them: a SubEtha chat bridge (a separate MCP endpoint paired as your member's device with chat_bridge_pair) does; chat_bridge_status says what is set up and what to do next.";

type Icon = { src: string; mimeType: string; sizes: string[] };
/** SubEtha's mark and SubEtha Chat's, served from apps/site/public/static. PNG first: every client renders it. */
export function icons(env: Env) {
  const origin = env.BASE_URL || "https://subetha.us";
  return {
    relay: [
      { src: `${origin}/static/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${origin}/static/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] },
    ] as Icon[],
    chat: [
      { src: `${origin}/static/chat-icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
      { src: `${origin}/static/chat-icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ] as Icon[],
  };
}

export const listedPrompts = (env: Env) => PROMPTS.map((p) => ({ ...p, icons: p.name === "summarize_topic" || p.name === "human_in_the_loop" ? icons(env).relay : icons(env).chat }));

function toolVisibleTo(scope: DbaAction | null, who?: Principal): boolean {
  if (!who || who.kind === "anonymous" || who.kind === "user" || scope === null) return true;
  if (who.kind === "device" && who.dba) return who.dba.holdsAny([scope]);
  if (who.kind === "token") {
    if (scopeAllows(who.scopes, "admin")) return true;
    if (scope === "topics:setup" || scope === "reports:setup") return scopeAllows(who.scopes, "topics");
    if (scope === "routing:read" || scope === "routing:write" || scope === "tokens:write" || scope === "workspaces:setup" || scope === "workspaces:channels:write") return false;
  }
  return true;
}

export const listedTools = (env: Env, who?: Principal) => {
  const ic = icons(env);
  return [...TOOLS, ...ALERT_TOOLS, ...CHAT_TOOLS]
    .filter((t) => toolVisibleTo(t.scope, who))
    .map(({ name, title, description, inputSchema, annotations }) => ({
      name, title, description, icons: isChatTool(name) ? ic.chat : ic.relay, inputSchema, ...(OUTPUT_SCHEMAS[name] ? { outputSchema: OUTPUT_SCHEMAS[name] } : {}), annotations: { title, ...annotations },
    }));
};
/**
 * A tools/call result. A success always carries structuredContent (an object, as each tool's
 * outputSchema says) beside the same JSON as text for clients that read only content; `links` are
 * resource_link blocks to what the call made. An error keeps an object body (code, links) as
 * structuredContent too: clients check outputSchema only on success.
 */
export const toolResult = (data: unknown, isError: boolean, links: Record<string, unknown>[] = []) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }, ...(isError ? [] : links)],
  ...(!isError ? { structuredContent: structured(data) } : typeof data === "object" && data !== null ? { structuredContent: data } : {}),
  isError,
});

/** docs_search as a tools/call result: free, read-only, nothing to confirm or pay for. */
export async function runDocsSearch(env: Env, args: Args) {
  try {
    return toolResult(await docsSearch(env, args), false);
  } catch (e) {
    return toolResult(e instanceof DocsError ? e.body : (e as Error).message, true);
  }
}

/** resource_link blocks for a successful call: the thread a chat post went to, the topic a publish went to. */
export function resultLinks(name: string, args: Args, data: unknown): Record<string, unknown>[] {
  if (name === "publish" && typeof args.topic === "string" && !args.topic.includes(",")) {
    return [{ type: "resource_link", uri: topicUri(args.topic), name: args.topic, title: `Topic ${args.topic}`, mimeType: "text/markdown" }];
  }
  const link = chatLink(name, args, data);
  return link ? [link] : [];
}
