// WorkspaceDO operations for registered slash commands (spec/chat.md §3.5, CHAT_PLAN.md §3.9).
import type { ChatCommand, ChatMember } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk/protocol";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { randomBase32 } from "../../crypto.ts";
import { roomStub } from "../topic-chat/stub.ts";
import { topicStub } from "../topic.ts";
import { accountOfKey } from "../../caller-key.ts";
import { NO_ROOM, type ChatAccess, type ChatMemberInfo } from "../../chat/types.ts";
import type { Caller } from "../../types.ts";
import type { CommandResponse } from "../../chat/types.ts";
import { HANDLER_MECHANISM, MAX_COMMANDS, checkCommandDef, checkCommandName, type CommandRow, type ResolvedCommand } from "../workspace-commands.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { ADMIN, type RoomRow, type MemberRow } from "./model.ts";
import * as attention from "./attention.ts";
import * as policy from "./policy.ts";
import * as profile from "./profile.ts";

function commandRow(wdo: WorkspaceDO, name: string): CommandRow | null {
  return wdo.sql.exec<CommandRow>("SELECT * FROM commands WHERE name = ?", name).toArray()[0] ?? null;
}

/** The command topic's snapshot: its handler and creator read it; the handler answers there. */
function commandAccess(wdo: WorkspaceDO, c: CommandRow): ChatAccess {
  const members: Record<string, ChatMemberInfo> = {};
  for (const a of new Set([c.bot, c.created_by])) {
    const m = wdo.member(a);
    if (m) members[m.account] = { handle: m.handle, ...(m.name ? { name: m.name } : {}), role: m.role, kind: m.kind, ...(m.agent ? { agent: m.agent } : {}) };
  }
  return { workspace: wdo.info().workspace, room: `k_${c.name}`, kind: "command", private: true, archived: false, members, policy: policy.policySnap(wdo, c.room) };
}

export async function syncCommand(wdo: WorkspaceDO, name: string) {
  const c = commandRow(wdo, name);
  if (c) await roomStub(wdo.env, wdo.topicOf(`k_${name}`)).setChatAccess(commandAccess(wdo, c));
}

function commandView(wdo: WorkspaceDO, c: CommandRow): ChatCommand {
  return {
    name: c.name, description: c.description, usage: c.usage, args: c.args ? JSON.parse(c.args) : null,
    handler: { type: c.handler, ...(c.url ? { url: c.url } : {}), ...(c.tool ? { tool: c.tool } : {}) },
    channel: c.room ? c.room.slice(2) : null, topic: wdo.topicOf(`k_${c.name}`),
    bot: wdo.member(c.bot)?.handle ?? null, created_by: wdo.member(c.created_by)?.handle ?? null, created_at: c.created_at, updated_at: c.updated_at,
  };
}

/** Who may change a command: admins, for a channel's command its creator, and the command's own creator. */
function canEditCommand(me: ChatMember, room: RoomRow | null, c: CommandRow | null): boolean {
  if (ADMIN.has(me.role)) return true;
  if (c && c.created_by === me.account) return true;
  return !!room && room.created_by === me.account;
}

/** Registers or changes a command. Returns its view, and the signing secret when new or rotated. */
export async function setCommand(wdo: WorkspaceDO, actor: string, name: string, o: Record<string, unknown>): Promise<RpcResult<ChatCommand & { secret?: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    checkCommandName(name);
    const prev = commandRow(wdo, name);
    const channel = o.channel === undefined ? (prev?.room ? prev.room.slice(2) : null) : o.channel;
    if (channel !== null && typeof channel !== "string") throw rpcError("bad_request", "channel must be a channel name or null");
    const r = channel ? wdo.visibleChannel(me, channel) : null;
    if (r?.encrypted) throw rpcError("encryption_required", `#${r.name} is end-to-end encrypted: commands would read its messages`);
    if (prev && (prev.room ?? null) !== (r?.room ?? null) && !canEditCommand(me, prev.room ? wdo.room(prev.room) : null, prev)) throw rpcError("forbidden", "only its creator or an admin can move a command");
    if (!canEditCommand(me, r, prev)) throw rpcError("forbidden", r ? "only the channel's creator or an admin adds commands to it" : "only admins add workspace commands");
    if (!prev && wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM commands").one().n >= MAX_COMMANDS) throw rpcError("conflict", `a workspace has at most ${MAX_COMMANDS} commands`);
    const def = checkCommandDef(o, prev);
    await policy.notLocked(wdo, HANDLER_MECHANISM[def.handler]);
    // Responses are posted as the bot: the one registering it, or a member with the bot role.
    let bot = prev?.bot ?? actor;
    if (o.bot !== undefined) {
      const b = wdo.memberByHandle(String(o.bot));
      if (b.account !== actor && b.role !== "bot") throw rpcError("forbidden", "a command answers as you or as a member with the bot role");
      bot = b.account;
    }
    const rotate = !prev || o.rotate_secret === true;
    const secret = rotate ? `whsec_${randomBase32(20)}` : prev!.secret;
    const now = Date.now();
    if (!prev) await wdo.createTopic(`k_${name}`, "command");
    wdo.sql.exec(
      `INSERT INTO commands (name, room, description, usage, args, handler, url, tool, token, secret, bot, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET room = excluded.room, description = excluded.description, usage = excluded.usage, args = excluded.args, handler = excluded.handler,
         url = excluded.url, tool = excluded.tool, token = excluded.token, secret = excluded.secret, bot = excluded.bot, updated_at = excluded.updated_at`,
      name, r?.room ?? null, def.description, def.usage, def.args ? JSON.stringify(def.args) : null, def.handler, def.url, def.tool, def.token, secret, bot, actor, now, now,
    );
    await syncCommand(wdo, name);
    return { ...commandView(wdo, commandRow(wdo, name)!), ...(rotate ? { secret } : {}) };
  });
}

export async function deleteCommand(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const c = commandRow(wdo, name);
    if (!c) throw rpcError("not_found", `no command /${name}`);
    if (!canEditCommand(me, c.room ? wdo.room(c.room) : null, c)) throw rpcError("forbidden", "only its creator, the channel's creator or an admin can remove a command");
    await profile.dropTopic(wdo, `k_${name}`);
    wdo.sql.exec("DELETE FROM commands WHERE name = ?", name);
    return { deleted: true as const };
  });
}

/** Commands the actor can see: the workspace's, and those of channels they can see (or just `channel`'s). */
export async function listCommands(wdo: WorkspaceDO, actor: string, channel?: string | null): Promise<RpcResult<ChatCommand[]>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const only = channel ? wdo.visibleChannel(me, channel).room : null;
    return wdo.sql.exec<CommandRow>("SELECT * FROM commands ORDER BY name").toArray()
      .filter((c) => (only ? c.room === null || c.room === only : c.room === null || (() => { const r = wdo.room(c.room!); return !!r && wdo.canSee(me, r); })()))
      .map((c) => commandView(wdo, c));
  });
}

/**
 * Running a registered command in a room: checks the actor may post there and the handler's
 * mechanism applies to them, and returns what the relay needs to publish and dispatch it.
 */
export async function resolveCommand(wdo: WorkspaceDO, actor: string, room: string, name: string): Promise<RpcResult<ResolvedCommand & { from: Record<string, unknown>; workspace: string }>> {
  return asResult(async () => {
    const me = wdo.requireMember(actor);
    const r = attention.readableRoom(wdo, me, room);
    if (r.archived) throw rpcError("topic_paused", "this channel is archived");
    if (r.encrypted) throw rpcError("encryption_required", "commands are off in end-to-end encrypted rooms: the relay can't read them");
    const c = commandRow(wdo, name);
    if (!c || (c.room !== null && c.room !== r.room)) throw rpcError("not_found", `no command /${name} here (/help lists them)`);
    await policy.need(wdo, HANDLER_MECHANISM[c.handler], actor, r.kind === "channel" ? r.room : null);
    const bot = wdo.member(c.bot);
    if (!bot) throw rpcError("conflict", `/${name}'s handler is no longer a member`);
    return {
      name: c.name, handler: c.handler, url: c.url, tool: c.tool, token: c.token, secret: c.secret, args: c.args ? JSON.parse(c.args) : null, usage: c.usage,
      topic: wdo.topicOf(`k_${c.name}`), bot: { account: bot.account, handle: bot.handle }, workspace: wdo.info().workspace,
      from: { account: me.account, handle: me.handle, ...(me.name ? { name: me.name } : {}), kind: me.kind, ...(me.agent ? { agent: me.agent } : {}) },
    };
  });
}

/** The secret a response URL is signed with, and who its responses come from (internal). */
export async function commandHandler(wdo: WorkspaceDO, name: string): Promise<RpcResult<{ secret: string; bot: string; topic: string }>> {
  return asResult(async () => {
    const c = commandRow(wdo, name);
    if (!c) throw rpcError("not_found", `no command /${name}`);
    return { secret: c.secret, bot: c.bot, topic: wdo.topicOf(`k_${c.name}`) };
  });
}

/**
 * Called by a command topic after it stores a response: in the room as its author (`in_channel`),
 * or to the person who ran the command, in their inbox (`ephemeral`). Never called by a client.
 */
export async function onCommandResponse(wdo: WorkspaceDO, r: CommandResponse): Promise<void> {
  if (!wdo.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) return;
  const inv = r.invocation;
  const invoker = wdo.sql.exec<MemberRow>("SELECT * FROM members WHERE handle = ?", inv.user).toArray()[0];
  const room = wdo.room(inv.room);
  if (!invoker || !room) return;
  const ws = wdo.info().workspace;
  const where = room.kind === "channel" ? `/chat/@${ws}/${room.name}` : `/chat/@${ws}/~${room.room.slice(2)}`;
  const ephemeral = (message: string, content_type: string, idem: string) => attention.publishToInbox(wdo, invoker, {
    title: `/${inv.command}${r.handle ? ` · @${r.handle}` : ""}`, message, content_type: content_type as Envelope["content_type"], priority: 2, tags: ["chat", "response"],
    click: `${wdo.env.BASE_URL}${where}`,
    chat: { v: 1, kind: "notify", reason: "response", room: inv.room, command: r.command, response: r.id, ...(r.handle ? { by: r.handle } : {}), ...(inv.thread ? { thread: inv.thread } : {}) },
  }, idem, false);
  if (r.visibility === "ephemeral") { await ephemeral(r.message, r.content_type, `resp:${r.id}`); return; }
  const topic = wdo.topicOf(room.room);
  const caller: Caller = { accountId: accountOfKey(r.by), member: r.by, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
  let error: string | null = null;
  try {
    const out = await topicStub(wdo.env, topic).publish({
      envelope: { topic, message: r.message, content_type: r.content_type, chat: inv.thread ? { v: 1, kind: "reply", thread: inv.thread } : { v: 1, kind: "post" } } as Envelope,
      caller, autoCreateOwner: null, mustExist: NO_ROOM, idempotencyKey: `resp:${r.id}`, bodyHash: r.id, dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
    });
    if (!out.ok) error = out.error.message ?? out.error.code;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  if (error !== null) await ephemeral(`@${r.handle ?? "the handler"}'s response couldn't be posted here: ${error}`, "text/plain", `resp-fail:${r.id}`);
}
