-- SuperFish control v35 -> v36 — durable Companion forgotten-message tombstones.
--
-- Additive only. No existing table, row, message, record, summary or migration ledger entry is
-- modified or deleted here. A tombstone is a separate, append-only fact keyed by the source
-- message id: it stores only ids, a UTC timestamp and a fixed/short reason — never conversation
-- text, proposal body, summary prose or owner id.
--
-- A "forgotten" message is never erased from the owner's own chat history (text, sources and
-- copy stay intact). It is instead excluded from every model-facing projection: history sent to
-- the model, thread-summary generation input/rollup, pending proposals and record saving from
-- that source. Rows are append-only: UPDATE and ordinary DELETE are rejected. ON DELETE CASCADE
-- still removes the tombstone together with its owning message when the thread is explicitly
-- deleted (at that point the parent message no longer exists during the cascade).
--
-- The record guards make "forgotten" and a current record bound to that message mutually
-- exclusive even against direct SQL, mirroring the dismissal guards of migration 0034.

CREATE TABLE sf_companion_forgotten_messages (
  message_id   TEXT PRIMARY KEY
                 CHECK (
                   typeof(message_id) = 'text'
                   AND length(message_id) BETWEEN 1 AND 160
                   AND message_id = trim(message_id)
                 )
                 REFERENCES sf_companion_messages(id) ON UPDATE RESTRICT ON DELETE CASCADE,
  forgotten_at TEXT NOT NULL
                 CHECK (
                   typeof(forgotten_at) = 'text'
                   AND length(forgotten_at) = 24
                   AND forgotten_at GLOB
                     '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                   AND strftime('%Y-%m-%dT%H:%M:%fZ', forgotten_at) IS forgotten_at
                 ),
  record_id    TEXT
                 CHECK (
                   record_id IS NULL OR (
                     typeof(record_id) = 'text'
                     AND length(record_id) BETWEEN 1 AND 128
                     AND instr(record_id, char(0)) = 0
                   )
                 ),
  reason       TEXT
                 CHECK (
                   reason IS NULL OR (
                     typeof(reason) = 'text'
                     AND length(reason) BETWEEN 1 AND 200
                     AND instr(reason, char(0)) = 0
                   )
                 )
);

CREATE INDEX idx_sf_companion_forgotten_messages_time
  ON sf_companion_forgotten_messages(forgotten_at DESC);

CREATE TRIGGER trg_sf_companion_forgotten_messages_no_update
BEFORE UPDATE ON sf_companion_forgotten_messages
BEGIN
  SELECT RAISE(ABORT, 'companion forgotten messages are append-only');
END;

CREATE TRIGGER trg_sf_companion_forgotten_messages_no_delete
BEFORE DELETE ON sf_companion_forgotten_messages
WHEN EXISTS (
  SELECT 1 FROM sf_companion_messages m WHERE m.id = OLD.message_id
)
BEGIN
  SELECT RAISE(ABORT, 'companion forgotten messages are append-only');
END;

CREATE TRIGGER trg_sf_companion_records_not_forgotten_bi
BEFORE INSERT ON sf_companion_records
WHEN NEW.current = 1
  AND NEW.message_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM sf_companion_forgotten_messages f WHERE f.message_id = NEW.message_id
  )
BEGIN
  SELECT RAISE(ABORT, 'companion message has been forgotten');
END;

CREATE TRIGGER trg_sf_companion_records_not_forgotten_bu
BEFORE UPDATE OF message_id, current ON sf_companion_records
WHEN NEW.current = 1
  AND NEW.message_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM sf_companion_forgotten_messages f WHERE f.message_id = NEW.message_id
  )
BEGIN
  SELECT RAISE(ABORT, 'companion message has been forgotten');
END;

ANALYZE;
