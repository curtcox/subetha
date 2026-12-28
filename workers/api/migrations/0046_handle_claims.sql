-- A pending additional handle claim keeps the same billing reference across retries.
CREATE TABLE handle_claims (
  handle TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  ref TEXT NOT NULL UNIQUE,
  price_micros INTEGER NOT NULL,
  started_at INTEGER NOT NULL
);
CREATE INDEX handle_claims_by_account ON handle_claims(account_id);
CREATE INDEX handle_claims_by_age ON handle_claims(started_at);
