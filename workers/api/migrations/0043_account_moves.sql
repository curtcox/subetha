-- Moving topics between two accounts of one person (ACCOUNT_MOVE_PLAN.md).
-- A move is offered by the account that has the topics and accepted by the one that gets them.
CREATE TABLE account_moves (
  id TEXT PRIMARY KEY,
  from_account TEXT NOT NULL,
  to_account TEXT NOT NULL,
  state TEXT NOT NULL,              -- offered | paying | running | done | cancelled
  spec TEXT NOT NULL,               -- JSON MoveSpec: what moves
  plan_hash TEXT NOT NULL,          -- of the plan both sides saw
  price_micros INTEGER,             -- what the receiving account paid, once accepted
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,      -- of the offer
  accepted_at INTEGER,
  done_at INTEGER
);
CREATE INDEX account_moves_from ON account_moves(from_account);
CREATE INDEX account_moves_to ON account_moves(to_account);

-- The topics of accepted moves that haven't changed hands yet. A row is a lock on its topic.
CREATE TABLE account_move_items (
  topic TEXT PRIMARY KEY,
  move_id TEXT NOT NULL,
  claimed_at INTEGER                -- while a request is moving it
);
CREATE INDEX account_move_items_move ON account_move_items(move_id);

-- Someone proving again that an account is theirs, for one purpose: first the sign-in in progress
-- (saved is set), then the single-use confirmation it earned (id is its hash).
CREATE TABLE account_confirmations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  saved TEXT,
  expires_at INTEGER NOT NULL
);
