// D1 queries for the topics table (topic metadata index per owner).
export const topicQueries = {
  namesByOwner: (db: D1Database) => db.prepare("SELECT name FROM topics WHERE owner_account_id = ?"),
  ownedInList: (db: D1Database, count: number) => db.prepare(
    `SELECT name FROM topics WHERE owner_account_id = ? AND name IN (${Array.from({ length: count }, () => "?").join(",")})`
  ),
  exportForOwner: (db: D1Database) => db.prepare(
    "SELECT name, policy, created_at FROM topics WHERE owner_account_id = ? ORDER BY name"
  ),
  wrappedKeysForTopic: (db: D1Database) => db.prepare(
    "SELECT k.wrapped, k.created_at FROM topic_keys k JOIN topics t ON t.name = k.topic WHERE t.owner_account_id = ? AND k.topic = ? ORDER BY k.created_at"
  ),
  wrappedKeysForOwner: (db: D1Database) => db.prepare(
    "SELECT k.wrapped, k.created_at FROM topic_keys k JOIN topics t ON t.name = k.topic WHERE t.owner_account_id = ? ORDER BY k.created_at LIMIT 1000"
  ),
  upsert: (db: D1Database) => db.prepare(
    "INSERT INTO topics (name, owner_account_id, policy, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET policy = excluded.policy"
  ),
  /** `upsert` never changes an owner; a move does (account-moves.ts). */
  changeOwner: (db: D1Database) => db.prepare("UPDATE topics SET owner_account_id = ?3, policy = ?4 WHERE name = ?1 AND owner_account_id = ?2"),
  /** Topics under a prefix ("@acme/") whose policy has a profile's field. */
  managedUnder: (db: D1Database) => db.prepare("SELECT name FROM topics WHERE owner_account_id = ?1 AND substr(name, 1, length(?2)) = ?2 AND json_extract(policy, '$.' || ?3) IS NOT NULL ORDER BY name"),
  deleteByName: (db: D1Database) => db.prepare("DELETE FROM topics WHERE name = ?"),
  deleteOwned: (db: D1Database) => db.prepare("DELETE FROM topics WHERE name = ? AND owner_account_id = ?"),
};
