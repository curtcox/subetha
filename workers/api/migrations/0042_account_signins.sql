-- The Google and GitHub sign-ins (or organizations) that open an account: any number of them, where
-- accounts.clerk_id held one. That column isn't read or written any more; SQLite can't drop a UNIQUE one.
CREATE TABLE account_signins (
  signin_id TEXT PRIMARY KEY,         -- the provider's user or organization id
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT,                          -- what tells it apart, such as "GitHub (me@example.com)"
  added_at INTEGER NOT NULL
);
CREATE INDEX account_signins_account ON account_signins(account_id, added_at);
INSERT INTO account_signins (signin_id, account_id, name, added_at)
  SELECT clerk_id, id, email, created_at FROM accounts WHERE clerk_id IS NOT NULL;
