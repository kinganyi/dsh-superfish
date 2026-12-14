-- SuperFish v2.9 Control DB — function outcome ledger & per-revision boundary snapshots (v10 -> v11).
--
-- Closes the observed -> scorecard -> revision loop:
--   1. `sf_function_outcome_samples` is the append-only ledger of REAL execution outcomes. Each
--      row belongs to a concrete revision (live or candidate trial) and optionally carries an
--      `execution_id` idempotency key, UNIQUE per revision. SQLite treats NULLs as distinct, so
--      the uniqueness is enforced by a partial unique index (rows without execution_id may repeat).
--      The revision's `observed_json` / `utility_json` remain the bounded summary derived from
--      this ledger (`appendOutcome` / `computeUtility`).
--   2. Per-revision boundary snapshots (`covers_json` / `does_not_cover_json` /
--      `boundary_snapshot_at`) make rollback honest: a revision can only be restored when it was
--      published with a recorded snapshot (`boundary_snapshot_at IS NOT NULL`). Legacy rows default
--      to '[]' + NULL -> evidence insufficient, not silently treated as an empty boundary.
--
-- IDEMPOTENT & NON-DESTRUCTIVE: additive table/index/columns only; no existing row is rewritten.

CREATE TABLE IF NOT EXISTS sf_function_outcome_samples (
  sample_id    TEXT PRIMARY KEY,
  function_id  TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  revision_id  TEXT NOT NULL REFERENCES sf_function_revisions (revision_id) ON DELETE CASCADE,
  success      INTEGER NOT NULL CHECK (success IN (0, 1)),
  note         TEXT NOT NULL DEFAULT '',
  source       TEXT NOT NULL DEFAULT 'tool' CHECK (source IN ('tool', 'api', 'manual', 'trial', 'legacy')),
  actor_kind   TEXT NOT NULL,
  actor_id     TEXT NOT NULL,
  execution_id TEXT,
  observed_at  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_func_outcomes_rev_observed
  ON sf_function_outcome_samples (revision_id, observed_at);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sf_func_outcomes_exec
  ON sf_function_outcome_samples (revision_id, execution_id)
  WHERE execution_id IS NOT NULL;

ALTER TABLE sf_function_revisions ADD COLUMN covers_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(covers_json));
ALTER TABLE sf_function_revisions ADD COLUMN does_not_cover_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(does_not_cover_json));
ALTER TABLE sf_function_revisions ADD COLUMN boundary_snapshot_at TEXT;
