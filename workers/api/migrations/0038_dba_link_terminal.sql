-- Terminal and device-credential DBA linking (^dba-link-terminal):
-- mode: 'console' (browser redirect to /console/#dba-callback=1), 'terminal' (server captures the
-- OIDC callback so a CLI/terminal can poll /v1/dba/link/finish without opening the console), or
-- 'device' (single-use link_code redeemed by a DBA device credential holding subetha:account:link).
ALTER TABLE dba_link_states ADD COLUMN mode TEXT NOT NULL DEFAULT 'console';
ALTER TABLE dba_link_states ADD COLUMN callback_code TEXT;
ALTER TABLE dba_link_states ADD COLUMN callback_error TEXT;
ALTER TABLE dba_link_states ADD COLUMN callback_at INTEGER;
