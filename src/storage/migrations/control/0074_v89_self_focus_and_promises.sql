-- One pointer across home, pet and DSH. No row yet means revision 0; clear never deletes it.
CREATE TABLE IF NOT EXISTS sf_self_focus (
  focus_key        TEXT NOT NULL PRIMARY KEY CHECK (focus_key = 'main'),
  subject_kind     TEXT NOT NULL CHECK (subject_kind IN ('handoff','grant','artifact','question','none')),
  subject_id       TEXT,
  title            TEXT,
  last_evidence_at TEXT,
  source_surface   TEXT CHECK (source_surface IN ('home','pet','dsh')),
  revision         INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision > 0),
  updated_at       TEXT NOT NULL,
  CHECK ((subject_kind = 'none' AND subject_id IS NULL AND title IS NULL AND last_evidence_at IS NULL)
      OR (subject_kind <> 'none' AND subject_id IS NOT NULL AND length(trim(subject_id)) > 0))
);

CREATE TABLE IF NOT EXISTS sf_self_promises (
  promise_id  TEXT NOT NULL PRIMARY KEY CHECK (length(trim(promise_id)) > 0),
  content     TEXT NOT NULL CHECK (length(trim(content)) > 0),
  due_at      TEXT,
  status      TEXT NOT NULL CHECK (status IN ('open','kept','released')),
  source_ref  TEXT,
  actor       TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  created_at  TEXT NOT NULL,
  resolved_at TEXT,
  CHECK ((status = 'open') = (resolved_at IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_sf_self_promises_open
  ON sf_self_promises(due_at, created_at, promise_id) WHERE status = 'open';
