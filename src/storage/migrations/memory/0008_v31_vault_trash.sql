-- v3.1 Personal Knowledge Base editor & owner trash (manual restore / manual purge).
-- Owner decision: deletion moves the real Markdown file into `<vaultRoot>/.superfish/trash/<trashId>/<originalRelPath>`,
-- keeps every historical version + original doc id / ai_visible, and never auto-expires.
CREATE TABLE IF NOT EXISTS vault_trash (
  trash_id            TEXT PRIMARY KEY,
  doc_id              TEXT NOT NULL,
  root_fingerprint    TEXT NOT NULL CHECK (length(root_fingerprint) = 16),
  original_rel_path   TEXT NOT NULL,
  trash_rel_path      TEXT NOT NULL,
  title               TEXT NOT NULL DEFAULT '',
  prior_ai_visible    INTEGER NOT NULL DEFAULT 1 CHECK (prior_ai_visible IN (0, 1)),
  original_version    INTEGER NOT NULL DEFAULT 0 CHECK (original_version >= 0),
  source_sha256       TEXT NOT NULL CHECK (length(source_sha256) = 64),
  size_bytes          INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  deleted_by          TEXT NOT NULL,
  deleted_at          TEXT NOT NULL,
  reason              TEXT NOT NULL DEFAULT '',
  doc_meta_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(doc_meta_json))
);

CREATE INDEX IF NOT EXISTS idx_vault_trash_deleted_at ON vault_trash (deleted_at DESC);
CREATE INDEX IF NOT EXISTS idx_vault_trash_doc ON vault_trash (doc_id);
CREATE INDEX IF NOT EXISTS idx_vault_trash_root_rel ON vault_trash (root_fingerprint, original_rel_path);

CREATE TABLE IF NOT EXISTS vault_trash_versions (
  trash_id         TEXT NOT NULL REFERENCES vault_trash (trash_id) ON DELETE CASCADE,
  version_id       TEXT NOT NULL,
  doc_id           TEXT NOT NULL,
  version          INTEGER NOT NULL CHECK (version >= 1),
  body             TEXT NOT NULL,
  source_sha256    TEXT NOT NULL CHECK (length(source_sha256) = 64),
  body_sha256      TEXT NOT NULL CHECK (length(body_sha256) = 64),
  size_bytes       INTEGER NOT NULL CHECK (size_bytes >= 0),
  mtime_ns         INTEGER NOT NULL DEFAULT 0,
  frontmatter_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(frontmatter_json)),
  captured_at      TEXT NOT NULL,
  captured_by      TEXT NOT NULL,
  PRIMARY KEY (trash_id, version)
);

CREATE INDEX IF NOT EXISTS idx_vault_trash_versions_doc ON vault_trash_versions (doc_id);
