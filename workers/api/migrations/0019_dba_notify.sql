-- subetha:notify (PLAN D5): a devicebasedauth.org device registers its own Web Push endpoint
-- (a static web app's service worker) and subscribes it to topics within its grants. The endpoint
-- belongs to that device ("dba:<id>") and is deleted when the device deletes it, when its DBA
-- credential is revoked, when the account unlinks DBA, or when the push service answers 404/410.
ALTER TABLE endpoints ADD COLUMN owner_device TEXT;
CREATE INDEX endpoints_owner_device ON endpoints(owner_device) WHERE owner_device IS NOT NULL;
-- dba_status_uri / dba_status_idx (0017) now also hold the revocation status-list entry of the
-- latest credential a "dba:<id>" device presented, so its endpoints can be checked offline.
