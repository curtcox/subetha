-- Site events (device-based-auth STATUS B11 J7): the latest events.consent devicebasedauth.org sent
-- for the subetha account linked to a DBA account. `types` is a JSON list of subetha's own types;
-- `version` (ms) only grows. A publish-token refusal empties `types` and keeps `version`.
CREATE TABLE site_event_consent (
  account_id TEXT PRIMARY KEY,
  dba_account TEXT NOT NULL,
  types TEXT NOT NULL,
  version INTEGER NOT NULL
);
