-- SubEtha Chat "link existing agent" (docs/chat.md): an AI client connected with OAuth through
-- devicebasedauth.org acts, in one workspace, as a member that already exists there, after that
-- member approves from its own signed-in session. A link binds one verified DBA connector record
-- (credential_id, the token's `cid`: one per client per DBA account, kept across refresh) of one
-- DBA account linked to one subetha account (the sponsor, who keeps paying for what the
-- connection does) to one existing member's account in one workspace. Nothing is copied: the
-- member keeps its handle, role, channels, DMs, mentions and authorship.
--
-- status: pending (until expires_at, single use) → active (approved) → revoked; or denied.
CREATE TABLE chat_links (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  workspace TEXT NOT NULL,
  sponsor_account TEXT NOT NULL,
  dba_account TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  client_id TEXT,
  client_name TEXT,
  handle_hint TEXT,
  member_account TEXT,
  member_handle TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  revoked_at INTEGER,
  revoked_by TEXT
);
-- At most one active link per connection and workspace.
CREATE UNIQUE INDEX chat_links_active ON chat_links (sponsor_account, credential_id, workspace) WHERE status = 'active';
CREATE INDEX chat_links_connection ON chat_links (credential_id, status);
CREATE INDEX chat_links_member ON chat_links (member_account, status);
CREATE INDEX chat_links_sponsor ON chat_links (sponsor_account, status);
