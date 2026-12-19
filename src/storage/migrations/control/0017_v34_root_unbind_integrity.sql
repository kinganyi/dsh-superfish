-- @disable-foreign-keys
-- SuperFish R-09 Control DB — root-unbind integrity (control v16 -> v17).
--
-- A path delivery keeps its immutable evidence snapshot (rel_path/abs_path/sha256/size/mtime),
-- but root_id is now a live binding only: removing an sf_project_roots row clears root_id via
-- ON DELETE SET NULL instead of being permanently blocked by the historical delivery. The
-- path branch CHECK therefore keeps every evidence snapshot field NOT NULL but no longer
-- requires root_id. Link deliveries are unchanged and still forbid root_id/snapshot fields.
--
-- Table rebuild is atomic under the migrator transaction; PRAGMA foreign_key_check runs inside
-- that transaction before COMMIT and rolls back on any violation. Indexes and rowid order kept.

CREATE TABLE sf_kr_deliveries_v17 (
  delivery_id            TEXT PRIMARY KEY,
  kr_id                  TEXT NOT NULL REFERENCES sf_project_key_results (kr_id) ON DELETE RESTRICT,
  project_id             TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  kind                   TEXT NOT NULL CHECK (kind IN ('link', 'path')),
  target_text            TEXT NOT NULL DEFAULT '',
  target_url             TEXT,
  root_id                TEXT REFERENCES sf_project_roots (root_id) ON DELETE SET NULL,
  rel_path               TEXT,
  abs_path               TEXT,
  sha256                 TEXT,
  size_bytes             INTEGER,
  mtime_ms               INTEGER,
  validation_status      TEXT NOT NULL DEFAULT 'valid'
                         CHECK (validation_status IN ('valid', 'invalid')),
  validation_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(validation_json)),
  last_checked_at        TEXT,
  lifecycle              TEXT NOT NULL DEFAULT 'submitted'
                         CHECK (lifecycle IN ('submitted', 'accepted', 'rejected', 'superseded', 'withdrawn')),
  supersedes_delivery_id TEXT REFERENCES sf_kr_deliveries_v17 (delivery_id) ON DELETE SET NULL,
  submitted_by_kind      TEXT NOT NULL CHECK (submitted_by_kind IN ('bot', 'human', 'panel')),
  submitted_by_id        TEXT NOT NULL CHECK (length(trim(submitted_by_id)) > 0),
  note                   TEXT NOT NULL DEFAULT '',
  decided_by             TEXT,
  decided_at             TEXT,
  decision_note          TEXT NOT NULL DEFAULT '',
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  CHECK (
    (kind = 'link'
      AND target_url IS NOT NULL AND length(trim(target_url)) > 0
      AND root_id IS NULL AND rel_path IS NULL AND abs_path IS NULL
      AND sha256 IS NULL AND size_bytes IS NULL AND mtime_ms IS NULL)
    OR
    (kind = 'path'
      AND target_url IS NULL
      AND rel_path IS NOT NULL AND abs_path IS NOT NULL
      AND sha256 IS NOT NULL AND length(sha256) = 64
      AND size_bytes IS NOT NULL AND size_bytes > 0 AND mtime_ms IS NOT NULL)
  )
);

INSERT INTO sf_kr_deliveries_v17 (
  rowid, delivery_id, kr_id, project_id, kind, target_text, target_url, root_id,
  rel_path, abs_path, sha256, size_bytes, mtime_ms, validation_status, validation_json,
  last_checked_at, lifecycle, supersedes_delivery_id, submitted_by_kind, submitted_by_id,
  note, decided_by, decided_at, decision_note, created_at, updated_at
)
SELECT
  rowid, delivery_id, kr_id, project_id, kind, target_text, target_url, root_id,
  rel_path, abs_path, sha256, size_bytes, mtime_ms, validation_status, validation_json,
  last_checked_at, lifecycle, supersedes_delivery_id, submitted_by_kind, submitted_by_id,
  note, decided_by, decided_at, decision_note, created_at, updated_at
FROM sf_kr_deliveries;

DROP TABLE sf_kr_deliveries;
ALTER TABLE sf_kr_deliveries_v17 RENAME TO sf_kr_deliveries;

CREATE INDEX idx_sf_kr_deliveries_kr
  ON sf_kr_deliveries (kr_id, lifecycle, created_at DESC);
CREATE INDEX idx_sf_kr_deliveries_project
  ON sf_kr_deliveries (project_id, created_at DESC);
