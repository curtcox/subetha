-- devicebasedauth.org credentials for MCP chat command handlers (CHAT_PLAN.md §9, src/chat/commands.ts).
-- Each MCP command can hold its own DBA-brokered P-256 key and grant (sealed like endpoint_credentials),
-- scoped to the MCP server's hostname and tool, so no static bearer token needs to be stored.
CREATE TABLE command_credentials (
  workspace TEXT NOT NULL,
  command TEXT NOT NULL,
  account_id TEXT NOT NULL,
  dba_account TEXT NOT NULL,
  state TEXT NOT NULL,              -- pending | active | denied | expired | needs_approval
  access TEXT NOT NULL,             -- JSON Access (audience, action, resource, limit, lifetime)
  jkt TEXT NOT NULL,
  sealed TEXT NOT NULL,
  enrollment_id TEXT,
  approval_url TEXT,
  enrollment_expires INTEGER,
  cid TEXT,
  exp INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, command)
);
CREATE INDEX command_credentials_account ON command_credentials (account_id);
CREATE INDEX command_credentials_renewal ON command_credentials (state, exp);
