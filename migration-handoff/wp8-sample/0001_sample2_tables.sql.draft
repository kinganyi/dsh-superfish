-- Sample 2 backend slice — sample-2 persistence tables (draft, not a formal migration number).
-- Apply after the formal control migrations 0001..0051; every statement is idempotent
-- (CREATE TABLE IF NOT EXISTS) and matches `ensureSample2Schema(db)` in src/storage/placement-store.ts.

CREATE TABLE IF NOT EXISTS sf_s2_streams (
  stream_id   TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  stream_name TEXT NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_session_streams (
  session_uid  TEXT PRIMARY KEY,
  project_key  TEXT NOT NULL,
  project_name TEXT NOT NULL,
  stream_id    TEXT NOT NULL,
  stream_name  TEXT NOT NULL,
  session_title TEXT NOT NULL,
  session_role  TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_s2_bot_runtime (
  bot_id              TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  helmet_color        TEXT,
  session_uid         TEXT NOT NULL UNIQUE,
  device_id           TEXT NOT NULL,
  device_label        TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  agent_label         TEXT NOT NULL,
  model_label         TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('idle','running','standby','external_bridge')),
  current_task_text   TEXT NOT NULL DEFAULT '',
  runtime_source      TEXT NOT NULL DEFAULT 'peer_default' CHECK (runtime_source IN ('inherited','explicit','peer_default')),
  runtime_source_label TEXT NOT NULL DEFAULT '',
  location_hint       TEXT NOT NULL DEFAULT '',
  responsibility      TEXT NOT NULL DEFAULT '',
  context_role        TEXT NOT NULL DEFAULT 'peer' CHECK (context_role IN ('lead','peer','pm','member')),
  sort_order          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_runtime_devices (
  device_id    TEXT PRIMARY KEY,
  device_label TEXT NOT NULL,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_runtime_agents (
  agent_id      TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL,
  agent_label   TEXT NOT NULL,
  models_json   TEXT NOT NULL CHECK (json_valid(models_json)),
  default_model TEXT NOT NULL,
  sort_order    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_session_runtime_overrides (
  session_uid   TEXT PRIMARY KEY,
  device_id     TEXT NOT NULL,
  device_label  TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  agent_label   TEXT NOT NULL,
  model_label   TEXT NOT NULL,
  runtime_source TEXT NOT NULL DEFAULT 'explicit' CHECK (runtime_source = 'explicit'),
  updated_at    TEXT NOT NULL,
  updated_by    TEXT NOT NULL DEFAULT 'owner'
);

CREATE TABLE IF NOT EXISTS sf_forward_records (
  forward_id        TEXT PRIMARY KEY,
  request_id        TEXT NOT NULL UNIQUE,
  kind              TEXT NOT NULL CHECK (kind IN ('to_peer','to_session','cross_tool')),
  source_label      TEXT NOT NULL,
  source_session_uid TEXT,
  text              TEXT NOT NULL,
  note              TEXT,
  target_bot_id     TEXT,
  target_session_uid TEXT,
  immediate_send    INTEGER NOT NULL DEFAULT 0 CHECK (immediate_send IN (0,1)),
  mode              TEXT NOT NULL CHECK (mode IN ('sent_to_peer','placed_in_draft','sent_to_session','copy_card')),
  draft_text        TEXT,
  copy_markdown     TEXT,
  open_session_url  TEXT,
  delivery_count    INTEGER NOT NULL DEFAULT 0 CHECK (delivery_count >= 0),
  receipt_message   TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_forward_records_created ON sf_forward_records (created_at DESC);

CREATE TABLE IF NOT EXISTS sf_forward_drafts (
  target_session_uid TEXT PRIMARY KEY,
  draft_text    TEXT NOT NULL,
  request_id    TEXT NOT NULL,
  source_label  TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_bot_provision_sagas (
  client_request_id TEXT PRIMARY KEY,
  project_key       TEXT NOT NULL,
  name              TEXT NOT NULL,
  responsibility    TEXT NOT NULL,
  device_id         TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  model             TEXT,
  status            TEXT NOT NULL CHECK (status IN ('running','succeeded','failed')),
  steps_json        TEXT NOT NULL CHECK (json_valid(steps_json)),
  bot_id            TEXT,
  session_uid       TEXT,
  membership_id     TEXT,
  error             TEXT,
  attempt_count     INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_s2_steering_state (
  project_key  TEXT PRIMARY KEY,
  unread_count INTEGER NOT NULL DEFAULT 0,
  todo_count   INTEGER NOT NULL DEFAULT 0,
  member_count INTEGER NOT NULL DEFAULT 0,
  hop_blocked  INTEGER NOT NULL DEFAULT 0 CHECK (hop_blocked IN (0,1)),
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_s2_steering_messages (
  message_id        TEXT PRIMARY KEY,
  project_key       TEXT NOT NULL,
  author            TEXT NOT NULL,
  text              TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  source_session_uid TEXT,
  source_label      TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('discussion','todo')),
  sort_order        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_s2_seat_assignments (
  assignment_id TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  bot_id        TEXT NOT NULL,
  session_uid   TEXT,
  membership_id TEXT NOT NULL,
  seat_key      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (project_id, seat_key)
);

CREATE TABLE IF NOT EXISTS sf_s2_seed_meta (
  seed_key  TEXT PRIMARY KEY,
  seeded_at TEXT NOT NULL
);
