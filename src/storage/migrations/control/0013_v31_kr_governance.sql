-- SuperFish v3.1 Control DB — KR governance (v12 -> v13), purely additive.
--
-- Owner-only Key Result approval / editing / acceptance; AI can only propose a KR or submit a
-- delivery. Legacy Key Results are preserved byte-for-byte on their legacy `status` / `progress_pct`
-- columns and start in `lifecycle = 'legacy_unreviewed'` (never auto-approved, never counted).
--
-- Tables:
--   * sf_project_key_results — + lifecycle, version, definition fields, approvals, due date, source.
--   * sf_project_roots       — + purpose ('workspace' | 'artifacts'), explicit artifacts evidence area.
--   * sf_kr_proposals        — human-gated KR definition proposals (create | revise | adopt_legacy).
--   * sf_kr_deliveries       — submitted evidence references (link | path + SHA-256), NEVER physically
--                              deleted on reject/withdraw/supersede (only project cascade cleanup).

ALTER TABLE sf_project_key_results ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'legacy_unreviewed'
  CHECK (lifecycle IN ('legacy_unreviewed', 'active', 'pending_acceptance', 'achieved', 'rework', 'retired'));
ALTER TABLE sf_project_key_results ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE sf_project_key_results ADD COLUMN deliverable TEXT NOT NULL DEFAULT '';
ALTER TABLE sf_project_key_results ADD COLUMN visible_outcome TEXT NOT NULL DEFAULT '';
ALTER TABLE sf_project_key_results ADD COLUMN deliverable_spec_json TEXT NOT NULL
  DEFAULT '{"requiredKinds":["link","path"]}' CHECK (json_valid(deliverable_spec_json));
ALTER TABLE sf_project_key_results ADD COLUMN approved_by TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN approved_at TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN achieved_by TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN achieved_at TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN due_at TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN source_proposal_id TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN retired_by TEXT;
ALTER TABLE sf_project_key_results ADD COLUMN retired_at TEXT;

CREATE INDEX idx_sf_project_kr_lifecycle
  ON sf_project_key_results (project_id, lifecycle, created_at ASC);
CREATE INDEX idx_sf_project_kr_source_proposal
  ON sf_project_key_results (source_proposal_id);

ALTER TABLE sf_project_roots ADD COLUMN purpose TEXT NOT NULL DEFAULT 'workspace'
  CHECK (purpose IN ('workspace', 'artifacts'));
CREATE INDEX idx_sf_project_roots_purpose
  ON sf_project_roots (project_id, purpose);

CREATE TABLE sf_kr_proposals (
  proposal_id           TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  kr_id                 TEXT REFERENCES sf_project_key_results (kr_id) ON DELETE SET NULL,
  base_version          INTEGER NOT NULL DEFAULT 0 CHECK (base_version >= 0),
  kind                  TEXT NOT NULL DEFAULT 'create'
                        CHECK (kind IN ('create', 'revise', 'adopt_legacy')),
  title                 TEXT NOT NULL CHECK (length(trim(title)) > 0),
  deliverable           TEXT NOT NULL CHECK (length(trim(deliverable)) > 0),
  visible_outcome       TEXT NOT NULL CHECK (length(trim(visible_outcome)) > 0),
  acceptance            TEXT NOT NULL CHECK (length(trim(acceptance)) > 0),
  deliverable_spec_json TEXT NOT NULL DEFAULT '{"requiredKinds":["link","path"]}'
                        CHECK (json_valid(deliverable_spec_json)),
  stream_id             TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  owner_bot_id          TEXT REFERENCES sf_bots (bot_id) ON DELETE SET NULL,
  due_at                TEXT,
  rationale             TEXT NOT NULL DEFAULT '',
  open_questions_json   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(open_questions_json)),
  source_message_id     TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  proposed_by_kind      TEXT NOT NULL DEFAULT 'bot' CHECK (proposed_by_kind IN ('bot', 'human', 'panel')),
  proposed_by_id        TEXT NOT NULL CHECK (length(trim(proposed_by_id)) > 0),
  status                TEXT NOT NULL DEFAULT 'proposed'
                        CHECK (status IN ('proposed', 'approved', 'rejected', 'superseded', 'withdrawn')),
  applied_kr_id         TEXT REFERENCES sf_project_key_results (kr_id) ON DELETE SET NULL,
  applied_version       INTEGER,
  edited_by_owner       INTEGER NOT NULL DEFAULT 0 CHECK (edited_by_owner IN (0, 1)),
  adopted_snapshot_json TEXT CHECK (adopted_snapshot_json IS NULL OR json_valid(adopted_snapshot_json)),
  decided_by            TEXT,
  decided_at            TEXT,
  decision_note         TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE INDEX idx_sf_kr_proposals_project
  ON sf_kr_proposals (project_id, status, created_at DESC);
CREATE INDEX idx_sf_kr_proposals_kr
  ON sf_kr_proposals (kr_id, status);

CREATE TABLE sf_kr_deliveries (
  delivery_id            TEXT PRIMARY KEY,
  kr_id                  TEXT NOT NULL REFERENCES sf_project_key_results (kr_id) ON DELETE RESTRICT,
  project_id             TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  kind                   TEXT NOT NULL CHECK (kind IN ('link', 'path')),
  target_text            TEXT NOT NULL DEFAULT '',
  target_url             TEXT,
  root_id                TEXT REFERENCES sf_project_roots (root_id),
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
  supersedes_delivery_id TEXT REFERENCES sf_kr_deliveries (delivery_id) ON DELETE SET NULL,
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
      AND root_id IS NOT NULL AND rel_path IS NOT NULL AND abs_path IS NOT NULL
      AND sha256 IS NOT NULL AND length(sha256) = 64
      AND size_bytes IS NOT NULL AND size_bytes > 0 AND mtime_ms IS NOT NULL)
  )
);

CREATE INDEX idx_sf_kr_deliveries_kr
  ON sf_kr_deliveries (kr_id, lifecycle, created_at DESC);
CREATE INDEX idx_sf_kr_deliveries_project
  ON sf_kr_deliveries (project_id, created_at DESC);

UPDATE sf_meta
SET value = 'v3.1-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
