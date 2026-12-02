-- devicebasedauth.org credentials for `as_me` endpoints (src/as-me.ts, DBA B17 VX11): a webhook
-- endpoint that posts as the owner to Teams, Google Chat, a GitHub issue, Outlook or Gmail through
-- DBA's grant-enforcing vendor proxy. `sealed` holds the endpoint's private key, the enrollment
-- poll URL and the credential, encrypted like topic_transforms (src/transform-keys.ts).
CREATE TABLE endpoint_credentials (
  endpoint_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  dba_account TEXT NOT NULL,
  state TEXT NOT NULL,              -- pending | active | denied | expired | needs_approval
  access TEXT NOT NULL,             -- JSON Access (audience, action, resource, limit, lifetime)
  jkt TEXT NOT NULL,
  sealed TEXT NOT NULL,
  enrollment_id TEXT,
  approval_url TEXT,
  enrollment_expires INTEGER,
  cid TEXT,
  exp INTEGER,                      -- credential expiry (epoch seconds)
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX endpoint_credentials_account ON endpoint_credentials (account_id);
CREATE INDEX endpoint_credentials_renewal ON endpoint_credentials (state, exp);
