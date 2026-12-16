-- Personal chat feeds (spec/chat.md §9.1.1, src/chat/personal-feeds.ts): one person's notifications or a
-- search, over every workspace they are in. The token in a feed's URL is stored hashed. Times are Unix seconds.
CREATE TABLE personal_feeds (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  scope TEXT NOT NULL,              -- inbox | search
  query TEXT,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_read_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX personal_feeds_account ON personal_feeds (account_id, created_at);
