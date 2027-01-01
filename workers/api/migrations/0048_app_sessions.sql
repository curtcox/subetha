-- Sessions of apps that people sign in to through the console (app-sessions.ts). `app` is the app's id in
-- the relay's configuration, NULL for any other token. The rest is the sign-in the session came from, which
-- it ends with: a token of this table, or a Google or GitHub sign-in with its session id at the provider.
ALTER TABLE tokens ADD COLUMN app TEXT;
ALTER TABLE tokens ADD COLUMN parent_token TEXT;
ALTER TABLE tokens ADD COLUMN signin_id TEXT;
ALTER TABLE tokens ADD COLUMN signin_session TEXT;
CREATE INDEX tokens_by_parent ON tokens(parent_token) WHERE parent_token IS NOT NULL;
CREATE INDEX tokens_by_signin ON tokens(signin_id) WHERE signin_id IS NOT NULL;
CREATE INDEX tokens_by_signin_session ON tokens(signin_session) WHERE signin_session IS NOT NULL;

-- One-time codes the console hands an app (60 seconds). Only the code's hash is kept.
CREATE TABLE app_session_codes (
  code_hash TEXT PRIMARY KEY,
  -- The id the session will have.
  token_id TEXT NOT NULL,
  app TEXT NOT NULL,
  account_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  parent_token TEXT,
  signin_id TEXT,
  signin_session TEXT,
  expires_at INTEGER NOT NULL
);
