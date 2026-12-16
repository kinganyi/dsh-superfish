-- SuperFish v2.3 Memory & Vault Hardening Migration:
-- 1. Track overwritten existing vault documents in `vault_import_batches.overwritten_docs_json`
--    so rollback restores prior versions and disk files instead of deleting pre-existing files
-- 2. Index `vault_link (resolved_doc_id)` for fast backlink lookups
-- 3. Enforce DB-level immutability on `mem_admission_edits` via BEFORE UPDATE / BEFORE DELETE triggers
-- 4. Bump `mem_meta.schema_edition` to `v2.3-unified`

ALTER TABLE vault_import_batches
  ADD COLUMN overwritten_docs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(overwritten_docs_json));

CREATE INDEX IF NOT EXISTS idx_vault_link_resolved
  ON vault_link (resolved_doc_id);

CREATE TRIGGER IF NOT EXISTS trg_mem_admission_edits_no_update
BEFORE UPDATE ON mem_admission_edits
BEGIN
  SELECT RAISE(ABORT, 'MEM_ADMISSION_EDITS_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_mem_admission_edits_no_delete
BEFORE DELETE ON mem_admission_edits
BEGIN
  SELECT RAISE(ABORT, 'MEM_ADMISSION_EDITS_IMMUTABLE');
END;

UPDATE mem_meta
SET value = 'v2.3-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
