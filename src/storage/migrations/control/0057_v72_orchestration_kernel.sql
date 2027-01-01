-- WP4: a run and its dependency graph are inserted in one short transaction.
CREATE TABLE IF NOT EXISTS sf_orch_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  requester_actor TEXT NOT NULL CHECK (length(trim(requester_actor)) > 0),
  on_behalf_of TEXT NOT NULL CHECK (length(trim(on_behalf_of)) > 0),
  recorded_by TEXT NOT NULL CHECK (length(trim(recorded_by)) > 0),
  delegation_ref TEXT NOT NULL CHECK (length(trim(delegation_ref)) > 0),
  policy_json TEXT CHECK (policy_json IS NULL OR json_valid(policy_json)),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','paused','completed','failed','cancelled')),
  budget_cap REAL CHECK (budget_cap IS NULL OR budget_cap >= 0),
  budget_spent REAL NOT NULL DEFAULT 0 CHECK (budget_spent >= 0),
  stop_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_orch_steps (
  step_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES sf_orch_runs(run_id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  target_session_uid TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(depends_on_json) AND json_type(depends_on_json) = 'array'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','ready','leased','running','succeeded','failed','skipped','cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  lease_owner TEXT,
  lease_expires_at TEXT,
  input_json TEXT,
  output_json TEXT,
  error_code TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_sf_orch_steps_run_status ON sf_orch_steps(run_id,status);
CREATE INDEX IF NOT EXISTS idx_sf_orch_steps_run_seq ON sf_orch_steps(run_id,seq,step_id);