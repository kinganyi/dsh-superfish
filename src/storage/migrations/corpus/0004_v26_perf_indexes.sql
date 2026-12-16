-- SuperFish v2.6 Corpus DB Performance Index Migration (v3 -> v4):
-- 1. `ix_cseg_dialogue_host_sess` — covering partial index for the analyst-exclusion subtraction
--    rewrite of `getAnalysisOverview()` (kills 133k random table lookups).
-- 2. `ix_cseg_record_kind` — narrow covering index for the single `GROUP BY record_kind` scan that
--    replaced three independent `COUNT(*)` scans in `getStorageStats()`.
-- 3. `ix_cseg_fts_eligible` — partial index over FTS-eligible dialogue ids; turns
--    `checkFtsIntegrity()`'s 133k-row table scan (6.5 s) into an index-only count (~5 ms).
-- 4. `ix_cseg_host_sess_offset_live` — live-offset segment probes (`offset_space = 'live'`).
-- 5. `ix_cses_analyst_lookup` — sparse partial index for `isAnalystSessionId()` / analyst key sets.
-- 6. `ix_cses_last_event_at` — O(1) `MAX(last_event_at)` for corpus freshness checks.
-- 7. `ix_csrc_ingested_desc` — removes `USE TEMP B-TREE` from `reconcileManagedStorage()`'s
--    `ORDER BY last_ingested_at DESC LIMIT 1000`.
-- 8. ANALYZE — the missing `sqlite_stat1` was THE root cause of the planner regression
--    (1,275x slow triage pull). Measured build cost on the 503 MB production copy: ~3.1 s, once.
--
-- IDEMPOTENT & ZERO-REBUILD: `CREATE INDEX IF NOT EXISTS` + `ANALYZE` only.
-- `corpus_meta.schema_edition` is intentionally left untouched (no acceptance gate requires a bump).

CREATE INDEX IF NOT EXISTS ix_cseg_dialogue_host_sess
  ON corpus_segment (host, session_id) WHERE record_kind = 'dialogue' AND shadowed = 0;

CREATE INDEX IF NOT EXISTS ix_cseg_record_kind
  ON corpus_segment (record_kind);

CREATE INDEX IF NOT EXISTS ix_cseg_fts_eligible
  ON corpus_segment (id) WHERE record_kind = 'dialogue' AND shadowed = 0 AND length(fts_tokens) > 0;

CREATE INDEX IF NOT EXISTS ix_cseg_host_sess_offset_live
  ON corpus_segment (host, session_id) WHERE offset_space = 'live';

CREATE INDEX IF NOT EXISTS ix_cses_analyst_lookup
  ON corpus_session (is_analyst, host, session_id) WHERE is_analyst = 1;

CREATE INDEX IF NOT EXISTS ix_cses_last_event_at
  ON corpus_session (last_event_at DESC);

CREATE INDEX IF NOT EXISTS ix_csrc_ingested_desc
  ON corpus_source (last_ingested_at DESC);

ANALYZE;
