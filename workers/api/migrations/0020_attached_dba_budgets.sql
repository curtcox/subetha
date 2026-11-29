-- An attached signing key must retain the budget and expiry of the credential that approved it.
-- NULL expiry identifies legacy attachments: they must be attached again with a current DBA
-- credential before they can act. No keys or account data are deleted.
ALTER TABLE devices ADD COLUMN dba_monthly_cap_micros INTEGER;
ALTER TABLE devices ADD COLUMN dba_expires_at INTEGER;
