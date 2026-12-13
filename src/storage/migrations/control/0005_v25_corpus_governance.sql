-- SuperFish v2.5 Control DB Corpus Governance & Managed Storage Relocation Migration:
-- 1. Track distillation completion on `sf_corpus_triage` (`distilled_at`, `distilled_batch_id`)
-- 2. Add `sf_analysis_batch_items` for per-item claim/release resumability
-- 3. Add `sf_corpus_access_log` for per-BOT / per-actor corpus access audit trail
-- 4. Add `sf_corpus_ingest_tokens` for external protocol/IM/CLI ingest authentication (SHA-256 only)
-- 5. Add `sf_corpus_adapters` for multi-adapter state & statistics
-- 6. Add `sf_storage_relocations` for managed storage migration job ledger

ALTER TABLE sf_corpus_triage ADD COLUMN distilled_at TEXT;
ALTER TABLE sf_corpus_triage ADD COLUMN distilled_batch_id TEXT;

CREATE TABLE IF NOT EXISTS sf_analysis_batch_items (
  batch_id   TEXT NOT NULL REFERENCES sf_analysis_batches (batch_id) ON DELETE CASCADE,
  item_key   TEXT NOT NULL,
  segment_id INTEGER,
  doc_id     TEXT,
  status     TEXT NOT NULL DEFAULT 'claimed'
             CHECK (status IN ('claimed', 'done', 'failed', 'released')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (batch_id, item_key)
);

CREATE INDEX IF NOT EXISTS idx_sf_abi_seg
  ON sf_analysis_batch_items (segment_id, status);

CREATE TABLE IF NOT EXISTS sf_corpus_access_log (
  access_id    TEXT PRIMARY KEY,
  actor_kind   TEXT NOT NULL,
  actor_id     TEXT NOT NULL,
  bot_id       TEXT,
  session_uid  TEXT,
  action       TEXT NOT NULL
               CHECK (action IN ('search', 'read', 'triage_pull', 'distill_pull', 'inject', 'provenance', 'export')),
  target_kind  TEXT NOT NULL,
  target_ref   TEXT NOT NULL,
  privacy_tier TEXT NOT NULL DEFAULT 'owner_private',
  decision     TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
  reason       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_corpus_access_time
  ON sf_corpus_access_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_corpus_access_actor
  ON sf_corpus_access_log (actor_id, action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_corpus_access_bot
  ON sf_corpus_access_log (bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sf_corpus_ingest_tokens (
  token_id           TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  bot_id             TEXT,
  channel_kind       TEXT NOT NULL CHECK (channel_kind IN ('protocol_bot', 'im_channel', 'cli_executor')),
  allowed_hosts_json TEXT NOT NULL DEFAULT '["*"]' CHECK (json_valid(allowed_hosts_json)),
  token_prefix       TEXT NOT NULL,
  token_sha256       TEXT NOT NULL UNIQUE CHECK (length(token_sha256) = 64),
  scopes_json        TEXT NOT NULL DEFAULT '["corpus.ingest"]' CHECK (json_valid(scopes_json)),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_used_at       TEXT,
  created_by         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  revoked_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_sf_corpus_tokens_enabled
  ON sf_corpus_ingest_tokens (enabled, channel_kind);

CREATE TABLE IF NOT EXISTS sf_corpus_adapters (
  adapter_id        TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL,
  channel_kind      TEXT NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  config_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  status            TEXT NOT NULL DEFAULT 'idle',
  last_sync_at      TEXT,
  last_error        TEXT NOT NULL DEFAULT '',
  sessions_tracked  INTEGER NOT NULL DEFAULT 0,
  segments_ingested INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_storage_relocations (
  job_id         TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('corpus', 'vault')),
  source_path    TEXT NOT NULL,
  target_path    TEXT NOT NULL,
  phase          TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed', 'aborted')),
  total_files    INTEGER NOT NULL DEFAULT 0,
  copied_files   INTEGER NOT NULL DEFAULT 0,
  verified_files INTEGER NOT NULL DEFAULT 0,
  total_bytes    INTEGER NOT NULL DEFAULT 0,
  copied_bytes   INTEGER NOT NULL DEFAULT 0,
  cleanup_source INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_source IN (0, 1)),
  started_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  finished_at    TEXT,
  error_code     TEXT,
  error_message  TEXT,
  warnings_json  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(warnings_json))
);

CREATE INDEX IF NOT EXISTS idx_sf_storage_reloc_kind
  ON sf_storage_relocations (kind, status, started_at DESC);

UPDATE sf_meta
SET value = 'v2.5-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
