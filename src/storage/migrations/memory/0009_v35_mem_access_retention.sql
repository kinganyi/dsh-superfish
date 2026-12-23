-- SuperFish Wave2 Y-01 Memory DB — bounded mem_access telemetry (memory v8 -> v9).
--
-- Additive, forward-only migration:
--   * `idx_mem_access_ts` supports rolling retention/cutoff and newest-first inspection.
--   * `mem_access_rollup` is the permanent count/summary ledger. Rows older than the retention
--     window are aggregated here and only then deleted from `mem_access` in the same transaction.
--   * `mem_access_retention_state` records the retention policy version and the last atomic
--     batch accounting so the rolling maintenance is auditable and resumable.
--
-- Core audit/provenance is NOT touched: mem_admissions / mem_admission_edits / mem_entries /
-- mem_utility / sf_events / sf_audit are separate tables and no trigger or row here modifies them.
-- `mem_utility` counters and `access_count` were already updated when the access happened; the
-- rollup only replaces per-event telemetry after its retention window, keeping exact per-day /
-- per-entry / per-actor / per-session / per-action counts plus first/last timestamps and trace
-- samples. Rollback: keep a pre-upgrade backup; reverting the binary leaves the additive tables
-- and index harmless. Deleted legacy detail rows cannot be reconstructed individually — restore
-- the backup to recover them; rollup rows are never deleted by retention.
--
-- DB-Y1: ai_delegation_json gets write guards for malformed JSON. Existing rows are untouched
-- (m4 reads via parseJsonSafe), so a legacy malformed value cannot block this migration.

CREATE INDEX IF NOT EXISTS idx_mem_access_ts ON mem_access (ts DESC);

CREATE TABLE IF NOT EXISTS mem_access_rollup (
  bucket_day     TEXT NOT NULL,
  entry_id       TEXT NOT NULL,
  actor_kind     TEXT NOT NULL,
  actor_id       TEXT NOT NULL,
  session_uid    TEXT NOT NULL DEFAULT '',
  action         TEXT NOT NULL,
  access_count   INTEGER NOT NULL CHECK (access_count > 0),
  first_ts       TEXT NOT NULL,
  last_ts        TEXT NOT NULL,
  first_trace_id TEXT NOT NULL DEFAULT '',
  last_trace_id  TEXT NOT NULL DEFAULT '',
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (bucket_day, entry_id, actor_kind, actor_id, session_uid, action)
);
CREATE INDEX IF NOT EXISTS idx_mem_access_rollup_entry_day
  ON mem_access_rollup (entry_id, bucket_day DESC);
CREATE INDEX IF NOT EXISTS idx_mem_access_rollup_day_actor
  ON mem_access_rollup (bucket_day DESC, actor_kind, actor_id);

CREATE TABLE IF NOT EXISTS mem_access_retention_state (
  singleton      INTEGER PRIMARY KEY CHECK (singleton = 1),
  policy_version INTEGER NOT NULL CHECK (policy_version >= 1),
  last_run_at    TEXT,
  last_cutoff_ts TEXT,
  batches_run    INTEGER NOT NULL DEFAULT 0 CHECK (batches_run >= 0),
  rows_rolled_up INTEGER NOT NULL DEFAULT 0 CHECK (rows_rolled_up >= 0),
  rows_deleted   INTEGER NOT NULL DEFAULT 0 CHECK (rows_deleted >= 0),
  updated_at     TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_mem_admissions_ai_delegation_json_bi
BEFORE INSERT ON mem_admissions
WHEN NEW.ai_delegation_json IS NOT NULL AND json_valid(NEW.ai_delegation_json) <> 1
BEGIN
  SELECT RAISE(ABORT, 'mem_admissions.ai_delegation_json must be valid JSON');
END;
CREATE TRIGGER IF NOT EXISTS trg_mem_admissions_ai_delegation_json_bu
BEFORE UPDATE OF ai_delegation_json ON mem_admissions
WHEN NEW.ai_delegation_json IS NOT NULL AND json_valid(NEW.ai_delegation_json) <> 1
BEGIN
  SELECT RAISE(ABORT, 'mem_admissions.ai_delegation_json must be valid JSON');
END;

ANALYZE;
