// What the chat tools over MCP share: how they are annotated, the fields they take and how they call the chat REST API.
import { type Args, type Call, httpError } from "../../mcp-call.ts";

export const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Posting notifies people, and through their routes, phones and email.
export const POST = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const SET = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const workspace = { type: "string", description: "Workspace handle, e.g. acme" };
export const channel = { type: "string", description: "Channel name without #, e.g. general" };

const handleRe = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

export async function json(call: Call, path: string, init: RequestInit = {}): Promise<Record<string, any>> {
  const r = await call(path, init.body ? { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) } } : init);
  const text = await r.text();
  if (!r.ok) throw httpError(r.status, text);
  return text ? JSON.parse(text) : {};
}
export const send = (call: Call, method: string, path: string, body?: unknown) => json(call, path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

export function ws(a: Args): string {
  const w = String(a.workspace ?? "").replace(/^@/, "");
  if (!handleRe.test(w)) throw new Error("workspace must be a handle, e.g. acme");
  return w;
}

export const enc = encodeURIComponent;
/** `/v1/chat/{ws}/channels/{c}` or `/dms/{id}`: a channel (default #general) or DM. */
/** The path of the room the arguments name. */
export function room(a: Args): string {
  const base = `/v1/chat/${ws(a)}`;
  if (a.dm !== undefined && a.dm !== null && a.dm !== "") return `${base}/dms/${enc(String(a.dm).replace(/^~/, ""))}`;
  return `${base}/channels/${enc(String(a.channel ?? "general").replace(/^#/, ""))}`;
}
