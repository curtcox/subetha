// D1 queries for the tokens table (API tokens and console session tokens).
export const tokenQueries = {
  byId: (db: D1Database) => db.prepare("SELECT * FROM tokens WHERE id = ?"),
  ownedScopesById: (db: D1Database) => db.prepare("SELECT scopes, revoked_at FROM tokens WHERE id = ? AND account_id = ?"),
  leakedLookupById: (db: D1Database) => db.prepare("SELECT id, account_id, secret_hash, revoked_at FROM tokens WHERE id = ?"),
  activeIdsForAccount: (db: D1Database) => db.prepare("SELECT id FROM tokens WHERE account_id = ? AND revoked_at IS NULL"),
  listForAccount: (db: D1Database) => db.prepare(
    "SELECT id, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at, revoked_at FROM tokens WHERE account_id = ? ORDER BY created_at DESC"
  ),
  insertFull: (db: D1Database) => db.prepare(
    "INSERT INTO tokens (id, account_id, secret_hash, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  insertSession: (db: D1Database) => db.prepare(
    "INSERT INTO tokens (id, account_id, secret_hash, name, scopes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ),
  insertBootstrap: (db: D1Database) => db.prepare(
    "INSERT INTO tokens (id, account_id, secret_hash, name, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ),
  revokeById: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"),
  revokeOwnedById: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL"),
  revokeForAccount: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL"),
};
