// D1 queries for the dba_links table (mapping SubEtha accounts to devicebasedauth.org accounts).
export const dbaLinkQueries = {
  accountIdByDbaAccount: (db: D1Database) => db.prepare("SELECT account_id FROM dba_links WHERE dba_account = ?"),
  dbaAccountByAccountId: (db: D1Database) => db.prepare("SELECT dba_account FROM dba_links WHERE account_id = ?"),
  linkByAccountId: (db: D1Database) => db.prepare("SELECT dba_account, linked_at FROM dba_links WHERE account_id = ?"),
  existsByAccountId: (db: D1Database) => db.prepare("SELECT 1 FROM dba_links WHERE account_id = ?"),
  insert: (db: D1Database) => db.prepare("INSERT INTO dba_links (dba_account, account_id, linked_at) VALUES (?, ?, ?)"),
  insertIgnore: (db: D1Database) => db.prepare("INSERT OR IGNORE INTO dba_links (dba_account, account_id, linked_at) VALUES (?, ?, ?)"),
  deleteByAccountId: (db: D1Database) => db.prepare("DELETE FROM dba_links WHERE account_id = ?"),
  deleteReturning: (db: D1Database) => db.prepare("DELETE FROM dba_links WHERE account_id = ? RETURNING dba_account"),
};
