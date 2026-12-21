-- SuperFish control v27 -> v28 — Companion core memory (bounded, owner-approved standing core).
--
-- Additive only. Existing sf_companion_records / profile / identity / self-revision / action
-- capability / attempt tables are untouched. Core memory is the small standing core about the
-- owner, the relationship, explicit agreements, preferences and boundaries. It is NOT fact or
-- episode memory: those remain sf_companion_records / FTS and are not written here.
--
-- A row is either an owner-authored entry (born active, approved_by = owner) or a companion_model
-- proposal (born proposed, approved_by NULL). Content and provenance are frozen at insert; the
-- only legal lifecycle edges are:
--   proposed -> active | rejected | withdrawn
--   active   -> retired
-- Old rows are never edited or deleted. Replacement retires the current active row and inserts
-- a NEW active row whose supersedes_id points at it; history is preserved and a chain never
-- branches (unique partial index on supersedes_id). version is a per-row optimistic token that
-- starts at 1 and is bumped by exactly one on each legal edge.
--
-- Hard quotas per bound owner (matching COMPANION_CORE_MEMORY_LIMITS): at most 32 active rows,
-- at most 6000 active text code points (SQLite length() counts code points), at most 16 pending
-- proposals. Triggers enforce the quotas inside the write transaction; BEGIN IMMEDIATE in the
-- store serialises concurrent writers.
--
-- The singleton binding row remembers the first owner id that opened the store; entries must
-- belong to that owner and triggers reject any other. source_refs_json is an optional bounded
-- array of strings (<=8, each <=160 code points) reserved for a future dependency/forgetting
-- DAG. It is opaque provenance, never an instruction.

CREATE TABLE sf_companion_core_memory_binding (
  singleton  INTEGER PRIMARY KEY CHECK(singleton = 1),
  owner_id   TEXT NOT NULL UNIQUE
               CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  bound_at   TEXT NOT NULL
               CHECK(length(bound_at) = 24 AND bound_at GLOB '????-??-??T??:??:??.???Z'
                     AND julianday(bound_at) IS NOT NULL)
);

CREATE TRIGGER trg_sf_companion_core_memory_binding_no_update
BEFORE UPDATE ON sf_companion_core_memory_binding
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_core_memory_binding is immutable');
END;

CREATE TRIGGER trg_sf_companion_core_memory_binding_no_delete
BEFORE DELETE ON sf_companion_core_memory_binding
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_core_memory_binding is immutable');
END;

CREATE TABLE sf_companion_core_memory (
  id               TEXT PRIMARY KEY
                     CHECK(length(id) > 0 AND length(id) <= 128 AND id = trim(id)),
  owner_id         TEXT NOT NULL
                     CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  category         TEXT NOT NULL
                     CHECK(category IN ('owner','relationship','agreement','preference','boundary')),
  text             TEXT NOT NULL
                     CHECK(length(text) >= 1 AND length(text) <= 500
                       AND text = trim(text)
                       AND instr(text, '  ') = 0
                       AND instr(text, char(0)) = 0
                       AND instr(text, char(9)) = 0
                       AND instr(text, char(10)) = 0
                       AND instr(text, char(13)) = 0
                       AND instr(text, char(1564)) = 0
                       AND instr(text, char(8203)) = 0
                       AND instr(text, char(8204)) = 0
                       AND instr(text, char(8205)) = 0
                       AND instr(text, char(8206)) = 0
                       AND instr(text, char(8207)) = 0
                       AND instr(text, char(8232)) = 0
                       AND instr(text, char(8233)) = 0
                       AND instr(text, char(8234)) = 0
                       AND instr(text, char(8235)) = 0
                       AND instr(text, char(8236)) = 0
                       AND instr(text, char(8237)) = 0
                       AND instr(text, char(8238)) = 0
                       AND instr(text, char(8288)) = 0
                       AND instr(text, char(8294)) = 0
                       AND instr(text, char(8295)) = 0
                       AND instr(text, char(8296)) = 0
                       AND instr(text, char(8297)) = 0
                       AND instr(text, char(65279)) = 0
                     ),
  source_refs_json TEXT NOT NULL DEFAULT '[]'
                     CHECK(json_valid(source_refs_json)
                       AND json_type(source_refs_json) = 'array'
                       AND json_array_length(source_refs_json) <= 8
                       AND length(source_refs_json) <= 8192),
  author_kind      TEXT NOT NULL CHECK(author_kind IN ('owner','companion_model')),
  proposed_by      TEXT NOT NULL
                     CHECK(length(trim(proposed_by)) > 0 AND length(proposed_by) <= 128 AND proposed_by = trim(proposed_by)),
  approved_by      TEXT
                     CHECK(approved_by IS NULL OR (length(trim(approved_by)) > 0 AND length(approved_by) <= 128 AND approved_by = trim(approved_by))),
  status           TEXT NOT NULL
                     CHECK(status IN ('active','retired','proposed','rejected','withdrawn')),
  version          INTEGER NOT NULL DEFAULT 1
                     CHECK(typeof(version) = 'integer' AND version >= 1),
  supersedes_id    TEXT REFERENCES sf_companion_core_memory(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  decision_note    TEXT
                     CHECK(decision_note IS NULL OR (length(trim(decision_note)) > 0
                       AND length(decision_note) <= 500 AND decision_note = trim(decision_note))),
  created_at       TEXT NOT NULL
                     CHECK(length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(created_at) IS NOT NULL),
  updated_at       TEXT NOT NULL
                     CHECK(length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(updated_at) IS NOT NULL),
  activated_at     TEXT
                     CHECK(activated_at IS NULL OR (length(activated_at) = 24
                           AND activated_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(activated_at) IS NOT NULL)),
  retired_at       TEXT
                     CHECK(retired_at IS NULL OR (length(retired_at) = 24
                           AND retired_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(retired_at) IS NOT NULL)),
  CHECK(supersedes_id IS NULL OR supersedes_id <> id),
  CHECK(julianday(updated_at) >= julianday(created_at)),
  CHECK(activated_at IS NULL OR julianday(activated_at) >= julianday(created_at)),
  CHECK(retired_at IS NULL OR (activated_at IS NOT NULL AND julianday(retired_at) >= julianday(activated_at))),
  CHECK(status <> 'active' OR (
    approved_by IS NOT NULL AND approved_by = owner_id
    AND activated_at IS NOT NULL AND retired_at IS NULL
  )),
  CHECK(status <> 'retired' OR (
    approved_by IS NOT NULL AND approved_by = owner_id
    AND activated_at IS NOT NULL AND retired_at IS NOT NULL
  )),
  CHECK(status <> 'proposed' OR (
    author_kind = 'companion_model' AND approved_by IS NULL
    AND activated_at IS NULL AND retired_at IS NULL AND decision_note IS NULL
  )),
  CHECK(status NOT IN ('rejected','withdrawn') OR (
    approved_by IS NULL AND activated_at IS NULL AND retired_at IS NULL
  )),
  CHECK(author_kind <> 'owner' OR (
    proposed_by = owner_id AND approved_by = owner_id AND status IN ('active','retired')
  )),
  CHECK(author_kind <> 'companion_model' OR proposed_by <> owner_id)
);

CREATE INDEX idx_sf_companion_core_memory_active
  ON sf_companion_core_memory(owner_id, category, created_at, id)
  WHERE status = 'active';
CREATE UNIQUE INDEX uq_sf_companion_core_memory_active_text
  ON sf_companion_core_memory(owner_id, text)
  WHERE status = 'active';
CREATE INDEX idx_sf_companion_core_memory_history
  ON sf_companion_core_memory(owner_id, created_at DESC, id DESC);
CREATE INDEX idx_sf_companion_core_memory_pending
  ON sf_companion_core_memory(owner_id, created_at, id)
  WHERE status = 'proposed';
CREATE UNIQUE INDEX uq_sf_companion_core_memory_supersedes
  ON sf_companion_core_memory(supersedes_id)
  WHERE supersedes_id IS NOT NULL;

-- Every row must belong to the single bound owner.
CREATE TRIGGER trg_sf_companion_core_memory_owner_binding
BEFORE INSERT ON sf_companion_core_memory
WHEN NOT EXISTS (
  SELECT 1 FROM sf_companion_core_memory_binding b
   WHERE b.singleton = 1 AND b.owner_id = NEW.owner_id
)
BEGIN
  SELECT RAISE(ABORT, 'companion core memory requires its bound owner');
END;

-- Rows are born at version 1 with only two legal initial shapes:
--   * owner-authored active entry (approved by that same owner, activated at creation);
--   * companion_model proposal (never pre-approved, never pre-superseding).
CREATE TRIGGER trg_sf_companion_core_memory_insert_guard
BEFORE INSERT ON sf_companion_core_memory
WHEN NEW.version <> 1
  OR NEW.updated_at IS NOT NEW.created_at
  OR (NEW.author_kind = 'owner' AND NOT (
       NEW.status = 'active'
       AND NEW.proposed_by = NEW.owner_id
       AND NEW.approved_by IS NEW.owner_id
       AND NEW.activated_at IS NEW.created_at
       AND NEW.retired_at IS NULL
       AND NEW.decision_note IS NULL
       AND NEW.supersedes_id IS NOT NEW.id
     ))
  OR (NEW.author_kind = 'companion_model' AND NOT (
       NEW.status = 'proposed'
       AND NEW.proposed_by <> NEW.owner_id
       AND NEW.approved_by IS NULL
       AND NEW.activated_at IS NULL
       AND NEW.retired_at IS NULL
       AND NEW.decision_note IS NULL
       AND NEW.supersedes_id IS NULL
     ))
BEGIN
  SELECT RAISE(ABORT, 'invalid initial companion core memory entry');
END;

-- A supersedes edge is only valid from a new active row to a same-owner row that was retired at
-- the exact activation instant (the store retires the current active row immediately before the
-- insert). The unique partial index above prevents a row from being superseded twice.
CREATE TRIGGER trg_sf_companion_core_memory_supersedes_insert_guard
BEFORE INSERT ON sf_companion_core_memory
WHEN NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM sf_companion_core_memory old
   WHERE old.id = NEW.supersedes_id
     AND old.owner_id = NEW.owner_id
     AND old.id <> NEW.id
     AND old.status = 'retired'
     AND old.retired_at = NEW.activated_at
)
BEGIN
  SELECT RAISE(ABORT, 'companion core memory supersedes target must be a just-retired same-owner entry');
END;

-- source_refs_json is a bounded JSON array of non-empty, trimmed strings (<=8 entries, <=160
-- code points each) with no control or bidi-override characters. CHECK covers shape/length.
CREATE TRIGGER trg_sf_companion_core_memory_source_refs_guard
BEFORE INSERT ON sf_companion_core_memory
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.source_refs_json)
   WHERE type <> 'text'
      OR value = ''
      OR value <> trim(value)
      OR length(value) > 160
      OR instr(value, '  ') > 0
      OR instr(value, char(0)) > 0
      OR instr(value, char(9)) > 0
      OR instr(value, char(10)) > 0
      OR instr(value, char(13)) > 0
      OR instr(value, char(8238)) > 0
      OR instr(value, char(8236)) > 0
      OR instr(value, char(8297)) > 0
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion core memory sourceRefs');
END;

-- Quotas are checked by triggers inside the same write transaction as the change, so two
-- connections cannot both slip past a store-level read-then-write check.
CREATE TRIGGER trg_sf_companion_core_memory_active_insert_quota
BEFORE INSERT ON sf_companion_core_memory
WHEN NEW.status = 'active' AND (
  (SELECT count(*) FROM sf_companion_core_memory
    WHERE owner_id = NEW.owner_id AND status = 'active') >= 32
  OR (SELECT COALESCE(sum(length(text)), 0) FROM sf_companion_core_memory
       WHERE owner_id = NEW.owner_id AND status = 'active') + length(NEW.text) > 6000
)
BEGIN
  SELECT RAISE(ABORT, 'companion core memory active quota exceeded');
END;

CREATE TRIGGER trg_sf_companion_core_memory_pending_insert_quota
BEFORE INSERT ON sf_companion_core_memory
WHEN NEW.status = 'proposed' AND (
  SELECT count(*) FROM sf_companion_core_memory
   WHERE owner_id = NEW.owner_id AND status = 'proposed'
) >= 16
BEGIN
  SELECT RAISE(ABORT, 'companion core memory pending quota exceeded');
END;

-- Content and provenance are immutable after insert. Only approved_by / activated_at /
-- supersedes_id (proposal approval), status, overdue timestamps and decision_note may change,
-- and only along the legal lifecycle edges below.
CREATE TRIGGER trg_sf_companion_core_memory_content_immutable
BEFORE UPDATE OF id, owner_id, category, text, source_refs_json, author_kind, proposed_by, created_at
ON sf_companion_core_memory
BEGIN
  SELECT RAISE(ABORT, 'companion core memory content and provenance are immutable');
END;

-- supersedes_id may only be filled once, from NULL, when a proposed entry is approved (or set
-- directly on an owner-authored active insert). It can never be rewritten afterwards.
CREATE TRIGGER trg_sf_companion_core_memory_supersedes_guard
BEFORE UPDATE OF supersedes_id ON sf_companion_core_memory
WHEN NOT (
  NEW.supersedes_id IS OLD.supersedes_id
  OR (OLD.status = 'proposed' AND NEW.status = 'active'
      AND OLD.supersedes_id IS NULL AND NEW.supersedes_id IS NOT NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'companion core memory supersedes_id can only be set when a proposal is approved');
END;

CREATE TRIGGER trg_sf_companion_core_memory_active_update_quota
BEFORE UPDATE ON sf_companion_core_memory
WHEN NEW.status = 'active' AND OLD.status <> 'active' AND (
  (SELECT count(*) FROM sf_companion_core_memory
    WHERE owner_id = NEW.owner_id AND status = 'active') >= 32
  OR (SELECT COALESCE(sum(length(text)), 0) FROM sf_companion_core_memory
       WHERE owner_id = NEW.owner_id AND status = 'active') + length(NEW.text) > 6000
)
BEGIN
  SELECT RAISE(ABORT, 'companion core memory active quota exceeded');
END;

-- The only legal edges. Each bumps version by exactly one; terminal rows have no outgoing edge.
CREATE TRIGGER trg_sf_companion_core_memory_transition
BEFORE UPDATE ON sf_companion_core_memory
WHEN NOT (
  (OLD.status = 'proposed' AND NEW.status = 'active'
    AND NEW.version = OLD.version + 1
    AND OLD.approved_by IS NULL
    AND NEW.approved_by IS NOT NULL
    AND NEW.approved_by = (SELECT owner_id FROM sf_companion_core_memory_binding WHERE singleton = 1)
    AND NEW.activated_at IS NOT NULL
    AND NEW.retired_at IS NULL
    AND NEW.decision_note IS OLD.decision_note
    AND julianday(NEW.updated_at) >= julianday(OLD.updated_at)
    AND (NEW.supersedes_id IS NULL OR EXISTS (
      SELECT 1 FROM sf_companion_core_memory old
       WHERE old.id = NEW.supersedes_id
         AND old.owner_id = NEW.owner_id
         AND old.id <> NEW.id
         AND old.status = 'retired'
         AND old.retired_at = NEW.activated_at
    )))
  OR (OLD.status = 'proposed' AND NEW.status IN ('rejected','withdrawn')
    AND NEW.version = OLD.version + 1
    AND OLD.approved_by IS NULL AND NEW.approved_by IS NULL
    AND OLD.activated_at IS NULL AND NEW.activated_at IS NULL
    AND OLD.retired_at IS NULL AND NEW.retired_at IS NULL
    AND NEW.supersedes_id IS OLD.supersedes_id
    AND julianday(NEW.updated_at) >= julianday(OLD.updated_at))
  OR (OLD.status = 'active' AND NEW.status = 'retired'
    AND NEW.version = OLD.version + 1
    AND NEW.approved_by IS OLD.approved_by
    AND NEW.approved_by = (SELECT owner_id FROM sf_companion_core_memory_binding WHERE singleton = 1)
    AND NEW.activated_at IS OLD.activated_at
    AND NEW.retired_at IS NOT NULL
    AND julianday(NEW.retired_at) >= julianday(OLD.activated_at)
    AND julianday(NEW.updated_at) >= julianday(OLD.updated_at)
    AND NEW.supersedes_id IS OLD.supersedes_id)
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion core memory transition; terminal rows are immutable');
END;

CREATE TRIGGER trg_sf_companion_core_memory_terminal_immutable
BEFORE UPDATE ON sf_companion_core_memory
WHEN OLD.status IN ('retired','rejected','withdrawn')
BEGIN
  SELECT RAISE(ABORT, 'terminal companion core memory is immutable');
END;

CREATE TRIGGER trg_sf_companion_core_memory_no_delete
BEFORE DELETE ON sf_companion_core_memory
BEGIN
  SELECT RAISE(ABORT, 'companion core memory rows are retained and cannot be deleted');
END;

ANALYZE;
