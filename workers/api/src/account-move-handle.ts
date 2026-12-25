// Moving a handle, and the chat workspace that is the handle, to another account
// (ACCOUNT_MOVE_PLAN.md §4). A step of a move (account-moves.ts): it can be repeated.
import { moveInbox } from "./account-join.ts";
import { moveQueries } from "./account-move-queries.ts";
import { getAccount, moveHandleRow } from "./accounts.ts";
import { emojiTopic, uploadsTopic } from "./chat/media.ts";
import { chatWorkspaceQueries } from "./chat-directory-queries.ts";
import { searchStub } from "./durable/search.ts";
import { workspaceStub } from "./durable/workspace.ts";
import { unwrap } from "./errors.ts";
import { fileQueries } from "./file-queries.ts";
import { topicQueries } from "./topic-queries.ts";
import type { Env } from "./types.ts";

/** The chat rooms, inboxes and commands of a workspace that an account still owns. */
export async function roomsOf(env: Env, account: string, handle: string): Promise<string[]> {
  return (await topicQueries.roomsOf(env.DB).bind(account, `@${handle}/`).all<{ name: string }>()).results.map((r) => r.name);
}

/** Queues a workspace's rooms as items of the move. */
async function queueRooms(env: Env, moveId: string, from: string, handle: string): Promise<number> {
  const rooms = await roomsOf(env, from, handle);
  if (rooms.length) await moveQueries.addItems(env.DB).bind(moveId, JSON.stringify(rooms)).run();
  return rooms.length;
}

/**
 * The prefix changes hands in one batch, so nobody else can take it in between. Then the workspace,
 * (with `join`, the old account's place in it first)
 * whose new rooms belong to the new account from there on, and last the rooms it already has.
 */
export async function moveHandle(env: Env, move: { id: string; from: string; to: string }, handle: string, join = false): Promise<void> {
  const { from, to } = move;
  await moveHandleRow(env, handle, from, to);
  if (!(await chatWorkspaceQueries.exists(env.DB).bind(handle).first())) return;
  if (join) {
    const { inbox } = unwrap(await workspaceStub(env, handle).joinMember(from, to));
    if (inbox) await moveInbox(env, inbox, from, to, new Set());
  }
  unwrap(await workspaceStub(env, handle).changeOwner(from, to, (await getAccount(env, to))?.handle ?? handle));
  for (const topic of [emojiTopic(handle), uploadsTopic(handle)]) await fileQueries.changeOwner(env.DB).bind(topic, from, to).run();
  await queueRooms(env, move.id, from, handle);
}

/** Before the move ends: a room that was being made while its workspace changed hands. Returns how many are left. */
export async function finishHandle(env: Env, move: { id: string; from: string; to: string }, handle: string): Promise<number> {
  const left = await queueRooms(env, move.id, move.from, handle);
  if (!left && (await chatWorkspaceQueries.exists(env.DB).bind(handle).first())) await searchStub(env, handle).setOwner(move.to);
  return left;
}
