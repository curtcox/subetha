-- Ingest sources (device-based-auth STATUS B17, VX4(b)): webhooks vendors send to subetha
-- (Standard Webhooks from Anthropic, OpenAI or anyone; GitHub), verified and republished as thin
-- events on one of the owner's topics. `secrets` is a JSON list, newest first (at most two during
-- a rotation); it is never returned by the API.
CREATE TABLE ingest_sources (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  topic TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  secrets TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_delivery_at INTEGER
);
CREATE INDEX ingest_sources_account ON ingest_sources(account_id);
