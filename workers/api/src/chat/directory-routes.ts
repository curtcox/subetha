// Chat REST routes for invites, members, channels, policies and consent, and direct messages.
import type { Hono } from "hono";
import { audit } from "../accounts.ts";
import { deviceQueries } from "../device-queries.ts";
import { actorOf, isConnector, requireAccount, requireTopics } from "../auth.ts";
import { chatMember, linkedMember } from "./identity.ts";
import { ApiError, unwrap } from "../errors.ts";
import { dbaDevicePrincipal } from "../notify.ts";
import { approveWorkspaceChange, requireWorkspaceGrant, WORKSPACE_CHANNELS_WRITE, WORKSPACE_SETUP } from "./setup-authorization.ts";
import { invitePayer, joinAsAccount } from "./join.ts";
import { wsParam, body, requireReader, type ChatRouteKit } from "./route-helpers.ts";
import type { C, Vars } from "../http.ts";

export function registerDirectoryRoutes(app: Hono<Vars>, kit: ChatRouteKit) {
  const { principal, meter, ws } = kit;
  // ---------- invites and members ----------
  app.post("/v1/chat/:ws/invites", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    const id = device ? requireAccount(p) : requireTopics(p);
    const b = await body(c);
    let setupRequest: string | undefined;
    if (device) {
      const workspace = wsParam(c);
      requireWorkspaceGrant(device, WORKSPACE_SETUP, workspace, true);
      if (unwrap(await ws(c).get(id)).owner !== id) throw new ApiError("forbidden", "the workspace owner must approve this invite");
      if (b.credit_usd !== undefined || (b.role !== undefined && b.role !== "member" && b.role !== "guest")) {
        throw new ApiError("forbidden", "this credential can only make unfunded invites for members or guests");
      }
      if (typeof b.request_id !== "string" || !/^[a-zA-Z0-9_-]{16,96}$/.test(b.request_id)) throw new ApiError("bad_request", "request_id must be a unique string of 16–96 letters, digits, underscores or hyphens");
      setupRequest = `${device.dba.credentialId}:${b.request_id}`;
      await approveWorkspaceChange(c, device, workspace);
    }
    // Credit on an invite moves money and is audited, so it writes more than the invite alone.
    await meter(c, id, p, b.credit_usd ? "chat_setup" : "chat_change");
    const inv = unwrap(await ws(c).createInvite(id, b, invitePayer(p, b), setupRequest));
    if (setupRequest) await audit(c.env, id, actorOf(p), "chat.invite.create", { workspace: wsParam(c), invite: inv.id });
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
      // An AI client joins as a member of its own (identity.ts chatMember): with an invite code, or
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
      const dev = await deviceQueries.activeOwnedId(c.env.DB).bind(rawId, id).first<{ id: string }>();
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
    const device = dbaDevicePrincipal(p), workspace = wsParam(c);
    if (device) requireWorkspaceGrant(device, WORKSPACE_CHANNELS_WRITE, workspace, false);
    const id = device ? chatMember(p, requireAccount(p), workspace) : requireTopics(p);
    await meter(c, id, p, "chat_setup");
    const channel = unwrap(await ws(c).createChannel(id, await body(c)));
    if (device) await audit(c.env, id, actorOf(p), "chat.channel.create", { workspace, channel: channel.name });
    return c.json(channel, 201);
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
}
