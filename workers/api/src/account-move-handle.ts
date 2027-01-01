// Moving a handle, and what profiles keep under it, to another account (ACCOUNT_MOVE_PLAN.md §4).
// Steps of a move (account-moves.ts), which can be repeated.
import { accountProfiles, type MoveSides } from "./account-profile.ts";
import { moveHandleRow } from "./accounts.ts";
import type { Env } from "./types.ts";

/** The prefix changes hands in one batch, so nobody else can take it in between. Then what goes along with it. */
export async function moveHandle(env: Env, move: MoveSides, handle: string, join: boolean): Promise<void> {
  await moveHandleRow(env, handle, move.from, move.to);
  for (const p of accountProfiles()) await p.moveHandle(env, move, handle, join);
}

/** Before the move ends. Returns how many topics under the handle, made while it moved, are left. */
export async function finishHandle(env: Env, move: MoveSides, handle: string): Promise<number> {
  let left = 0;
  for (const p of accountProfiles()) left += await p.finishHandle(env, move, handle);
  return left;
}
