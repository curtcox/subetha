-- Which devicebasedauth.org account signed in to get this token: set on console sign-in sessions,
-- NULL on API tokens people make. Signing out, and unlinking that account, end the session.
ALTER TABLE tokens ADD COLUMN signin_dba_account TEXT;
UPDATE tokens SET signin_dba_account = COALESCE((SELECT dba_account FROM dba_links WHERE dba_links.account_id = tokens.account_id), 'unknown')
  WHERE name = 'Console sign-in (devicebasedauth.org)';
