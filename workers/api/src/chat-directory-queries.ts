// D1 queries for SubEtha Chat's cross-workspace directory: chat_workspaces and chat_members.
// WorkspaceDO's own storage is the source of truth; it writes this index through.
export const chatMemberQueries = {
  workspacesForAccount: (db: D1Database) => db.prepare("SELECT workspace FROM chat_members WHERE account_id = ?"),
  /** Only workspaces that still exist (joined against chat_workspaces). */
  membershipsForAccount: (db: D1Database) => db.prepare(
    "SELECT m.workspace, m.handle, m.role, m.joined_at FROM chat_members m JOIN chat_workspaces w ON w.handle = m.workspace WHERE m.account_id = ? ORDER BY m.workspace",
  ),
  exportForAccount: (db: D1Database) => db.prepare("SELECT workspace, handle, role, joined_at FROM chat_members WHERE account_id = ? ORDER BY workspace"),
  membership: (db: D1Database) => db.prepare("SELECT workspace, handle, role, joined_at FROM chat_members WHERE workspace = ? AND account_id = ?"),
  upsert: (db: D1Database) => db.prepare("INSERT INTO chat_members (workspace, account_id, handle, role, joined_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace, account_id) DO UPDATE SET handle = excluded.handle, role = excluded.role"),
  delete: (db: D1Database) => db.prepare("DELETE FROM chat_members WHERE workspace = ? AND account_id = ?"),
  deleteForWorkspace: (db: D1Database) => db.prepare("DELETE FROM chat_members WHERE workspace = ?"),
};

export const chatWorkspaceQueries = {
  exportForOwner: (db: D1Database) => db.prepare("SELECT handle, created_at FROM chat_workspaces WHERE owner_account_id = ? ORDER BY handle"),
  exists: (db: D1Database) => db.prepare("SELECT 1 FROM chat_workspaces WHERE handle = ?"),
  insert: (db: D1Database) => db.prepare("INSERT INTO chat_workspaces (handle, owner_account_id, created_at) VALUES (?, ?, ?)"),
  changeOwner: (db: D1Database) => db.prepare("UPDATE chat_workspaces SET owner_account_id = ? WHERE handle = ?"),
  delete: (db: D1Database) => db.prepare("DELETE FROM chat_workspaces WHERE handle = ?"),
};
