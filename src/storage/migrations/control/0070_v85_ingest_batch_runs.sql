-- K8 control handoff. scan_pending distinguishes a preview still being enumerated
-- without expanding the frozen processing-state vocabulary.
CREATE TABLE IF NOT EXISTS sf_ingest_batch_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  label TEXT,
  root_dirs_json TEXT NOT NULL,
  preview_files_json TEXT NOT NULL DEFAULT '[]',
  scan_pending INTEGER NOT NULL DEFAULT 0 CHECK (scan_pending IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN (
    'preview_ready', 'running', 'pausing', 'paused', 'stopped_by_budget',
    'ready_for_selection', 'committing', 'committed', 'partially_committed', 'cancelled'
  )),
  budget_cap_tokens INTEGER CHECK (budget_cap_tokens >= 0),
  spent_tokens INTEGER NOT NULL DEFAULT 0 CHECK (spent_tokens >= 0),
  total_files INTEGER NOT NULL DEFAULT 0 CHECK (total_files >= 0),
  skipped_files INTEGER NOT NULL DEFAULT 0 CHECK (skipped_files BETWEEN 0 AND total_files),
  processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0),
  scope_hash TEXT,
  stop_reason TEXT,
  commit_batch_token TEXT UNIQUE,
  -- Successes live in the append-only ledger. Keep failure IDs even for zero-write attempts.
  commit_receipts_json TEXT NOT NULL DEFAULT '[]',
  actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  on_behalf_of TEXT NOT NULL CHECK (length(trim(on_behalf_of)) > 0),
  recorded_by TEXT NOT NULL CHECK (length(trim(recorded_by)) > 0),
  delegation_ref TEXT NOT NULL CHECK (length(trim(delegation_ref)) > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (scan_pending = 0 OR status = 'preview_ready')
);

CREATE TABLE IF NOT EXISTS sf_ingest_commit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES sf_ingest_batch_runs(run_id),
  batch_token TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('material','memory')),
  -- One downstream object cannot be owned (and revoked) by two different batches.
  committed_ref_id TEXT NOT NULL UNIQUE,
  content_sha256 TEXT,
  revoked_at TEXT,
  revoke_note TEXT,
  revoke_claim TEXT,
  UNIQUE (batch_token, candidate_id),
  UNIQUE (run_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS idx_sf_ingest_commit_run_batch
  ON sf_ingest_commit_ledger(run_id, batch_token, revoked_at);
