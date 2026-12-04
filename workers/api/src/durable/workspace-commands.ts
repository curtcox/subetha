// Registered slash commands in a WorkspaceDO (spec/chat.md §3.5, CHAT_PLAN.md §3.9): what each
// command is, who answers it and how. Each has a command topic `@ws/k_<name>` where the relay
// publishes invocations and its handler answers.
import { COMMAND_NAME_RE, SYSTEM_COMMAND_NAMES, usageOf, validateArgsSchema, type CommandArgsSchema } from "@subetha/sdk/chat";
import { rpcError } from "../errors.ts";
import { unfurlRefusal } from "../chat/unfurl.ts";

export const COMMANDS_SCHEMA = `CREATE TABLE IF NOT EXISTS commands (name TEXT PRIMARY KEY, room TEXT, description TEXT NOT NULL, usage TEXT NOT NULL, args TEXT,
  handler TEXT NOT NULL, url TEXT, tool TEXT, token TEXT, secret TEXT NOT NULL, bot TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`;
export const MAX_COMMANDS = 100;

export const HANDLER_TYPES = ["topic", "webhook", "mcp"] as const;
export type HandlerType = (typeof HANDLER_TYPES)[number];
/** The mechanism each kind of handler needs where the command runs (spec/chat.md §6). */
export const HANDLER_MECHANISM: Record<HandlerType, string> = { topic: "user_commands", webhook: "webhook_commands", mcp: "mcp_commands" };

export type CommandRow = {
  name: string; room: string | null; description: string; usage: string; args: string | null; handler: HandlerType; url: string | null; tool: string | null;
  token: string | null; secret: string; bot: string; created_by: string; created_at: number; updated_at: number;
};

/** A command as members see it (never its secret or token). */
export interface CommandView {
  name: string; description: string; usage: string; args: CommandArgsSchema | null;
  handler: { type: HandlerType; url?: string; tool?: string };
  /** The channel it's limited to, or null for the whole workspace. */
  channel: string | null;
  topic: string; bot: string | null; created_by: string | null; created_at: number; updated_at: number;
}

/** What the relay needs to run a command (internal: carries the handler's secrets). */
export interface ResolvedCommand {
  name: string; handler: HandlerType; url: string | null; tool: string | null; token: string | null; secret: string;
  args: CommandArgsSchema | null; usage: string; topic: string;
  bot: { account: string; handle: string };
}

export interface CommandDef { description: string; usage: string; args: CommandArgsSchema | null; handler: HandlerType; url: string | null; tool: string | null; token: string | null }

/** Handler URLs: https on a public host (the same guard as link previews). */
function handlerUrl(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length > 2048) throw rpcError("bad_request", `${what} url must be a string`);
  const why = unfurlRefusal(v);
  if (why) throw rpcError("bad_request", `${what} url: ${why.replace(/ don't get previews| get previews/, " aren't allowed")}`);
  if (!v.startsWith("https://")) throw rpcError("bad_request", `${what} url must be https`);
  return v;
}

export function checkCommandName(name: string): string {
  if (!COMMAND_NAME_RE.test(name)) throw rpcError("bad_request", "command name must match [a-z][a-z0-9_-]{0,30}[a-z0-9]");
  if (SYSTEM_COMMAND_NAMES.has(name)) throw rpcError("conflict", `/${name} is a built-in command`);
  return name;
}

/** Reads a registration body (PUT …/commands/{name}); `prev` fills what an update leaves out. */
export function checkCommandDef(o: Record<string, unknown>, prev: CommandRow | null): CommandDef {
  const description = o.description ?? prev?.description;
  if (typeof description !== "string" || !description.trim() || [...description].length > 200) throw rpcError("bad_request", "description must be 1-200 characters");
  let args: CommandArgsSchema | null = prev?.args ? JSON.parse(prev.args) as CommandArgsSchema : null;
  if (o.args !== undefined) {
    if (o.args === null) args = null;
    else {
      const errs = validateArgsSchema(o.args);
      if (errs.length) throw rpcError("bad_request", errs.join("; "));
      args = o.args as CommandArgsSchema;
    }
  }
  const usage = o.usage === undefined ? (prev && o.args === undefined ? prev.usage : usageOf(args)) : o.usage;
  if (typeof usage !== "string" || [...usage].length > 100) throw rpcError("bad_request", "usage must be at most 100 characters");
  const h = (o.handler ?? (prev ? { type: prev.handler, url: prev.url, tool: prev.tool } : undefined)) as Record<string, unknown> | undefined;
  if (typeof h !== "object" || h === null || !HANDLER_TYPES.includes(h.type as HandlerType)) throw rpcError("bad_request", "handler.type must be topic, webhook or mcp");
  const type = h.type as HandlerType;
  let url: string | null = null, tool: string | null = null;
  let token: string | null = type === "mcp" && prev?.handler === "mcp" ? prev.token : null;
  if (type === "webhook") url = handlerUrl(h.url, "webhook");
  if (type === "mcp") {
    url = handlerUrl(h.url, "MCP server");
    if (typeof h.tool !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(h.tool)) throw rpcError("bad_request", "handler.tool must name the MCP server's tool");
    tool = h.tool;
    if (h.token !== undefined) {
      if (h.token !== null && (typeof h.token !== "string" || !h.token || h.token.length > 4096)) throw rpcError("bad_request", "handler.token must be a string (sent as a bearer token)");
      token = (h.token as string | null) ?? null;
    }
  } else if (h.tool !== undefined || h.token !== undefined) throw rpcError("bad_request", "only mcp handlers take tool and token");
  if (type === "topic" && h.url !== undefined && h.url !== null) throw rpcError("bad_request", "topic handlers take no url: they subscribe to the command's topic");
  return { description: description.trim(), usage, args, handler: type, url, tool, token };
}
