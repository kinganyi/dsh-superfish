-- SuperFish v2.1 Unified Memory & Personal Knowledge Base (Vault) Baseline
-- Preserves 100% of v1 hash caliber vectors, DB-level bot memory isolation CHECK,
-- dual FTS5 indexes (mem_fts + mem_chunk_fts), append-only mem_admission_edits,
-- HumanSignalBus (mem_outcome_signals), PushEngine dedup (mem_push_log),
-- per-doc AI privacy toggle (ai_visible), and rollback-capable vault_import_batches.

CREATE TABLE mem_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL CHECK (length(checksum) = 64),
  applied_at TEXT NOT NULL
);

CREATE TABLE mem_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Seed exact v1 hash caliber stamps & dual self-verification vectors
-- ("标题" + "\n" + "正文" -> 7f31287e..., "正文" -> d661c3d9...)
INSERT OR IGNORE INTO mem_meta (key, value, updated_at) VALUES
  ('schema_edition', 'v2.1-unified', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('content_hash_caliber', 'v1:sha256(nfkc-strip(title) || LF || nfkc-strip(body))', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('body_hash_caliber', 'v1:sha256(nfkc-strip(body))', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('content_hash_vector', '7f31287e6d43045a63156ecf43892dbf4f0fc5927b9d6c329ddfddd6ef30e075', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('body_hash_vector', 'd661c3d96d53ebc0ca8a55aae24b5df4a4d1bf28d37337b982fe8ebf54846eeb', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- =============================================================================
-- 1. Memory Entries, Indexes & Lifecycle
-- =============================================================================

CREATE TABLE mem_entries (
  entry_id            TEXT PRIMARY KEY,
  scope_kind          TEXT NOT NULL CHECK (scope_kind IN ('project', 'role', 'bot', 'session')),
  scope_id            TEXT NOT NULL CHECK (length(scope_id) > 0),
  kind                TEXT NOT NULL
                      CHECK (kind IN ('fact', 'rule', 'lesson', 'procedure', 'episode',
                                      'identity', 'artifact', 'preference')),
  title               TEXT NOT NULL CHECK (length(title) > 0),
  body                TEXT NOT NULL,
  body_format         TEXT NOT NULL DEFAULT 'md' CHECK (body_format IN ('md', 'text')),
  tags_json           TEXT NOT NULL DEFAULT '[]'
                      CHECK (json_valid(tags_json) AND json_type(tags_json) = 'array'),
  source_refs_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_refs_json)),
  trust               TEXT NOT NULL DEFAULT 'trusted'
                      CHECK (trust IN ('trusted', 'untrusted', 'mixed')),
  visibility          TEXT NOT NULL DEFAULT 'scope'
                      CHECK (visibility IN ('private', 'scope', 'shared')),
  ai_visible          INTEGER NOT NULL DEFAULT 1 CHECK (ai_visible IN (0, 1)),
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'archived', 'deprecated', 'superseded', 'forgotten')),
  supersedes_entry_id TEXT,
  content_hash        TEXT NOT NULL CHECK (length(content_hash) = 64),
  confidence          REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0.0 AND confidence <= 1.0),
  decay_class         TEXT NOT NULL DEFAULT 'slow'
                      CHECK (decay_class IN ('permanent', 'slow', 'fast')),
  created_by_kind     TEXT NOT NULL CHECK (created_by_kind IN ('human', 'bot', 'worker', 'system')),
  created_by_id       TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  last_accessed_at    TEXT,
  access_count        INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  expires_at          TEXT,
  origin              TEXT NOT NULL DEFAULT 'bot' CHECK (origin IN ('human', 'bot', 'import')),
  trace_id            TEXT NOT NULL CHECK (length(trace_id) > 0),
  import_batch        TEXT,
  -- Hard DB-level bot memory isolation invariant
  CHECK (scope_kind <> 'bot' OR created_by_kind <> 'bot' OR created_by_id = scope_id)
);

CREATE INDEX idx_mem_entries_scope ON mem_entries (scope_kind, scope_id, status);
CREATE INDEX idx_mem_entries_hash ON mem_entries (content_hash);

CREATE VIRTUAL TABLE mem_fts USING fts5 (
  entry_id UNINDEXED,
  tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE mem_chunk_fts USING fts5 (
  entry_id UNINDEXED,
  chunk_no UNINDEXED,
  token_count UNINDEXED,
  tokens_title,
  tokens_body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE mem_utility (
  entry_id       TEXT PRIMARY KEY REFERENCES mem_entries (entry_id),
  uses           INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  successes      INTEGER NOT NULL DEFAULT 0 CHECK (successes >= 0),
  failures       INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  failure_streak INTEGER NOT NULL DEFAULT 0 CHECK (failure_streak >= 0),
  last_used_at   TEXT,
  blocked_at     TEXT,
  block_reason   TEXT
);

CREATE TABLE mem_links (
  link_id       TEXT PRIMARY KEY,
  from_entry_id TEXT NOT NULL REFERENCES mem_entries (entry_id),
  to_entry_id   TEXT NOT NULL REFERENCES mem_entries (entry_id),
  rel           TEXT NOT NULL
                CHECK (rel IN ('related', 'supersedes', 'derived_from', 'contradicts',
                               'part_of', 'caused_by')),
  weight        REAL NOT NULL DEFAULT 1.0,
  created_by    TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  UNIQUE (from_entry_id, to_entry_id, rel)
);

CREATE TABLE mem_access (
  access_id    TEXT PRIMARY KEY,
  entry_id     TEXT NOT NULL,
  actor_kind   TEXT NOT NULL,
  actor_id     TEXT NOT NULL,
  session_uid  TEXT,
  action       TEXT NOT NULL CHECK (action IN ('read', 'write', 'search_hit', 'inject', 'ack')),
  ts           TEXT NOT NULL,
  trace_id     TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(context_json))
);

CREATE INDEX idx_mem_access_entry ON mem_access (entry_id, ts DESC);

CREATE TABLE mem_conflicts (
  conflict_id TEXT PRIMARY KEY,
  entry_a     TEXT NOT NULL,
  entry_b     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('contradicts', 'duplicate', 'stale')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  resolution  TEXT,
  resolved_by TEXT,
  resolved_at TEXT
);

CREATE TABLE mem_tombstones (
  entry_id     TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  scope_kind   TEXT NOT NULL CHECK (scope_kind IN ('project', 'role', 'bot', 'session')),
  scope_id     TEXT NOT NULL,
  forgotten_at TEXT NOT NULL,
  reason       TEXT NOT NULL DEFAULT '',
  approved_by  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE mem_mirror_queue (
  entry_id          TEXT PRIMARY KEY,
  bot_id            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'running', 'synced', 'failed')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error        TEXT NOT NULL DEFAULT '',
  last_error_code   TEXT NOT NULL DEFAULT '',
  last_commit       TEXT NOT NULL DEFAULT '',
  last_entry_commit TEXT NOT NULL DEFAULT '',
  synced_hash       TEXT NOT NULL DEFAULT '',
  next_attempt_at   TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- =============================================================================
-- 2. Ready-Only Admissions, Append-Only Edits, HumanSignalBus & Push Dedup
-- =============================================================================

CREATE TABLE mem_admissions (
  proposal_id        TEXT PRIMARY KEY,
  scope_id           TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('rule', 'lesson', 'procedure', 'preference')),
  title              TEXT NOT NULL CHECK (length(title) > 0),
  body               TEXT NOT NULL,
  content_hash       TEXT NOT NULL CHECK (length(content_hash) = 64),
  status             TEXT NOT NULL DEFAULT 'proposed'
                     CHECK (status IN ('proposed', 'admitted', 'rejected', 'published', 'withdrawn')),
  ready_state        TEXT NOT NULL DEFAULT 'brewing'
                     CHECK (ready_state IN ('brewing', 'ready', 'decided', 'archived')),
  gates_json         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(gates_json)),
  story_card_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(story_card_json)),
  cold_start_flag    INTEGER NOT NULL DEFAULT 0 CHECK (cold_start_flag IN (0, 1)),
  preflight_json     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(preflight_json)),
  approval_id        TEXT,
  adopted_edit_id    TEXT,
  proposed_by        TEXT NOT NULL,
  proposed_at        TEXT NOT NULL,
  decided_by         TEXT,
  decided_at         TEXT,
  published_entry_id TEXT,
  UNIQUE (scope_id, content_hash)
);

CREATE INDEX idx_mem_admissions_ready ON mem_admissions (ready_state, status, proposed_at DESC);

CREATE TABLE mem_admission_edits (
  edit_id      TEXT PRIMARY KEY,
  proposal_id  TEXT NOT NULL REFERENCES mem_admissions (proposal_id) ON DELETE CASCADE,
  revision     INTEGER NOT NULL CHECK (revision >= 0),
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  editor       TEXT NOT NULL,
  edited_at    TEXT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  UNIQUE (proposal_id, revision)
);

CREATE INDEX idx_mem_admission_edits_proposal
  ON mem_admission_edits (proposal_id, revision DESC);

-- HumanSignalBus: every edit-diff, reject-reason, snooze, case-tag feeds back into evolution
CREATE TABLE mem_outcome_signals (
  signal_id         TEXT PRIMARY KEY,
  kind              TEXT NOT NULL
                    CHECK (kind IN ('edit_diff', 'reject_reason', 'snooze', 'case_tag', 'outcome_ack')),
  target_kind       TEXT NOT NULL,
  target_id         TEXT NOT NULL,
  actor             TEXT NOT NULL,
  payload_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  distilled_status  TEXT NOT NULL DEFAULT 'pending'
                    CHECK (distilled_status IN ('pending', 'distilled', 'skipped')),
  distilled_case_id TEXT,
  created_at        TEXT NOT NULL,
  distilled_at      TEXT
);

CREATE INDEX idx_mem_outcome_signals_pending
  ON mem_outcome_signals (distilled_status, created_at ASC);

CREATE TABLE mem_push_log (
  push_id       TEXT PRIMARY KEY,
  dedup_key     TEXT NOT NULL,
  session_uid   TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL,
  entry_id      TEXT NOT NULL,
  score         REAL NOT NULL DEFAULT 0.0,
  status        TEXT NOT NULL DEFAULT 'delivered'
                CHECK (status IN ('delivered', 'acked', 'snoozed', 'rejected')),
  delivered_at  TEXT NOT NULL,
  feedback_at   TEXT
);

CREATE INDEX idx_mem_push_log_dedup ON mem_push_log (dedup_key, delivered_at DESC);

-- =============================================================================
-- 3. Personal Knowledge Base (Vault) & AI Batch Ingestion
-- =============================================================================

CREATE TABLE vault_root (
  root_fingerprint     TEXT PRIMARY KEY CHECK (length(root_fingerprint) = 16),
  display_name         TEXT NOT NULL,
  kind                 TEXT NOT NULL DEFAULT 'obsidian'
                       CHECK (kind IN ('obsidian', 'folder', 'sensitive')),
  materialize_policy   TEXT NOT NULL DEFAULT 'index_only'
                       CHECK (materialize_policy IN ('index_only', 'mirror_on_write', 'mirror_all')),
  ignore_globs_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ignore_globs_json)),
  status               TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active', 'missing', 'blocked')),
  last_scan_id         TEXT,
  last_seen_at         TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE TABLE vault_scan (
  scan_id                TEXT PRIMARY KEY,
  mode                   TEXT NOT NULL CHECK (mode IN ('fast', 'deep')),
  dry_run                INTEGER NOT NULL DEFAULT 0 CHECK (dry_run IN (0, 1)),
  root_fingerprint       TEXT NOT NULL CHECK (length(root_fingerprint) = 16),
  started_at             TEXT NOT NULL,
  finished_at            TEXT,
  exit_reason            TEXT NOT NULL DEFAULT 'running'
                         CHECK (exit_reason IN ('running', 'complete', 'root_unreachable', 'aborted')),
  docs_total             INTEGER NOT NULL DEFAULT 0,
  docs_ok                INTEGER NOT NULL DEFAULT 0,
  docs_changed           INTEGER NOT NULL DEFAULT 0,
  docs_missing           INTEGER NOT NULL DEFAULT 0,
  docs_unknown           INTEGER NOT NULL DEFAULT 0,
  assets_total           INTEGER NOT NULL DEFAULT 0,
  assets_ok_stat         INTEGER NOT NULL DEFAULT 0,
  assets_changed         INTEGER NOT NULL DEFAULT 0,
  assets_missing         INTEGER NOT NULL DEFAULT 0,
  assets_unknown         INTEGER NOT NULL DEFAULT 0,
  actor                  TEXT NOT NULL,
  detail_json            TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
  docs_skipped_sensitive INTEGER NOT NULL DEFAULT 0,
  docs_skipped_binary    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE vault_doc (
  doc_id            TEXT PRIMARY KEY,
  root_fingerprint  TEXT NOT NULL REFERENCES vault_root (root_fingerprint)
                    CHECK (length(root_fingerprint) = 16),
  rel_path          TEXT NOT NULL,
  title             TEXT NOT NULL DEFAULT '',
  current_version   INTEGER NOT NULL DEFAULT 0 CHECK (current_version >= 0),
  presence          TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (presence IN ('present', 'missing', 'unknown')),
  ai_visible        INTEGER NOT NULL DEFAULT 1 CHECK (ai_visible IN (0, 1)),
  observed_sha256   TEXT CHECK (observed_sha256 IS NULL OR length(observed_sha256) = 64),
  observed_size     INTEGER,
  observed_mtime_ns INTEGER,
  health_reason     TEXT NOT NULL DEFAULT '',
  last_scan_id      TEXT,
  last_checked_at   TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  UNIQUE (root_fingerprint, rel_path),
  CHECK ((observed_sha256 IS NULL) = (observed_size IS NULL))
);

CREATE TABLE vault_version (
  version_id       TEXT PRIMARY KEY,
  doc_id           TEXT NOT NULL REFERENCES vault_doc (doc_id),
  version          INTEGER NOT NULL CHECK (version >= 1),
  body             TEXT NOT NULL,
  source_sha256    TEXT NOT NULL CHECK (length(source_sha256) = 64),
  body_sha256      TEXT NOT NULL CHECK (length(body_sha256) = 64),
  size_bytes       INTEGER NOT NULL CHECK (size_bytes >= 0),
  mtime_ns         INTEGER NOT NULL DEFAULT 0,
  frontmatter_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(frontmatter_json)),
  captured_at      TEXT NOT NULL,
  captured_by      TEXT NOT NULL,
  UNIQUE (doc_id, version)
);

CREATE VIRTUAL TABLE vault_fts USING fts5 (
  doc_id  UNINDEXED,
  version UNINDEXED,
  tokens_title,
  tokens_body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE vault_link (
  link_id         TEXT PRIMARY KEY,
  version_id      TEXT NOT NULL REFERENCES vault_version (version_id) ON DELETE CASCADE,
  doc_id          TEXT NOT NULL,
  line_no         INTEGER NOT NULL CHECK (line_no >= 1),
  target_raw      TEXT NOT NULL,
  target_norm     TEXT NOT NULL,
  resolution      TEXT NOT NULL CHECK (resolution IN ('resolved', 'ambiguous', 'missing', 'skipped')),
  resolved_doc_id TEXT,
  candidates_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(candidates_json)),
  UNIQUE (version_id, line_no, target_raw),
  CHECK (resolution <> 'ambiguous' OR json_array_length(candidates_json) >= 2),
  CHECK (resolution <> 'resolved' OR resolved_doc_id IS NOT NULL)
);

CREATE INDEX idx_vault_link_resolution ON vault_link (resolution, doc_id);

CREATE TABLE vault_asset (
  asset_id        TEXT PRIMARY KEY,
  root_fingerprint TEXT NOT NULL REFERENCES vault_root (root_fingerprint)
                  CHECK (length(root_fingerprint) = 16),
  rel_path        TEXT NOT NULL,
  ext             TEXT NOT NULL DEFAULT '',
  kind            TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'archive', 'document', 'other')),
  mime            TEXT NOT NULL DEFAULT '',
  size_bytes      INTEGER NOT NULL CHECK (size_bytes >= 0),
  mtime_ns        INTEGER NOT NULL DEFAULT 0,
  baseline_sha256 TEXT CHECK (baseline_sha256 IS NULL OR length(baseline_sha256) = 64),
  baseline_source TEXT NOT NULL DEFAULT 'none' CHECK (baseline_source IN ('none', 'copied', 'deep')),
  presence        TEXT NOT NULL DEFAULT 'unknown' CHECK (presence IN ('present', 'missing', 'unknown')),
  health_reason   TEXT NOT NULL DEFAULT '',
  blob_state      TEXT NOT NULL DEFAULT 'absent' CHECK (blob_state IN ('absent', 'materialized', 'failed')),
  last_scan_id    TEXT,
  last_checked_at TEXT,
  first_seen_at   TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  UNIQUE (root_fingerprint, rel_path),
  CHECK ((baseline_sha256 IS NULL) = (baseline_source = 'none'))
);

CREATE TABLE vault_asset_ref (
  ref_id     TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES vault_version (version_id) ON DELETE CASCADE,
  asset_id   TEXT,
  target_raw TEXT NOT NULL,
  form       TEXT NOT NULL CHECK (form IN ('embed', 'md_link')),
  line_no    INTEGER NOT NULL CHECK (line_no >= 1),
  resolution TEXT NOT NULL CHECK (resolution IN ('resolved', 'missing', 'skipped', 'external')),
  UNIQUE (version_id, line_no, target_raw),
  CHECK (resolution <> 'resolved' OR asset_id IS NOT NULL)
);

CREATE TABLE vault_import_batches (
  batch_id         TEXT PRIMARY KEY,
  root_fingerprint TEXT NOT NULL REFERENCES vault_root (root_fingerprint)
                   CHECK (length(root_fingerprint) = 16),
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('feishu', 'markdown', 'folder', 'ai_ingest')),
  source_label     TEXT NOT NULL,
  files_json       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files_json)),
  doc_ids_json     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(doc_ids_json)),
  status           TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('committed', 'rolled_back')),
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  rolled_back_at   TEXT,
  rollback_reason  TEXT
);
