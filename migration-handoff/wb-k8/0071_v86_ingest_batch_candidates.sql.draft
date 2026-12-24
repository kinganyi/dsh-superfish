CREATE TABLE IF NOT EXISTS sf_ingest_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES sf_ingest_batch_runs(run_id),
  candidate_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('material','memory')),
  title TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  excerpt_text TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  sensitivity_flags_json TEXT NOT NULL DEFAULT '[]',
  est_tokens INTEGER NOT NULL DEFAULT 0 CHECK (est_tokens >= 0),
  user_selected INTEGER NOT NULL DEFAULT 0 CHECK (user_selected IN (0,1)),
  committed INTEGER NOT NULL DEFAULT 0 CHECK (committed IN (0,1)),
  updated_at TEXT NOT NULL,
  UNIQUE (run_id, candidate_id)
);
CREATE INDEX IF NOT EXISTS idx_sf_ingest_candidates_kind ON sf_ingest_candidates(run_id, kind);
CREATE INDEX IF NOT EXISTS idx_sf_ingest_candidates_selected ON sf_ingest_candidates(run_id, user_selected);
