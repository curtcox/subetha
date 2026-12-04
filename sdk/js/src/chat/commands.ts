// Slash commands (spec/chat.md §3.5): the relay's built-in commands, the command line grammar and
// argument schemas for registered commands. Shared by the relay, the web chat, bots and the CLI.

import { COMMAND_NAME_RE } from "./names.ts";

export interface SystemCommand {
  name: string;
  usage: string;
  description: string;
  /** Where it can run: a channel only, or any room (channel or DM). */
  where: "channel" | "any";
}

/** Commands the relay runs itself. Registered commands can't take these names. */
export const SYSTEM_COMMANDS: readonly SystemCommand[] = [
  { name: "help", usage: "", description: "List the commands you can use here", where: "any" },
  { name: "me", usage: "<text>", description: "Post an action, in italics", where: "any" },
  { name: "shrug", usage: "[text]", description: "Post text followed by ¯\\_(ツ)_/¯", where: "any" },
  { name: "join", usage: "#channel", description: "Join a channel", where: "any" },
  { name: "leave", usage: "[#channel]", description: "Leave this channel (or the one named)", where: "channel" },
  { name: "mute", usage: "", description: "Mute this room: notified only for @you", where: "any" },
  { name: "follow", usage: "", description: "Follow this room again, or this thread when in one", where: "any" },
  { name: "topic", usage: "<text>", description: "Set the channel's topic line", where: "channel" },
  { name: "describe", usage: "<text>", description: "Set the channel's description", where: "channel" },
  { name: "invite", usage: "@member", description: "Add a member to this channel", where: "channel" },
  { name: "kick", usage: "@member", description: "Remove a member from this channel", where: "channel" },
  { name: "remind", usage: "<in 20m|2h|1d|ISO time> <text>", description: "Remind yourself later", where: "any" },
  { name: "pin", usage: "[message id]", description: "Pin a message (in a thread: its first message)", where: "any" },
  { name: "dm", usage: "@member [text]", description: "Open a direct message, and send text to it", where: "any" },
  { name: "policy", usage: "", description: "What this room allows, and what you've opted in to", where: "any" },
  { name: "emoji", usage: "", description: "List the workspace's custom emoji", where: "any" },
  { name: "search", usage: "<words>", description: "Search messages (not available yet)", where: "any" },
  { name: "ask", usage: "<question>", description: "Ask a model about this channel's recent messages (needs ai_transforms)", where: "channel" },
];
export const SYSTEM_COMMAND_NAMES: ReadonlySet<string> = new Set(SYSTEM_COMMANDS.map((c) => c.name));

/** Splits `/name rest…` into the command's name and its text, or null if it isn't a command. */
export function parseCommandLine(line: string): { name: string; text: string } | null {
  const m = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(line.trim());
  if (!m || !COMMAND_NAME_RE.test(m[1]!)) return null;
  return { name: m[1]!, text: (m[2] ?? "").trim() };
}

/** A registered command's arguments: a flat JSON Schema object of strings, numbers and booleans. */
export interface CommandArgsSchema {
  type: "object";
  properties: Record<string, { type: "string" | "integer" | "number" | "boolean"; enum?: (string | number)[]; description?: string }>;
  required?: string[];
}
export const MAX_COMMAND_ARGS = 16;
const ARG_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** Problems with an argument schema (empty = usable). */
export function validateArgsSchema(s: unknown): string[] {
  if (typeof s !== "object" || s === null || Array.isArray(s)) return ["args must be a JSON Schema object"];
  const o = s as Record<string, unknown>;
  const errs: string[] = [];
  if (o.type !== "object") errs.push('args: type must be "object"');
  const props = o.properties;
  if (typeof props !== "object" || props === null || Array.isArray(props)) return [...errs, "args: properties must be an object"];
  const names = Object.keys(props);
  if (names.length > MAX_COMMAND_ARGS) errs.push(`args: at most ${MAX_COMMAND_ARGS} properties`);
  for (const [k, v] of Object.entries(props as Record<string, unknown>)) {
    if (!ARG_NAME_RE.test(k)) errs.push(`args: property name ${JSON.stringify(k)} must match [a-z][a-z0-9_]{0,31}`);
    const p = v as Record<string, unknown> | null;
    if (typeof p !== "object" || p === null || !["string", "integer", "number", "boolean"].includes(p.type as string)) { errs.push(`args.${k}: type must be string, integer, number or boolean`); continue; }
    if (p.enum !== undefined && (!Array.isArray(p.enum) || p.enum.length === 0 || p.enum.length > 50 || !p.enum.every((x) => typeof x === "string" || typeof x === "number"))) errs.push(`args.${k}: enum must be 1-50 strings or numbers`);
    if (p.description !== undefined && (typeof p.description !== "string" || p.description.length > 200)) errs.push(`args.${k}: description must be at most 200 characters`);
  }
  if (o.required !== undefined && (!Array.isArray(o.required) || !o.required.every((r) => typeof r === "string" && names.includes(r)))) errs.push("args: required must list properties");
  return errs;
}

/** Splits on whitespace, keeping "double quoted" words together. */
function words(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]!);
  return out;
}

/**
 * Reads a command's text against its argument schema: `key=value` words set that argument, the
 * other words fill the arguments in order, and the last string argument takes any words left.
 * Returns the arguments or the problems.
 */
export function parseCommandArgs(schema: CommandArgsSchema | null | undefined, text: string): { args: Record<string, string | number | boolean> } | { errors: string[] } {
  if (!schema) return { args: {} };
  const props = schema.properties;
  const names = Object.keys(props);
  const args: Record<string, string | number | boolean> = {};
  const raw: Record<string, string> = {};
  const rest: string[] = [];
  for (const w of words(text)) {
    const kv = /^([a-z][a-z0-9_]*)=([\s\S]*)$/.exec(w);
    if (kv && names.includes(kv[1]!)) raw[kv[1]!] = kv[2]!;
    else rest.push(w);
  }
  const open = names.filter((n) => !(n in raw));
  for (let i = 0; i < open.length && rest.length; i++) {
    const n = open[i]!;
    const lastString = i === open.length - 1 && props[n]!.type === "string";
    raw[n] = lastString ? rest.splice(0).join(" ") : rest.shift()!;
  }
  const errors: string[] = [];
  if (rest.length) errors.push(`unexpected: ${rest.join(" ")}`);
  for (const [n, v] of Object.entries(raw)) {
    const p = props[n]!;
    let val: string | number | boolean = v;
    if (p.type === "integer" || p.type === "number") {
      const x = Number(v);
      if (v === "" || !Number.isFinite(x) || (p.type === "integer" && !Number.isInteger(x))) { errors.push(`${n} must be ${p.type === "integer" ? "an integer" : "a number"}`); continue; }
      val = x;
    } else if (p.type === "boolean") {
      if (!["true", "false", "yes", "no", "on", "off"].includes(v.toLowerCase())) { errors.push(`${n} must be true or false`); continue; }
      val = ["true", "yes", "on"].includes(v.toLowerCase());
    }
    if (p.enum && !p.enum.includes(val as string | number)) { errors.push(`${n} must be one of ${p.enum.join(", ")}`); continue; }
    args[n] = val;
  }
  for (const r of schema.required ?? []) if (!(r in args) && !errors.some((e) => e.startsWith(`${r} `))) errors.push(`${r} is required`);
  return errors.length ? { errors } : { args };
}

/** A usage line from a schema: `<env> [force]`. */
export function usageOf(schema: CommandArgsSchema | null | undefined): string {
  if (!schema) return "";
  const req = new Set(schema.required ?? []);
  return Object.entries(schema.properties).map(([n, p]) => {
    const label = p.enum ? p.enum.join("|") : n;
    return req.has(n) ? `<${label}>` : `[${label}]`;
  }).join(" ");
}

/** What a command topic's `command` event carries as JSON (spec/chat.md §3.5). */
export interface CommandInvocation {
  /** The command's name, without the slash. */
  command: string;
  /** Everything after the name, as typed. */
  text: string;
  /** The text read against the command's argument schema. */
  args: Record<string, string | number | boolean>;
  workspace: string;
  /** Where it was run: `c_<channel>` or `d_<id>`, and the channel's name or the DM's id. */
  room: string;
  channel?: string;
  dm?: string;
  /** The thread it was run in, if any. */
  thread?: string;
  /** Who ran it. */
  user: string;
  /** POST a response here (no credential needed) for 30 minutes, at most 5 times. */
  response_url: string;
}

/** The invocation in a `command` event, or null if the envelope isn't one. */
export function commandOf(env: { message?: string; chat?: { kind?: string } }): CommandInvocation | null {
  if (env.chat?.kind !== "command" || typeof env.message !== "string") return null;
  try {
    const b = JSON.parse(env.message) as CommandInvocation;
    return typeof b === "object" && b !== null && typeof b.command === "string" ? b : null;
  } catch {
    return null;
  }
}
