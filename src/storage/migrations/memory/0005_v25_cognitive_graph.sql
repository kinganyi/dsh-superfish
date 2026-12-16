-- @disable-foreign-keys
-- SuperFish v2.5 Memory Cognitive Graph & Consolidation Migration:
-- 1. Create `vault_tag` table for Obsidian frontmatter & inline #tag indexing (ON DELETE CASCADE)
-- 2. Extend `mem_admissions` with `tags_json` and `supersedes_entry_id`
-- 3. Losslessly rebuild `mem_links` to expand `rel` CHECK with `same_scope`, `semantic`, `provenance`
-- 4. Decision B: enable `decay_class = 'fast'` for existing `episode` entries without migrating rows

CREATE TABLE IF NOT EXISTS vault_tag (
  doc_id     TEXT NOT NULL REFERENCES vault_doc (doc_id) ON DELETE CASCADE,
  tag        TEXT NOT NULL CHECK (length(trim(tag)) > 0),
  source     TEXT NOT NULL CHECK (source IN ('frontmatter', 'inline')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (doc_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_vault_tag_tag ON vault_tag (tag);

ALTER TABLE mem_admissions
  ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(tags_json) AND json_type(tags_json) = 'array');

ALTER TABLE mem_admissions
  ADD COLUMN supersedes_entry_id TEXT;

CREATE TABLE mem_links_v25_new (
  link_id       TEXT PRIMARY KEY,
  from_entry_id TEXT NOT NULL REFERENCES mem_entries (entry_id),
  to_entry_id   TEXT NOT NULL REFERENCES mem_entries (entry_id),
  rel           TEXT NOT NULL
                CHECK (rel IN ('related', 'supersedes', 'derived_from', 'contradicts',
                               'part_of', 'caused_by', 'same_scope', 'semantic', 'provenance')),
  weight        REAL NOT NULL DEFAULT 1.0,
  created_by    TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  UNIQUE (from_entry_id, to_entry_id, rel)
);

INSERT INTO mem_links_v25_new (
  link_id, from_entry_id, to_entry_id, rel, weight, created_by, created_at
)
SELECT
  link_id, from_entry_id, to_entry_id, rel, weight, created_by, created_at
FROM mem_links;

DROP TABLE mem_links;
ALTER TABLE mem_links_v25_new RENAME TO mem_links;

CREATE INDEX IF NOT EXISTS idx_mem_links_from ON mem_links (from_entry_id, rel);
CREATE INDEX IF NOT EXISTS idx_mem_links_to ON mem_links (to_entry_id, rel);

UPDATE mem_entries
SET decay_class = 'fast'
WHERE kind = 'episode' AND decay_class <> 'fast';

UPDATE mem_meta
SET value = 'v2.5-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
