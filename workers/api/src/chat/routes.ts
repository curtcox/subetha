// SubEtha Chat REST API: /v1/chat/… (CHAT_PLAN.md §5, spec/openapi.yaml). Directory operations
// go to the workspace's WorkspaceDO; messages are ordinary publishes of chat events to the room's
// topic (so tokens, DBA grants, idempotency and pricing work as for any publish), and history is
// read from the topic's chat projection.
import type { Context, Hono } from "hono";
import { CHAT_MARKDOWN, WORKSPACE_RE, isReaction } from "@subetha/sdk/chat";
import { ULID_RE, type Envelope } from "@subetha/sdk/protocol";
import { audit, getAccount } from "../accounts.ts";
import { actorOf, callerOf, requireAccount, requireTopics, scopeAllows } from "../auth.ts";
import { requireDbaGrant } from "../dba.ts";
import { topicStub } from "../durable/topic.ts";
import { workspaceStub } from "../durable/workspace.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { ParsedPublish } from "../ntfy.ts";
import type { Env, Principal } from "../types.ts";

type Vars = { Bindings: Env; Variables: { principal: Principal } };
type C = Context<Vars>;
type PrincipalFn = (c: C) => Promise<Principal>;
type PublishFn = (c: C, parsed: ParsedPublish) => Promise<Response>;

/** Is this handle a chat workspace? (D1 index; the WorkspaceDO is the source of truth.) */
export async function isWorkspace(env: Env, handle: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM chat_workspaces WHERE handle = ?").bind(handle).first());
}

function wsParam(c: C): string {
  const ws = c.req.param("ws")!.replace(/^@/, "");
  if (!WORKSPACE_RE.test(ws)) throw new ApiError("not_found", "no such workspace");
  return ws;
}

const body = async (c: C): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  if (b === null) return {};
  if (typeof b !== "object" || Array.isArray(b)) throw new ApiError("bad_request", "expected a JSON object");
  return b as Record<string, unknown>;
};

/**
 * Reading the directory: any of the account's credentials that may touch this workspace (an
 * admin/topics token, or a publish/subscribe scope covering one of its topics).
 */
function requireReader(p: Principal, ws: string): string {
  const id = requireAccount(p);
  if (p.kind === "token" && !scopeAllows(p.scopes, "admin") && !scopeAllows(p.scopes, "topics")) {
    const covers = p.scopes.some((s) => /^(publish|subscribe):/.test(s) && (s.endsWith(":*") || s.slice(s.indexOf(":") + 1).startsWith(`@${ws}/`)));
    if (!covers) throw new ApiError("forbidden", "token has no scope for this workspace");
  }
  return id;
}

/** The room a message route names: `channels/:c` or `dms/:id`. */
function roomTopic(c: C, ws: string): string {
  const ch = c.req.param("c");
  if (ch !== undefined) return `@${ws}/c_${ch}`;
  const dm = c.req.param("dm")!;
  if (!/^[a-z2-7]{26}$/.test(dm)) throw new ApiError("not_found", "no such DM");
  return `@${ws}/d_${dm}`;
}

function messageId(c: C): string {
  const id = c.req.param("id")!;
  if (!ULID_RE.test(id)) throw new ApiError("not_found", "no such message");
  return id.toUpperCase();
}

const ROUTE = { mode: "any" as const, maxCost: null, deny: [], allow: null, deadlineS: null };

export function registerChatRoutes(app: Hono<Vars>, principal: PrincipalFn, publish: PublishFn) {
  const meter = async (c: C, id: string, p: Principal) => meterApiRequest(c.env, id, p, "chat");
  const ws = (c: C) => workspaceStub(c.env, wsParam(c));
  /** A chat event published as the caller, like POST / (spec/chat.md §3). */
  const publishEvent = (c: C, env: Envelope) =>
    publish(c, { envelope: env, route: ROUTE, dryRun: c.req.query("dry_run") === "1", idempotencyKey: c.req.header("idempotency-key") ?? null });

  // ---------- workspaces ----------
  app.get("/v1/chat/workspaces", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    await meter(c, id, p);
    const { results } = await c.env.DB.prepare(
      "SELECT m.workspace, m.handle, m.role, m.joined_at, w.owner_account_id = ? AS owner FROM chat_members m JOIN chat_workspaces w ON w.handle = m.workspace WHERE m.account_id = ? ORDER BY m.workspace",
    ).bind(id, id).all<{ workspace: string; handle: string; role: string; joined_at: number; owner: number }>();
    return c.json({ workspaces: results.map((r) => ({ workspace: r.workspace, handle: r.handle, role: r.role, joined_at: r.joined_at })) });
  });

  app.post("/v1/chat/workspaces", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    const acct = await getAccount(c.env, id);
    if (!acct?.handle) throw new ApiError("conflict", "a workspace is a handle: set your account's handle first (PATCH /v1/account)");
    const workspace = b.workspace === undefined ? acct.handle : String(b.workspace).replace(/^@/, "");
    if (workspace !== acct.handle) throw new ApiError("forbidden", `you can only make a workspace of your own handle (@${acct.handle})`);
    await meter(c, id, p);
    const r = unwrap(await workspaceStub(c.env, workspace).create({
      workspace, owner: id, handle: acct.handle,
      displayName: typeof b.display_name === "string" ? b.display_name : null,
      ...(b.name !== undefined ? { name: b.name as string } : {}), ...(b.description !== undefined ? { description: b.description as string } : {}),
    }));
    await audit(c.env, id, actorOf(p), "chat.workspace.create", { workspace });
    return c.json(r, 201);
  });

  app.get("/v1/chat/:ws", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).get(id)));
  });

  app.patch("/v1/chat/:ws", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).update(id, await body(c))));
  });

  app.delete("/v1/chat/:ws", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    const r = unwrap(await ws(c).destroy(id));
    await audit(c.env, id, actorOf(p), "chat.workspace.delete", { workspace: wsParam(c), topics: r.topics });
    return c.json(r);
  });

  // ---------- invites and members ----------
  app.post("/v1/chat/:ws/invites", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).createInvite(id, await body(c))), 201);
  });

  app.get("/v1/chat/:ws/invites", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ invites: unwrap(await ws(c).listInvites(id)) });
  });

  app.delete("/v1/chat/:ws/invites/:invite", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).revokeInvite(id, c.req.param("invite"))));
  });

  app.post("/v1/chat/:ws/join", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    if (typeof b.code !== "string") throw new ApiError("bad_request", "code is required");
    await meter(c, id, p);
    const acct = await getAccount(c.env, id);
    const handle = typeof b.handle === "string" ? b.handle : acct?.handle ?? null;
    const m = unwrap(await ws(c).join(id, { code: b.code, handle, name: b.name, agent: b.agent }));
    await audit(c.env, id, actorOf(p), "chat.workspace.join", { workspace: wsParam(c), handle: m.handle });
    return c.json(m, 201);
  });

  app.get("/v1/chat/:ws/members", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ members: unwrap(await ws(c).members(id)) });
  });

  app.patch("/v1/chat/:ws/members/:handle", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).updateMember(id, c.req.param("handle"), await body(c))));
  });

  app.delete("/v1/chat/:ws/members/:handle", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).removeMember(id, c.req.param("handle"))));
  });

  // ---------- channels ----------
  app.get("/v1/chat/:ws/channels", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ channels: unwrap(await ws(c).listChannels(id)) });
  });

  app.post("/v1/chat/:ws/channels", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).createChannel(id, await body(c))), 201);
  });

  app.get("/v1/chat/:ws/channels/:c", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).getChannel(id, c.req.param("c"))));
  });

  app.patch("/v1/chat/:ws/channels/:c", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).updateChannel(id, c.req.param("c"), await body(c))));
  });

  app.delete("/v1/chat/:ws/channels/:c", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).deleteChannel(id, c.req.param("c"))));
  });

  app.get("/v1/chat/:ws/channels/:c/members", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ members: unwrap(await ws(c).channelMembers(id, c.req.param("c"))) });
  });

  app.post("/v1/chat/:ws/channels/:c/members", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).addChannelMember(id, c.req.param("c"), typeof b.handle === "string" ? b.handle : null)), 201);
  });

  app.delete("/v1/chat/:ws/channels/:c/members/:handle", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).removeChannelMember(id, c.req.param("c"), c.req.param("handle"))));
  });

  // ---------- direct messages ----------
  app.get("/v1/chat/:ws/dms", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ dms: unwrap(await ws(c).listDms(id)) });
  });

  app.post("/v1/chat/:ws/dms", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    const b = await body(c);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).openDm(id, b.members ?? [])), 201);
  });

  // ---------- messages (channels and DMs) ----------
  const history = async (c: C) => {
    const p = await principal(c);
    const topic = roomTopic(c, wsParam(c));
    if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
    requireDbaGrant(p, "subscribe", topic);
    const q = (k: string) => c.req.query(k) || undefined;
    for (const k of ["before", "after", "thread"]) if (q(k) && !ULID_RE.test(q(k)!)) throw new ApiError("bad_request", `${k} must be a message id`);
    if (q("before") && q("after")) throw new ApiError("bad_request", "pass before or after, not both");
    const limit = q("limit") === undefined ? undefined : Number(q("limit"));
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw new ApiError("bad_request", "limit must be 1–100");
    return c.json(unwrap(await topicStub(c.env, topic).chatHistory(callerOf(p), { before: q("before"), after: q("after"), thread: q("thread"), limit })));
  };
  const getMessage = async (c: C) => {
    const p = await principal(c);
    const topic = roomTopic(c, wsParam(c));
    if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
    requireDbaGrant(p, "subscribe", topic);
    return c.json(unwrap(await topicStub(c.env, topic).chatMessage(callerOf(p), messageId(c))));
  };
  const post = async (c: C) => {
    const topic = roomTopic(c, wsParam(c));
    const b = await body(c);
    const thread = b.thread === undefined || b.thread === null ? undefined : String(b.thread).toUpperCase();
    return publishEvent(c, {
      topic,
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(b.attachments !== undefined ? { attachments: b.attachments as Envelope["attachments"] } : {}),
      ...(b.attachment !== undefined ? { attachment: b.attachment as Envelope["attachment"] } : {}),
      ...(b.priority !== undefined ? { priority: b.priority as Envelope["priority"] } : {}),
      ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}),
      chat: thread ? { v: 1, kind: "reply", thread, ...(b.broadcast ? { broadcast: true } : {}) } : { v: 1, kind: "post" },
    });
  };
  const edit = async (c: C) => {
    const b = await body(c);
    return publishEvent(c, {
      topic: roomTopic(c, wsParam(c)),
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(b.attachments !== undefined ? { attachments: b.attachments as Envelope["attachments"] } : {}),
      chat: { v: 1, kind: "edit", target: messageId(c) },
    });
  };
  const target = (kind: "delete" | "pin" | "unpin") => async (c: C) =>
    publishEvent(c, { topic: roomTopic(c, wsParam(c)), chat: { v: 1, kind, target: messageId(c) } });
  const reaction = (kind: "react" | "unreact") => async (c: C) => {
    const emoji = c.req.param("emoji")!;
    if (!isReaction(emoji)) throw new ApiError("bad_request", "a reaction is one emoji: :shortcode: or a Unicode emoji");
    return publishEvent(c, { topic: roomTopic(c, wsParam(c)), message: emoji, chat: { v: 1, kind, target: messageId(c) } });
  };

  app.get("/v1/chat/:ws/channels/:c/messages", history);
  app.get("/v1/chat/:ws/dms/:dm/messages", history);
  app.post("/v1/chat/:ws/channels/:c/messages", post);
  app.post("/v1/chat/:ws/dms/:dm/messages", post);
  app.get("/v1/chat/:ws/channels/:c/messages/:id", getMessage);
  app.get("/v1/chat/:ws/dms/:dm/messages/:id", getMessage);
  app.patch("/v1/chat/:ws/channels/:c/messages/:id", edit);
  app.patch("/v1/chat/:ws/dms/:dm/messages/:id", edit);
  app.delete("/v1/chat/:ws/channels/:c/messages/:id", target("delete"));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id", target("delete"));
  app.put("/v1/chat/:ws/channels/:c/messages/:id/reactions/:emoji", reaction("react"));
  app.put("/v1/chat/:ws/dms/:dm/messages/:id/reactions/:emoji", reaction("react"));
  app.delete("/v1/chat/:ws/channels/:c/messages/:id/reactions/:emoji", reaction("unreact"));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id/reactions/:emoji", reaction("unreact"));
  app.put("/v1/chat/:ws/channels/:c/messages/:id/pin", target("pin"));
  app.put("/v1/chat/:ws/dms/:dm/messages/:id/pin", target("pin"));
  app.delete("/v1/chat/:ws/channels/:c/messages/:id/pin", target("unpin"));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id/pin", target("unpin"));
}
