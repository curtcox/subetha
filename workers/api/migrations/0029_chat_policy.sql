-- SubEtha Chat policies (spec/chat.md §6, CHAT_PLAN.md §7): the operator layer. Workspace and
-- channel layers and members' consent live in each WorkspaceDO. A row here overrides the
-- registry default for one mechanism on this relay; `forbid` is the kill switch.
CREATE TABLE chat_operator_policy (
  mechanism TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  reason TEXT,
  set_at INTEGER NOT NULL
);

CREATE TABLE chat_operator_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mechanism TEXT NOT NULL,
  state TEXT,
  reason TEXT,
  time INTEGER NOT NULL
);
