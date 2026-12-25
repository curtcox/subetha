-- Who holds each @handle/ prefix (ACCOUNT_MOVE_PLAN.md §4). An account can hold several: its own,
-- which is accounts.handle, and ones that moved to it from another account.
CREATE TABLE handles (
  handle TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  added_at INTEGER NOT NULL
);
CREATE INDEX handles_account ON handles(account_id);
INSERT INTO handles (handle, account_id, added_at) SELECT handle, id, created_at FROM accounts WHERE handle IS NOT NULL;

-- The account's own handle, after it moved to another account: @me/ still means it here.
ALTER TABLE accounts ADD COLUMN former_handle TEXT;
