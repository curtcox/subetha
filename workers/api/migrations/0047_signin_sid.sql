-- The session id (sid) devicebasedauth.org gives a sign-in made with a device, so its sessions.revoked
-- event can end the console session that device opened. NULL when the sign-in names none.
ALTER TABLE tokens ADD COLUMN signin_dba_sid TEXT;
CREATE INDEX tokens_by_signin_sid ON tokens(signin_dba_sid) WHERE signin_dba_sid IS NOT NULL;
ALTER TABLE dba_signin_choices ADD COLUMN dba_sid TEXT;
