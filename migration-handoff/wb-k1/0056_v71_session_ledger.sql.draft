-- WP4: parent sessions can be observed out of order; only event/history rows require their session.
CREATE TABLE IF NOT EXISTS sf_session_ledger (
  session_uid TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL,
  parent_session_uid TEXT,
  project_key TEXT,
  stream_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  runtime_kind TEXT NOT NULL DEFAULT 'local_root'
    CHECK (runtime_kind IN ('local_root','local_headless','local_cli','lan_dsh','remote_ssh','cloud_agent')),
  placement_tier TEXT NOT NULL DEFAULT 'L0_local_root'
    CHECK (placement_tier IN ('L0_local_root','L1_local_headless','L2_local_cli','L3_lan_node','L4_remote_ssh','L5_cloud')),
  status TEXT NOT NULL DEFAULT 'opening'
    CHECK (status IN ('opening','active','idle','busy','blocked','closed','lost')),
  role TEXT,
  last_heartbeat_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_session_ledger_bot ON sf_session_ledger(bot_id);
CREATE INDEX IF NOT EXISTS idx_sf_session_ledger_project ON sf_session_ledger(project_key);
CREATE INDEX IF NOT EXISTS idx_sf_session_ledger_parent ON sf_session_ledger(parent_session_uid);
CREATE INDEX IF NOT EXISTS idx_sf_session_ledger_status ON sf_session_ledger(status);

CREATE TABLE IF NOT EXISTS sf_session_ledger_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_uid TEXT NOT NULL REFERENCES sf_session_ledger(session_uid),
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_session_ledger_events_uid ON sf_session_ledger_events(session_uid,id);

CREATE TABLE IF NOT EXISTS sf_session_placement_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_uid TEXT NOT NULL REFERENCES sf_session_ledger(session_uid),
  from_tier TEXT,
  to_tier TEXT NOT NULL,
  from_runtime TEXT,
  to_runtime TEXT NOT NULL,
  reason TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_session_placement_history_uid ON sf_session_placement_history(session_uid,id);