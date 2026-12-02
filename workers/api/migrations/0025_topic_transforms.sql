-- Per-topic model transforms through devicebasedauth.org (src/transforms.ts, DBA B17 VX10).
-- `sealed` holds the topic's private key, the enrollment poll URL and the credential, encrypted
-- with TRANSFORM_KEYS_SECRET (src/transform-keys.ts); nothing secret is stored in clear.
CREATE TABLE topic_transforms (
  topic TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  dba_account TEXT NOT NULL,
  state TEXT NOT NULL,              -- pending | active | denied | expired | revoked | needs_approval
  config TEXT NOT NULL,             -- JSON settings (transforms.ts TransformConfig)
  jkt TEXT NOT NULL,                -- thumbprint of the topic's public key
  sealed TEXT NOT NULL,
  enrollment_id TEXT,
  approval_url TEXT,
  enrollment_expires INTEGER,
  cid TEXT,
  exp INTEGER,                      -- credential expiry (epoch seconds)
  status_uri TEXT,
  status_idx INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX topic_transforms_account ON topic_transforms (account_id);
CREATE INDEX topic_transforms_renewal ON topic_transforms (state, exp);
