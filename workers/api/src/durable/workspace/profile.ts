// WorkspaceDO operations: the workspace record (create, read, update, destroy) and its custom emoji.
import { chatMemberQueries } from "../../chat-member-queries.ts";
import { semanticAvailable } from "../search-semantic.ts";
import { searchStub } from "../search.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { deleteTopicAttachments } from "../../attachments.ts";
import { endpointQueries } from "../../endpoint-queries.ts";
import { topicQueries } from "../../topic-queries.ts";
import { emojiTopic, uploadsTopic } from "../../chat/media.ts";
import { topicStub } from "../topic.ts";
import { ATTENTION_TABLES } from "../workspace-attention.ts";
import { POLICY_TABLES } from "../workspace-policy.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { ADMIN, type WorkspaceInfo, type MemberRecord, type ChannelView, type EmojiRecord, MAX_EMOJI, type InviteRow, text } from "./model.ts";
import * as members from "./members.ts";
import * as policy from "./policy.ts";

/** Creates the workspace (owner = the handle's account) with a public #general. */
export async function create(wdo: WorkspaceDO, init: { workspace: string; owner: string; handle: string; displayName?: string | null; name?: string; description?: string }): Promise<RpcResult<{ workspace: WorkspaceInfo; general: ChannelView }>> {
  return asResult(async () => {
    if (wdo.sql.exec("SELECT 1 FROM kv WHERE k = 'info'").toArray().length) throw rpcError("conflict", "workspace already exists");
    const info: WorkspaceInfo = { workspace: init.workspace, owner: init.owner, name: init.name === undefined ? init.workspace : text("name", init.name), description: init.description === undefined ? "" : text("description", init.description), created_at: Date.now() };
    const now = Date.now();
    wdo.storage.transactionSync(() => {
      wdo.putInfo(info);
      wdo.sql.exec("INSERT INTO members (account, handle, name, role, kind, joined_at) VALUES (?, ?, ?, 'owner', 'human', ?)", init.owner, init.handle, init.displayName ?? null, now);
      wdo.sql.exec("INSERT INTO rooms (room, kind, name, private, created_by, created_at, description) VALUES ('c_general', 'channel', 'general', 0, ?, ?, 'Everyone in the workspace')", init.owner, now);
      wdo.sql.exec("INSERT INTO room_members (room, account, added_by, joined_at) VALUES ('c_general', ?, ?, ?)", init.owner, init.owner, now);
    });
    await wdo.env.DB.prepare("INSERT INTO chat_workspaces (handle, owner_account_id, created_at) VALUES (?, ?, ?)").bind(info.workspace, info.owner, now).run();
    await wdo.d1Member(wdo.member(init.owner)!);
    await wdo.createTopic("c_general", "channel");
    await wdo.syncRoom("c_general");
    return { workspace: info, general: wdo.channelView(wdo.member(init.owner)!, wdo.room("c_general")!) };
  });
}

export async function get(wdo: WorkspaceDO, actor: string): Promise<RpcResult<WorkspaceInfo & { member_count: number; you: MemberRecord }>> {
  return asResult(async () => {
    const you = wdo.requireMember(actor);
    const n = wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM members").one().n;
    return { ...wdo.info(), member_count: n, you };
  });
}

export async function update(wdo: WorkspaceDO, actor: string, patch: { name?: unknown; description?: unknown; semantic_search?: unknown }): Promise<RpcResult<WorkspaceInfo>> {
  return asResult(async () => {
    wdo.requireAdmin(actor);
    const info = wdo.info();
    if (patch.name !== undefined) info.name = text("name", patch.name);
    if (patch.description !== undefined) info.description = text("description", patch.description);
    if (patch.semantic_search !== undefined) {
      const on = patch.semantic_search;
      if (typeof on !== "boolean") throw rpcError("bad_request", "semantic_search must be true or false");
      // It sends members' messages to a model and the owner pays for it: the owner's decision alone.
      if (wdo.requireMember(actor).role !== "owner") throw rpcError("forbidden", "only the workspace owner can turn searching by meaning on or off");
      if (on && !semanticAvailable(wdo.env)) throw rpcError("unsupported", "this relay doesn't offer searching by meaning");
      await searchStub(wdo.env, info.workspace).setSemantic(on, info.owner, info.workspace);
      const now = wdo.info();
      wdo.putInfo({ ...now, ...(patch.name !== undefined ? { name: info.name } : {}), ...(patch.description !== undefined ? { description: info.description } : {}), semantic_search: on });
      return wdo.info();
    }
    wdo.putInfo(info);
    return info;
  });
}

/** Deletes the workspace: every room's topic and its history, members and invites. Owner only. */
export async function destroy(wdo: WorkspaceDO, actor: string): Promise<RpcResult<{ deleted: true; topics: number }>> {
  return asResult(async () => {
    const m = wdo.requireMember(actor);
    if (m.role !== "owner") throw rpcError("forbidden", "only the workspace owner can delete it");
    const info = wdo.info();
    // Credit owed to members is paid, and what nobody claimed goes back to the inviters.
    await members.payGifts(wdo);
    for (const r of wdo.sql.exec<InviteRow>("SELECT * FROM invites WHERE fund_micros > 0 AND settled = 0").toArray()) {
      wdo.sql.exec("UPDATE invites SET revoked = 1 WHERE id = ?", r.id);
      await members.settleInvite(wdo, { ...r, revoked: 1 });
    }
    const rooms = wdo.sql.exec<{ room: string }>("SELECT room FROM rooms").toArray();
    for (const { room } of rooms) await dropTopic(wdo, room);
    for (const { topic } of wdo.sql.exec<{ topic: string }>("SELECT topic FROM inboxes").toArray()) await dropTopic(wdo, topic.slice(topic.indexOf("/") + 1));
    for (const { name } of wdo.sql.exec<{ name: string }>("SELECT name FROM commands").toArray()) await dropTopic(wdo, `k_${name}`);
    // Custom emoji and uploads not yet posted live outside the rooms' topics.
    await deleteTopicAttachments(wdo.env, emojiTopic(info.workspace));
    await deleteTopicAttachments(wdo.env, uploadsTopic(info.workspace));
    await wdo.env.DB.batch([
      chatMemberQueries.deleteForWorkspace(wdo.env.DB).bind(info.workspace),
      wdo.env.DB.prepare("DELETE FROM chat_workspaces WHERE handle = ?").bind(info.workspace),
    ]);
    wdo.storage.transactionSync(() => {
      for (const t of ["kv", "members", "rooms", "room_members", "invites", "invite_gifts", "emoji", "bookmarks", "commands", "chat_devices", "room_keys", "key_log", ...ATTENTION_TABLES, ...POLICY_TABLES]) wdo.sql.exec(`DELETE FROM ${t}`);
    });
    await wdo.storage.deleteAlarm();
    return { deleted: true as const, topics: rooms.length };
  });
}

export async function listEmoji(wdo: WorkspaceDO, actor: string): Promise<RpcResult<EmojiRecord[]>> {
  return asResult(async () => {
    wdo.requireMember(actor);
    return wdo.sql.exec<EmojiRecord & Record<string, SqlStorageValue>>("SELECT e.name, e.file_id, e.file_name, e.type, m.handle AS created_by, e.created_at FROM emoji e LEFT JOIN members m ON m.account = e.created_by ORDER BY e.name").toArray();
  });
}

/**
 * Who may add custom emoji, checked before the image is stored: members, admins and the owner
 * (not guests or bots; mechanism custom_emoji_upload). Returns the account that will own the
 * file (the workspace owner, who pays its downloads).
 */
export async function canAddEmoji(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<{ owner: string }>> {
  return asResult(async () => {
    const m = wdo.requireMember(actor);
    if (m.role === "guest" || m.role === "bot") throw rpcError("forbidden", "guests and bots can't add custom emoji");
    await policy.need(wdo, "custom_emoji_upload", actor, null);
    if (wdo.sql.exec("SELECT 1 FROM emoji WHERE name = ?", name).toArray().length) throw rpcError("conflict", `:${name}: already exists in this workspace`);
    if (wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM emoji").one().n >= MAX_EMOJI) throw rpcError("conflict", `a workspace has at most ${MAX_EMOJI} custom emoji`);
    return { owner: wdo.info().owner };
  });
}

export async function addEmoji(wdo: WorkspaceDO, actor: string, e: { name: string; file_id: string; file_name: string; type: string }): Promise<RpcResult<EmojiRecord>> {
  return asResult(async () => {
    const m = wdo.requireMember(actor);
    if (m.role === "guest" || m.role === "bot") throw rpcError("forbidden", "guests and bots can't add custom emoji");
    await policy.need(wdo, "custom_emoji_upload", actor, null);
    if (wdo.sql.exec("SELECT 1 FROM emoji WHERE name = ?", e.name).toArray().length) throw rpcError("conflict", `:${e.name}: already exists in this workspace`);
    const created_at = Math.floor(Date.now() / 1000);
    wdo.sql.exec("INSERT INTO emoji (name, file_id, file_name, type, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)", e.name, e.file_id, e.file_name, e.type, actor, created_at);
    return { ...e, created_by: m.handle, created_at };
  });
}

/** Removes a custom emoji: its creator or an admin. Returns the file to delete. */
export async function removeEmoji(wdo: WorkspaceDO, actor: string, name: string): Promise<RpcResult<{ file_id: string }>> {
  return asResult(async () => {
    const m = wdo.requireMember(actor);
    const e = wdo.sql.exec<{ file_id: string; created_by: string }>("SELECT file_id, created_by FROM emoji WHERE name = ?", name).toArray()[0];
    if (!e) throw rpcError("not_found", `no custom emoji :${name}:`);
    if (e.created_by !== actor && !ADMIN.has(m.role)) throw rpcError("forbidden", "only its creator or an admin can remove a custom emoji");
    wdo.sql.exec("DELETE FROM emoji WHERE name = ?", name);
    return { file_id: e.file_id };
  });
}

export async function dropTopic(wdo: WorkspaceDO, room: string) {
  const name = wdo.topicOf(room);
  await topicStub(wdo.env, name).destroy();
  await deleteTopicAttachments(wdo.env, name);
  await wdo.env.DB.batch([
    endpointQueries.deleteSubscriptionsByTopic(wdo.env.DB).bind(name),
    topicQueries.deleteByName(wdo.env.DB).bind(name),
  ]);
}
