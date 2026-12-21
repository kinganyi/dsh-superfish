-- SuperFish control v30 -> v31 — Companion ordinary-memory validity ("valid_until").
--
-- Additive only. Existing companion tables, rows, revision history and the contentless recall
-- FTS table are left untouched: old record rows receive valid_until = NULL (long-lived), and
-- their `seq` rowids used by sf_companion_recall stay the same.
--
-- `valid_until` is an optional UTC ISO-8601 instant (`YYYY-MM-DDTHH:mm:ss.sssZ`) for ordinary
-- memory records only. It never touches due_at/done for commitments, reflections, origins,
-- message bodies or the append-only current/revision version structure. An expired memory is
-- still kept, still listed for the owner and can be renewed (a new version) or forgotten.
-- Expiry only filters recall / owner local answers at read time; nothing is auto-deleted and
-- there is no background task.
--
-- SQLite permits a CHECK on an added column that mentions another column of the same row, so
-- the cross-column rule is enforced both by the column CHECK and by BEFORE triggers (the
-- triggers also cover an UPDATE that changes `kind` without mentioning valid_until).
ALTER TABLE sf_companion_records ADD COLUMN valid_until TEXT
  CHECK (
    valid_until IS NULL OR (
      kind = 'memory'
      AND valid_until GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
    )
  );

CREATE TRIGGER IF NOT EXISTS trg_sf_companion_records_validity_bi
BEFORE INSERT ON sf_companion_records
WHEN NEW.valid_until IS NOT NULL AND (
  NEW.kind <> 'memory' OR NEW.valid_until NOT GLOB
    '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
)
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_records.valid_until only accepts UTC ISO-8601 ordinary memory expiry');
END;

CREATE TRIGGER IF NOT EXISTS trg_sf_companion_records_validity_bu
BEFORE UPDATE OF kind, valid_until ON sf_companion_records
WHEN NEW.valid_until IS NOT NULL AND (
  NEW.kind <> 'memory' OR NEW.valid_until NOT GLOB
    '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
)
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_records.valid_until only accepts UTC ISO-8601 ordinary memory expiry');
END;
