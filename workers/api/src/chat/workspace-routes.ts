// Chat REST routes for workspaces and the operator's policy layer (spec/chat.md §6).
import type { Hono } from "hono";
import { audit, getAccount, heldHandles } from "../accounts.ts";
import { refuseMoving } from "../account-move-queries.ts";
import { actorOf, isConnector, requireAccount, requireAdmin, requireTopics } from "../auth.ts";
import { chatMember } from "./identity.ts";
import { workspaceStub } from "./durable.ts";
import { agentVia } from "../agent-traffic.ts";
import { dbaDevicePrincipal } from "../notify.ts";
import { additionalHandle, claimHandle, quoteHandle } from "../handle-claims.ts";
import { approveWorkspaceChange, requireWorkspaceGrant, WORKSPACE_SETUP } from "./setup-authorization.ts";
import { ApiError, unwrap } from "../errors.ts";
import type { Env } from "../types.ts";
import { forgetOperatorPolicy, isState, mechanismDef, operatorPolicy, operatorPolicyQueries, REGISTRY } from "./policy.ts";
import { timingSafeEqual } from "../crypto.ts";
import { dropWorkspaceGrants } from "./command-grants.ts";
import { wsParam, body, requireReader, memberWorkspaces, workspacesOf, type ChatRouteKit } from "./route-helpers.ts";
import type { Vars } from "../http.ts";

export function registerWorkspaceRoutes(app: Hono<Vars>, kit: ChatRouteKit) {
  const { principal, meter, ws } = kit;
  // ---------- workspaces ----------
  app.get("/v1/chat/workspaces", async (c) => {
    const p = await principal(c);
    const id = requireAccount(p);
    const me = chatMember(p, id);
    await meter(c, id, p);
    const workspaces = await memberWorkspaces(c.env, p);
    if (me === id) return c.json({ workspaces });
    // An AI client (its own member): also the workspaces its person is in that it can join as itself.
    const links = isConnector(p) ? Object.keys(p.actsAs ?? {}) : [];
    const joined = new Set([...workspaces.map((w) => w.workspace), ...links]);
    const joinable = (await workspacesOf(c.env, id)).filter((r) => !joined.has(r.workspace) && r.role !== "guest" && r.role !== "bot").map((r) => ({ workspace: r.workspace, brought_by: r.handle }));
    return c.json({ workspaces, joinable, ...(joinable.length ? { note: "You post as yourself, an AI client, not as the person who connected you. Join a workspace in `joinable` with chat_join (POST /v1/chat/{workspace}/join with a handle of your own). If you already are a member there (say, one that joined in a browser), link to that member with chat_link instead of joining twice." } : {}) });
  });

  app.post("/v1/chat/workspaces", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    const id = device ? requireAccount(p) : requireTopics(p);
    const b = await body(c);
    const acct = await getAccount(c.env, id);
    const workspace = b.workspace === undefined ? acct?.handle : String(b.workspace).replace(/^@/, "");
    if (!workspace) throw new ApiError("conflict", "choose a handle your account holds, or set a primary handle (PATCH /v1/account)");
    if (b.claim_handle !== undefined && typeof b.claim_handle !== "boolean") throw new ApiError("bad_request", "claim_handle must be a boolean");
    if (b.claim_handle && !device) {
      requireAdmin(p);
      if (agentVia()) throw new ApiError("forbidden", "use an approved device or connected client to claim a workspace handle");
    }
    await refuseMoving(c.env, `@${workspace}`);
    const workspaceDo = workspaceStub(c.env, workspace);
    const ownsHandle = heldHandles(acct).includes(workspace);
    if (!ownsHandle) {
      if (!b.claim_handle) throw new ApiError("forbidden", "you can only make a workspace on a handle your account holds");
      additionalHandle(workspace);
    }
    if (device) requireWorkspaceGrant(device, WORKSPACE_SETUP, workspace, true);

    if (ownsHandle && (device || b.claim_handle)) {
      const existing = await workspaceDo.get(id);
      if (existing.ok && existing.value.owner === id) {
        const { member_count: _count, you: _you, ...info } = existing.value;
        return c.json({ workspace: info, general: unwrap(await workspaceDo.getChannel(id, "general")) });
      }
    }
    if (!ownsHandle && !(await quoteHandle(c.env, id, workspace)).available) throw new ApiError("conflict", "handle is unavailable or the account's additional-handle limit is reached");
    if (device) await approveWorkspaceChange(c, device, workspace);
    if (!ownsHandle) await claimHandle(c.env, p, id, workspace);
    await meter(c, id, p, "chat_workspace");
    const r = unwrap(await workspaceDo.create({
      workspace, owner: id, handle: acct?.handle ?? workspace,
      displayName: typeof b.display_name === "string" ? b.display_name : null,
      ...(b.name !== undefined ? { name: b.name as string } : {}), ...(b.description !== undefined ? { description: b.description as string } : {}),
    }));
    await audit(c.env, id, actorOf(p), "chat.workspace.create", { workspace });
    return c.json(r, 201);
  });

  // ---------- the operator's policy layer (spec/chat.md §6) ----------
  const operatorView = async (env: Env) => {
    const { results } = await operatorPolicyQueries.listWithReasons(env.DB).all<{ mechanism: string; state: string; reason: string | null; set_at: number }>();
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
        ? operatorPolicyQueries.delete(c.env.DB).bind(id)
        : operatorPolicyQueries.upsert(c.env.DB).bind(id, st, reason, now));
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
    await dropWorkspaceGrants(c.env, wsParam(c));
    await audit(c.env, id, actorOf(p), "chat.workspace.delete", { workspace: wsParam(c), topics: r.topics });
    return c.json(r);
  });

}
