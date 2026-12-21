// Slash commands over REST (spec/chat.md §3.5, CHAT_PLAN.md §3.9): registering commands, running
// them in a channel or DM, and answering them. Built-in commands run here, through the relay's own
// routes as the caller; registered ones are published to their command topic (`@ws/k_<name>`) for
// the handler there, or called over HTTP (webhook, MCP) with the answer becoming a response.
import type { Hono } from "hono";
import {
  CHANNEL_NAME_RE, CHAT_MARKDOWN, SYSTEM_COMMANDS, SYSTEM_COMMAND_NAMES, parseCommandArgs, parseCommandLine, parseNaturalTimePrefix,
  type CommandInvocation, type SystemCommand,
} from "@subetha/sdk/chat";
import { ULID_RE, ulid, type Envelope } from "@subetha/sdk/protocol";
import { audit } from "../accounts.ts";
import { actorOf, callerOf, requireTopics, scopeAllows } from "../auth.ts";
import { hmacSha256Hex, timingSafeEqual } from "../crypto.ts";
import { dbaLinkQueries } from "../dba-links.ts";
import { requireDbaGrant } from "../dba.ts";
import { topicStub, workspaceStub } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest, type MeterSku } from "../keys.ts";
import { inProcess } from "../mcp-inprocess.ts";
import type { Call } from "../mcp-tools.ts";
import {
  enrollmentRequest, newIdentity, pollEnrollment, requireTransformKeys, revokeCredential, seal, signedAudienceFetch, startEnrollment, unseal, verifyCredential,
  type Access,
} from "../transform-keys.ts";
import type { Caller, Env } from "../types.ts";
import { callMcp, callWebhook, type HandlerAnswer } from "./command-handlers.ts";
import { body, requireReader, roomTopic, ROUTE, wsParam } from "./route-helpers.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

/** What running a command returns: an id for registered ones, text only you see, what it posted. */
export interface CommandResult {
  command: string;
  /** The command event on its topic (registered commands). */
  id?: string;
  handler?: string;
  /** Shown only to the person who ran it (Markdown). */
  ephemeral?: string;
  /** A webhook or MCP handler's immediate answer (also delivered as a response). */
  response?: HandlerAnswer;
  /** The handler couldn't be reached or failed. */
  error?: string;
  /** What a built-in command posted or opened. */
  message?: unknown;
  dm?: unknown;
}

const responseSig = (secret: string, id: string) => hmacSha256Hex(secret, `subetha-response-v1\n${id}`);
const systemCaller = (account: string): Caller => ({ accountId: account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null });

/** Publishes a response on a command topic as `account` (its handler). */
async function publishResponse(env: Vars["Bindings"], topic: string, caller: Caller, target: string, a: HandlerAnswer, idem: string | null) {
  const envelope: Envelope = { topic, message: a.message, content_type: a.content_type, chat: { v: 1, kind: "response", target, ...(a.visibility === "in_channel" ? { visibility: "in_channel" } : {}) } };
  return unwrap(await topicStub(env, topic).publish({ envelope, caller, autoCreateOwner: null, chatWorkspace: true, idempotencyKey: idem, bodyHash: idem ?? "", dryRun: false, route: ROUTE }));
}

interface CommandCredRow {
  workspace: string; command: string; account_id: string; dba_account: string; state: string; access: string; jkt: string; sealed: string;
  enrollment_id: string | null; approval_url: string | null; enrollment_expires: number | null; cid: string | null; exp: number | null;
  last_error: string | null; created_at: number; updated_at: number;
}
const cmdSealedFor = (ws: string, name: string) => `command:${ws}:${name}`;
const getCmdCred = (env: Env, ws: string, name: string) =>
  env.DB.prepare("SELECT * FROM command_credentials WHERE workspace = ? AND command = ?").bind(ws, name).first<CommandCredRow>();
function cmdCredView(row: CommandCredRow) {
  const access = JSON.parse(row.access) as Access;
  return {
    workspace: row.workspace,
    command: row.command,
    state: row.state,
    audience: access.audience,
    action: access.action,
    resource: access.resource,
    ...(row.state === "pending" ? { approval_url: row.approval_url, approval_expires_at: row.enrollment_expires } : {}),
    ...(row.cid ? { credential: { id: row.cid, expires_at: row.exp ? row.exp * 1000 : null } } : {}),
    ...(row.last_error ? { last_error: row.last_error } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
async function dropCommandCred(env: Env, ws: string, name: string) {
  const row = await getCmdCred(env, ws, name);
  if (!row) return;
  await env.DB.prepare("DELETE FROM command_credentials WHERE workspace = ? AND command = ?").bind(ws, name).run();
  if (row.cid) await unseal(env, cmdSealedFor(ws, name), row.sealed).then((s) => revokeCredential(env, s)).catch(() => false);
}

export function registerCommandRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const meter = (c: C, id: string, p: Awaited<ReturnType<PrincipalFn>>, sku?: MeterSku) => meterApiRequest(c.env, id, p, "chat", sku);
  const ws = (c: C) => workspaceStub(c.env, wsParam(c));

  // ---------- the registry ----------
  app.get("/v1/chat/:ws/commands", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    const channel = c.req.query("channel")?.replace(/^#/, "") || null;
    return c.json({ commands: unwrap(await ws(c).listCommands(id, channel)), system: SYSTEM_COMMANDS });
  });

  app.put("/v1/chat/:ws/commands/:name", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p, "chat_setup");
    const name = c.req.param("name");
    const r = unwrap(await ws(c).setCommand(id, name, b));
    await audit(c.env, id, actorOf(p), "chat.command.set", { workspace: wsParam(c), command: name, handler: r.handler.type, channel: r.channel });
    return c.json(r);
  });

  app.delete("/v1/chat/:ws/commands/:name", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_setup");
    const workspace = wsParam(c);
    const name = c.req.param("name");
    const r = unwrap(await ws(c).deleteCommand(id, name));
    await dropCommandCred(c.env, workspace, name);
    await audit(c.env, id, actorOf(p), "chat.command.delete", { workspace, command: name });
    return c.json(r);
  });

  // ---------- DBA-brokered grants for MCP command handlers ----------
  app.post("/v1/chat/:ws/commands/:name/grant", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    requireTransformKeys(c.env);
    await meter(c, id, p, "chat_setup");
    const cmds = unwrap(await ws(c).listCommands(id, null));
    const cmd = cmds.find((x) => x.name === name);
    if (!cmd) throw new ApiError("not_found", `no command /${name}`);
    if (cmd.handler.type !== "mcp" || !cmd.handler.url || !cmd.handler.tool) {
      throw new ApiError("bad_request", "DBA grants apply only to mcp command handlers");
    }
    const members = unwrap(await ws(c).members(id));
    const self = members.find((m) => m.account === id);
    if (!self || (self.role !== "owner" && self.role !== "admin" && cmd.created_by !== self.handle)) {
      throw new ApiError("forbidden", "only workspace admins or the command creator can manage its DBA grant");
    }
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(id).first<{ dba_account: string }>();
    if (!link) throw new ApiError("conflict", "link your devicebasedauth.org account first");
    const b = await body(c).catch(() => ({} as Record<string, unknown>));
    const host = new URL(cmd.handler.url).host;
    const action = typeof b.action === "string" && b.action.trim() ? b.action.trim() : "mcp:tools:call";
    const resource = typeof b.resource === "string" && b.resource.trim() ? b.resource.trim() : `tool:${cmd.handler.tool}`;
    const budget = b.budget_usd_per_month === undefined ? 1 : Number(b.budget_usd_per_month);
    if (!Number.isFinite(budget) || !(budget > 0) || budget > 100) throw new ApiError("bad_request", "budget_usd_per_month must be in (0, 100]");
    const days = b.lifetime_days === undefined ? 30 : Number(b.lifetime_days);
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new ApiError("bad_request", "lifetime_days must be 1–30");
    const access: Access = { audience: host, action, resource, budget_usd_per_month: budget, lifetime_seconds: days * 86400 };

    await dropCommandCred(c.env, workspace, name);
    const { jkt, secret } = await newIdentity();
    const requestJwt = await enrollmentRequest(secret, access, link.dba_account, `/${name}`, `subetha.us chat @${workspace} /${name}`);
    const enrolled = await startEnrollment(c.env, requestJwt);
    const sealed = await seal(c.env, cmdSealedFor(workspace, name), { ...secret, poll_url: enrolled.poll_url });
    const now = Date.now();
    await c.env.DB.prepare(
      "INSERT INTO command_credentials (workspace, command, account_id, dba_account, state, access, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(workspace, name, id, link.dba_account, JSON.stringify(access), jkt, sealed, enrolled.id, enrolled.approval_url, enrolled.expires_at, now, now).run();
    const row = (await getCmdCred(c.env, workspace, name))!;
    await audit(c.env, id, actorOf(p), "chat.command.grant.start", { workspace, command: name, audience: host, action, resource });
    return c.json(cmdCredView(row), 201);
  });

  app.post("/v1/chat/:ws/commands/:name/grant/finish", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    await meter(c, id, p, "chat_change");
    const row = await getCmdCred(c.env, workspace, name);
    if (!row || row.account_id !== id) throw new ApiError("not_found", "no DBA grant for this command");
    if (row.state === "active") return c.json(cmdCredView(row));
    if (row.state !== "pending") throw new ApiError("conflict", `grant is ${row.state}; start a new one`);
    const secret = await unseal(c.env, cmdSealedFor(workspace, name), row.sealed);
    if (!secret.poll_url) throw new ApiError("conflict", "missing enrollment poll URL");
    const polled = await pollEnrollment(c.env, secret.poll_url);
    if (polled.status === "pending") return c.json(cmdCredView(row), 202);
    if (polled.status !== "approved" || !polled.credential) {
      const st = polled.status === "approved" ? "denied" : polled.status;
      await c.env.DB.prepare("UPDATE command_credentials SET state = ?, last_error = ?, updated_at = ? WHERE workspace = ? AND command = ?")
        .bind(st, `enrollment ${st}`, Date.now(), workspace, name).run();
      throw new ApiError("forbidden", `enrollment ${st}`);
    }
    const access = JSON.parse(row.access) as Access;
    const payload = await verifyCredential(c.env, polled.credential, { dbaAccount: row.dba_account, jkt: row.jkt, access });
    const sealed = await seal(c.env, cmdSealedFor(workspace, name), { private_jwk: secret.private_jwk, credential: polled.credential });
    await c.env.DB.prepare("UPDATE command_credentials SET state = 'active', sealed = ?, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL, cid = ?, exp = ?, last_error = NULL, updated_at = ? WHERE workspace = ? AND command = ?")
      .bind(sealed, payload.cid, payload.exp, Date.now(), workspace, name).run();
    const updated = (await getCmdCred(c.env, workspace, name))!;
    await audit(c.env, id, actorOf(p), "chat.command.grant.active", { workspace, command: name, cid: payload.cid });
    return c.json(cmdCredView(updated));
  });

  app.get("/v1/chat/:ws/commands/:name/grant", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    await meter(c, id, p);
    const row = await getCmdCred(c.env, workspace, name);
    if (!row) throw new ApiError("not_found", "no DBA grant for this command");
    return c.json(cmdCredView(row));
  });

  app.delete("/v1/chat/:ws/commands/:name/grant", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    await meter(c, id, p, "chat_change");
    const row = await getCmdCred(c.env, workspace, name);
    if (!row) throw new ApiError("not_found", "no DBA grant for this command");
    await dropCommandCred(c.env, workspace, name);
    await audit(c.env, id, actorOf(p), "chat.command.grant.delete", { workspace, command: name });
    return c.json({ deleted: true });
  });

  // ---------- running a command ----------
  const run = async (c: C) => {
    const p = await principal(c);
    const workspace = wsParam(c);
    const topic = roomTopic(c, workspace);
    const room = topic.slice(topic.indexOf("/") + 1);
    const id = requireReader(p, workspace);
    if (p.kind === "token" && !scopeAllows(p.scopes, "publish", topic)) throw new ApiError("forbidden", "token lacks publish scope for this topic");
    requireDbaGrant(p, "publish", topic);
    const b = await body(c);
    const line = typeof b.command === "string" ? `/${b.command.replace(/^\//, "")} ${typeof b.text === "string" ? b.text : ""}` : typeof b.text === "string" ? b.text : "";
    const cmd = parseCommandLine(line);
    if (!cmd) throw new ApiError("bad_request", "text must be a command: /name and its arguments");
    let thread: string | undefined;
    if (b.thread !== undefined && b.thread !== null) {
      if (typeof b.thread !== "string" || !ULID_RE.test(b.thread)) throw new ApiError("bad_request", "thread must be a message id");
      const root = unwrap(await topicStub(c.env, topic).chatMessage(callerOf(p), b.thread.toUpperCase()));
      thread = root.thread ?? root.id;
    }
    await meter(c, id, p);
    // The relay would read the command's text: encrypted rooms have no commands (spec/chat.md §5).
    if (await ws(c).isEncrypted(room)) throw new ApiError("encryption_required", "commands are off in end-to-end encrypted rooms: the relay would read them");
    const where = room.startsWith("c_") ? { channel: room.slice(2) } : { dm: room.slice(2) };
    if (SYSTEM_COMMAND_NAMES.has(cmd.name)) {
      const def = SYSTEM_COMMANDS.find((s) => s.name === cmd.name)!;
      return c.json(await runSystem(c, inProcess(app, c, p, c.req.header("authorization")), { workspace, room, ...where, thread, me: id }, def, cmd.text));
    }

    const rc = unwrap(await ws(c).resolveCommand(id, room, cmd.name));
    const parsed = parseCommandArgs(rc.args, cmd.text);
    if ("errors" in parsed) throw new ApiError("bad_request", `usage: /${cmd.name} ${rc.usage} (${parsed.errors.join("; ")})`);
    const commandId = ulid();
    const origin = new URL(c.req.url).origin;
    const inv: CommandInvocation = {
      command: cmd.name, text: cmd.text, args: parsed.args, workspace, room, ...where, ...(thread ? { thread } : {}), user: String(rc.from.handle),
      response_url: `${origin}/v1/chat/${workspace}/commands/${cmd.name}/responses/${commandId}?sig=${await responseSig(rc.secret, commandId)}`,
    };
    const title = `/${cmd.name}${cmd.text ? ` ${cmd.text}` : ""}`;
    const envelope: Envelope = {
      topic: rc.topic, id: commandId, title: [...title].length > 200 ? [...title].slice(0, 199).join("") + "…" : title,
      message: JSON.stringify(inv), content_type: "application/json", tags: ["chat", "command"], chat: { v: 1, kind: "command" },
    };
    // The person who runs it pays for its publish, like a post.
    unwrap(await topicStub(c.env, rc.topic).publish({ envelope, caller: callerOf(p), autoCreateOwner: null, chatWorkspace: true, chatCommand: { from: rc.from }, idempotencyKey: null, bodyHash: "", dryRun: false, route: ROUTE }));
    const result: CommandResult = { command: cmd.name, id: commandId, handler: rc.handler };
    if (rc.handler === "topic") return c.json(result);
    try {
      let answer: HandlerAnswer | null;
      if (rc.handler === "webhook") {
        answer = await callWebhook(rc.url!, rc.secret, inv, commandId, id);
      } else {
        const cred = await getCmdCred(c.env, workspace, cmd.name);
        let fetcher: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
        let token = rc.token;
        if (cred && cred.state === "active") {
          const access = JSON.parse(cred.access) as Access;
          if (cred.exp && cred.exp <= Math.floor(Date.now() / 1000)) {
            throw new ApiError("forbidden", "this command's DBA grant has expired");
          }
          const secret = await unseal(c.env, cmdSealedFor(workspace, cmd.name), cred.sealed);
          const audience = access.audience ?? new URL(rc.url!).host;
          fetcher = (url, init) => signedAudienceFetch(secret, audience, url, init);
          token = null;
        }
        answer = await callMcp(rc.url!, token, rc.tool!, rc.args ? parsed.args : { text: cmd.text }, fetcher);
      }
      if (answer) {
        await publishResponse(c.env, rc.topic, systemCaller(rc.bot.account), commandId, answer, `answer:${commandId}`);
        result.response = answer;
      }
    } catch (e) {
      result.error = `/${cmd.name}: ${e instanceof ApiError ? e.message : (e as Error).message}`;
    }
    return c.json(result);
  };
  app.post("/v1/chat/:ws/channels/:c/commands", run);
  app.post("/v1/chat/:ws/dms/:dm/commands", run);

  // ---------- answering one ----------
  app.post("/v1/chat/:ws/commands/:name/responses/:id", async (c) => {
    const workspace = wsParam(c);
    const name = c.req.param("name");
    const target = c.req.param("id").toUpperCase();
    if (!ULID_RE.test(target)) throw new ApiError("not_found", "no such command");
    const b = await body(c);
    const sig = c.req.query("sig");
    let caller: Caller;
    const h = await ws(c).commandHandler(name);
    if (!h.ok) throw new ApiError("not_found", `no command /${name}`);
    if (sig) {
      // A response URL: the signature is the credential, and the handler is who answers.
      if (!timingSafeEqual(sig, await responseSig(h.value.secret, target))) throw new ApiError("forbidden", "this response URL isn't valid");
      caller = systemCaller(h.value.bot);
    } else {
      const p = await principal(c);
      requireReader(p, workspace);
      if (p.kind === "token" && !scopeAllows(p.scopes, "publish", h.value.topic)) throw new ApiError("forbidden", "token lacks publish scope for this command's topic");
      requireDbaGrant(p, "publish", h.value.topic);
      caller = callerOf(p);
    }
    const message = typeof b.message === "string" ? b.message : typeof b.text === "string" ? b.text : "";
    if (!message) throw new ApiError("bad_request", "message (or Slack's text) is required");
    const visibility = b.visibility === "in_channel" || b.response_type === "in_channel" ? "in_channel" : "ephemeral";
    const content_type = b.content_type === "text/plain" ? "text/plain" : CHAT_MARKDOWN;
    const out = await publishResponse(c.env, h.value.topic, caller, target, { message, visibility, content_type }, c.req.header("idempotency-key") ?? null);
    return c.json({ id: out.message.id, command: target, visibility }, 201);
  });
}

// ---------- built-in commands ----------
interface Where { workspace: string; room: string; channel?: string; dm?: string; thread?: string; me: string }

const DURATION: Record<string, number> = { s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400, day: 86400, w: 604800, week: 604800 };

/**
 * `/remind` timing and optional target: `[#channel|here|me] <when> <text>`.
 * Supports durations (`in 20m`, `1h 30m`), natural times (`tomorrow at 9am`, `next monday`,
 * `at 5pm`, `tonight`), and ISO timestamps (`at 2026-12-05T09:00Z`).
 */
export function parseRemind(text: string, nowMs = Date.now()): { in_s?: number; at?: number | string; text: string; channel?: string; toChannel?: boolean } | null {
  let rest = text.trim();
  let channel: string | undefined;
  let toChannel = false;
  const chMatch = /^#([a-z0-9_-]+)\s+([\s\S]+)$/i.exec(rest);
  if (chMatch && CHANNEL_NAME_RE.test(chMatch[1]!.toLowerCase())) {
    channel = chMatch[1]!.toLowerCase();
    toChannel = true;
    rest = chMatch[2]!.trim();
  } else if (/^here\s+/i.test(rest)) {
    toChannel = true;
    rest = rest.replace(/^here\s+/i, "").trim();
  } else if (/^me\s+/i.test(rest)) {
    rest = rest.replace(/^me\s+/i, "").trim();
  }
  const m = /^(?:in\s+)?(\d+)\s*(s|sec|m|min|h|hr|d|day|w|week)s?\s+([\s\S]+)$/i.exec(rest);
  if (m) return { in_s: Number(m[1]) * DURATION[m[2]!.toLowerCase()]!, text: m[3]!.trim(), ...(channel ? { channel } : {}), ...(toChannel ? { toChannel } : {}) };
  const at = /^(?:at\s+)?(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\s+([\s\S]+)$/i.exec(rest);
  if (at && !Number.isNaN(Date.parse(at[1]!))) return { at: new Date(at[1]!).toISOString(), text: at[2]!.trim(), ...(channel ? { channel } : {}), ...(toChannel ? { toChannel } : {}) };
  const nat = parseNaturalTimePrefix(rest, nowMs);
  if (nat) return { at: nat.at, text: nat.text, ...(channel ? { channel } : {}), ...(toChannel ? { toChannel } : {}) };
  return null;
}

/** Calls one of the relay's routes in-process; refusals come back as the route's own error. */
async function json(call: Call, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const r = await call(path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  const text = await r.text();
  const j = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  if (!r.ok) throw new ApiError((j.error as ConstructorParameters<typeof ApiError>[0]) ?? "bad_request", String(j.message ?? j.error ?? `HTTP ${r.status}`), Object.fromEntries(Object.entries(j).filter(([k]) => k !== "error" && k !== "message")));
  return j;
}

const handleOf = (s: string) => s.trim().replace(/^@/, "");
const channelOf = (s: string) => s.trim().replace(/^#/, "");

async function runSystem(c: C, call: Call, w: Where, def: SystemCommand, text: string): Promise<CommandResult> {
  const out: CommandResult = { command: def.name };
  const base = `/v1/chat/${w.workspace}`;
  const roomPath = w.channel ? `${base}/channels/${w.channel}` : `${base}/dms/${w.dm}`;
  if (def.where === "channel" && !w.channel) throw new ApiError("bad_request", `/${def.name} works in channels`);
  const need = (v: string, usage = def.usage) => { if (!v.trim()) throw new ApiError("bad_request", `usage: /${def.name} ${usage}`); return v.trim(); };
  const post = (message: string, content_type = CHAT_MARKDOWN) => json(call, "POST", `${roomPath}/messages`, { message, content_type, ...(w.thread ? { thread: w.thread } : {}) });
  switch (def.name) {
    case "help": {
      const list = await json(call, "GET", `${base}/commands${w.channel ? `?channel=${w.channel}` : ""}`);
      const mine = (list.commands as { name: string; usage: string; description: string }[]).map((x) => `- \`/${x.name}${x.usage ? ` ${x.usage}` : ""}\` ${x.description}`);
      const built = SYSTEM_COMMANDS.filter((s) => s.where === "any" || w.channel).map((s) => `- \`/${s.name}${s.usage ? ` ${s.usage}` : ""}\` ${s.description}`);
      out.ephemeral = [`**Built in**`, ...built, ...(mine.length ? ["", "**This workspace**", ...mine] : [])].join("\n");
      return out;
    }
    case "me":
      out.message = await post(`_${need(text).replace(/([_*`~\\[\]])/g, "\\$1")}_`);
      return out;
    case "shrug":
      out.message = await post(`${text ? `${text} ` : ""}¯\\_(ツ)_/¯`, "text/plain");
      return out;
    case "join": {
      const ch = channelOf(need(text));
      await json(call, "POST", `${base}/channels/${ch}/members`, {});
      out.ephemeral = `You joined #${ch}.`;
      return out;
    }
    case "leave": {
      const ch = text.trim() ? channelOf(text) : w.channel!;
      const you = (await json(call, "GET", base)).you as { handle: string };
      await json(call, "DELETE", `${base}/channels/${ch}/members/${you.handle}`);
      out.ephemeral = `You left #${ch}.`;
      return out;
    }
    case "mute":
      await json(call, "PUT", `${roomPath}/level`, { level: "mute" });
      out.ephemeral = "Muted: you're notified here only when someone mentions you.";
      return out;
    case "follow":
      if (w.thread) {
        await json(call, "PUT", `${roomPath}/messages/${w.thread}/follow`);
        out.ephemeral = "You're following this thread.";
      } else {
        await json(call, "PUT", `${roomPath}/level`, { level: "follow" });
        out.ephemeral = "You're following this room again.";
      }
      return out;
    case "topic":
    case "describe": {
      const field = def.name === "topic" ? "topic_line" : "description";
      await json(call, "PATCH", roomPath, { [field]: text.trim() });
      out.ephemeral = text.trim() ? `${def.name === "topic" ? "Topic" : "Description"} set.` : `${def.name === "topic" ? "Topic" : "Description"} cleared.`;
      return out;
    }
    case "invite": {
      const h = handleOf(need(text));
      await json(call, "POST", `${roomPath}/members`, { handle: h });
      out.ephemeral = `Added @${h} to #${w.channel}.`;
      return out;
    }
    case "kick": {
      const h = handleOf(need(text));
      await json(call, "DELETE", `${roomPath}/members/${h}`);
      out.ephemeral = `Removed @${h} from #${w.channel}.`;
      return out;
    }
    case "remind": {
      const r = parseRemind(text.trim());
      if (!r) throw new ApiError("bad_request", `usage: /remind ${def.usage}`);
      const targetChannel = r.channel ?? w.channel;
      if (r.toChannel && !targetChannel) throw new ApiError("bad_request", "channel reminders must target a channel");
      const v = await json(call, "POST", `${base}/me/reminders`, {
        text: r.text,
        ...(r.in_s !== undefined ? { in_s: r.in_s } : { at: r.at }),
        ...(targetChannel ? { channel: targetChannel } : { dm: w.dm }),
        ...(r.toChannel ? { target: "channel" } : {}),
      });
      const where = r.toChannel && targetChannel ? ` in #${targetChannel}` : "";
      out.ephemeral = `Reminder set${where} for ${new Date(Number(v.at) * 1000).toISOString().replace(".000Z", "Z")}: ${r.text}`;
      return out;
    }
    case "pin": {
      const id = text.trim() ? text.trim().toUpperCase() : w.thread;
      if (!id || !ULID_RE.test(id)) throw new ApiError("bad_request", "usage: /pin <message id> (or run it in a thread to pin its first message)");
      await json(call, "PUT", `${roomPath}/messages/${id}/pin`);
      out.ephemeral = "Pinned.";
      return out;
    }
    case "dm": {
      const m = /^(@?[a-z0-9-]+)(?:\s+([\s\S]+))?$/.exec(need(text));
      if (!m) throw new ApiError("bad_request", `usage: /dm ${def.usage}`);
      const dm = await json(call, "POST", `${base}/dms`, { members: [handleOf(m[1]!)] });
      out.dm = dm;
      if (m[2]) out.message = await json(call, "POST", `${base}/dms/${dm.id as string}/messages`, { message: m[2], content_type: CHAT_MARKDOWN });
      return out;
    }
    case "policy": {
      const pol = await json(call, "GET", `${base}${w.channel ? `/channels/${w.channel}` : ""}/policy`);
      const ms = pol.mechanisms as { id: string; title: string; applies: boolean; reason?: string; accepted?: boolean; effective: { consent_scope: string | null; enabled: boolean } }[];
      const optIn = ms.filter((m) => m.effective.consent_scope);
      const off = ms.filter((m) => !m.applies && !m.effective.consent_scope);
      out.ephemeral = [
        `**What applies to you ${w.channel ? `in #${w.channel}` : "here"}**`,
        ...(optIn.length ? ["", "Opt-ins:", ...optIn.map((m) => `- ${m.title} (\`${m.id}\`): ${m.applies ? "on for you" : m.accepted ? "accepted, waiting for everyone" : "you haven't accepted"}`)] : []),
        "", "Off:", ...off.map((m) => `- ${m.title} (\`${m.id}\`)`),
      ].join("\n");
      return out;
    }
    case "emoji": {
      const e = await json(call, "GET", `${base}/emoji`);
      const names = (e.emoji as { name: string }[]).map((x) => `:${x.name}:`);
      out.ephemeral = names.length ? `Custom emoji: ${names.join(" ")}` : "This workspace has no custom emoji yet.";
      return out;
    }
    case "search": {
      const q = need(text);
      const r = await json(call, "GET", `${base}/search?q=${encodeURIComponent(q)}&limit=10`);
      const results = r.results as { channel?: string; dm?: string; from: { handle?: string }; snippet: string; permalink: string; time: number }[];
      const line = (x: (typeof results)[number]) => {
        const where = x.channel ? `#${x.channel}` : "a DM";
        const snip = x.snippet.replace(/\s+/g, " ").replace(/[\\`*_~[\]<>|]/g, (ch) => `\\${ch}`);
        return `- [${where}](${x.permalink}) ${x.from.handle ? `@${x.from.handle}` : "someone"}: ${snip}`;
      };
      out.ephemeral = results.length
        ? [`**Search: ${q.replace(/[\\`*_~[\]<>|]/g, (ch) => `\\${ch}`)}**`, ...results.map(line), ...(r.has_more ? ["", "More in the search panel."] : [])].join("\n")
        : `Nothing found for ${q}.`;
      return out;
    }
    case "ask": {
      const q = need(text);
      const m = unwrap(await workspaceStub(c.env, w.workspace).mechanisms(w.me, ["ai_transforms"], w.channel ?? null)).ai_transforms;
      if (!m?.applies) throw new ApiError("mechanism_off", `${m?.reason ?? "AI transforms (ai_transforms) are off here"}`, { mechanism: "ai_transforms" });
      const a = await json(call, "POST", `/v1/ask?topic=${encodeURIComponent(`@${w.workspace}/${w.room}`)}`, { question: q });
      out.ephemeral = String(a.answer ?? "");
      return out;
    }
  }
  throw new ApiError("not_found", `no command /${def.name}`);
}
