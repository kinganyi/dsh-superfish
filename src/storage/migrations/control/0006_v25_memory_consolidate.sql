-- @disable-foreign-keys
-- SuperFish v2.5 Control DB Memory Consolidation Migration:
-- 1. Losslessly rebuild `sf_analysis_batches` to allow `memory_consolidate` group_kind
--    while preserving all existing rows and child rows in `sf_corpus_triage` / `sf_analysis_batch_items`
-- 2. Stamp `sf_meta.schema_edition` = 'v2.5-unified'

CREATE TABLE sf_analysis_batches_v25_new (
  batch_id            TEXT PRIMARY KEY,
  group_kind          TEXT NOT NULL
                      CHECK (group_kind IN ('vault_analysis', 'corpus_triage', 'corpus_distill', 'memory_consolidate')),
  stage               INTEGER NOT NULL DEFAULT 1 CHECK (stage IN (1, 2)),
  cursor_start        INTEGER NOT NULL DEFAULT 0,
  cursor_end          INTEGER NOT NULL DEFAULT 0,
  item_count          INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'running', 'done', 'failed')),
  analyst_session_uid TEXT,
  kept_count          INTEGER NOT NULL DEFAULT 0,
  junk_count          INTEGER NOT NULL DEFAULT 0,
  proposals_created   INTEGER NOT NULL DEFAULT 0,
  summary_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

INSERT INTO sf_analysis_batches_v25_new (
  batch_id, group_kind, stage, cursor_start, cursor_end, item_count, status,
  analyst_session_uid, kept_count, junk_count, proposals_created, summary_json,
  created_at, updated_at
)
SELECT
  batch_id, group_kind, stage, cursor_start, cursor_end, item_count, status,
  analyst_session_uid, kept_count, junk_count, proposals_created, summary_json,
  created_at, updated_at
FROM sf_analysis_batches;

DROP TABLE sf_analysis_batches;
ALTER TABLE sf_analysis_batches_v25_new RENAME TO sf_analysis_batches;

CREATE INDEX idx_sf_analysis_batches_group
  ON sf_analysis_batches (group_kind, status, created_at DESC);

UPDATE sf_meta
SET value = 'v2.5-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
