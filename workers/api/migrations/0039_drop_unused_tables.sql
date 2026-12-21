-- Drop two tables nothing uses (^drop-stripe-events, the owner's decision of 2026-12-21):
-- stripe_events (0001_init.sql) was never queried, and device_codes (0003_metering.sql) was never
-- written; its only use was the daily cleanup in cron.ts.
DROP TABLE IF EXISTS stripe_events;
DROP TABLE IF EXISTS device_codes;
