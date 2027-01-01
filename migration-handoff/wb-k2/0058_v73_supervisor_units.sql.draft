-- WP4: one active handle per unit, one renewable leadership lease per control DB.
CREATE TABLE IF NOT EXISTS sf_sup_units (
  unit_id TEXT PRIMARY KEY NOT NULL,
  adapter_kind TEXT NOT NULL CHECK (adapter_kind IN ('local_session','headless','external_cli','remote_transport')),
  desired_state TEXT NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running','stopped','paused')),
  status TEXT NOT NULL CHECK (status IN ('registered','starting','running','idle','draining','restarting','stopped','failed','circuit_open')),
  spec_json TEXT NOT NULL CHECK (json_valid(spec_json)),
  restart_count INTEGER NOT NULL DEFAULT 0 CHECK (restart_count >= 0),
  max_restarts INTEGER NOT NULL DEFAULT 3 CHECK (max_restarts >= 0),
  backoff_base_ms INTEGER NOT NULL DEFAULT 1000 CHECK (backoff_base_ms > 0),
  next_retry_at INTEGER,
  drain_deadline INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sf_sup_units_due ON sf_sup_units(status, next_retry_at);

CREATE TABLE IF NOT EXISTS sf_sup_handles (
  handle_id TEXT PRIMARY KEY NOT NULL,
  unit_id TEXT NOT NULL REFERENCES sf_sup_units(unit_id),
  pid INTEGER,
  session_uid TEXT,
  started_at TEXT NOT NULL,
  stopped_at TEXT,
  exit_code INTEGER,
  adapter_meta_json TEXT CHECK (adapter_meta_json IS NULL OR json_valid(adapter_meta_json))
);
CREATE UNIQUE INDEX IF NOT EXISTS sf_sup_handles_live ON sf_sup_handles(unit_id) WHERE stopped_at IS NULL;
CREATE INDEX IF NOT EXISTS sf_sup_handles_history ON sf_sup_handles(unit_id, started_at);

CREATE TABLE IF NOT EXISTS sf_sup_leadership (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  supervisor_id TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch >= 1)
);