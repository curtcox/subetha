-- SubEtha Chat bridges (docs/chat-bridge.md, spec/chat.md §5.2): a user-run MCP endpoint that
-- holds a chat device key of its own and encrypts and decrypts for an AI client linked to an
-- existing member (chat_links), so that client can read and post in end-to-end encrypted rooms
-- while the relay still sees only ciphertext.
--
-- A bridge is bound to one active chat link (link_id): the same verified devicebasedauth.org
-- connection (sponsor account, DBA account, connector record `credential_id`, OAuth client_id),
-- the same member, the same workspace. Its requests are signed with its device key and act as
-- that member, billed to the sponsor under the connection's caps; they stop when the link is
-- removed, the connection is revoked at devicebasedauth.org (status_uri/status_idx), the member
-- leaves, or the bridge is revoked. `grants` keeps the connection's resolved DBA grants from when
-- it asked, which the bridge's requests are held to.
--
-- status: pending (until expires_at, single use) → active (the member approved) → revoked; or denied.
CREATE TABLE chat_bridges (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  link_id TEXT NOT NULL,
  workspace TEXT NOT NULL,
  member_account TEXT NOT NULL,
  member_handle TEXT NOT NULL,
  sponsor_account TEXT NOT NULL,
  dba_account TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  client_id TEXT,
  client_name TEXT,
  device TEXT NOT NULL,
  name TEXT NOT NULL,
  endpoint TEXT,
  status_uri TEXT NOT NULL,
  status_idx INTEGER NOT NULL,
  grants TEXT NOT NULL,
  monthly_cap_micros INTEGER,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER,
  revoked_at INTEGER,
  revoked_by TEXT
);
-- A device key acts for at most one active bridge.
CREATE UNIQUE INDEX chat_bridges_device_active ON chat_bridges (device) WHERE status = 'active';
CREATE INDEX chat_bridges_link ON chat_bridges (link_id, status);
CREATE INDEX chat_bridges_member ON chat_bridges (member_account, status);
CREATE INDEX chat_bridges_sponsor ON chat_bridges (sponsor_account, status);
