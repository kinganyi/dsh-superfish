-- SuperFish v2.1 Derived Session Corpus Baseline (aligned with frozen corpus schema + FTS5)

CREATE TABLE corpus_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL CHECK (length(checksum) = 64),
  applied_at TEXT NOT NULL
);

CREATE TABLE corpus_meta (
  k          TEXT PRIMARY KEY,
  v          TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE corpus_session (
  host              TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  sid8              TEXT NOT NULL,
  title             TEXT,
  cwd               TEXT,
  workspace         TEXT NOT NULL DEFAULT '',
  project           TEXT NOT NULL DEFAULT '',
  project_source    TEXT NOT NULL DEFAULT '',
  citizen_id        TEXT,
  origin            TEXT NOT NULL DEFAULT 'main',
  parent_session    TEXT,
  delegation_depth  INTEGER NOT NULL DEFAULT 0,
  conversation_type TEXT NOT NULL DEFAULT 'unknown',
  started_at        TEXT,
  last_event_at     TEXT,
  segments          INTEGER NOT NULL DEFAULT 0,
  shadowed          INTEGER NOT NULL DEFAULT 0,
  extra             TEXT,
  PRIMARY KEY (host, session_id)
);

CREATE TABLE corpus_segment (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  host           TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  loc            TEXT NOT NULL,
  part           INTEGER NOT NULL DEFAULT 0,
  role           TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  msg_id         TEXT,
  turn           INTEGER,
  step           INTEGER,
  occurred_at    TEXT NOT NULL,
  text           TEXT NOT NULL,
  chars          INTEGER NOT NULL,
  redacted_count INTEGER NOT NULL DEFAULT 0,
  raw_sha256     TEXT NOT NULL,
  stored_sha256  TEXT NOT NULL,
  byte_from      INTEGER NOT NULL,
  byte_to        INTEGER NOT NULL,
  offset_space   TEXT NOT NULL,
  shadowed       INTEGER NOT NULL DEFAULT 0,
  ingested_at    TEXT NOT NULL,
  fts_tokens     TEXT NOT NULL DEFAULT '',
  UNIQUE (host, session_id, loc, part),
  FOREIGN KEY (host, session_id) REFERENCES corpus_session (host, session_id)
);

CREATE INDEX ix_cseg_live ON corpus_segment (host, session_id, occurred_at) WHERE shadowed = 0;
CREATE INDEX ix_cseg_time ON corpus_segment (occurred_at);

CREATE VIRTUAL TABLE corpus_segment_fts USING fts5 (
  fts_tokens,
  content = 'corpus_segment',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE corpus_source (
  host              TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  path              TEXT NOT NULL,
  format            TEXT NOT NULL,
  bytes_total       INTEGER NOT NULL DEFAULT 0,
  mtime_ns          INTEGER NOT NULL DEFAULT 0,
  events_seen       INTEGER NOT NULL DEFAULT 0,
  segments_kept     INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'ok',
  first_ingested_at TEXT NOT NULL,
  last_ingested_at  TEXT NOT NULL,
  PRIMARY KEY (host, session_id)
);

CREATE TABLE corpus_degraded (
  host        TEXT NOT NULL,
  path        TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (host, path, reason_code)
);
