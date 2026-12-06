-- MCP elicitation (MCP_PLAN.md phase 4): a publish through /mcp quoted above this many
-- micro-dollars asks the person to confirm first, when their AI client can ask. NULL = the
-- default ($0.05).
ALTER TABLE accounts ADD COLUMN mcp_confirm_above_micros INTEGER;
