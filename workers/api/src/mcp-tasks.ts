// The MCP tasks extension (io.modelcontextprotocol/tasks, MCP_PLAN.md phase 5) for /mcp's long
// waits: wait_for_message and chat_wait_for_mention with timeout_s over 50, for 2026-07-28 clients
// that declare the extension. Instead of holding the request open, the call answers a task, and
// the client polls tasks/get until it completes.
//
// The task id is the task: a sealed record of the wait (tool, arguments, cursor, deadline, caller),
// so nothing is stored and no isolate holds a connection. Each tasks/get looks once for what the
// wait is for (a poll of the topic or the chat inbox since the cursor), billed as that poll is (one
// metered API request). Only cancellations are stored (D1 mcp_task_cancels, migration 0034), so a
// cancelled task stays cancelled.
import { base64urlDecode, base64urlEncode, utf8 } from "@subetha/sdk/protocol";
import { McpError, MCP_ERRORS, type McpContext } from "@subetha/sdk/mcp";
import { hmacSha256Hex, sha256Hex, timingSafeEqual } from "./crypto.ts";
import type { Env } from "./types.ts";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** Waits longer than a request can hold become tasks; up to this long. */
export const TASK_WAIT_MAX_S = 3600;
export const TASK_WAIT_INLINE_MAX_S = 50;
/** How long a finished (or timed-out) task can still be read. */
const KEEP_MS = 10 * 60_000;
const POLL_INTERVAL_MS = 5_000;
export const TASK_TOOLS = new Set(["wait_for_message", "chat_wait_for_mention"]);

type Call = (path: string, init?: RequestInit) => Promise<Response>;
type Args = Record<string, unknown>;

/** The wait a task id seals. */
interface TaskRecord { v: 1; tool: string; args: Args; cursor: string | null; created: number; deadline: number; caller: string }

export const clientHasTasks = (ctx: McpContext) => {
  const ext = ctx.era === "modern" ? ctx.clientCapabilities.extensions : undefined;
  return typeof ext === "object" && ext !== null && TASKS_EXTENSION in ext;
};

/** -32021 for a tasks/* request from a client that didn't declare the extension. */
export function requireTasks(ctx: McpContext): void {
  if (!clientHasTasks(ctx)) throw new McpError(MCP_ERRORS.missingClientCapability, "this request needs the tasks extension", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } }, 400);
}

async function seal(secret: string, r: TaskRecord): Promise<string> {
  const body = base64urlEncode(utf8.encode(JSON.stringify(r)));
  return `tsk_${body}.${(await hmacSha256Hex(secret, `mcp-task|${body}`)).slice(0, 43)}`;
}

/** The task a taskId names, if it is this server's, this caller's and not past its ttl; else -32602. */
async function open(secret: string, taskId: unknown, caller: string, now: number): Promise<TaskRecord> {
  const unknown = () => new McpError(MCP_ERRORS.invalidParams, "unknown or expired task", { taskId });
  const m = typeof taskId === "string" && taskId.length < 8192 ? /^tsk_([A-Za-z0-9_-]+)\.([0-9a-f]{43})$/.exec(taskId) : null;
  if (!m || !timingSafeEqual((await hmacSha256Hex(secret, `mcp-task|${m[1]}`)).slice(0, 43), m[2]!)) throw unknown();
  let r: TaskRecord;
  try { r = JSON.parse(new TextDecoder().decode(base64urlDecode(m[1]!))) as TaskRecord; } catch { throw unknown(); }
  if (r.v !== 1 || r.caller !== caller || now > r.deadline + KEEP_MS) throw unknown();
  return r;
}

const iso = (ms: number) => new Date(ms).toISOString();
const topicPath = (t: string) => t.split(",").map((x) => x.split("/").map(encodeURIComponent).join("/")).join(",");

/** The task fields every answer about a task carries. */
function taskFields(taskId: string, r: TaskRecord, status: string, now: number, extra: Record<string, unknown> = {}) {
  const done = status !== "working";
  return {
    taskId, status, createdAt: iso(r.created), lastUpdatedAt: iso(done ? Math.min(now, r.deadline) : now),
    ttlMs: Math.max(0, r.deadline + KEEP_MS - now), ...(done ? {} : { pollIntervalMs: POLL_INTERVAL_MS }), ...extra,
  };
}

/** Where a new wait starts: the caller's since, else just after the newest message there now. */
async function startCursor(tool: string, a: Args, call: Call, inbox: string | null, now: number): Promise<string | null> {
  if (typeof a.since === "string" && a.since) return a.since;
  const sec = Math.floor(now / 1000);
  const path = tool === "wait_for_message" ? topicPath(String(a.topic)) : inbox;
  if (!path) return String(sec);
  const r = await call(`/${path}/json?poll=1&since=${sec}`);
  const lines = r.ok ? (await r.text()).split("\n").filter(Boolean) : [];
  const last = lines.length ? (JSON.parse(lines[lines.length - 1]!) as { id?: string }).id : undefined;
  return last ?? String(sec);
}

async function inboxOf(call: Call, workspace: string): Promise<string> {
  const r = await call(`/v1/chat/${encodeURIComponent(workspace)}/me/unreads`);
  if (!r.ok) throw Object.assign(new Error(await r.text()), { status: r.status });
  return String(((await r.json()) as { inbox?: string }).inbox).split("/").map(encodeURIComponent).join("/");
}

export interface TaskDeps {
  env: Env;
  call: Call;
  caller: string;
  secret: string;
  /** Turns what a finished wait found into the tool's answer (the same as the inline tool's). */
  finish: (tool: string, args: Args, found: Record<string, any> | null) => Promise<unknown>;
  /** A tool result, as tools/call returns it. */
  result: (data: unknown, isError: boolean) => Record<string, unknown>;
  /** Whether a found message is one the wait is for. */
  accepts: (tool: string, args: Args, m: Record<string, any>) => boolean;
  now?: () => number;
}

/**
 * tools/call for a task tool with timeout_s over 50 from a client with the extension: what is
 * there already answers at once (resultType complete); otherwise a task (resultType task).
 */
export async function startTask(d: TaskDeps, tool: string, args: Args): Promise<Record<string, unknown>> {
  const now = (d.now ?? Date.now)();
  const timeout = Math.min(Math.max(Number(args.timeout_s), 1), TASK_WAIT_MAX_S) * 1000;
  const inbox = tool === "chat_wait_for_mention" ? await inboxOf(d.call, String(args.workspace ?? "").replace(/^@/, "")) : null;
  const cursor = await startCursor(tool, args, d.call, inbox, now);
  const { timeout_s: _t, ...kept } = args;
  void _t;
  const r: TaskRecord = { v: 1, tool, args: { ...kept, ...(inbox ? { inbox } : {}) }, cursor, created: now, deadline: now + timeout, caller: d.caller };
  // Something may be waiting already (a since in the past): answer it now.
  if (typeof args.since === "string" && args.since) {
    const found = await look(d, r);
    if (found.message) return d.result(await d.finish(tool, args, found.message), false);
  }
  return { resultType: "task", ...taskFields(await seal(d.secret, r), r, "working", now) };
}

/** One look for what the wait is for, since its cursor. */
async function look(d: TaskDeps, r: TaskRecord): Promise<{ message: Record<string, any> | null }> {
  const path = r.tool === "wait_for_message" ? topicPath(String(r.args.topic)) : String(r.args.inbox);
  const q = new URLSearchParams({ poll: "1", since: r.cursor ?? "all" });
  if (r.tool === "wait_for_message") for (const k of ["priority", "tags"]) if (r.args[k] !== undefined) q.set(k, String(r.args[k]));
  const res = await d.call(`/${path}/json?${q}`);
  const text = await res.text();
  // No such topic yet (nothing published to it): nothing to find, as the inline wait would wait.
  if (res.status === 404) return { message: null };
  if (!res.ok) throw Object.assign(new Error(text), { status: res.status });
  for (const line of text.split("\n").filter(Boolean)) {
    const m = JSON.parse(line) as Record<string, any>;
    if (m.event && m.event !== "message") continue;
    if (d.accepts(r.tool, r.args, m)) return { message: m };
  }
  return { message: null };
}

const cancelKey = (taskId: string) => sha256Hex(`mcp-task-cancel|${taskId}`);

async function cancelled(env: Env, taskId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS x FROM mcp_task_cancels WHERE id = ?").bind(await cancelKey(taskId)).first().catch(() => null);
  return !!row;
}

/** tasks/get: the task's status, with its result once complete. */
export async function getTask(d: TaskDeps, taskId: unknown): Promise<Record<string, unknown>> {
  const now = (d.now ?? Date.now)();
  const r = await open(d.secret, taskId, d.caller, now);
  const id = taskId as string;
  if (await cancelled(d.env, id)) return taskFields(id, r, "cancelled", now);
  const original = { ...r.args, ...(r.cursor ? { since: r.cursor } : {}) };
  delete (original as Args).inbox;
  let found: { message: Record<string, any> | null };
  try {
    found = await look(d, r);
  } catch (e) {
    // A failing look (the topic went away, the balance ran out) ends the task with the tool error.
    return taskFields(id, r, "completed", now, { result: d.result((e as Error).message, true) });
  }
  if (found.message) return taskFields(id, r, "completed", now, { result: d.result(await d.finish(r.tool, original, found.message), false) });
  if (now >= r.deadline) return taskFields(id, r, "completed", now, { result: d.result({ timeout: true }, false) });
  return taskFields(id, r, "working", now);
}

/** tasks/cancel: remembered until the task would have expired anyway. */
export async function cancelTask(d: TaskDeps, taskId: unknown): Promise<Record<string, unknown>> {
  const now = (d.now ?? Date.now)();
  const r = await open(d.secret, taskId, d.caller, now);
  const id = taskId as string;
  await d.env.DB.batch([
    d.env.DB.prepare("DELETE FROM mcp_task_cancels WHERE expires_at < ?").bind(now),
    d.env.DB.prepare("INSERT OR IGNORE INTO mcp_task_cancels (id, expires_at) VALUES (?, ?)").bind(await cancelKey(id), r.deadline + KEEP_MS),
  ]);
  return taskFields(id, r, "cancelled", now);
}

/** tasks/update: these tasks never wait for input. */
export async function updateTask(d: TaskDeps, taskId: unknown): Promise<Record<string, unknown>> {
  await open(d.secret, taskId, d.caller, (d.now ?? Date.now)());
  throw new McpError(MCP_ERRORS.invalidParams, "this task is not waiting for input", { taskId });
}
