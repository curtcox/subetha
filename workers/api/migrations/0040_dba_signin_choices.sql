-- A first sign-in with devicebasedauth.org asks before it creates an account: the person may have
-- one already, under another devicebasedauth.org account. The verified DBA account waits here, by
-- the hash of a single-use ticket the browser holds, until they choose; unused rows expire.
CREATE TABLE dba_signin_choices (
  ticket_hash TEXT PRIMARY KEY,
  dba_account TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
