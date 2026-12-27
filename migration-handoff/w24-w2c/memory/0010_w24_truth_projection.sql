-- W24-W2C · Q11 统一真相 Phase 1 — truth projection schema (memory.sqlite)
-- 交接件：PM 集成时按正式序号改名放入 src/storage/migrations/memory/ 并登记迁移。
-- 全部语句幂等（IF NOT EXISTS），可重复执行；代码侧 ensureTruthSchema(db) 执行同一份 SQL。
-- 三表 + truth_fts(unicode61 remove_diacritics 2) + 触发器；tokens 为预切词列，
-- 与 src/domain/search-provenance.ts 的 tokenize→ftsTerms→tokensColumn 同口径。

CREATE TABLE IF NOT EXISTS truth_objects (
  id              TEXT PRIMARY KEY,
  object_kind     TEXT NOT NULL CHECK (length(object_kind) > 0),
  canonical_key   TEXT NOT NULL UNIQUE CHECK (length(canonical_key) > 0),
  lifecycle_state TEXT NOT NULL DEFAULT 'active'
                  CHECK (lifecycle_state IN ('active', 'superseded', 'forgotten', 'archived')),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_truth_objects_lifecycle
  ON truth_objects (lifecycle_state, object_kind, updated_at);
CREATE INDEX IF NOT EXISTS idx_truth_objects_kind
  ON truth_objects (object_kind, lifecycle_state);

CREATE TABLE IF NOT EXISTS truth_versions (
  object_id       TEXT NOT NULL REFERENCES truth_objects (id) ON DELETE CASCADE,
  version         INTEGER NOT NULL CHECK (version >= 1),
  content_hash    TEXT NOT NULL CHECK (length(content_hash) = 64),
  title           TEXT NOT NULL,
  body_text       TEXT NOT NULL,
  source_ref_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_ref_json)),
  tokens          TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  PRIMARY KEY (object_id, version)
);

CREATE INDEX IF NOT EXISTS idx_truth_versions_hash ON truth_versions (content_hash);

CREATE TABLE IF NOT EXISTS truth_source_refs (
  id          TEXT PRIMARY KEY,
  object_id   TEXT NOT NULL REFERENCES truth_objects (id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  locator     TEXT NOT NULL DEFAULT '',
  sha256      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  UNIQUE (object_id, source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_truth_source_refs_source
  ON truth_source_refs (source_kind, source_id);

CREATE VIRTUAL TABLE IF NOT EXISTS truth_fts USING fts5 (
  object_id UNINDEXED,
  version UNINDEXED,
  tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_truth_versions_after_insert
AFTER INSERT ON truth_versions
BEGIN
  INSERT INTO truth_fts (object_id, version, tokens)
  VALUES (new.object_id, new.version, new.tokens);
END;

CREATE TRIGGER IF NOT EXISTS trg_truth_versions_after_update
AFTER UPDATE OF tokens ON truth_versions
BEGIN
  DELETE FROM truth_fts WHERE object_id = old.object_id AND version = old.version;
  INSERT INTO truth_fts (object_id, version, tokens)
  VALUES (new.object_id, new.version, new.tokens);
END;

CREATE TRIGGER IF NOT EXISTS trg_truth_versions_after_delete
AFTER DELETE ON truth_versions
BEGIN
  DELETE FROM truth_fts WHERE object_id = old.object_id AND version = old.version;
END;
