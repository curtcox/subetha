-- P2PMFA guarded-line two-way voice bridge (docs/guarded-voice.md, docs/p2pmfa-dependencies.md).
-- User-owned provider credentials live in devicebasedauth.org and are referenced only via sealed
-- DBA credentials (never raw Twilio Account SIDs or Auth Tokens). Sessions store explicit state,
-- consent/announcement flags, fail-closed screening verdicts, prepaid holds, and replay keys;
-- never covert recordings, voiceprints, or stored third-party audio.

CREATE TABLE guarded_voice_credentials (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  dba_account TEXT NOT NULL,
  provider TEXT NOT NULL,             -- twilio
  link_id TEXT NOT NULL,              -- devicebasedauth.org provider link id (lnk_…)
  from_number TEXT NOT NULL,          -- E.164 caller ID on the user's provider account
  name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,                -- pending | active | denied | expired | revoked | needs_approval
  access TEXT NOT NULL,               -- JSON Access (audience, action, resource, budget, lifetime)
  jkt TEXT NOT NULL,
  sealed TEXT NOT NULL,               -- AES-GCM sealed private JWK + poll_url + credential
  enrollment_id TEXT,
  approval_url TEXT,
  enrollment_expires INTEGER,
  cid TEXT,
  exp INTEGER,                        -- credential expiry (epoch seconds)
  status_uri TEXT,
  status_idx INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX guarded_voice_credentials_account ON guarded_voice_credentials (account_id);
CREATE INDEX guarded_voice_credentials_renewal ON guarded_voice_credentials (state, exp);

CREATE TABLE guarded_voice_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  credential_id TEXT,
  topic TEXT,
  state TEXT NOT NULL,                -- created | announcing | consent_pending | screening | holding | joined | ended
  end_reason TEXT,
  caller_number TEXT NOT NULL,
  protected_number TEXT NOT NULL,
  from_number TEXT NOT NULL,
  conference_name TEXT NOT NULL,
  caller_call_sid TEXT,
  protected_call_sid TEXT,
  caller_leg_status TEXT,
  protected_leg_status TEXT,
  caller_seq INTEGER NOT NULL DEFAULT -1,
  protected_seq INTEGER NOT NULL DEFAULT -1,
  jurisdiction TEXT NOT NULL,
  announcement_text TEXT NOT NULL,
  announcement_caller_done INTEGER NOT NULL DEFAULT 0,
  announcement_protected_done INTEGER NOT NULL DEFAULT 0,
  consent_caller TEXT NOT NULL DEFAULT 'pending',
  consent_protected TEXT NOT NULL DEFAULT 'pending',
  screening_mode TEXT NOT NULL DEFAULT 'fail_closed',
  fail_closed_action TEXT NOT NULL DEFAULT 'hold',
  screening_status TEXT NOT NULL DEFAULT 'pending',
  screening_categories TEXT,
  recording_allowed INTEGER NOT NULL DEFAULT 0,
  voiceprints_allowed INTEGER NOT NULL DEFAULT 0,
  audio_storage_allowed INTEGER NOT NULL DEFAULT 0,
  max_duration_s INTEGER NOT NULL,
  hold_timeout_s INTEGER NOT NULL,
  hold_expires_at INTEGER,
  max_ends_at INTEGER,
  reservation_ref TEXT NOT NULL,
  reserved_micros INTEGER NOT NULL,
  settled_micros INTEGER,
  sku TEXT NOT NULL,
  per_minute_micros INTEGER NOT NULL,
  billed_minutes INTEGER NOT NULL DEFAULT 0,
  connected_at INTEGER,
  joined_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX guarded_voice_sessions_account ON guarded_voice_sessions (account_id, created_at);
CREATE INDEX guarded_voice_sessions_active ON guarded_voice_sessions (account_id, state);
CREATE INDEX guarded_voice_sessions_cred ON guarded_voice_sessions (credential_id, state);

CREATE TABLE guarded_voice_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT,
  time INTEGER NOT NULL
);
CREATE INDEX guarded_voice_events_session ON guarded_voice_events (session_id, id);

CREATE TABLE guarded_voice_webhooks (
  session_id TEXT NOT NULL,
  webhook_key TEXT NOT NULL,
  call_sid TEXT,
  seq_num INTEGER,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, webhook_key)
);
CREATE INDEX guarded_voice_webhooks_time ON guarded_voice_webhooks (received_at);
