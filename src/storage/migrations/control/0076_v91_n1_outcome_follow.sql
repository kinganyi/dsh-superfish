-- Stage N1. The migrator owns user_version (0076); v91 is the feature label.
CREATE TABLE IF NOT EXISTS sf_outcome_requests (
  outcome_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES sf_projects(project_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK(length(trim(name)) > 0),
  spec TEXT NOT NULL,
  original_spec TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','review','blocked','done')),
  team_session_uids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(team_session_uids_json) = 'array'),
  accepted_version_id TEXT,
  nudge_count INTEGER NOT NULL DEFAULT 0 CHECK(typeof(nudge_count) = 'integer' AND nudge_count >= 0),
  block_reason TEXT,
  progress_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (outcome_id, accepted_version_id) REFERENCES sf_outcome_deliveries(outcome_id, delivery_id),
  CHECK ((status = 'done') = (accepted_version_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_sf_outcomes_project ON sf_outcome_requests(project_id, status, updated_at);

CREATE TABLE IF NOT EXISTS sf_outcome_deliveries (
  delivery_id TEXT PRIMARY KEY NOT NULL,
  outcome_id TEXT NOT NULL REFERENCES sf_outcome_requests(outcome_id) ON DELETE CASCADE,
  group_id TEXT NOT NULL,
  version_label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('image','video','audio','text','link','file')),
  title TEXT NOT NULL,
  uri TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  by_session_uid TEXT REFERENCES sf_sessions(session_uid) ON DELETE SET NULL,
  by_host_session_id TEXT,
  by_bot_name TEXT,
  source_kind TEXT NOT NULL,
  source_seq INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(outcome_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS idx_sf_outcome_versions ON sf_outcome_deliveries(outcome_id, created_at);

CREATE TABLE IF NOT EXISTS sf_outcome_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  outcome_id TEXT NOT NULL REFERENCES sf_outcome_requests(outcome_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('requirement','delivery','ask','progress','nudge','blocked','accept','pm_sort')),
  text TEXT NOT NULL,
  timecode_sec REAL CHECK(timecode_sec >= 0),
  is_revision INTEGER CHECK(is_revision IN (0,1)),
  target_uids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(target_uids_json) = 'array'),
  target_labels_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(target_labels_json) = 'array'),
  delivery_id TEXT,
  created_at TEXT NOT NULL,
  -- Stable provenance for all four turn outcomes, not just successful deliveries.
  source_session_uid TEXT,
  source_seq INTEGER,
  dispatch_json TEXT CHECK(json_type(dispatch_json) = 'array'),
  FOREIGN KEY (outcome_id, delivery_id) REFERENCES sf_outcome_deliveries(outcome_id, delivery_id),
  CHECK ((source_session_uid IS NULL) = (source_seq IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_sf_outcome_events ON sf_outcome_events(outcome_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sf_outcome_turn ON sf_outcome_events(outcome_id, source_session_uid, source_seq)
  WHERE source_seq IS NOT NULL;

CREATE TABLE IF NOT EXISTS sf_n1_session_exec_config (
  project_id TEXT NOT NULL REFERENCES sf_projects(project_id) ON DELETE CASCADE,
  session_uid TEXT NOT NULL REFERENCES sf_sessions(session_uid) ON DELETE CASCADE,
  role_title TEXT NOT NULL,
  location_group TEXT NOT NULL DEFAULT 'default' CHECK(location_group IN ('default','local','device')),
  device_id TEXT REFERENCES sf_runtime_nodes(node_id) ON DELETE RESTRICT,
  executor_kind TEXT NOT NULL DEFAULT 'dsh' CHECK(executor_kind IN ('dsh','codex','claude','custom')),
  executor_model TEXT NOT NULL,
  share_rule TEXT NOT NULL DEFAULT 'confirm_each' CHECK(share_rule IN ('confirm_each','selected_only','none')),
  CHECK ((location_group = 'device') = (device_id IS NOT NULL)),
  PRIMARY KEY(project_id, session_uid)
);
CREATE INDEX IF NOT EXISTS idx_sf_n1_config_session ON sf_n1_session_exec_config(session_uid);
CREATE INDEX IF NOT EXISTS idx_sf_n1_config_device ON sf_n1_session_exec_config(device_id);

CREATE TABLE IF NOT EXISTS sf_n1_project_settings (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES sf_projects(project_id) ON DELETE CASCADE,
  manager_session_uid TEXT REFERENCES sf_sessions(session_uid) ON DELETE SET NULL,
  max_nudge_rounds INTEGER NOT NULL DEFAULT 2 CHECK(typeof(max_nudge_rounds) = 'integer' AND max_nudge_rounds BETWEEN 0 AND 10)
);
