// D1 queries for the tokens table (API tokens and console session tokens).
export const tokenQueries = {
  byId: (db: D1Database) => db.prepare("SELECT * FROM tokens WHERE id = ?"),
  ownedScopesById: (db: D1Database) => db.prepare("SELECT scopes, revoked_at FROM tokens WHERE id = ? AND account_id = ?"),
  leakedLookupById: (db: D1Database) => db.prepare("SELECT id, account_id, secret_hash, revoked_at FROM tokens WHERE id = ?"),
  /** API tokens in use; console sign-ins aren't among them. */
  activeForAccount: (db: D1Database) => db.prepare(
    "SELECT id, name, scopes, total_cap_micros FROM tokens WHERE account_id = ?1 AND revoked_at IS NULL AND signin_dba_account IS NULL AND (expires_at IS NULL OR expires_at > ?2) ORDER BY created_at, id"
  ),
  activeIdsForAccount: (db: D1Database) => db.prepare("SELECT id FROM tokens WHERE account_id = ? AND revoked_at IS NULL"),
  listForAccount: (db: D1Database) => db.prepare(
    "SELECT id, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at, revoked_at FROM tokens WHERE account_id = ? ORDER BY created_at DESC"
  ),
  insertFull: (db: D1Database) => db.prepare(
    "INSERT INTO tokens (id, account_id, secret_hash, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  /** A console sign-in (dba-signin.ts). */
  insertSession: (db: D1Database) => db.prepare(
    "INSERT INTO tokens (id, account_id, secret_hash, name, scopes, expires_at, created_at, signin_dba_account, signin_dba_sid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  /** A new account's first token: no expiry, no caps. */
  insertForNewAccount: (db: D1Database) => db.prepare(
    "INSERT INTO tokens (id, account_id, secret_hash, name, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ),
  /** Sessions a devicebasedauth.org account opened, but for one (the caller's own). */
  revokeSessionsReturning: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE account_id = ? AND signin_dba_account IS NOT NULL AND id != ? AND revoked_at IS NULL RETURNING id"),
  /** Sessions opened by devices devicebasedauth.org revoked, by the session ids it gave them (a JSON list). */
  revokeBySidsReturning: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE signin_dba_sid IN (SELECT value FROM json_each(?)) AND revoked_at IS NULL RETURNING id, account_id"),
  /** To an account this one joins, with what is left of its total cap. */
  changeAccount: (db: D1Database) => db.prepare("UPDATE tokens SET account_id = ?3, scopes = ?4, total_cap_micros = ?5 WHERE id = ?1 AND account_id = ?2 AND revoked_at IS NULL"),
  /** Whether signing in at devicebasedauth.org made it. */
  isSession: (db: D1Database) => db.prepare("SELECT 1 AS x FROM tokens WHERE id = ? AND signin_dba_account IS NOT NULL"),
  revokeOwnedById: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL"),
  revokeForAccount: (db: D1Database) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL"),
};
