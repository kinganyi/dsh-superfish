-- SuperFish v2.5 Memory Provenance & Managed Vault Location Migration:
-- 1. Persist provenance `source_refs_json` on `mem_admissions`
-- 2. Persist explicit `root_path` on `vault_root` for managed storage relocation & reconciliation
-- 3. Track `missing_since` on `vault_doc` for disk self-healing & snapshot restore UX
-- 4. Add `vault_tombstones` so owner-confirmed deletions are never resurrected on rescan

ALTER TABLE mem_admissions
  ADD COLUMN source_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_refs_json));

ALTER TABLE vault_root
  ADD COLUMN root_path TEXT NOT NULL DEFAULT '';

ALTER TABLE vault_doc
  ADD COLUMN missing_since TEXT;

CREATE INDEX IF NOT EXISTS idx_vault_doc_missing
  ON vault_doc (presence, missing_since) WHERE presence = 'missing';

CREATE TABLE IF NOT EXISTS vault_tombstones (
  root_fingerprint TEXT NOT NULL,
  rel_path         TEXT NOT NULL,
  doc_id           TEXT,
  reason           TEXT NOT NULL DEFAULT 'user_confirmed_delete',
  deleted_by       TEXT NOT NULL DEFAULT 'owner',
  deleted_at       TEXT NOT NULL,
  PRIMARY KEY (root_fingerprint, rel_path)
);

UPDATE mem_meta
SET value = 'v2.5-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
