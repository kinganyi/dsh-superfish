-- SuperFish v2.2 Control DB Migration:
-- 1. Multi-directory project/stream roots (`sf_project_roots`)
-- 2. Structured Key Results (`sf_project_key_results`)
-- 3. Stream Team Leader binding (`sf_streams.leader_bot_id`, `leader_session_uid`, `description`)
-- 4. Project-level Leader Question Interception toggle (`sf_projects.leader_question_intercept`, default 1)
-- 5. Tiered Question Interception & Escalation ledger (`sf_question_tickets`)

ALTER TABLE sf_projects ADD COLUMN leader_question_intercept INTEGER NOT NULL DEFAULT 1 CHECK (leader_question_intercept IN (0, 1));

ALTER TABLE sf_streams ADD COLUMN leader_bot_id TEXT REFERENCES sf_bots (bot_id);
ALTER TABLE sf_streams ADD COLUMN leader_session_uid TEXT;
ALTER TABLE sf_streams ADD COLUMN description TEXT NOT NULL DEFAULT '';

CREATE TABLE sf_project_roots (
  root_id    TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  stream_id  TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  path       TEXT NOT NULL CHECK (length(trim(path)) > 0),
  label      TEXT NOT NULL DEFAULT '',
  added_by   TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  UNIQUE (project_id, path)
);

CREATE INDEX idx_sf_project_roots_project ON sf_project_roots (project_id, created_at ASC);

-- Backfill any existing single `sf_projects.root_path` cleanly into `sf_project_roots`
INSERT OR IGNORE INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at)
SELECT
  'prt_mig_' || project_id,
  project_id,
  NULL,
  root_path,
  '主工作目录',
  'migration',
  updated_at
FROM sf_projects
WHERE root_path IS NOT NULL AND length(trim(root_path)) > 0;

CREATE TABLE sf_project_key_results (
  kr_id        TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  stream_id    TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  title        TEXT NOT NULL CHECK (length(trim(title)) > 0),
  acceptance   TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'in_progress', 'at_risk', 'achieved')),
  owner_bot_id TEXT REFERENCES sf_bots (bot_id) ON DELETE SET NULL,
  progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  updated_by   TEXT NOT NULL DEFAULT 'owner',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE INDEX idx_sf_project_kr_project ON sf_project_key_results (project_id, status, created_at ASC);

CREATE TABLE sf_question_tickets (
  ticket_id              TEXT PRIMARY KEY,
  project_id             TEXT REFERENCES sf_projects (project_id) ON DELETE SET NULL,
  stream_id              TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  source_session_uid     TEXT REFERENCES sf_sessions (session_uid) ON DELETE SET NULL,
  source_host_session_id TEXT NOT NULL DEFAULT '',
  source_bot_id          TEXT REFERENCES sf_bots (bot_id) ON DELETE SET NULL,
  leader_bot_id          TEXT REFERENCES sf_bots (bot_id) ON DELETE SET NULL,
  leader_session_uid     TEXT,
  dsh_call_id            TEXT,
  questions_json         TEXT NOT NULL CHECK (json_valid(questions_json)),
  status                 TEXT NOT NULL DEFAULT 'routed_to_leader'
                         CHECK (status IN ('routed_to_leader', 'escalated_to_pm', 'awaiting_human', 'answered', 'aborted', 'timed_out')),
  handled_by_kind        TEXT,
  handled_by_id          TEXT,
  leader_context         TEXT NOT NULL DEFAULT '',
  recommendation         TEXT NOT NULL DEFAULT '',
  answers_json           TEXT,
  created_at             TEXT NOT NULL,
  resolved_at            TEXT
);

CREATE INDEX idx_sf_question_tickets_project ON sf_question_tickets (project_id, status, created_at DESC);
CREATE INDEX idx_sf_question_tickets_status ON sf_question_tickets (status, created_at DESC);

-- 6. Recursion Guard on analyst sessions + Externalized Resumable Analysis Batch Ledger
ALTER TABLE sf_sessions ADD COLUMN is_analyst INTEGER NOT NULL DEFAULT 0 CHECK (is_analyst IN (0, 1));

CREATE TABLE sf_analysis_batches (
  batch_id            TEXT PRIMARY KEY,
  group_kind          TEXT NOT NULL CHECK (group_kind IN ('vault_analysis', 'corpus_triage', 'corpus_distill')),
  stage               INTEGER NOT NULL DEFAULT 1 CHECK (stage IN (1, 2)),
  cursor_start        INTEGER NOT NULL DEFAULT 0,
  cursor_end          INTEGER NOT NULL DEFAULT 0,
  item_count          INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'running', 'done', 'failed')),
  analyst_session_uid TEXT,
  kept_count          INTEGER NOT NULL DEFAULT 0,
  junk_count          INTEGER NOT NULL DEFAULT 0,
  proposals_created   INTEGER NOT NULL DEFAULT 0,
  summary_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX idx_sf_analysis_batches_group ON sf_analysis_batches (group_kind, status, created_at DESC);

-- Judgments live BESIDE the corpus archive (never mutating corpus.sqlite!)
CREATE TABLE sf_corpus_triage (
  segment_id       INTEGER PRIMARY KEY,
  batch_id         TEXT NOT NULL REFERENCES sf_analysis_batches (batch_id) ON DELETE CASCADE,
  verdict          TEXT NOT NULL CHECK (verdict IN ('high_value', 'junk', 'skip')),
  reason           TEXT NOT NULL DEFAULT '',
  bot_id           TEXT,
  triaged_at       TEXT NOT NULL
);

CREATE INDEX idx_sf_corpus_triage_verdict ON sf_corpus_triage (verdict, triaged_at DESC);

-- Vault classification metadata written back by the Vault Analysis Group
CREATE TABLE sf_vault_doc_meta (
  doc_id            TEXT PRIMARY KEY,
  category          TEXT NOT NULL DEFAULT '未分类',
  summary           TEXT NOT NULL DEFAULT '',
  analyzed_batch_id TEXT,
  updated_at        TEXT NOT NULL
);

UPDATE sf_meta SET value = 'v2.2-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
