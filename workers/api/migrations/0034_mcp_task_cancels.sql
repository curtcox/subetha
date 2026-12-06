-- MCP tasks (MCP_PLAN.md phase 5): a task's id is a sealed record of its wait, so nothing is stored
-- per task. Only cancellations are, keyed by a digest of the task id, until the task would have
-- expired anyway.
CREATE TABLE mcp_task_cancels (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE INDEX mcp_task_cancels_expires ON mcp_task_cancels (expires_at);
