// D1 queries for the devices table (enrolled signing keys and devicebasedauth.org devices).
export const deviceQueries = {
  activeAuthById: (db: D1Database) => db.prepare(
    "SELECT account_id, paused, allow_transports, deny_transports, last_seen_at, dba_status_uri, dba_status_idx, dba_credential, dba_monthly_cap_micros, dba_expires_at FROM devices WHERE id = ? AND revoked_at IS NULL"
  ),
  dbaRecordById: (db: D1Database) => db.prepare(
    "SELECT account_id, paused, allow_transports, deny_transports, revoked_at, last_seen_at, dba_credential, dba_status_uri, dba_status_idx, dba_monthly_cap_micros, dba_expires_at FROM devices WHERE id = ?"
  ),
  senderStatusById: (db: D1Database) => db.prepare("SELECT paused, revoked_at FROM devices WHERE id = ?"),
  ownerStatusById: (db: D1Database) => db.prepare("SELECT account_id, revoked_at, dba_status_uri, dba_status_idx FROM devices WHERE id = ?"),
  activeExistsById: (db: D1Database) => db.prepare("SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL"),
  activeOwnedId: (db: D1Database) => db.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ? AND revoked_at IS NULL"),
  activeDbaIdsForAccount: (db: D1Database) => db.prepare(
    "SELECT id FROM devices WHERE account_id = ? AND dba_device IS NOT NULL AND revoked_at IS NULL"
  ),
  activeLogicalIds: (db: D1Database) => db.prepare(
    "SELECT id FROM devices WHERE account_id = ? AND COALESCE(dba_device, id) = ? AND revoked_at IS NULL"
  ),
  listForAccount: (db: D1Database) => db.prepare(
    "SELECT id, name, capabilities, paused, allow_transports, deny_transports, created_at, last_seen_at, revoked_at FROM devices WHERE account_id = ? ORDER BY created_at DESC"
  ),
  publicById: (db: D1Database) => db.prepare(
    "SELECT id, name, capabilities, paused, allow_transports, deny_transports, created_at, last_seen_at, revoked_at FROM devices WHERE id = ?"
  ),
  exportForAccount: (db: D1Database) => db.prepare(
    "SELECT id, name, capabilities, dba_device, dba_credential, created_at, last_seen_at, revoked_at FROM devices WHERE account_id = ? ORDER BY created_at DESC"
  ),
  upsertDbaDevice: (db: D1Database) => db.prepare(
    "INSERT INTO devices (id, account_id, name, capabilities, created_at, last_seen_at, dba_device, dba_credential, dba_status_uri, dba_status_idx, dba_monthly_cap_micros, dba_expires_at) VALUES (?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, name = excluded.name, paused = 0, allow_transports = NULL, deny_transports = NULL, revoked_at = NULL, created_at = excluded.created_at, dba_credential = excluded.dba_credential, dba_status_uri = excluded.dba_status_uri, dba_status_idx = excluded.dba_status_idx, dba_monthly_cap_micros = excluded.dba_monthly_cap_micros, dba_expires_at = excluded.dba_expires_at"
  ),
  attachDbaSigningKey: (db: D1Database) => db.prepare(
    "INSERT INTO devices (id, account_id, name, capabilities, created_at, dba_device, dba_credential, dba_status_uri, dba_status_idx, dba_monthly_cap_micros, dba_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, revoked_at = NULL, name = excluded.name, capabilities = excluded.capabilities, dba_device = excluded.dba_device, dba_credential = excluded.dba_credential, dba_status_uri = excluded.dba_status_uri, dba_status_idx = excluded.dba_status_idx, dba_monthly_cap_micros = excluded.dba_monthly_cap_micros, dba_expires_at = excluded.dba_expires_at WHERE devices.revoked_at IS NOT NULL OR devices.account_id = excluded.account_id"
  ),
  reinstateDbaDevice: (db: D1Database) => db.prepare(
    "UPDATE devices SET revoked_at = NULL, paused = 0, dba_credential = ?, dba_status_uri = ?, dba_status_idx = ?, dba_monthly_cap_micros = ?, dba_expires_at = ? WHERE id = ?"
  ),
  refreshDbaDevice: (db: D1Database) => db.prepare(
    "UPDATE devices SET last_seen_at = ?, dba_credential = ?, dba_status_uri = ?, dba_status_idx = ?, dba_monthly_cap_micros = ?, dba_expires_at = ? WHERE id = ?"
  ),
  updateLastSeen: (db: D1Database) => db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?"),
  updateName: (db: D1Database) => db.prepare("UPDATE devices SET name = ? WHERE id = ?"),
  updateCapabilities: (db: D1Database) => db.prepare("UPDATE devices SET capabilities = ? WHERE id = ?"),
  /** The device and the signing keys it attached. */
  setPausedReturning: (db: D1Database) => db.prepare("UPDATE devices SET paused = ?1 WHERE account_id = ?2 AND (id = ?3 OR dba_device = ?3) AND revoked_at IS NULL RETURNING id"),
  updateAllowTransports: (db: D1Database) => db.prepare("UPDATE devices SET allow_transports = ? WHERE id = ?"),
  updateDenyTransports: (db: D1Database) => db.prepare("UPDATE devices SET deny_transports = ? WHERE id = ?"),
  initRentBilledThrough: (db: D1Database) => db.prepare(
    "UPDATE devices SET rent_billed_through = ? WHERE account_id = ? AND COALESCE(dba_device, id) = ? AND rent_billed_through IS NULL"
  ),
  setRentBilledThrough: (db: D1Database) => db.prepare(
    "UPDATE devices SET rent_billed_through = ? WHERE account_id = ? AND COALESCE(dba_device, id) = ?"
  ),
  revokeById: (db: D1Database) => db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"),
  /** The device and the signing keys it attached. */
  revokeReturning: (db: D1Database) => db.prepare("UPDATE devices SET revoked_at = ?1 WHERE account_id = ?2 AND (id = ?3 OR dba_device = ?3) AND revoked_at IS NULL RETURNING id"),
  activeByStatus: (db: D1Database) => db.prepare("SELECT id, account_id FROM devices WHERE dba_status_uri = ? AND dba_status_idx = ? AND revoked_at IS NULL"),
  /** A signing key goes to an account this one joins. */
  changeAccount: (db: D1Database) => db.prepare("UPDATE devices SET account_id = ?3 WHERE id = ?1 AND account_id = ?2 AND id NOT LIKE 'dba:%' AND revoked_at IS NULL"),
  /** The devicebasedauth.org devices of an account, and the signing keys they attached, go where their DBA account does. */
  changeDbaAccount: (db: D1Database) => db.prepare("UPDATE devices SET account_id = ?2 WHERE account_id = ?1 AND dba_device IS NOT NULL"),
  /** Signing keys that DBA devices attached: they act for the account only while its DBA account is linked. */
  revokeAttachedKeys: (db: D1Database) => db.prepare("UPDATE devices SET revoked_at = ?1 WHERE account_id = ?2 AND dba_device IS NOT NULL AND id NOT LIKE 'dba:%' AND revoked_at IS NULL"),
  inUse: (db: D1Database) => db.prepare("SELECT id, name, dba_device, last_seen_at FROM devices WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at, id"),
  revokeForAccount: (db: D1Database) => db.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL"),
  revokeLogical: (db: D1Database) => db.prepare(
    "UPDATE devices SET revoked_at = ? WHERE account_id = ? AND COALESCE(dba_device, id) = ? AND revoked_at IS NULL"
  ),
};
