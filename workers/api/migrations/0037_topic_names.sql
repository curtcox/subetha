-- Global topic names (`subetha.us/doorbell`): who owns each, what it's for sale at, and a purchase in
-- progress (NAMES_PLAN.md, src/names.ts). Times are Unix milliseconds, money is µ$.
CREATE TABLE topic_names (
  name TEXT PRIMARY KEY,
  owner_account_id TEXT,            -- NULL only while its first purchase is in progress
  bought_at INTEGER,
  paid_micros INTEGER,
  ask_micros INTEGER,               -- for sale at this price; NULL: not for sale
  -- A purchase in progress: the buyer, its charge's ref, the price, the seller (NULL: subetha.us) and when it began.
  buyer TEXT,
  purchase_ref TEXT,
  purchase_micros INTEGER,
  seller TEXT,
  purchase_at INTEGER
);
CREATE INDEX topic_names_owner ON topic_names (owner_account_id);
CREATE INDEX topic_names_ask ON topic_names (ask_micros) WHERE ask_micros IS NOT NULL;
CREATE INDEX topic_names_purchase ON topic_names (purchase_at) WHERE purchase_ref IS NOT NULL;
-- Every completed sale.
CREATE TABLE topic_name_sales (
  ref TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  seller TEXT,                      -- NULL: subetha.us
  buyer TEXT NOT NULL,
  price_micros INTEGER NOT NULL,
  fee_micros INTEGER NOT NULL,      -- subetha.us's part of a resale
  at INTEGER NOT NULL
);
CREATE INDEX topic_name_sales_name ON topic_name_sales (name, at);
