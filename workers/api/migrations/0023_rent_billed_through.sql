-- Rent is billed in arrears once a period (default weekly) instead of daily (device-based-auth
-- STATUS B11 J5 pricing audit: one ledger charge writes ~14 rows, more than a device-day's rent).
-- Each account and DBA device records when it was last billed; NULL means "billed through
-- yesterday" (the daily schedule that ran before this migration).
ALTER TABLE accounts ADD COLUMN rent_billed_through INTEGER;
ALTER TABLE devices ADD COLUMN rent_billed_through INTEGER;
