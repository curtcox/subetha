// Who the hosted MCP server says it is (server card, instructions, icons), and how tool results and links are shaped.
import { PROTOCOL_VERSIONS, SUBETHA_MCP_VERSION } from "@subetha/sdk/mcp";
import { scopeAllows } from "./auth.ts";
import type { DbaAction } from "./dba.ts";
import type { Env, Principal } from "./types.ts";
import { alsoDoes, mcpProfiles, profileOfTool, type McpIcon } from "./mcp-profile.ts";
import { PROMPTS } from "./mcp-prompts.ts";
import { TASKS_EXTENSION } from "./mcp-tasks.ts";
import { structured } from "./mcp-schemas.ts";
import { topicUri } from "./mcp-topics.ts";
import { docsSearch, DocsError } from "./mcp-docs.ts";
import type { Args, Call } from "./mcp-call.ts";
import { allTools, outputSchema } from "./mcp-tools.ts";

/** The registry name /mcp is listed under (server.json at the repository root carries the same). */
const MCP_SERVER_NAME = "io.github.curtcox/subetha";
export const serverDescription = (): string => `Publish to and receive from SubEtha topics${alsoDoes()}.`;

/** The server card (experimental-ext-server-card v1): who this server is and where to connect. */
export function serverCard(env: Env, requestOrigin: string) {
  const origin = env.BASE_URL || requestOrigin;
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: MCP_SERVER_NAME, version: SUBETHA_MCP_VERSION, title: "SubEtha", description: serverDescription(),
    websiteUrl: origin, repository: { url: "https://github.com/curtcox/subetha", source: "github" }, icons: icons(env),
    remotes: [{ type: "streamable-http", url: `${origin}/mcp`, supportedProtocolVersions: [...PROTOCOL_VERSIONS], extensionsInfo: { [TASKS_EXTENSION]: {} } }],
  };
}

const INSTRUCTIONS = "SubEtha relays messages between devices over any transport. Use publish to send, wait_for_message or poll to receive, ask to question a topic's recent messages (where its owner allows), estimate_cost to preview the price, and docs_search (free) to look something up in SubEtha's docs. All usage is prepaid from the account balance.";
export const instructions = (): string => [INSTRUCTIONS, ...mcpProfiles().map((p) => p.instructions)].join(" ");

/** PNG first: every client renders it. Served from apps/site/public/static. */
const RELAY_ICONS: readonly McpIcon[] = [
  { src: "/static/icon-192.png", mimeType: "image/png", sizes: ["192x192"] },
  { src: "/static/icon-512.png", mimeType: "image/png", sizes: ["512x512"] },
];
/** SubEtha's mark, or a profile's. */
export const icons = (env: Env, of: readonly McpIcon[] = RELAY_ICONS): McpIcon[] => of.map((i) => ({ ...i, src: `${env.BASE_URL || "https://subetha.us"}${i.src}` }));

export const listedPrompts = (env: Env) => [
  ...mcpProfiles().flatMap((p) => p.prompts.map((x) => ({ ...x, icons: icons(env, p.icons) }))),
  ...PROMPTS.map((p) => ({ ...p, icons: icons(env) })),
];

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

export const listedTools = (env: Env, who?: Principal) =>
  allTools().filter((t) => toolVisibleTo(t.scope, who)).map(({ name, title, description, inputSchema, annotations }) => {
    const schema = outputSchema(name);
    return { name, title, description, icons: icons(env, profileOfTool(name)?.icons), inputSchema, ...(schema ? { outputSchema: schema } : {}), annotations: { title, ...annotations } };
  });
/** The tools only this caller has (chat's registered commands). */
export const callerTools = async (env: Env, call: Call) => (await Promise.all(mcpProfiles().map(async (p) =>
  (await p.callerTools(call)).map((t) => ({ ...t, icons: icons(env, p.icons), outputSchema: p.outputSchema((t as { name: string }).name) }))))).flat();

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

/** resource_link blocks for a successful call: the topic a publish went to, or what a profile made. */
export function resultLinks(name: string, args: Args, data: unknown): Record<string, unknown>[] {
  if (name === "publish" && typeof args.topic === "string" && !args.topic.includes(",")) {
    return [{ type: "resource_link", uri: topicUri(args.topic), name: args.topic, title: `Topic ${args.topic}`, mimeType: "text/markdown" }];
  }
  const link = profileOfTool(name)?.link(name, args, data);
  return link ? [link] : [];
}
