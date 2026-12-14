-- SuperFish v2.6 Control DB Performance Index Migration (v6 -> v7):
-- 1. Analyst recursion guard lookup (`sf_sessions WHERE is_analyst = 1`) -> sparse partial index
-- 2. Session list ordering & stream attribution lookups
-- 3. Distillation queue partial index (high_value AND undistilled, ordered by segment_id)
-- 4. Analysis batch item claim lookups (doc_id partial + status/item_key cover)
-- 5. Analysis batch recency ordering
-- 6. Timeline link sync recency, AI task decider lookups, function ops rollups, attention dedup
-- 7. ANALYZE so the query planner finally sees `sqlite_stat1` (root cause of the 1,000x planner
--    regression where `ix_cseg_kind_time` was chosen over the highly selective partial indexes).
--
-- IDEMPOTENT & ZERO-REBUILD: every statement below is `CREATE INDEX IF NOT EXISTS` or `ANALYZE`.
-- NEVER rebuilds a table, NEVER mutates rows.
--
-- ⚠️ `sf_meta.schema_edition` is INTENTIONALLY left at `v2.5-unified`:
--    `scripts/verify-v23-hardening.mjs`, `scripts/verify-v24-steering.mjs` and
--    `scripts/verify-phase-c-cognition.mjs` assert the exact string `v2.5-unified`, so bumping it
--    here would turn those acceptance gates red for a pure performance (index-only) release.

CREATE INDEX IF NOT EXISTS idx_sf_sessions_analyst
  ON sf_sessions (is_analyst, session_id, session_uid) WHERE is_analyst = 1;

CREATE INDEX IF NOT EXISTS idx_sf_sessions_status
  ON sf_sessions (status, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_sf_sessions_stream
  ON sf_sessions (stream_id) WHERE stream_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sf_triage_hv_undistilled
  ON sf_corpus_triage (segment_id ASC) WHERE verdict = 'high_value' AND distilled_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sf_abi_doc_claimed
  ON sf_analysis_batch_items (doc_id) WHERE doc_id IS NOT NULL AND status = 'claimed';

CREATE INDEX IF NOT EXISTS idx_sf_abi_item_status
  ON sf_analysis_batch_items (status, item_key);

CREATE INDEX IF NOT EXISTS idx_sf_analysis_batches_created
  ON sf_analysis_batches (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sf_timeline_links_session
  ON sf_timeline_links (session_uid, synced_at DESC);

CREATE INDEX IF NOT EXISTS idx_sf_ai_tasks_decider
  ON sf_ai_tasks (decider_id, status) WHERE decider_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sf_function_ops_fn_op
  ON sf_function_ops (function_id, op);

CREATE INDEX IF NOT EXISTS idx_sf_attention_dedup
  ON sf_attention (dedup_key, status, created_at DESC);

ANALYZE;
