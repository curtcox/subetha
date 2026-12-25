// D1 queries for the topic_transforms table (one model transform per topic, run on the owner's own
// devicebasedauth.org credential).
export const transformQueries = {
  byTopic: (db: D1Database) => db.prepare("SELECT * FROM topic_transforms WHERE topic = ?"),
  activeByTopic: (db: D1Database) => db.prepare("SELECT * FROM topic_transforms WHERE topic = ? AND state = 'active'"),
  listForAccount: (db: D1Database) => db.prepare("SELECT * FROM topic_transforms WHERE account_id = ? ORDER BY topic"),
  exportForAccount: (db: D1Database) => db.prepare("SELECT topic, dba_account, state, config, jkt, cid, exp, last_error, created_at, updated_at FROM topic_transforms WHERE account_id = ? ORDER BY topic"),
  activeTopicsForDbaAccount: (db: D1Database) => db.prepare("SELECT topic FROM topic_transforms WHERE account_id = ? AND dba_account = ? AND state = 'active'"),
  dueForRenewal: (db: D1Database) => db.prepare("SELECT * FROM topic_transforms WHERE state = 'active' AND exp < ? ORDER BY exp LIMIT ?"),
  insertPending: (db: D1Database) => db.prepare(`INSERT INTO topic_transforms (topic, account_id, dba_account, state, config, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`),
  activate: (db: D1Database) => db.prepare("UPDATE topic_transforms SET state = 'active', sealed = ?, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL, cid = ?, exp = ?, status_uri = ?, status_idx = ?, last_error = NULL, updated_at = ? WHERE topic = ?"),
  setConfig: (db: D1Database) => db.prepare("UPDATE topic_transforms SET config = ?, updated_at = ? WHERE topic = ?"),
  setState: (db: D1Database) => db.prepare("UPDATE topic_transforms SET state = ?, updated_at = ? WHERE topic = ?"),
  retireActive: (db: D1Database) => db.prepare("UPDATE topic_transforms SET state = ?, updated_at = ? WHERE topic = ? AND state = 'active'"),
  stop: (db: D1Database) => db.prepare("UPDATE topic_transforms SET state = ?, last_error = ?, updated_at = ? WHERE topic = ?"),
  setLastError: (db: D1Database) => db.prepare("UPDATE topic_transforms SET last_error = ?, updated_at = ? WHERE topic = ?"),
  revokeForUnlinkedDba: (db: D1Database) => db.prepare("UPDATE topic_transforms SET state = 'revoked', last_error = 'devicebasedauth.org account unlinked', updated_at = ? WHERE topic = ? AND dba_account = ?"),
  /** With the topic, but off: the new owner's devicebasedauth.org account has to approve it. */
  changeAccount: (db: D1Database) => db.prepare(`UPDATE topic_transforms SET account_id = ?3, dba_account = '', state = 'revoked', last_error = 'the topic moved here from another account; set the transform up again to approve it',
      cid = NULL, exp = NULL, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL, updated_at = ?4 WHERE topic = ?1 AND account_id = ?2`),
  deleteByTopic: (db: D1Database) => db.prepare("DELETE FROM topic_transforms WHERE topic = ?"),
};
