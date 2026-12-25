// D1 queries for the files table (metadata for attachments and uploads whose bytes live in R2).
const marks = (count: number, separator: string) => Array.from({ length: count }, () => "?").join(separator);

export const fileQueries = {
  byId: (db: D1Database) => db.prepare("SELECT * FROM files WHERE id = ?"),
  pendingPresigned: (db: D1Database) => db.prepare("SELECT id, name, type, size FROM files WHERE id = ? AND topic = ? AND owner_account_id = ? AND message_id = ?"),
  /** The caller's unbound uploads among `count` ids: bind the ids, then topic and owner. */
  unboundUploads: (db: D1Database, count: number) => db.prepare(`SELECT id, name, type, size FROM files WHERE id IN (${marks(count, ",")}) AND topic = ? AND owner_account_id = ? AND message_id = ''`),
  exportForAccount: (db: D1Database) => db.prepare("SELECT id, topic, name, type, size, message_id, expires, created_at FROM files WHERE owner_account_id = ? ORDER BY created_at DESC LIMIT 1000"),
  idsForTopic: (db: D1Database) => db.prepare("SELECT id FROM files WHERE topic = ? LIMIT ?"),
  idsForAccount: (db: D1Database) => db.prepare("SELECT id FROM files WHERE owner_account_id = ? LIMIT ?"),
  idsExpiredBefore: (db: D1Database) => db.prepare("SELECT id FROM files WHERE expires < ? LIMIT ?"),
  /** Files attached to `count` messages of a topic: bind the topic, then the upper-cased message ids. */
  idsForMessages: (db: D1Database, count: number) => db.prepare(`SELECT id FROM files WHERE topic = ? AND upper(message_id) IN (${marks(count, ", ")})`),
  bytesForMessages: (db: D1Database, count: number) => db.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes FROM files WHERE topic = ? AND upper(message_id) IN (${marks(count, ", ")})`),
  insert: (db: D1Database) => db.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
  /** A pending upload: no message yet. */
  insertUnbound: (db: D1Database) => db.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)"),
  finishPresigned: (db: D1Database) => db.prepare("UPDATE files SET type = ?, size = ?, message_id = '', expires = ? WHERE id = ?"),
  bindUpload: (db: D1Database) => db.prepare("UPDATE files SET topic = ?, owner_account_id = ?, message_id = ?, expires = ? WHERE id = ? AND message_id = ''"),
  /** Keep the files of `count` archived messages: bind expires, the topic, then the message ids. */
  setExpiresForMessages: (db: D1Database, count: number) => db.prepare(`UPDATE files SET expires = ? WHERE topic = ? AND upper(message_id) IN (${marks(count, ", ")})`),
  /** All of an account's, also those in rooms that aren't its own. */
  changeAccount: (db: D1Database) => db.prepare("UPDATE files SET owner_account_id = ?2 WHERE owner_account_id = ?1"),
  changeOwner: (db: D1Database) => db.prepare("UPDATE files SET owner_account_id = ?3 WHERE topic = ?1 AND owner_account_id = ?2"),
  countOnTopics: (db: D1Database) => db.prepare("SELECT COUNT(*) AS n FROM files WHERE owner_account_id = ?2 AND topic IN (SELECT value FROM json_each(?1))"),
  deleteById: (db: D1Database) => db.prepare("DELETE FROM files WHERE id = ?"),
};
