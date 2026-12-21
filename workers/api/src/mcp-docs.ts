// The docs for agents on /mcp (devicebasedauth.org todo/interactive_docs.md DX10): the free,
// read-only `docs_search` tool, and one prompt per runnable docs example
// (docs/examples/; prompts/get gives its steps, cost and how to run it). Answered by the docs kit's docs-mcp.js (vendored in
// apps/site/public/docs-kit/, the same module DBA, hashbin and cronly use) from the files the site
// build publishes: /docs/search-index*.json and /docs/manifest*.json, read through the ASSETS
// binding (the API Worker serves the site), so search ranks exactly like the docs' search box.
//
// Cache: the kit reads the index once per cache key. The assets are part of the deploy, and a deploy
// starts new isolates, so one key per isolate means one read per deploy per isolate.
// @ts-expect-error plain JS from the vendored docs kit (no types)
import { createDocsMcp as createKitDocsMcp, docsSearchTool, DocsMcpError } from "../../../apps/site/public/docs-kit/docs-mcp.js";
import { McpError, MCP_ERRORS } from "@subetha/sdk/mcp";
import type { Env } from "./types.ts";

export interface DocsSearchResult { query: string; results: { id: string; kind: string; title: string; summary: string; url: string }[] }
interface DocsMcp {
  search(args: { query?: unknown; kind?: unknown; limit?: unknown }): Promise<DocsSearchResult>;
  listPrompts(): Promise<{ name: string; title: string; description: string }[]>;
  getPrompt(name: string): Promise<Record<string, unknown>>;
  reset(): void;
}
type Load = (path: string) => Promise<unknown>;

const createDocsMcp = createKitDocsMcp as (options: { load: Load; siteName: string; cacheKey?: () => string }) => DocsMcp;
const SITE_NAME = "subetha.us";
const kitTool = (docsSearchTool as (siteName: string) => { name: string; title: string; description: string; inputSchema: Record<string, unknown> })(SITE_NAME);

/** The docs_search entry for TOOLS (mcp-tools.ts): the kit's name, schema and wording; free, so no scope. */
export const DOCS_SEARCH_TOOL = {
  name: "docs_search",
  title: kitTool.title,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  scope: null,
  thirdParty: [],
  description: kitTool.description,
  inputSchema: kitTool.inputSchema,
} as const;

/** Whether a prompt name belongs to a docs example (the kit names them example_<slug>). */
export const isDocsPrompt = (name: string) => name.startsWith("example_");

// Made on first use: Workers refuse random values in global scope (the deploy fails validation).
let isolateKey: string | null = null;
let latestEnv: Env | null = null;
let testLoad: Load | null = null;
let docs: DocsMcp | null = null;

/** Tests: read the docs files from somewhere else (null: the ASSETS binding again). */
export function setDocsLoader(load: Load | null) {
  testLoad = load;
  docs?.reset();
}

function docsFor(env: Env): DocsMcp {
  latestEnv = env;
  docs ??= createDocsMcp({
    siteName: SITE_NAME,
    cacheKey: () => (testLoad ? "test" : (isolateKey ??= crypto.randomUUID())),
    load: async (path) => {
      if (testLoad) return await testLoad(path);
      const assets = latestEnv?.ASSETS;
      if (!assets) throw new DocsMcpError("docs_unavailable", "The docs files are not served here", 503);
      const response = await assets.fetch(new Request(new URL(path, latestEnv?.BASE_URL || "https://subetha.us")));
      if (!response.ok) throw new DocsMcpError("docs_unavailable", `${path} is not available (${response.status})`, 503);
      return response.json();
    },
  });
  return docs;
}

/** A kit refusal as an error the tool result carries: { error, code, http }. */
export class DocsError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) { super(message); this.code = code; this.status = status; }
  get body() { return { error: this.message, code: this.code, http: this.status }; }
}
async function answer<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof DocsMcpError) { const k = e as unknown as { code: string; message: string; status: number }; throw new DocsError(k.code, k.message, k.status); }
    throw e;
  }
}

/** docs_search: ids, titles, summaries and absolute URLs, ranked like the docs' search box. Free. */
export const docsSearch = (env: Env, args: Record<string, unknown>) => answer(() => docsFor(env).search(args));

/** The docs examples as prompts; none (not an error) when the docs files can't be read. */
export async function docsPrompts(env: Env) {
  try {
    return await docsFor(env).listPrompts();
  } catch {
    return [];
  }
}

/** prompts/get for a docs example. */
export async function docsPrompt(env: Env, name: string) {
  try {
    return await answer(() => docsFor(env).getPrompt(name));
  } catch (e) {
    throw new McpError(e instanceof DocsError && e.code === "invalid_arguments" ? MCP_ERRORS.invalidParams : MCP_ERRORS.internal, (e as Error).message);
  }
}
