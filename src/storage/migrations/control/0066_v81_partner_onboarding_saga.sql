-- Control v81. The attempt number fences late port replies after recovery.
CREATE TABLE IF NOT EXISTS sf_partner_onboarding_sagas (
  saga_id               TEXT PRIMARY KEY NOT NULL,
  idempotency_key       TEXT NOT NULL UNIQUE,
  name                  TEXT NOT NULL,
  responsibility        TEXT NOT NULL,
  runtime_spec_json     TEXT NOT NULL CHECK (json_valid(runtime_spec_json) AND json_type(runtime_spec_json) = 'object'),
  project_key           TEXT NOT NULL,
  stream_id             TEXT,
  role                  TEXT,
  status                TEXT NOT NULL CHECK (status IN ('running','completed','cancelled','needs_recovery')),
  profile_step          TEXT NOT NULL DEFAULT 'pending' CHECK (profile_step IN ('pending','in_progress','succeeded','failed')),
  session_step          TEXT NOT NULL DEFAULT 'pending' CHECK (session_step IN ('pending','in_progress','succeeded','failed')),
  membership_step       TEXT NOT NULL DEFAULT 'pending' CHECK (membership_step IN ('pending','in_progress','succeeded','failed')),
  bot_id                TEXT,
  session_uid           TEXT,
  membership_id         TEXT,
  profile_attempts      INTEGER NOT NULL DEFAULT 0 CHECK (profile_attempts >= 0),
  session_attempts      INTEGER NOT NULL DEFAULT 0 CHECK (session_attempts >= 0),
  membership_attempts   INTEGER NOT NULL DEFAULT 0 CHECK (membership_attempts >= 0),
  profile_last_started_at    TEXT,
  session_last_started_at    TEXT,
  membership_last_started_at TEXT,
  profile_created_new    INTEGER CHECK (profile_created_new IN (0,1)),
  session_created_new    INTEGER CHECK (session_created_new IN (0,1)),
  membership_created_new INTEGER CHECK (membership_created_new IN (0,1)),
  error_code            TEXT,
  draft_text_to_restore TEXT,
  actor                 TEXT NOT NULL,
  on_behalf_of          TEXT NOT NULL,
  recorded_by           TEXT NOT NULL,
  delegation_ref        TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  completed_at          TEXT
);

CREATE TABLE IF NOT EXISTS sf_partner_saga_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  saga_id     TEXT NOT NULL REFERENCES sf_partner_onboarding_sagas(saga_id),
  step        TEXT NOT NULL CHECK (step IN ('profile','session','membership','saga')),
  event_kind  TEXT NOT NULL,
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_saga_events_by_saga ON sf_partner_saga_events(saga_id, id);
