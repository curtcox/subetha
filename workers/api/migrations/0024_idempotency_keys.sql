-- Idempotency-Key for billable POSTs outside publish (device-based-auth spec/conventions.md, B11
-- J8): POST /v1/endpoints (its verification message) and POST /v1/endpoints/:id/test. Publish
-- keeps its own per-topic table in TopicDO. A row with NULL status is a request in flight.
CREATE TABLE idempotency_keys (
  account_id TEXT NOT NULL,
  key TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  status INTEGER,
  response TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);
