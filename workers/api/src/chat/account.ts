// What chat keeps for an account (../account-profile.ts): the workspaces on its handles, its places
// in others, its personal feeds and its commands' grants.
import { moveSubscriptions } from "../account-move-endpoints.ts";
import { moveQueries } from "../account-move-queries.ts";
import type { AccountProfile, MoveSides } from "../account-profile.ts";
import { getAccount } from "../accounts.ts";
import { chatMemberQueries, chatWorkspaceQueries } from "../chat-directory-queries.ts";
import { unwrap } from "../errors.ts";
import { withAccess } from "../export.ts";
import { fileQueries } from "../file-queries.ts";
import { topicQueries } from "../topic-queries.ts";
import type { Env } from "../types.ts";
import { commandGrantQueries, dropAccountGrants, endGrantsForUnlinkedDba, renewCommandGrants } from "./command-grants.ts";
import { searchStub, workspaceStub } from "./durable.ts";
import { emojiTopic, uploadsTopic } from "./media.ts";
import { personalFeedQueries } from "./personal-feeds.ts";
import { isWorkspace } from "./route-helpers.ts";

const placesOf = async (env: Env, account: string) => (await chatMemberQueries.membershipsForAccount(env.DB).bind(account).all<{ workspace: string; handle: string }>()).results;

/** The rooms, inboxes and commands of a workspace that an account still owns. */
const roomsOf = async (env: Env, account: string, handle: string) =>
  (await topicQueries.managedUnder(env.DB).bind(account, `@${handle}/`, "chat").all<{ name: string }>()).results.map((r) => r.name);

/** Queues a workspace's rooms as items of the move. */
async function queueRooms(env: Env, move: MoveSides, handle: string): Promise<number> {
  const rooms = await roomsOf(env, move.from, handle);
  if (rooms.length) await moveQueries.addItems(env.DB).bind(move.id, JSON.stringify(rooms)).run();
  return rooms.length;
}

/** The account's place in a workspace goes to the other account, with what its inbox was sent to. */
async function joinPlace(env: Env, workspace: string, from: string, to: string): Promise<void> {
  const { inbox } = unwrap(await workspaceStub(env, workspace).joinMember(from, to));
  if (inbox) await moveSubscriptions(env, inbox, from, to);
}

export const chatAccounts: AccountProfile = {
  async withHandle(env, account, handle) {
    if (!(await isWorkspace(env, handle))) return null;
    return { item: { kind: "workspace", what: `the chat workspace @${handle}, with its rooms` }, topics: (await roomsOf(env, account, handle)).length };
  },

  // The workspace's new rooms belong to the new account from here on; last come the rooms it already has.
  async moveHandle(env, move, handle, join) {
    const { from, to } = move;
    if (!(await isWorkspace(env, handle))) return;
    if (join) await joinPlace(env, handle, from, to);
    unwrap(await workspaceStub(env, handle).changeOwner(from, to, (await getAccount(env, to))?.handle ?? handle));
    for (const topic of [emojiTopic(handle), uploadsTopic(handle)]) await fileQueries.changeOwner(env.DB).bind(topic, from, to).run();
    await queueRooms(env, move, handle);
  },

  async finishHandle(env, move, handle) {
    const left = await queueRooms(env, move, handle);
    if (!left && (await isWorkspace(env, handle))) await searchStub(env, handle).setOwner(move.to);
    return left;
  },

  async joinItems(env, from, to, handle) {
    const [places, mine] = await Promise.all([placesOf(env, from), placesOf(env, to)]);
    const encrypted = await Promise.all(places.map(async (p) => ({ ws: p.workspace, rooms: await workspaceStub(env, p.workspace).encryptedRooms(from) })));
    return [
      // The place in the handle's own workspace goes with the handle.
      ...places.filter((p) => p.workspace !== handle).map((p) => ({ kind: "member" as const, what: `@${p.handle} in @${p.workspace}`, result: "moves" as const, ...(mine.some((m) => m.workspace === p.workspace) ? { why: "you are in it with both accounts; they become one member" } : {}) })),
      ...encrypted.filter((e) => e.rooms).map(({ ws, rooms }) => ({ kind: "encrypted" as const, what: `${rooms} encrypted room${rooms === 1 ? "" : "s"} in @${ws}`, result: "stops" as const, why: "what is in them can be read only by devices that have the keys, or get them from someone else who is in the room" })),
    ];
  },

  async join(env, from, to) {
    await personalFeedQueries.changeAccount(env.DB).bind(from, to).run();
    for (const { workspace } of await placesOf(env, from)) await joinPlace(env, workspace, from, to);
  },

  holdings: async (env, account) => ({ workspaces: (await placesOf(env, account)).map((p) => p.workspace) }),
  close: dropAccountGrants,
  unlinked: endGrantsForUnlinkedDba,

  async exported(env, account, base) {
    const db = env.DB;
    const [grants, workspaces, places, feeds] = await Promise.all([
      commandGrantQueries.exportForAccount(db).bind(account).all(),
      chatWorkspaceQueries.exportForOwner(db).bind(account).all<{ handle: string; created_at: number }>(),
      chatMemberQueries.exportForAccount(db).bind(account).all(),
      personalFeedQueries.exportForAccount(db).bind(account).all(),
    ]);
    return {
      command_credentials: grants.results.map(withAccess),
      chat_workspaces: workspaces.results.map((w) => ({ ...w, export_url: `${base}/v1/chat/${encodeURIComponent(w.handle)}/export` })),
      chat_memberships: places.results,
      personal_feeds: feeds.results,
    };
  },

  daily: renewCommandGrants,
};
