-- SuperFish control v33 -> v34 — persistent Companion proposal dismissals.
--
-- Additive only. Original sf_companion_messages / details, threads, records, FTS and every
-- earlier table remain untouched: a dismissal is a separate durable tombstone keyed by the
-- assistant message id. It stores no proposal body, no conversation text and no owner id.
--
-- Scope: only ordinary memory / commitment / reflection proposals on an assistant message with
-- valid JSON details can be dismissed. Missing messages, user messages, missing/malformed
-- proposals, setting proposals (theme / quiet) and already-saved proposals are rejected by the
-- insert guard. A saved record (current = 1) linked to a dismissed message is rejected by the
-- record guards, so save and dismiss are mutually exclusive even against direct SQL.
--
-- Rows are append-only: UPDATE and ordinary DELETE are rejected. ON DELETE CASCADE still removes
-- the tombstone when its owning thread/message is explicitly deleted through the existing
-- thread-deletion path (at that point the parent message no longer exists during the cascade).

CREATE TABLE sf_companion_proposal_dismissals (
  message_id   TEXT PRIMARY KEY
                 CHECK (
                   typeof(message_id) = 'text'
                   AND length(message_id) BETWEEN 1 AND 160
                   AND message_id = trim(message_id)
                 )
                 REFERENCES sf_companion_messages(id) ON UPDATE RESTRICT ON DELETE CASCADE,
  dismissed_at TEXT NOT NULL
                 CHECK (
                   typeof(dismissed_at) = 'text'
                   AND length(dismissed_at) = 24
                   AND dismissed_at GLOB
                     '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                   AND strftime('%Y-%m-%dT%H:%M:%fZ', dismissed_at) IS dismissed_at
                 ),
  note         TEXT
                 CHECK (
                   note IS NULL OR (
                     typeof(note) = 'text'
                     AND length(note) BETWEEN 1 AND 500
                     AND instr(note, char(0)) = 0
                   )
                 )
);

CREATE INDEX idx_sf_companion_proposal_dismissals_time
  ON sf_companion_proposal_dismissals(dismissed_at DESC);

CREATE TRIGGER trg_sf_companion_proposal_dismissals_insert_guard
BEFORE INSERT ON sf_companion_proposal_dismissals
WHEN NOT EXISTS (
  SELECT 1 FROM sf_companion_messages m
  WHERE m.id = NEW.message_id
    AND m.role = 'assistant'
    AND m.details IS NOT NULL
    AND json_valid(m.details)
    AND json_type(m.details, '$.proposal') = 'object'
    AND json_extract(m.details, '$.proposal.kind') IN ('memory', 'commitment', 'reflection')
    AND json_type(m.details, '$.proposal.text') = 'text'
    AND length(trim(json_extract(m.details, '$.proposal.text'))) > 0
    AND length(json_extract(m.details, '$.proposal.text')) <= 4000
)
OR EXISTS (
  SELECT 1 FROM sf_companion_records r
  WHERE r.message_id = NEW.message_id AND r.current = 1
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion proposal dismissal');
END;

CREATE TRIGGER trg_sf_companion_proposal_dismissals_no_update
BEFORE UPDATE ON sf_companion_proposal_dismissals
BEGIN
  SELECT RAISE(ABORT, 'companion proposal dismissals are append-only');
END;

CREATE TRIGGER trg_sf_companion_proposal_dismissals_no_delete
BEFORE DELETE ON sf_companion_proposal_dismissals
WHEN EXISTS (
  SELECT 1 FROM sf_companion_messages m WHERE m.id = OLD.message_id
)
BEGIN
  SELECT RAISE(ABORT, 'companion proposal dismissals are append-only');
END;

CREATE TRIGGER trg_sf_companion_records_not_dismissed_bi
BEFORE INSERT ON sf_companion_records
WHEN NEW.current = 1
  AND NEW.message_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM sf_companion_proposal_dismissals d WHERE d.message_id = NEW.message_id
  )
BEGIN
  SELECT RAISE(ABORT, 'companion proposal has been dismissed');
END;

CREATE TRIGGER trg_sf_companion_records_not_dismissed_bu
BEFORE UPDATE OF message_id, current ON sf_companion_records
WHEN NEW.current = 1
  AND NEW.message_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM sf_companion_proposal_dismissals d WHERE d.message_id = NEW.message_id
  )
BEGIN
  SELECT RAISE(ABORT, 'companion proposal has been dismissed');
END;

ANALYZE;
