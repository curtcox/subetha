// D1 queries for account_moves and account_move_items (moving topics between two accounts,
// ACCOUNT_MOVE_PLAN.md). An item's row is a lock on its topic until the topic has changed hands.
import { ApiError } from "./errors.ts";
import type { Env } from "./types.ts";

export type MoveState = "offered" | "paying" | "running" | "done" | "cancelled";
export interface MoveSpec {
  /** Topics, and global names that have none. */
  topics: string[];
  keep_access: boolean;
  /** A handle that moves too, with what profiles keep under it. */
  handle?: string;
  /** The devicebasedauth.org account that moves too, with the money it pays from. */
  dba_account?: string;
  /** Everything moves and the old account closes. `keep`: ids of tokens for every topic, and signing keys, that go along. */
  join?: { keep: string[] };
}
/** The item that stands for a handle: no topic is named like it. */
export const handleItem = (handle: string) => `@${handle}`;
/** The item that stands for the money. It comes last: until then the old account pays for what is still its own. */
export const moneyItem = (dbaAccount: string) => `dba:${dbaAccount}`;
/** The item that closes the old account, after all others. */
export const joinItem = (id: string) => `join:${id}`;
/** The money and the closing, which wait for everything else. */
export const isLast = (item: string) => /^(join|dba):/.test(item);
/** Which items wait for the others. */
const RANK = "CASE WHEN topic LIKE 'join:%' THEN 2 WHEN topic LIKE 'dba:%' THEN 1 ELSE 0 END";
export interface MoveRow {
  id: string; from_account: string; to_account: string; state: MoveState; spec: string; plan_hash: string; price_micros: number | null;
  created_at: number; expires_at: number; accepted_at: number | null; done_at: number | null;
}

export const moveQueries = {
  insert: (db: D1Database) => db.prepare(
    "INSERT INTO account_moves (id, from_account, to_account, state, spec, plan_hash, created_at, expires_at) VALUES (?, ?, ?, 'offered', ?, ?, ?, ?)"
  ),
  /** A move this account is on either side of. */
  forAccount: (db: D1Database) => db.prepare("SELECT * FROM account_moves WHERE id = ?1 AND (from_account = ?2 OR to_account = ?2)"),
  byId: (db: D1Database) => db.prepare("SELECT * FROM account_moves WHERE id = ?"),
  listForAccount: (db: D1Database) => db.prepare("SELECT * FROM account_moves WHERE from_account = ?1 OR to_account = ?1 ORDER BY created_at DESC LIMIT 100"),
  openOffers: (db: D1Database) => db.prepare("SELECT COUNT(*) AS n FROM account_moves WHERE from_account = ? AND state = 'offered' AND expires_at > ?"),
  cancel: (db: D1Database) => db.prepare("UPDATE account_moves SET state = 'cancelled', done_at = ? WHERE id = ? AND state = 'offered'"),
  /** Takes the locks of an offer being accepted: run before `accept`, in the same batch. Fails if a topic has one. */
  lock: (db: D1Database) => db.prepare(
    "INSERT INTO account_move_items (topic, move_id) SELECT t.value, ?1 FROM json_each(?2) t WHERE EXISTS (SELECT 1 FROM account_moves WHERE id = ?1 AND state = 'offered')"
  ),
  /** Things found while the move is under way. */
  addItems: (db: D1Database) => db.prepare("INSERT OR IGNORE INTO account_move_items (topic, move_id) SELECT t.value, ?1 FROM json_each(?2) t"),
  accept: (db: D1Database) => db.prepare("UPDATE account_moves SET state = 'paying', accepted_at = ?2, price_micros = ?3 WHERE id = ?1 AND state = 'offered'"),
  /** Back to an offer, when the charge didn't go through. */
  reopen: (db: D1Database) => db.prepare("UPDATE account_moves SET state = 'offered', accepted_at = NULL, price_micros = NULL WHERE id = ? AND state = 'paying'"),
  unlock: (db: D1Database) => db.prepare("DELETE FROM account_move_items WHERE move_id = ?"),
  start: (db: D1Database) => db.prepare("UPDATE account_moves SET state = 'running' WHERE id = ? AND state = 'paying'"),
  finish: (db: D1Database) => db.prepare(
    "UPDATE account_moves SET state = 'done', done_at = ?2 WHERE id = ?1 AND state = 'running' AND NOT EXISTS (SELECT 1 FROM account_move_items WHERE move_id = ?1)"
  ),
  left: (db: D1Database) => db.prepare("SELECT COUNT(*) AS n FROM account_move_items WHERE move_id = ?"),
  waiting: (db: D1Database) => db.prepare(`SELECT topic FROM account_move_items i WHERE move_id = ?1 AND (claimed_at IS NULL OR claimed_at < ?2)
    AND ${RANK} = (SELECT MIN(${RANK}) FROM account_move_items WHERE move_id = ?1) ORDER BY topic LIMIT ?3`),
  claim: (db: D1Database) => db.prepare("UPDATE account_move_items SET claimed_at = ?1 WHERE topic = ?2 AND move_id = ?3 AND (claimed_at IS NULL OR claimed_at < ?4)"),
  release: (db: D1Database) => db.prepare("UPDATE account_move_items SET claimed_at = NULL WHERE topic = ? AND move_id = ?"),
  itemDone: (db: D1Database) => db.prepare("DELETE FROM account_move_items WHERE topic = ? AND move_id = ?"),
  locked: (db: D1Database) => db.prepare("SELECT topic FROM account_move_items WHERE topic IN (SELECT value FROM json_each(?)) LIMIT 1"),
  running: (db: D1Database) => db.prepare("SELECT id FROM account_moves WHERE (from_account = ?1 OR to_account = ?1) AND state = 'running' LIMIT 1"),
  movingMoney: (db: D1Database) => db.prepare(
    "SELECT 1 FROM account_move_items i JOIN account_moves m ON m.id = i.move_id WHERE i.topic LIKE 'dba:%' AND (m.from_account = ?1 OR m.to_account = ?1) LIMIT 1"
  ),
  unfinished: (db: D1Database) => db.prepare("SELECT * FROM account_moves WHERE state IN ('paying', 'running') ORDER BY accepted_at LIMIT 50"),
  /** Offers nobody took, and moves past the time both accounts are shown them. */
  deleteOld: (db: D1Database) => db.prepare("DELETE FROM account_moves WHERE (state = 'offered' AND expires_at < ?1) OR (state IN ('done', 'cancelled') AND done_at < ?1)"),
};

/** Refuses to change topics (or a handle, "@name") that are changing hands. */
export async function refuseMoving(env: Env, ...topics: string[]): Promise<void> {
  const row = await moveQueries.locked(env.DB).bind(JSON.stringify(topics)).first<{ topic: string }>();
  if (row) throw new ApiError("conflict", `${row.topic} is moving to another account right now; try again in a minute`);
}

/** Refuses to link or unlink devicebasedauth.org on an account whose link is moving, or is about to get one. */
export async function refuseMovingMoney(env: Env, account: string): Promise<void> {
  if (await moveQueries.movingMoney(env.DB).bind(account).first()) throw new ApiError("conflict", "a devicebasedauth.org account is moving between this account and another right now; try again in a minute");
}
