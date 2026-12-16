// SubEtha Chat REST API: /v1/chat/… (CHAT_PLAN.md §5, spec/openapi.yaml). Directory operations
// go to the workspace's WorkspaceDO; messages are ordinary publishes of chat events to the room's
// topic (so tokens, DBA grants, idempotency and pricing work as for any publish), and history is
// read from the topic's chat projection.
import type { Context, Hono } from "hono";
import { CHAT_MARKDOWN, CUSTOM_EMOJI_RE, WORKSPACE_RE, isReaction, isSystemShortcode, parse, toPlainText } from "@subetha/sdk/chat";
import { ULID_RE, ulid, validateEnvelope, type Envelope } from "@subetha/sdk/protocol";
import { audit, getAccount } from "../accounts.ts";
import { actorOf, callerOf, chatMember, isConnector, linkedMember, requireAccount, requireTopics, scopeAllows } from "../auth.ts";
import { requireDbaGrant } from "../dba.ts";
import { topicStub } from "../durable/topic.ts";
import { workspaceStub } from "../durable/workspace.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { ParsedPublish } from "../ntfy.ts";
import type { Env, Principal } from "../types.ts";
import { sha256Hex } from "../crypto.ts";
import { completePresignedUpload, deleteR2Files, EMOJI_EXPIRES, emojiTopic, fileUrl, imageSize, initPresignedUpload, MAX_EMOJI_BYTES, MAX_EMOJI_SIDE, MAX_LARGE_UPLOAD_BYTES, MAX_UPLOAD_BYTES, resolveUploads, sniffType, storeUpload, verifyDirectUpload } from "./media.ts";
import { fetchPreview, unfurlRefusal, type Preview } from "./unfurl.ts";
import { forgetOperatorPolicy, isState, mechanismDef, mediaMechanisms, operatorPolicy, REGISTRY } from "./policy.ts";
import { timingSafeEqual } from "../crypto.ts";
import { invitePayer, joinAsAccount } from "./join.ts";

export type Vars = { Bindings: Env; Variables: { principal: Principal } };
export type C = Context<Vars>;
export type PrincipalFn = (c: C) => Promise<Principal>;
type PublishFn = (c: C, parsed: ParsedPublish) => Promise<Response>;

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
function roomName(c: C, ws: string): string {
  const t = roomTopic(c, ws);
  return t.slice(t.indexOf("/") + 1);
}

function messageId(c: C): string {
  const id = c.req.param("id")!;
  if (!ULID_RE.test(id)) throw new ApiError("not_found", "no such message");
  return id.toUpperCase();
}

export interface MemberWorkspace { workspace: string; handle: string; role: string; joined_at: number; linked?: true }

/** The workspaces a member account is in (D1 index), by name. */
async function workspacesOf(env: Env, member: string): Promise<MemberWorkspace[]> {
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

export function registerChatRoutes(app: Hono<Vars>, principal: PrincipalFn, publish: PublishFn) {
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

  // ---------- workspaces ----------
  app.get("/v1/chat/workspaces", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    const me = chatMember(p, id);
    await meter(c, id, p);
    const workspaces = await memberWorkspaces(c.env, p);
    if (me === id) return c.json({ workspaces });
    // An AI client (its own member): also the workspaces its person is in that it can join as itself.
    const links = isConnector(p) ? Object.keys(p.dba.chatLinks ?? {}) : [];
    const joined = new Set([...workspaces.map((w) => w.workspace), ...links]);
    const joinable = (await workspacesOf(c.env, id)).filter((r) => !joined.has(r.workspace) && r.role !== "guest" && r.role !== "bot").map((r) => ({ workspace: r.workspace, brought_by: r.handle }));
    return c.json({ workspaces, joinable, ...(joinable.length ? { note: "You post as yourself, an AI client, not as the person who connected you. Join a workspace in `joinable` with chat_join (POST /v1/chat/{workspace}/join with a handle of your own). If you already are a member there (say, one that joined in a browser), link to that member with chat_link instead of joining twice." } : {}) });
  });

  app.post("/v1/chat/workspaces", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    const acct = await getAccount(c.env, id);
    if (!acct?.handle) throw new ApiError("conflict", "a workspace is a handle: set your account's handle first (PATCH /v1/account)");
    const workspace = b.workspace === undefined ? acct.handle : String(b.workspace).replace(/^@/, "");
    if (workspace !== acct.handle) throw new ApiError("forbidden", `you can only make a workspace of your own handle (@${acct.handle})`);
    await meter(c, id, p, "chat_workspace");
    const r = unwrap(await workspaceStub(c.env, workspace).create({
      workspace, owner: id, handle: acct.handle,
      displayName: typeof b.display_name === "string" ? b.display_name : null,
      ...(b.name !== undefined ? { name: b.name as string } : {}), ...(b.description !== undefined ? { description: b.description as string } : {}),
    }));
    await audit(c.env, id, actorOf(p), "chat.workspace.create", { workspace });
    return c.json(r, 201);
  });

  // ---------- the operator's policy layer (spec/chat.md §6) ----------
  const operatorView = async (env: Env) => {
    const { results } = await env.DB.prepare("SELECT mechanism, state, reason, set_at FROM chat_operator_policy").all<{ mechanism: string; state: string; reason: string | null; set_at: number }>();
    const rows = new Map(results.map((r) => [r.mechanism, r]));
    const op = await operatorPolicy(env);
    return {
      version: REGISTRY.version,
      mechanisms: REGISTRY.mechanisms.map((m) => {
        const r = rows.get(m.id);
        return { ...m, operator: op[m.id] ?? m.default, ...(r ? { set_at: r.set_at, ...(r.reason ? { reason: r.reason } : {}) } : op[m.id] ? { reason: "not set up on this relay" } : {}) };
      }),
    };
  };

  /** The mechanism registry with the operator's states (public: anyone may read the rules). */
  app.get("/v1/chat/mechanisms", async (c) => c.json(await operatorView(c.env)));

  /** The operator changes its layer (the kill switch), with `X-Operator-Token`: `{ mechanisms: { id: state | null }, reason? }`. */
  app.put("/v1/chat/operator/policy", async (c) => {
    const want = c.env.CHAT_OPERATOR_TOKEN;
    // Its own header: Authorization is an account credential everywhere else.
    const got = c.req.header("x-operator-token") ?? "";
    if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "the operator's chat policy needs the operator token");
    const b = await body(c);
    const m = b.mechanisms;
    if (typeof m !== "object" || m === null || Array.isArray(m) || !Object.keys(m).length) throw new ApiError("bad_request", "mechanisms must be a non-empty object of { mechanism: state | null }");
    const reason = b.reason === undefined || b.reason === null ? null : String(b.reason).slice(0, 500);
    const now = Date.now();
    const stmts: D1PreparedStatement[] = [];
    for (const [id, st] of Object.entries(m as Record<string, unknown>)) {
      if (!mechanismDef(id)) throw new ApiError("bad_request", `${id}: unknown mechanism`);
      if (st !== null && (!isState(st) || st === "inherit")) throw new ApiError("bad_request", `${id}: the operator sets forbid, deny or allow (null returns to the default)`);
      stmts.push(st === null
        ? c.env.DB.prepare("DELETE FROM chat_operator_policy WHERE mechanism = ?").bind(id)
        : c.env.DB.prepare("INSERT INTO chat_operator_policy (mechanism, state, reason, set_at) VALUES (?, ?, ?, ?) ON CONFLICT(mechanism) DO UPDATE SET state = excluded.state, reason = excluded.reason, set_at = excluded.set_at").bind(id, st, reason, now));
      stmts.push(c.env.DB.prepare("INSERT INTO chat_operator_audit (mechanism, state, reason, time) VALUES (?, ?, ?, ?)").bind(id, st as string | null, reason, now));
    }
    await c.env.DB.batch(stmts);
    forgetOperatorPolicy();
    return c.json(await operatorView(c.env));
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
    await meter(c, id, p, "chat_setup");
    const b = await body(c);
    const r = unwrap(await ws(c).update(id, b));
    if (b.semantic_search !== undefined) await audit(c.env, id, actorOf(p), "chat.workspace.semantic_search", { workspace: wsParam(c), on: r.semantic_search });
    return c.json(r);
  });

  app.delete("/v1/chat/:ws", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_workspace");
    const r = unwrap(await ws(c).destroy(id));
    await audit(c.env, id, actorOf(p), "chat.workspace.delete", { workspace: wsParam(c), topics: r.topics });
    return c.json(r);
  });

  // ---------- invites and members ----------
  app.post("/v1/chat/:ws/invites", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    // Credit on an invite moves money and is audited, so it writes more than the invite alone.
    await meter(c, id, p, b.credit_usd ? "chat_setup" : "chat_change");
    const inv = unwrap(await ws(c).createInvite(id, b, invitePayer(p, b)));
    if (inv.credit_usd_micros) await audit(c.env, id, actorOf(p), "chat.invite.fund", { workspace: wsParam(c), invite: inv.id, credit_usd_micros: inv.credit_usd_micros, max_uses: inv.max_uses });
    return c.json(inv, 201);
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
    await meter(c, id, p, "chat_change");
    const r = unwrap(await ws(c).revokeInvite(id, c.req.param("invite")));
    if (r.refunded_usd_micros) await audit(c.env, id, actorOf(p), "chat.invite.refund", { workspace: wsParam(c), invite: c.req.param("invite"), refunded_usd_micros: r.refunded_usd_micros });
    return c.json(r);
  });

  app.post("/v1/chat/:ws/join", async (c) => {
    const p = await principal(c);
    const b = await body(c);
    if (isConnector(p)) {
      // An AI client joins as a member of its own (auth.ts chatMember): with an invite code, or
      // with none where the person who connected it is a member.
      const workspace = wsParam(c);
      // Linked to an existing member here (chat/links.ts): it is already that member.
      if (linkedMember(p, workspace)) throw new ApiError("conflict", `this connection is linked to an existing member of @${workspace}: it already reads and posts as that member (unlink with chat_unlink first to join as yourself)`, { code: "already_linked" });
      const key = chatMember(p, p.accountId);
      const fields = { handle: b.handle, name: b.name, agent: b.agent ?? p.dba.clientName ?? null, accept: b.accept };
      let m;
      if (b.code !== undefined) {
        if (typeof b.code !== "string" || !b.code) throw new ApiError("bad_request", "code must be the invite's code (the last part of its link)");
        m = unwrap(await ws(c).join(key, { ...fields, code: b.code, handle: typeof b.handle === "string" ? b.handle : null, asAgent: true }));
        // Metered after joining, so credit the invite carries can pay for it; a join that went
        // through isn't refused for the request's price.
        await meter(c, p.accountId, p, "chat_setup").catch((e: unknown) => { if (!(e instanceof ApiError)) throw e; });
      } else {
        await meter(c, p.accountId, p, "chat_setup");
        m = unwrap(await ws(c).joinAsAgent(p.accountId, key, fields));
      }
      await audit(c.env, p.accountId, actorOf(p), "chat.workspace.join", { workspace, handle: m.handle, as: "agent", via: b.code !== undefined ? "invite" : "owner", ...("credit_usd_micros" in m && m.credit_usd_micros ? { credit_usd_micros: m.credit_usd_micros } : {}) });
      return c.json(m, 201);
    }
    return c.json(await joinAsAccount(c, p, wsParam(c), b), 201);
  });

  app.get("/v1/chat/:ws/members", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ members: unwrap(await ws(c).members(id)) });
  });

  app.patch("/v1/chat/:ws/members/:handle", async (c) => {
    const p = await principal(c);
    const b = await body(c);
    let id: string;
    if (isConnector(p)) {
      // An AI client connected with OAuth fixes its own label (chat_profile): name and agent only.
      // A linked one acts as someone else's member, whose profile is theirs to change.
      if (linkedMember(p, wsParam(c))) throw new ApiError("forbidden", "this connection acts as an existing member through a link: that member changes its profile from its own session", { code: "linked_profile" });
      id = requireReader(p, wsParam(c));
      if (b.role !== undefined || b.kind !== undefined || b.rate_per_min !== undefined || b.burst !== undefined) throw new ApiError("forbidden", "an AI client changes only its own name and agent label");
      const you = unwrap(await ws(c).get(id)).you;
      if (c.req.param("handle").replace(/^@/, "") !== you.handle) throw new ApiError("forbidden", "an AI client changes only its own profile");
    } else id = requireTopics(p);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).updateMember(id, c.req.param("handle"), { name: b.name, agent: b.agent, role: b.role, kind: b.kind, rate_per_min: b.rate_per_min, burst: b.burst })));
  });

  /** Registers a bot member backed by one of the admin's DBA or enrolled devices. */
  app.post("/v1/chat/:ws/bots", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    const rawId = typeof b.device_id === "string" ? b.device_id.trim() : typeof b.dba_device_id === "string" ? `dba:${b.dba_device_id.trim()}` : "";
    if (!rawId) throw new ApiError("bad_request", "device_id (or dba_device_id) is required");
    if (!rawId.startsWith("dba:")) {
      const dev = await c.env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ? AND revoked_at IS NULL").bind(rawId, id).first<{ id: string }>();
      if (!dev) throw new ApiError("not_found", "no such active enrolled device on your account (prefix DBA device ids with 'dba:' or pass dba_device_id)");
    }
    await meter(c, id, p, "chat_setup");
    return c.json(unwrap(await ws(c).addBotDevice(id, { handle: b.handle, device_id: rawId, name: b.name, rate_per_min: b.rate_per_min, burst: b.burst })), 201);
  });

  app.delete("/v1/chat/:ws/members/:handle", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_change");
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
    await meter(c, id, p, "chat_setup");
    return c.json(unwrap(await ws(c).createChannel(id, await body(c))), 201);
  });

  app.get("/v1/chat/:ws/channels/:c", async (c) => {
    const p = await principal(c);
    if (p.kind === "anonymous") {
      const pub = await ws(c).publicChannel(c.req.param("c"));
      if (pub.ok) return c.json(pub.value);
    }
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).getChannel(id, c.req.param("c"))));
  });

  app.patch("/v1/chat/:ws/channels/:c", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).updateChannel(id, c.req.param("c"), await body(c))));
  });

  app.delete("/v1/chat/:ws/channels/:c", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_change");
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
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).addChannelMember(id, c.req.param("c"), typeof b.handle === "string" ? b.handle : null, b.accept)), 201);
  });

  app.delete("/v1/chat/:ws/channels/:c/members/:handle", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).removeChannelMember(id, c.req.param("c"), c.req.param("handle"))));
  });

  // ---------- policies and consent (spec/chat.md §6) ----------
  const getPolicy = async (c: C) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).policy(id, c.req.param("c") ?? null)));
  };
  const putPolicy = async (c: C) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p, "chat_setup");
    const r = unwrap(await ws(c).setPolicy(id, c.req.param("c") ?? null, b.mechanisms));
    if (r.changes.length) await audit(c.env, id, actorOf(p), "chat.policy.set", { workspace: wsParam(c), ...(c.req.param("c") ? { channel: c.req.param("c") } : {}), changes: r.changes });
    return c.json(r);
  };
  const postConsent = async (c: C) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p, "chat_setup");
    const r = unwrap(await ws(c).consent(id, c.req.param("c") ?? null, b.mechanisms));
    await audit(c.env, id, actorOf(p), "chat.consent.accept", { workspace: wsParam(c), ...(c.req.param("c") ? { channel: c.req.param("c") } : {}), mechanisms: b.mechanisms });
    return c.json(r);
  };
  const deleteConsent = async (c: C) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_setup");
    const mech = c.req.param("mechanism")!;
    const r = unwrap(await ws(c).withdrawConsent(id, c.req.param("c") ?? null, mech));
    await audit(c.env, id, actorOf(p), "chat.consent.withdraw", { workspace: wsParam(c), ...(c.req.param("c") ? { channel: c.req.param("c") } : {}), mechanism: mech });
    return c.json(r);
  };
  app.get("/v1/chat/:ws/policy", getPolicy);
  app.put("/v1/chat/:ws/policy", putPolicy);
  app.get("/v1/chat/:ws/channels/:c/policy", getPolicy);
  app.put("/v1/chat/:ws/channels/:c/policy", putPolicy);
  app.post("/v1/chat/:ws/policy/consent", postConsent);
  app.post("/v1/chat/:ws/channels/:c/policy/consent", postConsent);
  app.delete("/v1/chat/:ws/policy/consent/:mechanism", deleteConsent);
  app.delete("/v1/chat/:ws/channels/:c/policy/consent/:mechanism", deleteConsent);
  app.get("/v1/chat/:ws/policy/audit", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    const limit = c.req.query("limit") === undefined ? 50 : Number(c.req.query("limit"));
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= 200)) throw new ApiError("bad_request", "limit must be 1–200");
    const before = c.req.query("before") === undefined ? null : Number(c.req.query("before"));
    if (before !== null && !(Number.isInteger(before) && before > 0)) throw new ApiError("bad_request", "before must be an entry id");
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).policyAudit(id, { limit, before, channel: c.req.query("channel") || null })));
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
    await meter(c, id, p, "chat_setup");
    return c.json(unwrap(await ws(c).openDm(id, b.members ?? [], b.encrypted ?? false)), 201);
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
  /**
   * An envelope the client built itself (spec/chat.md §5: encrypted, and so carrying its own id
   * and time; or signed), published as it is. `check` says what this route may carry.
   */
  const prebuilt = (c: C, topic: string, e: unknown, check: (chat: Record<string, unknown>) => string | null) => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new ApiError("bad_request", "envelope must be a JSON object");
    const env = e as Envelope;
    if (env.topic !== topic) throw new ApiError("bad_request", `envelope.topic must be ${topic}`);
    const chat = env.chat as Record<string, unknown> | undefined;
    const problem = chat ? check(chat) : "envelope needs a chat header";
    if (problem) throw new ApiError("bad_request", problem);
    return publishEvent(c, env);
  };
  const post = async (c: C) => {
    const p = await principal(c);
    const workspace = wsParam(c);
    const topic = roomTopic(c, workspace);
    const b = await body(c);
    if (b.envelope !== undefined) {
      return prebuilt(c, topic, b.envelope, (h) => (h.kind === "post" || h.kind === "reply" ? null : "envelope.chat.kind must be post or reply here (edits go to PATCH …/messages/{id})"));
    }
    if (b.send_at !== undefined || b.delay_s !== undefined) return await schedule(c, p, workspace, topic, b);
    const thread = b.thread === undefined || b.thread === null ? undefined : String(b.thread).toUpperCase();
    // Attachments naming the poster's uploads become the stored files (chat/media.ts).
    const up = p.kind === "anonymous" ? { attachments: b.attachments as Envelope["attachments"], ids: [], bytes: 0 } : await resolveUploads(c.env, workspace, requireAccount(p), b.attachments);
    const attachments = b.attachments !== undefined ? up.attachments : undefined;
    // ntfy clients read `attachment`: the first one (spec/schema message.schema.json).
    const first = b.attachment ?? (Array.isArray(attachments) && attachments.length ? attachments[0] : undefined);
    return publishEvent(c, {
      topic,
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
      ...(first !== undefined ? { attachment: first as Envelope["attachment"] } : {}),
      ...(b.priority !== undefined ? { priority: b.priority as Envelope["priority"] } : {}),
      ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}),
      chat: { ...(thread ? { v: 1, kind: "reply", thread, ...(b.broadcast ? { broadcast: true } : {}) } : { v: 1, kind: "post" }), ...(b.deny !== undefined ? { deny: b.deny as string[] } : {}) },
    }, { ids: up.ids, bytes: up.bytes });
  };
  /**
   * A post held for later (spec/chat.md §8.5): text only, checked now by a dry run, charged
   * scheduled_publish, then published as the caller by the workspace at `send_at`.
   */
  const schedule = async (c: C, p: Principal, workspace: string, topic: string, b: Record<string, unknown>) => {
    const id = requireReader(p, workspace);
    if (p.kind === "token" && !scopeAllows(p.scopes, "publish", topic)) throw new ApiError("forbidden", "token lacks publish scope for this topic");
    requireDbaGrant(p, "publish", topic);
    // A scheduled post fires later as the member and is charged to the member's account; through
    // a link that would move the bill from the connection's sponsor to the member.
    if (linkedMember(p, workspace)) throw new ApiError("forbidden", "scheduled posts aren't available through a linked AI client: post now, or schedule from the member's own session", { code: "linked_schedule" });
    if (b.attachments !== undefined || b.attachment !== undefined) throw new ApiError("bad_request", "scheduled messages are text only (no attachments)");
    if (b.send_at !== undefined && b.delay_s !== undefined) throw new ApiError("bad_request", "pass send_at or delay_s, not both");
    const thread = b.thread === undefined || b.thread === null ? undefined : String(b.thread).toUpperCase();
    const envelope: Envelope = {
      topic,
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(b.priority !== undefined ? { priority: b.priority as Envelope["priority"] } : {}),
      ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}),
      chat: { ...(thread ? { v: 1, kind: "reply", thread, ...(b.broadcast ? { broadcast: true } : {}) } : { v: 1, kind: "post" }), ...(b.deny !== undefined ? { deny: b.deny as string[] } : {}) },
    };
    const problems = validateEnvelope(envelope);
    if (problems.length) throw new ApiError("invalid_message", problems.join("; "));
    // The dry run checks membership, the room and the event as a real publish would.
    unwrap(await topicStub(c.env, topic).publish({ envelope, caller: callerOf(p), autoCreateOwner: null, chatWorkspace: true, scheduled: true, idempotencyKey: null, bodyHash: "", dryRun: true, route: ROUTE }));
    if (c.req.query("dry_run") === "1") return c.json({ dry_run: true, operation: "schedule" });
    await meter(c, id, p, "scheduled_publish");
    const view = unwrap(await workspaceStub(c.env, workspace).schedulePost(id, { room: topic.slice(topic.indexOf("/") + 1), ...(b.send_at !== undefined ? { at: b.send_at } : { in_s: b.delay_s }), envelope }));
    return c.json(view, 202);
  };
  const edit = async (c: C) => {
    const b = await body(c);
    if (b.envelope !== undefined) {
      const id = messageId(c);
      return prebuilt(c, roomTopic(c, wsParam(c)), b.envelope, (h) => (h.kind === "edit" && typeof h.target === "string" && h.target.toUpperCase() === id ? null : `envelope.chat must be an edit of ${id}`));
    }
    return publishEvent(c, {
      topic: roomTopic(c, wsParam(c)),
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(b.attachments !== undefined ? { attachments: b.attachments as Envelope["attachments"] } : {}),
      chat: { v: 1, kind: "edit", target: messageId(c), ...(b.deny !== undefined ? { deny: b.deny as string[] } : {}) },
    });
  };
  const target = (kind: "delete" | "pin" | "unpin") => async (c: C) =>
    publishEvent(c, { topic: roomTopic(c, wsParam(c)), chat: { v: 1, kind, target: messageId(c) } });
  const reaction = (kind: "react" | "unreact") => async (c: C) => {
    const emoji = c.req.param("emoji")!;
    if (!isReaction(emoji)) throw new ApiError("bad_request", "a reaction is one emoji: :shortcode: or a Unicode emoji");
    return publishEvent(c, { topic: roomTopic(c, wsParam(c)), message: emoji, chat: { v: 1, kind, target: messageId(c) } });
  };

  // ---------- uploads, custom emoji, link previews ----------
  /** The caller, as a member of the workspace (any credential that may touch it). */
  const member = async (c: C) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    const you = unwrap(await ws(c).get(id)).you;
    return { p, id, you };
  };

  app.post("/v1/chat/:ws/uploads", async (c) => {
    const { p, id } = await member(c);
    const bytes = await rawBody(c, MAX_UPLOAD_BYTES);
    await meter(c, id, p, "chat_change");
    const name = c.req.query("name") ?? c.req.header("x-filename") ?? "file";
    // Early check against the workspace (and, with ?channel=, that channel); posting checks again.
    const declared = c.req.header("content-type") ?? "";
    const needs = mediaMechanisms([{ type: declared.startsWith("video/") ? declared : sniffType(bytes), size: bytes.length }]);
    if (needs.length) {
      const v = unwrap(await ws(c).mechanisms(id, needs, c.req.query("channel") || null));
      const off = needs.find((m) => !v[m]?.applies);
      if (off) throw new ApiError("mechanism_off", v[off]?.reason, { mechanism: off });
    }
    return c.json(await storeUpload(c.env, wsParam(c), id, { name, declared, bytes }), 201);
  });

  /** Initiates a presigned direct upload (up to 100 MB, gated by `large_media` / `video_upload`). */
  app.post("/v1/chat/:ws/uploads/presign", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : "file";
    const contentType = typeof b.content_type === "string" && b.content_type.trim() ? b.content_type.trim() : "application/octet-stream";
    const size = Number(b.size);
    if (!Number.isInteger(size) || size < 1) throw new ApiError("bad_request", "size must be a positive integer");
    if (size > MAX_LARGE_UPLOAD_BYTES) throw new ApiError("message_too_large", `large uploads are limited to ${MAX_LARGE_UPLOAD_BYTES / 1024 / 1024} MB`);
    const channel = typeof b.channel === "string" && b.channel ? b.channel.replace(/^#/, "") : null;
    const needs = mediaMechanisms([{ type: contentType, size }]);
    if (needs.length) {
      const v = unwrap(await ws(c).mechanisms(id, needs, channel));
      const off = needs.find((m) => !v[m]?.applies);
      if (off) throw new ApiError("mechanism_off", v[off]?.reason, { mechanism: off });
    }
    await meter(c, id, p, "chat_change");
    return c.json(await initPresignedUpload(c.env, wsParam(c), id, { name, contentType, size }), 201);
  });

  /** Signed streaming PUT target when R2 S3 credentials aren't configured: streams straight to R2 without RAM buffering. */
  app.put("/v1/chat/:ws/uploads/direct/:uid", async (c) => {
    if (!c.env.FILES) throw new ApiError("unsupported", "uploads are not enabled");
    const wsName = wsParam(c);
    const uid = c.req.param("uid");
    const exp = Number(c.req.query("exp") ?? "0");
    const max = Number(c.req.query("max") ?? "0");
    const sig = c.req.query("sig") ?? "";
    if (!/^[0-9a-z]{26}$/.test(uid) || !(await verifyDirectUpload(c.env, wsName, uid, exp, max, sig))) {
      throw new ApiError("unauthorized", "invalid or expired upload signature");
    }
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > Math.min(max, MAX_LARGE_UPLOAD_BYTES)) throw new ApiError("message_too_large", "upload exceeds presigned size");
    const ct = (c.req.header("content-type") ?? "application/octet-stream").split(";")[0]!.trim() || "application/octet-stream";
    const bodyStream = c.req.raw.body;
    if (!bodyStream) throw new ApiError("bad_request", "empty upload");
    const put = await c.env.FILES.put(`att/${uid}`, bodyStream, { httpMetadata: { contentType: ct } });
    if (!put || put.size < 1) throw new ApiError("bad_request", "empty upload");
    if (put.size > Math.min(max, MAX_LARGE_UPLOAD_BYTES)) {
      await c.env.FILES.delete(`att/${uid}`);
      throw new ApiError("message_too_large", "upload exceeds presigned size");
    }
    return c.json({ uploaded: true, id: uid, size: put.size });
  });

  /** Finalizes a presigned upload after bytes are in R2, sniffing its real type and checking mechanisms. */
  app.post("/v1/chat/:ws/uploads/:uid/complete", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c).catch(() => ({} as Record<string, unknown>));
    const channel = typeof b.channel === "string" && b.channel ? b.channel.replace(/^#/, "") : (c.req.query("channel") || null);
    await meter(c, id, p, "chat_change");
    const view = await completePresignedUpload(c.env, wsParam(c), id, c.req.param("uid"), async (type, size) => {
      const needs = mediaMechanisms([{ type, size }]);
      if (needs.length) {
        const v = unwrap(await ws(c).mechanisms(id, needs, channel));
        const off = needs.find((m) => !v[m]?.applies);
        if (off) throw new ApiError("mechanism_off", v[off]?.reason, { mechanism: off });
      }
    });
    return c.json(view, 201);
  });

  app.get("/v1/chat/:ws/emoji", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    const list = unwrap(await ws(c).listEmoji(id));
    return c.json({ emoji: list.map((e) => ({ name: e.name, url: fileUrl(c.env, e.file_id, e.file_name), type: e.type, created_by: e.created_by, created_at: e.created_at })) });
  });

  app.put("/v1/chat/:ws/emoji/:name", async (c) => {
    const { p, id } = await member(c);
    const name = c.req.param("name")!;
    if (!CUSTOM_EMOJI_RE.test(name)) throw new ApiError("bad_request", "an emoji name is 1–64 of a-z 0-9 _ + - (not all digits)");
    if (isSystemShortcode(name)) throw new ApiError("conflict", `:${name}: is a standard emoji`);
    if (!c.env.FILES) throw new ApiError("unsupported", "uploads are not enabled");
    const { owner } = unwrap(await ws(c).canAddEmoji(id, name));
    const bytes = await rawBody(c, MAX_EMOJI_BYTES);
    const type = sniffType(bytes);
    if (!/^image\/(png|gif|webp)$/.test(type)) throw new ApiError("bad_request", "custom emoji are PNG, GIF or WebP images");
    const size = imageSize(bytes);
    if (!size || size.width > MAX_EMOJI_SIDE || size.height > MAX_EMOJI_SIDE) throw new ApiError("bad_request", `custom emoji are at most ${MAX_EMOJI_SIDE}×${MAX_EMOJI_SIDE} pixels`);
    await meter(c, id, p, "chat_setup");
    const fileId = ulid().toLowerCase();
    const fileName = `${name}.${type.slice(6)}`;
    await c.env.FILES.put(`att/${fileId}`, bytes, { httpMetadata: { contentType: type } });
    try {
      await c.env.DB.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)")
        .bind(fileId, emojiTopic(wsParam(c)), owner, fileName, type, bytes.length, EMOJI_EXPIRES, Date.now()).run();
      const e = unwrap(await ws(c).addEmoji(id, { name, file_id: fileId, file_name: fileName, type }));
      await audit(c.env, id, actorOf(p), "chat.emoji.add", { workspace: wsParam(c), name });
      return c.json({ name: e.name, url: fileUrl(c.env, fileId, fileName), type, created_by: e.created_by, created_at: e.created_at }, 201);
    } catch (err) {
      await deleteR2Files(c.env.FILES, [fileId]);
      await c.env.DB.prepare("DELETE FROM files WHERE id = ?").bind(fileId).run();
      throw err;
    }
  });

  app.delete("/v1/chat/:ws/emoji/:name", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    const name = c.req.param("name")!;
    const { file_id } = unwrap(await ws(c).removeEmoji(id, name));
    if (c.env.FILES) await deleteR2Files(c.env.FILES, [file_id]);
    await c.env.DB.prepare("DELETE FROM files WHERE id = ?").bind(file_id).run();
    await audit(c.env, id, actorOf(p), "chat.emoji.remove", { workspace: wsParam(c), name });
    return c.json({ removed: true });
  });

  app.get("/v1/chat/:ws/unfurl", async (c) => {
    const { p, id } = await member(c);
    // Mechanism link_unfurl, for this member (in the channel named by ?channel=, else workspace-wide).
    const v = unwrap(await ws(c).mechanisms(id, ["link_unfurl"], c.req.query("channel") || null)).link_unfurl!;
    if (!v.applies) throw new ApiError("mechanism_off", v.reason, { mechanism: "link_unfurl" });
    const url = c.req.query("url") ?? "";
    const refused = unfurlRefusal(url);
    if (refused) throw new ApiError("bad_request", refused);
    await meter(c, id, p);
    const key = `unfurl:v1:${await sha256Hex(new URL(url).toString())}`;
    const cached = await c.env.CACHE.get<Preview & { unavailable?: string }>(key, "json");
    if (cached) return c.json(cached);
    await meter(c, id, p, "chat_link_preview");
    let preview: Preview & { unavailable?: string };
    try {
      preview = await fetchPreview(url);
    } catch (e) {
      preview = { url, unavailable: e instanceof Error ? e.message : "unavailable" };
    }
    await c.env.CACHE.put(key, JSON.stringify(preview), { expirationTtl: preview.unavailable ? 3600 : 86400 });
    return c.json(preview);
  });

  // ---------- attention: unreads, levels, follows, reminders, scheduled (spec/chat.md §8) ----------
  app.get("/v1/chat/:ws/me/unreads", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json(unwrap(await ws(c).unreads(id)));
  });

  const markRead = async (c: C) => {
    const { p, id } = await member(c);
    const b = await body(c);
    if (typeof b.id !== "string" || !ULID_RE.test(b.id)) throw new ApiError("bad_request", "id (the last message read) is required");
    if (b.thread !== undefined && b.thread !== null && (typeof b.thread !== "string" || !ULID_RE.test(b.thread))) throw new ApiError("bad_request", "thread must be a message id");
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).markRead(id, roomName(c, wsParam(c)), b.id, (b.thread as string | undefined) ?? null)));
  };
  app.put("/v1/chat/:ws/channels/:c/read", markRead);
  app.put("/v1/chat/:ws/dms/:dm/read", markRead);

  const setLevel = async (c: C) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).setLevel(id, roomName(c, wsParam(c)), b.level)));
  };
  app.put("/v1/chat/:ws/channels/:c/level", setLevel);
  app.put("/v1/chat/:ws/dms/:dm/level", setLevel);

  /** Follow state of the thread a message starts or belongs to. */
  const follow = (on: boolean | undefined) => async (c: C) => {
    const { p, id } = await member(c);
    const topic = roomTopic(c, wsParam(c));
    await meter(c, id, p, on === undefined ? "api_request" : "chat_change");
    const m = unwrap(await topicStub(c.env, topic).chatMessage(callerOf(p), messageId(c)));
    const root = m.thread ?? m.id;
    return c.json({ thread: root, ...unwrap(await ws(c).followThread(id, roomName(c, wsParam(c)), root, on)) });
  };
  app.get("/v1/chat/:ws/channels/:c/messages/:id/follow", follow(undefined));
  app.get("/v1/chat/:ws/dms/:dm/messages/:id/follow", follow(undefined));
  app.put("/v1/chat/:ws/channels/:c/messages/:id/follow", follow(true));
  app.put("/v1/chat/:ws/dms/:dm/messages/:id/follow", follow(true));
  app.delete("/v1/chat/:ws/channels/:c/messages/:id/follow", follow(false));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id/follow", follow(false));

  app.get("/v1/chat/:ws/me/reminders", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ reminders: unwrap(await ws(c).listReminders(id, c.req.query("all") === "1")) });
  });

  app.post("/v1/chat/:ws/me/reminders", async (c) => {
    const { p, id } = await member(c);
    const workspace = wsParam(c);
    const b = await body(c);
    let room: string | null = null;
    if (typeof b.channel === "string") room = `c_${b.channel.replace(/^#/, "")}`;
    else if (typeof b.dm === "string") room = `d_${b.dm.replace(/^~/, "")}`;
    let text = b.text;
    let messageIdOf: string | null = null;
    if (b.message_id !== undefined) {
      if (!room || typeof b.message_id !== "string" || !ULID_RE.test(b.message_id)) throw new ApiError("bad_request", "message_id needs channel or dm");
      // The message must be one the member can read; its text is the default reminder.
      const m = unwrap(await topicStub(c.env, `@${workspace}/${room}`).chatMessage(callerOf(p), b.message_id.toUpperCase()));
      messageIdOf = m.id;
      if (text === undefined) {
        const plain = m.enc !== undefined ? "" : m.content_type === "text/plain" ? (m.message ?? "") : toPlainText(parse(m.message ?? ""));
        const where = room.startsWith("c_") ? `#${room.slice(2)}` : "a direct message";
        text = plain ? `${[...plain].length > 200 ? [...plain].slice(0, 199).join("") + "…" : plain}` : `A message in ${where}`;
      }
    }
    const target = b.to_channel === true ? "channel" : b.target;
    await meter(c, id, p, "scheduled_publish");
    return c.json(unwrap(await ws(c).addReminder(id, { at: b.at, in_s: b.in_s, text, room, message_id: messageIdOf, ...(target !== undefined ? { target } : {}) })), 201);
  });

  app.patch("/v1/chat/:ws/me/reminders/:rid", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).updateReminder(id, c.req.param("rid"), { at: b.at, in_s: b.in_s, text: b.text })));
  });

  app.delete("/v1/chat/:ws/me/reminders/:rid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).deleteReminder(id, c.req.param("rid"))));
  });

  /** Calendar apps fetch this with the credential in `?auth=` (spec §6.2). */
  app.get("/v1/chat/:ws/me/reminders.ics", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.body(unwrap(await ws(c).remindersCalendar(id)), 200, { "content-type": "text/calendar; charset=utf-8", "cache-control": "private, max-age=300" });
  });

  // Server-side "Later" list (saved messages, ^chat-app-compose).
  app.get("/v1/chat/:ws/me/later", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ items: unwrap(await ws(c).listLater(id, c.req.query("all") === "1")) });
  });

  app.post("/v1/chat/:ws/me/later", async (c) => {
    const { p, id } = await member(c);
    const workspace = wsParam(c);
    const b = await body(c);
    let room: string | null = null;
    if (typeof b.channel === "string") room = `c_${b.channel.replace(/^#/, "")}`;
    else if (typeof b.dm === "string") room = `d_${b.dm.replace(/^~/, "")}`;
    if (!room || typeof b.message_id !== "string" || !ULID_RE.test(b.message_id)) {
      throw new ApiError("bad_request", "channel or dm and a valid message_id are required");
    }
    const m = unwrap(await topicStub(c.env, `@${workspace}/${room}`).chatMessage(callerOf(p), b.message_id.toUpperCase()));
    let text: string | null | undefined = typeof b.text === "string" ? b.text : undefined;
    if (text === undefined) {
      const plain = m.enc !== undefined ? "" : m.content_type === "text/plain" ? (m.message ?? "") : toPlainText(parse(m.message ?? ""));
      const where = room.startsWith("c_") ? `#${room.slice(2)}` : "a direct message";
      text = plain ? ([...plain].length > 200 ? [...plain].slice(0, 199).join("") + "…" : plain) : `A message in ${where}`;
    }
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).saveLater(id, { room, message_id: m.id, text })), 201);
  });

  app.patch("/v1/chat/:ws/me/later/:lid", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).updateLater(id, c.req.param("lid"), { status: b.status, text: b.text })));
  });

  app.delete("/v1/chat/:ws/me/later/:lid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).deleteLater(id, c.req.param("lid"))));
  });

  // Channel bookmarks (^chat-app-bookmarks-files).
  app.get("/v1/chat/:ws/channels/:c/bookmarks", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ bookmarks: unwrap(await ws(c).listBookmarks(id, `c_${c.req.param("c")}`)) });
  });

  app.post("/v1/chat/:ws/channels/:c/bookmarks", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).addBookmark(id, `c_${c.req.param("c")}`, { title: b.title, url: b.url })), 201);
  });

  app.delete("/v1/chat/:ws/channels/:c/bookmarks/:bid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).deleteBookmark(id, `c_${c.req.param("c")}`, c.req.param("bid"))));
  });

  app.get("/v1/chat/:ws/me/scheduled", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    return c.json({ scheduled: unwrap(await ws(c).listScheduled(id, c.req.query("all") === "1")) });
  });

  app.delete("/v1/chat/:ws/me/scheduled/:sid", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    return c.json(unwrap(await ws(c).cancelScheduled(id, c.req.param("sid"))));
  });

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
