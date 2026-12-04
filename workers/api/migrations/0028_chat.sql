-- SubEtha Chat (CHAT_PLAN.md §4.3): cross-workspace lookups. Each WorkspaceDO is the source of
-- truth; these rows let an account list its workspaces and let the relay tell a workspace handle
-- from a plain one.
CREATE TABLE chat_workspaces (
  handle TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX chat_workspaces_owner ON chat_workspaces(owner_account_id);

CREATE TABLE chat_members (
  workspace TEXT NOT NULL,
  account_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  role TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, account_id)
);
CREATE INDEX chat_members_account ON chat_members(account_id);
