-- An account that was brought into another one is closed (ACCOUNT_MOVE_PLAN.md §6). Its row, receipts
-- and history stay; merged_into says which account it is part of now.
ALTER TABLE accounts ADD COLUMN merged_into TEXT;
CREATE INDEX accounts_merged ON accounts(merged_into) WHERE merged_into IS NOT NULL;
