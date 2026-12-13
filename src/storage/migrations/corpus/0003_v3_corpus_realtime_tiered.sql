-- SuperFish v3.0 Realtime Tiered Corpus Migration:
-- 1. Extend corpus_session / corpus_segment / corpus_source for multi-adapter realtime ingestion
-- 2. Add hot query indexes for project, BOT, session_uid, host, analyst recursion guard, and dialogue records
-- 3. Install conditional FTS5 sync triggers (ONLY record_kind = 'dialogue' AND shadowed = 0 enter FTS5)
-- 4. Create corpus_volumes (cold archive ledger) and corpus_tombstones (owner deletion guard)

ALTER TABLE corpus_session ADD COLUMN project_id TEXT;
ALTER TABLE corpus_session ADD COLUMN bot_id TEXT;
ALTER TABLE corpus_session ADD COLUMN session_uid TEXT;
ALTER TABLE corpus_session ADD COLUMN channel_kind TEXT NOT NULL DEFAULT 'host_native';
ALTER TABLE corpus_session ADD COLUMN external_thread_id TEXT;
ALTER TABLE corpus_session ADD COLUMN privacy_tier TEXT NOT NULL DEFAULT 'owner_private';
ALTER TABLE corpus_session ADD COLUMN is_analyst INTEGER NOT NULL DEFAULT 0;
ALTER TABLE corpus_session ADD COLUMN tool_stats_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE corpus_segment ADD COLUMN record_kind TEXT NOT NULL DEFAULT 'dialogue';
ALTER TABLE corpus_segment ADD COLUMN source_kind TEXT NOT NULL DEFAULT '';
ALTER TABLE corpus_segment ADD COLUMN speaker_id TEXT;
ALTER TABLE corpus_segment ADD COLUMN speaker_name TEXT;
ALTER TABLE corpus_segment ADD COLUMN tool_name TEXT;
ALTER TABLE corpus_segment ADD COLUMN tool_status TEXT;
ALTER TABLE corpus_segment ADD COLUMN ingest_mode TEXT NOT NULL DEFAULT 'file_scan';

ALTER TABLE corpus_source ADD COLUMN source_key TEXT NOT NULL DEFAULT '';
ALTER TABLE corpus_source ADD COLUMN last_seq_seen INTEGER;
ALTER TABLE corpus_source ADD COLUMN last_line_seen INTEGER;
ALTER TABLE corpus_source ADD COLUMN last_step_idx INTEGER;
ALTER TABLE corpus_source ADD COLUMN revision_token TEXT NOT NULL DEFAULT '';
ALTER TABLE corpus_source ADD COLUMN degraded_reason TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS ix_cses_project_time
  ON corpus_session (project_id, last_event_at DESC);
CREATE INDEX IF NOT EXISTS ix_cses_bot_time
  ON corpus_session (bot_id, last_event_at DESC);
CREATE INDEX IF NOT EXISTS ix_cses_uid
  ON corpus_session (session_uid);
CREATE INDEX IF NOT EXISTS ix_cses_host_time
  ON corpus_session (host, last_event_at DESC);
CREATE INDEX IF NOT EXISTS ix_cses_origin_analyst
  ON corpus_session (origin, is_analyst, last_event_at DESC);
CREATE INDEX IF NOT EXISTS ix_cseg_kind_time
  ON corpus_segment (record_kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ix_cseg_dialogue_id
  ON corpus_segment (id DESC) WHERE record_kind = 'dialogue' AND shadowed = 0;

DROP TRIGGER IF EXISTS trg_cseg_fts_ai;
CREATE TRIGGER trg_cseg_fts_ai
AFTER INSERT ON corpus_segment
WHEN NEW.record_kind = 'dialogue' AND NEW.shadowed = 0 AND length(NEW.fts_tokens) > 0
BEGIN
  INSERT INTO corpus_segment_fts (rowid, fts_tokens) VALUES (NEW.id, NEW.fts_tokens);
END;

DROP TRIGGER IF EXISTS trg_cseg_fts_ad;
CREATE TRIGGER trg_cseg_fts_ad
AFTER DELETE ON corpus_segment
WHEN OLD.record_kind = 'dialogue' AND OLD.shadowed = 0 AND length(OLD.fts_tokens) > 0
BEGIN
  INSERT INTO corpus_segment_fts (corpus_segment_fts, rowid, fts_tokens) VALUES ('delete', OLD.id, OLD.fts_tokens);
END;

-- FTS5 external-content UPDATE sync: EXACTLY ONE trigger, DELETE strictly before INSERT.
--
-- Hard constraint (FTS5 external content): an UPDATE must issue the 'delete' command with the
-- OLD token payload BEFORE indexing the NEW payload. Splitting this into two sibling AFTER
-- UPDATE triggers is UNSAFE: SQLite fires same-event triggers in REVERSE creation order, so the
-- insert trigger ran before the delete trigger and the inverted delete zeroed `_docsize` /
-- corrupted the inverted index ("database disk image is malformed" on the next write).
--
-- SQLite trigger bodies support no IF/WHEN statements, so:
--   1. the trigger-level WHEN keeps the bare minimum delta guard;
--   2. each body step is a conditional `INSERT ... SELECT ... WHERE ...` (a FROM-less SELECT
--      with WHERE is valid) that also protects non-dialogue / shadowed rows from being deleted
--      out of an index they were never part of.
DROP TRIGGER IF EXISTS trg_cseg_fts_au_del;
DROP TRIGGER IF EXISTS trg_cseg_fts_au_ins;
DROP TRIGGER IF EXISTS trg_cseg_fts_au;
CREATE TRIGGER trg_cseg_fts_au
AFTER UPDATE ON corpus_segment
WHEN COALESCE(OLD.fts_tokens, '') <> COALESCE(NEW.fts_tokens, '')
  OR OLD.record_kind <> NEW.record_kind
  OR OLD.shadowed <> NEW.shadowed
BEGIN
  INSERT INTO corpus_segment_fts (corpus_segment_fts, rowid, fts_tokens)
    SELECT 'delete', OLD.id, OLD.fts_tokens
    WHERE OLD.record_kind = 'dialogue' AND OLD.shadowed = 0 AND length(OLD.fts_tokens) > 0;

  INSERT INTO corpus_segment_fts (rowid, fts_tokens)
    SELECT NEW.id, NEW.fts_tokens
    WHERE NEW.record_kind = 'dialogue' AND NEW.shadowed = 0 AND length(NEW.fts_tokens) > 0;
END;

CREATE TABLE IF NOT EXISTS corpus_volumes (
  volume_id       TEXT PRIMARY KEY,
  label           TEXT NOT NULL,
  file_name       TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'sealed'
                  CHECK (status IN ('active', 'sealed', 'missing', 'corrupted')),
  min_occurred_at TEXT,
  max_occurred_at TEXT,
  session_count   INTEGER NOT NULL DEFAULT 0,
  segment_count   INTEGER NOT NULL DEFAULT 0,
  size_bytes      INTEGER NOT NULL DEFAULT 0,
  sha256          TEXT NOT NULL DEFAULT '',
  sealed_at       TEXT NOT NULL,
  checked_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corpus_tombstones (
  tombstone_id TEXT PRIMARY KEY,
  host         TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  reason       TEXT NOT NULL DEFAULT '',
  deleted_by   TEXT NOT NULL DEFAULT 'owner',
  deleted_at   TEXT NOT NULL,
  UNIQUE (host, session_id)
);
