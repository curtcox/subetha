// What a profile brings to /mcp (CORE_BOUNDARY_PLAN.md §3.3): tools, prompts, resources, and what
// its tools ask of the person. Each tool calls the HTTP API in-process as the caller, as the core's do.
import type { DbaAction } from "./dba.ts";
import type { Args, Call } from "./mcp-call.ts";
import { relayProfiles } from "./profiles.ts";

interface McpTool {
  name: string;
  title: string;
  description: string;
  /** The grant it needs, or null. */
  scope: DbaAction | null;
  inputSchema: object;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  /** Fields of its answer that other people wrote. */
  thirdParty: readonly string[];
}
export interface McpIcon { src: string; mimeType: string; sizes: string[] }
export interface McpResource { uri: string; mimeType: string; text: string }

/** A tool that waits for a message on a topic. A long wait is a task (mcp-tasks.ts). */
export interface McpWait {
  /** The topic to poll, when the arguments don't name it in `topic`. */
  inbox?(call: Call, args: Args): Promise<string>;
  /** Whether a message there is one the wait is for. */
  accepts(args: Args, m: Record<string, any>): boolean;
  /** The tool's answer, from the message it waited for. */
  answer(call: Call, args: Args, m: Record<string, any>): Promise<unknown>;
}

export interface McpProfile {
  /** Ends "Publish to and receive from SubEtha topics, and …" in what the server says it does. */
  does: string;
  /** For the AI client, after the core's own instructions. */
  instructions: string;
  /** With paths on this relay. */
  icons: readonly McpIcon[];
  tools: readonly McpTool[];
  /** Whether it runs this tool, which may be one of `callerTools`. */
  runs(tool: string): boolean;
  run(tool: string, args: Args, call: Call): Promise<unknown>;
  outputSchema(tool: string): Record<string, unknown> | undefined;
  /** Tools that only this caller has. */
  callerTools(call: Call): Promise<object[]>;
  waits: Readonly<Record<string, McpWait>>;
  /** A resource_link to what a call made. */
  link(tool: string, args: Args, data: unknown): Record<string, unknown> | null;

  /** What to ask the person before running a tool, or null. */
  confirm(tool: string, args: Args, call: Call): Promise<{ message: string; title: string } | null>;
  /** A page where the person approves what a tool started, or null. */
  approval(tool: string, data: unknown): { message: string; url: string } | null;
  /** Tools refused with `consent_required` until the person accepts some opt-ins, whose ids go in `accept`. */
  optIns: Readonly<Record<string, { ask(count: number): string; declined: string }>>;

  prompts: readonly { name: string; title: string; description: string; arguments: readonly object[] }[];
  getPrompt(call: Call, prompt: string, args: Record<string, string>): Promise<Record<string, unknown>>;
  /** Values for an argument of a prompt or resource template, or null when the argument isn't its own. */
  complete(call: Call, argument: string, given: (name: string) => string): Promise<string[] | null>;
  resources: {
    scheme: string;
    templates: readonly object[];
    list(call: Call): Promise<object[]>;
    read(call: Call, uri: string): Promise<McpResource>;
  };
}

export const mcpProfiles = (): McpProfile[] => relayProfiles().flatMap((p) => p.mcp ?? []);
export const profileOfTool = (tool: string): McpProfile | undefined => mcpProfiles().find((p) => p.runs(tool));
/** Said after "topics" in what the server does. */
export const alsoDoes = (): string => mcpProfiles().map((p) => `, and ${p.does}`).join("");
