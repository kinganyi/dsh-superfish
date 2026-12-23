-- SuperFish control v37 -> v38 — Companion summary candidates (owner-reviewed, pending-only).
--
-- Additive only. Existing thread summaries, records, FTS, messages, self revisions, core memory
-- and every earlier table are untouched. A summary candidate is an untrusted, host-generated
-- suggestion extracted from ONE active thread summary; it is never a record, never context and
-- never recall. Only the owner's explicit review can turn a pending candidate into an ordinary
-- `sf_companion_records` row (the service does this in the same transaction).
--
-- Lifecycle:
--   * rows are born `pending` only; all reviewed_* fields are NULL;
--   * `pending` -> `accepted` | `rejected` | `invalid` is the only transition;
--   * `accepted` requires an accepted_record_id (ordinary record id) and reviewed_at;
--   * `rejected`/`invalid` are terminal; terminal rows are immutable (no revival);
--   * direct DELETE is rejected; deleting the owning thread cascades candidates away;
--   * a partial unique index blocks the same (owner, dedupe_key) while pending/accepted/rejected;
--     invalid rows are excluded so a new summary may re-propose the same text.
--
-- INSERT guard: the source summary must exist with the same owner_id / thread_id / version and
-- be an `active` row. "Current usability" (message advance, forgotten source) is checked by the
-- service before generation and again at write time via getActive(); a candidate that goes
-- stale is marked invalid by the read/review path (`invalid_reason`).

CREATE TABLE sf_companion_summary_candidates (
  id                     TEXT PRIMARY KEY
                           CHECK (typeof(id) = 'text' AND length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_id               TEXT NOT NULL
                           CHECK (length(trim(owner_id)) > 0 AND length(owner_id) <= 128
                             AND owner_id = trim(owner_id)),
  thread_id              TEXT NOT NULL REFERENCES sf_companion_threads(id) ON DELETE CASCADE,
  source_summary_id      TEXT NOT NULL REFERENCES sf_companion_thread_summaries(id) ON DELETE CASCADE,
  source_summary_version INTEGER NOT NULL
                           CHECK (typeof(source_summary_version) = 'integer' AND source_summary_version >= 1),
  kind                   TEXT NOT NULL CHECK (kind IN ('memory','reflection')),
  text                   TEXT NOT NULL
                           CHECK (typeof(text) = 'text' AND length(text) BETWEEN 1 AND 200 AND text = trim(text)),
  dedupe_key             TEXT NOT NULL
                           CHECK (typeof(dedupe_key) = 'text' AND length(dedupe_key) = 64
                             AND dedupe_key NOT GLOB '*[^0-9a-f]*'),
  proposed_at            TEXT NOT NULL
                           CHECK (length(proposed_at) = 24
                             AND proposed_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(proposed_at) IS NOT NULL),
  review_status          TEXT NOT NULL DEFAULT 'pending'
                           CHECK (review_status IN ('pending','accepted','rejected','invalid')),
  reviewed_at            TEXT
                           CHECK (reviewed_at IS NULL OR (length(reviewed_at) = 24
                             AND reviewed_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(reviewed_at) IS NOT NULL)),
  accepted_record_id     TEXT
                           CHECK (accepted_record_id IS NULL OR (typeof(accepted_record_id) = 'text'
                             AND length(accepted_record_id) BETWEEN 1 AND 128
                             AND accepted_record_id = trim(accepted_record_id))),
  invalid_reason         TEXT
                           CHECK (invalid_reason IS NULL OR invalid_reason IN
                             ('source_summary_superseded','source_summary_stale',
                              'source_summary_forgotten','source_summary_missing')),
  CHECK (
    (review_status = 'pending' AND reviewed_at IS NULL
      AND accepted_record_id IS NULL AND invalid_reason IS NULL)
    OR (review_status = 'accepted' AND reviewed_at IS NOT NULL
      AND accepted_record_id IS NOT NULL AND invalid_reason IS NULL)
    OR (review_status = 'rejected' AND reviewed_at IS NOT NULL
      AND accepted_record_id IS NULL AND invalid_reason IS NULL)
    OR (review_status = 'invalid' AND reviewed_at IS NOT NULL
      AND accepted_record_id IS NULL AND invalid_reason IS NOT NULL)
  )
);

CREATE INDEX idx_sf_companion_summary_candidates_thread
  ON sf_companion_summary_candidates(thread_id, review_status, proposed_at DESC);
CREATE UNIQUE INDEX uq_sf_companion_summary_candidates_dedupe
  ON sf_companion_summary_candidates(owner_id, dedupe_key)
  WHERE review_status IN ('pending','accepted','rejected');

-- Candidate text is single-line: all C0/C1 controls (including newline/tab), bidi overrides or
-- isolates, zero-width/BOM characters and line/paragraph separators are rejected.
CREATE TRIGGER trg_sf_companion_summary_candidates_text_guard
BEFORE INSERT ON sf_companion_summary_candidates
WHEN NOT (
      instr(NEW.text, char(0)) = 0
      AND instr(NEW.text, char(1)) = 0
      AND instr(NEW.text, char(2)) = 0
      AND instr(NEW.text, char(3)) = 0
      AND instr(NEW.text, char(4)) = 0
      AND instr(NEW.text, char(5)) = 0
      AND instr(NEW.text, char(6)) = 0
      AND instr(NEW.text, char(7)) = 0
      AND instr(NEW.text, char(8)) = 0
      AND instr(NEW.text, char(9)) = 0
      AND instr(NEW.text, char(10)) = 0
      AND instr(NEW.text, char(11)) = 0
      AND instr(NEW.text, char(12)) = 0
      AND instr(NEW.text, char(13)) = 0
      AND instr(NEW.text, char(14)) = 0
      AND instr(NEW.text, char(15)) = 0
      AND instr(NEW.text, char(16)) = 0
      AND instr(NEW.text, char(17)) = 0
      AND instr(NEW.text, char(18)) = 0
      AND instr(NEW.text, char(19)) = 0
      AND instr(NEW.text, char(20)) = 0
      AND instr(NEW.text, char(21)) = 0
      AND instr(NEW.text, char(22)) = 0
      AND instr(NEW.text, char(23)) = 0
      AND instr(NEW.text, char(24)) = 0
      AND instr(NEW.text, char(25)) = 0
      AND instr(NEW.text, char(26)) = 0
      AND instr(NEW.text, char(27)) = 0
      AND instr(NEW.text, char(28)) = 0
      AND instr(NEW.text, char(29)) = 0
      AND instr(NEW.text, char(30)) = 0
      AND instr(NEW.text, char(31)) = 0
      AND instr(NEW.text, char(127)) = 0
      AND instr(NEW.text, char(128)) = 0
      AND instr(NEW.text, char(129)) = 0
      AND instr(NEW.text, char(130)) = 0
      AND instr(NEW.text, char(131)) = 0
      AND instr(NEW.text, char(132)) = 0
      AND instr(NEW.text, char(133)) = 0
      AND instr(NEW.text, char(134)) = 0
      AND instr(NEW.text, char(135)) = 0
      AND instr(NEW.text, char(136)) = 0
      AND instr(NEW.text, char(137)) = 0
      AND instr(NEW.text, char(138)) = 0
      AND instr(NEW.text, char(139)) = 0
      AND instr(NEW.text, char(140)) = 0
      AND instr(NEW.text, char(141)) = 0
      AND instr(NEW.text, char(142)) = 0
      AND instr(NEW.text, char(143)) = 0
      AND instr(NEW.text, char(144)) = 0
      AND instr(NEW.text, char(145)) = 0
      AND instr(NEW.text, char(146)) = 0
      AND instr(NEW.text, char(147)) = 0
      AND instr(NEW.text, char(148)) = 0
      AND instr(NEW.text, char(149)) = 0
      AND instr(NEW.text, char(150)) = 0
      AND instr(NEW.text, char(151)) = 0
      AND instr(NEW.text, char(152)) = 0
      AND instr(NEW.text, char(153)) = 0
      AND instr(NEW.text, char(154)) = 0
      AND instr(NEW.text, char(155)) = 0
      AND instr(NEW.text, char(156)) = 0
      AND instr(NEW.text, char(157)) = 0
      AND instr(NEW.text, char(158)) = 0
      AND instr(NEW.text, char(159)) = 0
      AND instr(NEW.text, char(1564)) = 0
      AND instr(NEW.text, char(8203)) = 0
      AND instr(NEW.text, char(8204)) = 0
      AND instr(NEW.text, char(8205)) = 0
      AND instr(NEW.text, char(8206)) = 0
      AND instr(NEW.text, char(8207)) = 0
      AND instr(NEW.text, char(8232)) = 0
      AND instr(NEW.text, char(8233)) = 0
      AND instr(NEW.text, char(8234)) = 0
      AND instr(NEW.text, char(8235)) = 0
      AND instr(NEW.text, char(8236)) = 0
      AND instr(NEW.text, char(8237)) = 0
      AND instr(NEW.text, char(8238)) = 0
      AND instr(NEW.text, char(8288)) = 0
      AND instr(NEW.text, char(8294)) = 0
      AND instr(NEW.text, char(8295)) = 0
      AND instr(NEW.text, char(8296)) = 0
      AND instr(NEW.text, char(8297)) = 0
      AND instr(NEW.text, char(65279)) = 0
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion summary candidate text');
END;

-- Rows are born pending only. The source summary must exist with the same owner_id / thread_id /
-- version and be an active row. Review state columns cannot be supplied by an insert caller.
CREATE TRIGGER trg_sf_companion_summary_candidates_insert_guard
BEFORE INSERT ON sf_companion_summary_candidates
WHEN NEW.review_status <> 'pending'
  OR NEW.reviewed_at IS NOT NULL
  OR NEW.accepted_record_id IS NOT NULL
  OR NEW.invalid_reason IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM sf_companion_thread_summaries s
     WHERE s.id = NEW.source_summary_id
       AND s.owner_id = NEW.owner_id
       AND s.thread_id = NEW.thread_id
       AND s.version = NEW.source_summary_version
       AND s.status = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid companion summary candidate insert');
END;

-- Only pending -> accepted | rejected | invalid. Every content/provenance column is immutable.
CREATE TRIGGER trg_sf_companion_summary_candidates_transition
BEFORE UPDATE ON sf_companion_summary_candidates
WHEN NOT (
  OLD.review_status = 'pending'
  AND NEW.review_status IN ('accepted','rejected','invalid')
  AND NEW.id IS OLD.id
  AND NEW.owner_id IS OLD.owner_id
  AND NEW.thread_id IS OLD.thread_id
  AND NEW.source_summary_id IS OLD.source_summary_id
  AND NEW.source_summary_version IS OLD.source_summary_version
  AND NEW.kind IS OLD.kind
  AND NEW.text IS OLD.text
  AND NEW.dedupe_key IS OLD.dedupe_key
  AND NEW.proposed_at IS OLD.proposed_at
  AND NEW.reviewed_at IS NOT NULL
  AND julianday(NEW.reviewed_at) >= julianday(OLD.proposed_at)
  AND (
    (NEW.review_status = 'accepted' AND NEW.accepted_record_id IS NOT NULL
      AND NEW.invalid_reason IS NULL)
    OR (NEW.review_status = 'rejected' AND NEW.accepted_record_id IS NULL
      AND NEW.invalid_reason IS NULL)
    OR (NEW.review_status = 'invalid' AND NEW.accepted_record_id IS NULL
      AND NEW.invalid_reason IS NOT NULL)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion summary candidate transition; terminal rows are immutable');
END;

CREATE TRIGGER trg_sf_companion_summary_candidates_terminal_immutable
BEFORE UPDATE ON sf_companion_summary_candidates
WHEN OLD.review_status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'terminal companion summary candidate is immutable');
END;

-- Direct deletion is forbidden; only deleting the owning thread cascades candidates away.
CREATE TRIGGER trg_sf_companion_summary_candidates_no_delete
BEFORE DELETE ON sf_companion_summary_candidates
WHEN EXISTS (SELECT 1 FROM sf_companion_threads t WHERE t.id = OLD.thread_id)
BEGIN
  SELECT RAISE(ABORT, 'companion summary candidates are retained and cannot be deleted');
END;

ANALYZE;
