// Helpers the chat REST route modules share (see routes.ts): route types, path parameters, the
// caller's workspaces, and the per-request kit (metering, the workspace stub, publishing).
import type { Context } from "hono";
import { WORKSPACE_RE } from "@subetha/sdk/chat";
import { ULID_RE, type Envelope } from "@subetha/sdk/protocol";
import { chatMember, isConnector, requireAccount, scopeAllows } from "../auth.ts";
import { workspaceStub } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { ParsedPublish } from "../ntfy.ts";
import type { Env, Principal } from "../types.ts";

export type Vars = { Bindings: Env; Variables: { principal: Principal } };
export type C = Context<Vars>;
export type PrincipalFn = (c: C) => Promise<Principal>;
export type PublishFn = (c: C, parsed: ParsedPublish) => Promise<Response>;

/** Is this handle a chat workspace? (D1 index; the WorkspaceDO is the source of truth.) */
export async function isWorkspace(env: Env, handle: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM chat_workspaces WHERE handle = ?").bind(handle).first());
}

export function wsParam(c: C): string {
  const ws = c.req.param("ws")!.replace(/^@/, "");
  if (!WORKSPACE_RE.test(ws)) throw new ApiError("not_found", "no such workspace");
  return ws;
}

export const body = async (c: C): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  if (b === null) return {};
  if (typeof b !== "object" || Array.isArray(b)) throw new ApiError("bad_request", "expected a JSON object");
  return b as Record<string, unknown>;
};

/**
 * Reading the directory: any of the account's credentials that may touch this workspace (an
 * admin/topics token, or a publish/subscribe scope covering one of its topics). Returns the chat
 * member the caller acts as (auth.ts chatMember): its account, an AI client's own member key, or
 * the existing member its connection is linked to in this workspace (chat/links.ts).
 * Metering and audit take either (member.ts).
 */
export function requireReader(p: Principal, ws: string): string {
  const id = chatMember(p, requireAccount(p), ws);
  if (p.kind === "token" && !scopeAllows(p.scopes, "admin") && !scopeAllows(p.scopes, "topics")) {
    const covers = p.scopes.some((s) => /^(publish|subscribe):/.test(s) && (s.endsWith(":*") || s.slice(s.indexOf(":") + 1).startsWith(`@${ws}/`)));
    if (!covers) throw new ApiError("forbidden", "token has no scope for this workspace");
  }
  return id;
}

/** The room a message route names: `channels/:c` or `dms/:id`. */
export function roomTopic(c: C, ws: string): string {
  const ch = c.req.param("c");
  if (ch !== undefined) return `@${ws}/c_${ch}`;
  const dm = c.req.param("dm")!;
  if (!/^[a-z2-7]{26}$/.test(dm)) throw new ApiError("not_found", "no such DM");
  return `@${ws}/d_${dm}`;
}

/** The WorkspaceDO's name for the room a route names: `c_<name>` or `d_<id>`. */
export function roomName(c: C, ws: string): string {
  const t = roomTopic(c, ws);
  return t.slice(t.indexOf("/") + 1);
}

export function messageId(c: C): string {
  const id = c.req.param("id")!;
  if (!ULID_RE.test(id)) throw new ApiError("not_found", "no such message");
  return id.toUpperCase();
}

export interface MemberWorkspace { workspace: string; handle: string; role: string; joined_at: number; linked?: true }

/** The workspaces a member account is in (D1 index), by name. */
export async function workspacesOf(env: Env, member: string): Promise<MemberWorkspace[]> {
  const { results } = await env.DB.prepare(
    "SELECT m.workspace, m.handle, m.role, m.joined_at FROM chat_members m JOIN chat_workspaces w ON w.handle = m.workspace WHERE m.account_id = ? ORDER BY m.workspace",
  ).bind(member).all<MemberWorkspace>();
  return results.map((r) => ({ workspace: r.workspace, handle: r.handle, role: r.role, joined_at: r.joined_at }));
}

/**
 * The workspaces a principal reads as a member, by name: its account's (or an AI client's own
 * member's), and for an AI client linked to existing members (chat/links.ts), those workspaces as
 * those members (`linked`). A token's scopes aren't applied here; requireReader does that.
 */
export async function memberWorkspaces(env: Env, p: Principal): Promise<MemberWorkspace[]> {
  const workspaces = await workspacesOf(env, chatMember(p, requireAccount(p)));
  const links = isConnector(p)
    ? Object.entries(p.dba.chatLinks ?? {})
    : p.kind === "device" && p.botWorkspaces
      ? Object.entries(p.botWorkspaces)
      : [];
  const seen = new Set(workspaces.map((w) => w.workspace));
  for (const [w, member] of links) {
    const r = await env.DB.prepare("SELECT workspace, handle, role, joined_at FROM chat_members WHERE workspace = ? AND account_id = ?").bind(w, member).first<MemberWorkspace>();
    if (r) {
      if (seen.has(w)) {
        const idx = workspaces.findIndex((x) => x.workspace === w);
        if (idx >= 0) workspaces[idx] = { workspace: r.workspace, handle: r.handle, role: r.role, joined_at: r.joined_at, ...(isConnector(p) ? { linked: true } : {}) };
      } else {
        workspaces.push({ workspace: r.workspace, handle: r.handle, role: r.role, joined_at: r.joined_at, ...(isConnector(p) ? { linked: true } : {}) });
        seen.add(w);
      }
    }
  }
  return workspaces.sort((a, b) => a.workspace.localeCompare(b.workspace));
}

export const ROUTE = { mode: "any" as const, maxCost: null, deny: [], allow: null, deadlineS: null };

/** What every chat route module shares: the caller, metering, the workspace, publishing and the body. */
export function chatRouteKit(principal: PrincipalFn, publish: PublishFn) {
  const meter = async (c: C, id: string, p: Principal, sku?: Parameters<typeof meterApiRequest>[4]) => meterApiRequest(c.env, id, p, "chat", sku);
  const ws = (c: C) => workspaceStub(c.env, wsParam(c));
  /** A chat event published as the caller, like POST / (spec/chat.md §3). */
  const publishEvent = (c: C, env: Envelope, uploads?: ParsedPublish["uploads"]) =>
    publish(c, { envelope: env, route: ROUTE, dryRun: c.req.query("dry_run") === "1", idempotencyKey: c.req.header("idempotency-key") ?? null, ...(uploads?.ids.length ? { uploads } : {}) });
  /** The request body as bytes, refusing more than `max`. */
  const rawBody = async (c: C, max: number): Promise<Uint8Array> => {
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > max) throw new ApiError("message_too_large", `at most ${Math.round(max / 1024)} KB`);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > max) throw new ApiError("message_too_large", `at most ${Math.round(max / 1024)} KB`);
    return bytes;
  };

  /** The caller, as a member of the workspace (any credential that may touch it). */
  const member = async (c: C) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    const you = unwrap(await ws(c).get(id)).you;
    return { p, id, you };
  };
  return { principal, meter, ws, publishEvent, rawBody, member };
}

export type ChatRouteKit = ReturnType<typeof chatRouteKit>;
