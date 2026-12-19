-- @disable-foreign-keys
-- SuperFish Wave2 Y-02 — bring the two dual-track store schemas into the control ledger
-- (control v18 -> v19), completing DB-O2 / DB-Y1 for the store-owned tables.
--
-- Before this migration `LibraryStore` and `CompanionStore` ran `CREATE TABLE IF NOT EXISTS`
-- in their constructors, bypassing sf_migrations, checksum verification and verifyMigrations().
-- From v19 on, ALL control tables are created here; the stores only verify/seed rows.
--
-- 1. sf_library_*: final constrained shape.
--    * sf_library_projects.project_id references sf_projects(project_id) ON DELETE CASCADE.
--    * json_valid(metadata) CHECK on sf_library_items and sf_library_versions (DB-Y1).
--    * Existing legacy rows are rebuilt in place. Orphan link rows (project/item already gone)
--      are dropped by the copy's EXISTS predicates; all valid data, versions and audit events
--      are preserved. Invalid metadata fails the CHECK and rolls the whole migration back.
-- 2. sf_companion_* (4 tables + contentless FTS5): adopted verbatim, idempotently; the
--    singleton profile row is still minted by CompanionStore on first use so its identity is
--    never synthesized by a migration.
-- 3. sf_question_tickets.answers_json: write guards for malformed JSON (existing readers use
--    parseJsonSafe; legacy rows with malformed data remain readable and untouched).
--
-- Fresh databases take the same non-branching path: legacy-shaped shims are created empty and
-- immediately replaced, so the committed schema is only the final constrained version.

-- ── 1. Ensure shim tables exist (no-op on a legacy DB created by the old constructors) ─────
CREATE TABLE IF NOT EXISTS sf_library_items (
  id TEXT PRIMARY KEY, version INTEGER NOT NULL, kind TEXT NOT NULL, metadata TEXT NOT NULL,
  sealed TEXT, stamp TEXT, identity TEXT NOT NULL,
  CHECK ((kind='credential') = (sealed IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS sf_library_versions (
  item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(item_id, version)
);
CREATE TABLE IF NOT EXISTS sf_library_projects (
  project_id TEXT NOT NULL, item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE,
  PRIMARY KEY(project_id, item_id)
);
CREATE INDEX IF NOT EXISTS sf_library_reverse ON sf_library_projects(item_id);
CREATE TABLE IF NOT EXISTS sf_library_events (
  item_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sf_library_reads ON sf_library_events(item_id, action, at DESC);

-- ── 2. Build the final library tables and copy every valid legacy row ──────────────────────
CREATE TABLE sf_library_items_v19 (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  metadata TEXT NOT NULL CHECK (json_valid(metadata)),
  sealed TEXT,
  stamp TEXT,
  identity TEXT NOT NULL,
  CHECK ((kind='credential') = (sealed IS NOT NULL))
);
INSERT INTO sf_library_items_v19 (id, version, kind, metadata, sealed, stamp, identity)
SELECT id, version, kind, metadata, sealed, stamp, identity FROM sf_library_items;

-- Stash child rows in FK-free temp shapes so the old parent can be dropped and renamed cleanly.
CREATE TABLE sf_library_versions_v19_row (
  item_id TEXT NOT NULL, version INTEGER NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(item_id, version)
);
INSERT INTO sf_library_versions_v19_row (item_id, version, metadata)
SELECT v.item_id, v.version, v.metadata FROM sf_library_versions v
WHERE EXISTS (SELECT 1 FROM sf_library_items_v19 i WHERE i.id = v.item_id);

CREATE TABLE sf_library_projects_v19_row (
  project_id TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY(project_id, item_id)
);
INSERT INTO sf_library_projects_v19_row (project_id, item_id)
SELECT p.project_id, p.item_id FROM sf_library_projects p
WHERE EXISTS (SELECT 1 FROM sf_library_items_v19 i WHERE i.id = p.item_id)
  AND EXISTS (SELECT 1 FROM sf_projects pr WHERE pr.project_id = p.project_id);

DROP TABLE sf_library_projects;
DROP TABLE sf_library_versions;
DROP TABLE sf_library_items;
ALTER TABLE sf_library_items_v19 RENAME TO sf_library_items;

CREATE TABLE sf_library_versions (
  item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  metadata TEXT NOT NULL CHECK (json_valid(metadata)),
  PRIMARY KEY(item_id, version)
);
INSERT INTO sf_library_versions (item_id, version, metadata)
SELECT item_id, version, metadata FROM sf_library_versions_v19_row;
DROP TABLE sf_library_versions_v19_row;

CREATE TABLE sf_library_projects (
  project_id TEXT NOT NULL REFERENCES sf_projects(project_id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE,
  PRIMARY KEY(project_id, item_id)
);
INSERT INTO sf_library_projects (project_id, item_id)
SELECT project_id, item_id FROM sf_library_projects_v19_row;
DROP TABLE sf_library_projects_v19_row;

CREATE INDEX sf_library_reverse ON sf_library_projects(item_id);
CREATE INDEX IF NOT EXISTS sf_library_reads ON sf_library_events(item_id, action, at DESC);

-- ── 3. Adopt the owner-private companion schema verbatim ───────────────────────────────────
CREATE TABLE IF NOT EXISTS sf_companion_profile (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  schema_version INTEGER NOT NULL,
  id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  model_ref TEXT NOT NULL DEFAULT '',
  quiet INTEGER NOT NULL DEFAULT 0 CHECK(quiet IN (0, 1)),
  allow_context INTEGER NOT NULL DEFAULT 0 CHECK(allow_context IN (0, 1))
);
CREATE TABLE IF NOT EXISTS sf_companion_threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sf_companion_recent ON sf_companion_threads(updated_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS sf_companion_messages (
  seq INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  thread_id TEXT NOT NULL REFERENCES sf_companion_threads(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  request_hash TEXT,
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  details TEXT CHECK(json_valid(details) OR details IS NULL),
  UNIQUE(request_id, role)
);
CREATE INDEX IF NOT EXISTS sf_companion_messages_in_thread ON sf_companion_messages(thread_id, seq);
CREATE TABLE IF NOT EXISTS sf_companion_records (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('memory', 'commitment', 'reflection', 'origin')),
  text TEXT NOT NULL,
  due_at TEXT,
  done INTEGER NOT NULL CHECK(done IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  message_id TEXT REFERENCES sf_companion_messages(id) ON DELETE SET NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  current INTEGER NOT NULL CHECK(current IN (0, 1)),
  UNIQUE(id, version),
  CHECK(kind = 'commitment' OR (done = 0 AND due_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS sf_companion_head ON sf_companion_records(id) WHERE current = 1;
CREATE UNIQUE INDEX IF NOT EXISTS sf_companion_confirmation ON sf_companion_records(message_id) WHERE current = 1;
CREATE INDEX IF NOT EXISTS sf_companion_sources ON sf_companion_records(message_id);
CREATE INDEX IF NOT EXISTS sf_companion_latest ON sf_companion_records(seq DESC) WHERE current = 1;
CREATE INDEX IF NOT EXISTS sf_companion_due ON sf_companion_records(due_at, seq)
  WHERE current = 1 AND kind = 'commitment' AND done = 0;
CREATE VIRTUAL TABLE IF NOT EXISTS sf_companion_recall USING fts5(
  tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
);

-- ── 4. DB-Y1 write guards for sf_question_tickets.answers_json ────────────────────────────
-- (existing rows are left untouched; m1-projects-store already reads through parseJsonSafe).
CREATE TRIGGER IF NOT EXISTS trg_sf_question_tickets_answers_json_bi
BEFORE INSERT ON sf_question_tickets
WHEN NEW.answers_json IS NOT NULL AND json_valid(NEW.answers_json) <> 1
BEGIN
  SELECT RAISE(ABORT, 'sf_question_tickets.answers_json must be valid JSON');
END;
CREATE TRIGGER IF NOT EXISTS trg_sf_question_tickets_answers_json_bu
BEFORE UPDATE OF answers_json ON sf_question_tickets
WHEN NEW.answers_json IS NOT NULL AND json_valid(NEW.answers_json) <> 1
BEGIN
  SELECT RAISE(ABORT, 'sf_question_tickets.answers_json must be valid JSON');
END;

ANALYZE;
