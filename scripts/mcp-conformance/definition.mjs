// The conformance fixture McpServerDefinition: server info, capabilities, cache hints and methods.
import { McpError, MCP_ERRORS, SUBETHA_MCP_VERSION } from "../../sdk/js/src/mcp/server.ts";
import { prompts, resources, resourceTemplates, tools } from "./catalog.mjs";
import { contentTools } from "./content-tools.mjs";
import { inputTools } from "./input-tools.mjs";
import { complete, getPrompt, readResource } from "./resources-prompts.mjs";

/** Builds a conformance fixture McpServerDefinition on top of @subetha/sdk/mcp. @returns {import("../../sdk/js/src/mcp/server.ts").McpServerDefinition} */
export function createConformanceDefinition() {
  return {
    serverInfo: {
      name: "subetha-conformance",
      title: "SubEtha MCP Conformance Server",
      version: SUBETHA_MCP_VERSION,
      websiteUrl: "https://subetha.us",
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
      completions: {},
    },
    instructions: "SubEtha MCP 2026-07-28 conformance fixture server backed by @subetha/sdk/mcp.",
    cache: {
      "server/discover": { ttlMs: 300_000, cacheScope: "public" },
      "tools/list": { ttlMs: 60_000, cacheScope: "public" },
      "resources/list": { ttlMs: 60_000, cacheScope: "public" },
      "resources/templates/list": { ttlMs: 300_000, cacheScope: "public" },
      "resources/read": { ttlMs: 60_000, cacheScope: "public" },
      "prompts/list": { ttlMs: 300_000, cacheScope: "public" },
    },
    methods: {
      "tools/list": () => ({ tools }),
      "tools/call": async (p, ctx) => {
        const name = String(p.name ?? "");
        const tool = Object.hasOwn(contentTools, name) ? contentTools[name] : Object.hasOwn(inputTools, name) ? inputTools[name] : undefined;
        if (!tool) throw new McpError(MCP_ERRORS.invalidParams, `Unknown tool: ${name}`, undefined, 400);
        return tool(p, ctx);
      },
      "resources/list": () => ({ resources }),
      "resources/templates/list": () => ({ resourceTemplates }),
      "resources/read": readResource,
      "prompts/list": () => ({ prompts }),
      "prompts/get": getPrompt,
      "completion/complete": complete,
    },
  };
}
