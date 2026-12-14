-- SuperFish v2.6 Memory DB Performance Index Migration (v5 -> v6):
-- 1. `listMemories()` had no `(status, updated_at DESC)` index -> every call built a TEMP B-TREE over
--    all memory entries (244 ms cold). This index removes the sort entirely.
-- 2. AI-visible memory feed (`status = 'active' AND ai_visible = 1 ORDER BY updated_at DESC`).
-- 3. Vault document recency ordering (`vault_doc ORDER BY updated_at DESC`).
-- 4. Broken-link counting on `vault_doc` cards (`vault_link (doc_id, resolution)`).
-- 5. Revision-scoped broken-link scans (`vault_link (version_id, resolution)`).
-- 6. Evolution inbox outcome signal recency (`mem_outcome_signals ORDER BY created_at DESC`).
-- 7. ANALYZE for real planner statistics.
--
-- IDEMPOTENT & ZERO-REBUILD: `CREATE INDEX IF NOT EXISTS` + `ANALYZE` only, never a table rebuild.
-- `mem_meta.schema_edition` is intentionally left untouched (no acceptance gate requires a bump).

CREATE INDEX IF NOT EXISTS idx_mem_entries_status_updated
  ON mem_entries (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_mem_entries_active_ai_updated
  ON mem_entries (status, ai_visible, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_vault_doc_updated
  ON vault_doc (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_vault_link_doc_res
  ON vault_link (doc_id, resolution);

CREATE INDEX IF NOT EXISTS idx_vault_link_version_res
  ON vault_link (version_id, resolution);

CREATE INDEX IF NOT EXISTS idx_mem_outcome_signals_created
  ON mem_outcome_signals (created_at DESC);

ANALYZE;
