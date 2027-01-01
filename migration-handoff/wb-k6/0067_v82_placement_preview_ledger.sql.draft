-- Control v82. Previews describe choices, never current runtime configuration.
CREATE TABLE IF NOT EXISTS sf_placement_previews (
  preview_token  TEXT PRIMARY KEY NOT NULL,
  scope_key      TEXT NOT NULL,
  selection_hash TEXT NOT NULL,
  mode           TEXT NOT NULL CHECK (mode IN ('session_override','bot_default')),
  payload_json   TEXT NOT NULL CHECK (json_valid(payload_json)),
  status         TEXT NOT NULL CHECK (status IN ('active','superseded','expired','consumed')),
  created_at_ms  INTEGER NOT NULL,
  expires_at_ms  INTEGER NOT NULL CHECK (expires_at_ms >= created_at_ms)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_placement_one_active_preview
  ON sf_placement_previews(scope_key) WHERE status = 'active';

-- A pending receipt is not a successful switch. A crash after consumption may
-- leave one pending; reconcile it with the runtime rather than replaying a token.
CREATE TABLE IF NOT EXISTS sf_placement_changes (
  change_id     TEXT PRIMARY KEY NOT NULL,
  preview_token TEXT NOT NULL REFERENCES sf_placement_previews(preview_token),
  session_uid   TEXT NOT NULL,
  mode          TEXT NOT NULL CHECK (mode IN ('session_override','bot_default')),
  from_json     TEXT NOT NULL CHECK (json_valid(from_json)),
  to_json       TEXT NOT NULL CHECK (json_valid(to_json)),
  applied_ok    INTEGER NOT NULL CHECK (applied_ok IN (0,1)),
  note          TEXT,
  actor         TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  audit_json    TEXT CHECK (audit_json IS NULL OR json_valid(audit_json)),
  UNIQUE (preview_token, session_uid)
);
