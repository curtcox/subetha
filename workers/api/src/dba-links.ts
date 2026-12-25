// D1 queries for the dba_links table (mapping SubEtha accounts to devicebasedauth.org accounts).
export const dbaLinkQueries = {
  accountIdByDbaAccount: (db: D1Database) => db.prepare("SELECT account_id FROM dba_links WHERE dba_account = ?"),
  dbaAccountByAccountId: (db: D1Database) => db.prepare("SELECT dba_account FROM dba_links WHERE account_id = ?"),
  linkByAccountId: (db: D1Database) => db.prepare("SELECT dba_account, linked_at FROM dba_links WHERE account_id = ?"),
  insert: (db: D1Database) => db.prepare("INSERT INTO dba_links (dba_account, account_id, linked_at) VALUES (?, ?, ?)"),
  insertIgnore: (db: D1Database) => db.prepare("INSERT OR IGNORE INTO dba_links (dba_account, account_id, linked_at) VALUES (?, ?, ?)"),
  deleteByAccountId: (db: D1Database) => db.prepare("DELETE FROM dba_links WHERE account_id = ?"),
  /** Moves the link to an account that has none. */
  changeAccount: (db: D1Database) => db.prepare(
    "UPDATE dba_links SET account_id = ?3, linked_at = ?4 WHERE dba_account = ?1 AND account_id = ?2 AND NOT EXISTS (SELECT 1 FROM dba_links WHERE account_id = ?3)"
  ),
  /** Unlinks unless that is the last way in: ?2 is 1 when the caller holds another (account-signins.ts). */
  deleteUnlessLast: (db: D1Database) => db.prepare(
    "DELETE FROM dba_links WHERE account_id = ?1 AND (?2 = 1 OR EXISTS (SELECT 1 FROM account_signins WHERE account_id = ?1)) RETURNING dba_account"
  ),
};
