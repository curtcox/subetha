// D1 queries for the one-time codes that become an app's session (app-sessions.ts).
export interface AppSessionCode {
  token_id: string; app: string; account_id: string; challenge: string;
  parent_token: string | null; signin_id: string | null; signin_session: string | null; expires_at: number;
}

export const appSessionCodeQueries = {
  insert: (db: D1Database) => db.prepare(
    "INSERT INTO app_session_codes (code_hash, token_id, app, account_id, challenge, parent_token, signin_id, signin_session, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ),
  /** Single use: the code is gone whatever happens next. */
  take: (db: D1Database) => db.prepare("DELETE FROM app_session_codes WHERE code_hash = ? RETURNING *"),
  deleteExpired: (db: D1Database) => db.prepare("DELETE FROM app_session_codes WHERE expires_at < ?"),
  /** Codes from a sign-in that ended: its token, a Google or GitHub sign-in, or one browser session of one. */
  deleteFrom: (db: D1Database) => db.prepare("DELETE FROM app_session_codes WHERE parent_token = ? OR signin_id = ? OR signin_session = ?"),
};
