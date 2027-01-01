// What a profile keeps for an account (CORE_BOUNDARY_PLAN.md §3.3), for when the account or its
// handle moves (account-moves.ts), it joins another (account-join.ts), closes or is exported, and
// for the nightly job. Moving can be interrupted, so each step of it can be repeated.
import type { MoveItem } from "./account-move-plan.ts";
import { relayProfiles } from "./profiles.ts";
import type { Env } from "./types.ts";

/** A move under way. */
export interface MoveSides { id: string; from: string; to: string }

export interface AccountProfile {
  /** What goes along with a handle, and how many topics that is; null when nothing does. */
  withHandle(env: Env, account: string, handle: string): Promise<{ item: Pick<MoveItem, "kind" | "what">; topics: number } | null>;
  /**
   * The handle has changed hands: what goes along with it follows. Its topics are queued as items of
   * the move (`moveQueries.addItems`). With `join`, the whole account goes to the other one.
   */
  moveHandle(env: Env, move: MoveSides, handle: string, join: boolean): Promise<void>;
  /** Before the move ends. Returns how many topics, made meanwhile, have yet to move. */
  finishHandle(env: Env, move: MoveSides, handle: string): Promise<number>;

  /** For the plan: what becomes of what it keeps when an account joins another. `handle` goes too. */
  joinItems(env: Env, from: string, to: string, handle: string | undefined): Promise<Omit<MoveItem, "topic">[]>;
  join(env: Env, from: string, to: string): Promise<void>;
  /** What it keeps, to choose which of two accounts should stay. */
  holdings(env: Env, account: string): Promise<Record<string, unknown>>;

  close(env: Env, account: string): Promise<void>;
  /** The account's devicebasedauth.org account is no longer its own. */
  unlinked(env: Env, account: string, dbaAccount: string): Promise<void>;
  /** Its members of GET /v1/export. `base` is the relay's own URL. */
  exported(env: Env, account: string, base: string): Promise<Record<string, unknown>>;
  daily(env: Env, now: number): Promise<unknown>;
}

export const accountProfiles = (): AccountProfile[] => relayProfiles().flatMap((p) => p.accounts ?? []);
