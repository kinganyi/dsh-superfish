-- SuperFish control v24 -> v25 — Companion Identity / built-in Constitution / SelfRevision.
--
-- Additive and owner-private. The existing singleton sf_companion_profile row stays the
-- surface-preferences profile (id, model_ref, quiet, allow_context); it is never turned into
-- a personality prompt. sf_companion_identity binds that same immutable id/created_at to the
-- host-authenticated owner id. A fresh identity row may be inserted once; later updates and
-- deletes are rejected by triggers. Constitution v1 is built into domain code (read-only),
-- so there is deliberately no constitution table or write surface here.
--
-- One self revision row is immutable in content and provenance, and a terminal row is frozen.
-- An active row can only transition once, to retired, while a newer revision is activated in
-- the same transaction. The partial unique index is a second DB-level backstop for the
-- "at most one active revision" invariant. Rollback stores a NEW revision rather than editing
-- history. source_refs_json and the two self-referencing revision columns are reserved DAG
-- edges for the later dependency / forgetting pass.

-- sf_companion_profile.id predates this migration and was not UNIQUE (the table is a singleton);
-- a unique index lets sf_companion_identity enforce its 1:1 mapping with a real FK.
CREATE UNIQUE INDEX uq_sf_companion_profile_id ON sf_companion_profile(id);

CREATE TABLE sf_companion_identity (
  singleton    INTEGER PRIMARY KEY CHECK(singleton = 1),
  id           TEXT NOT NULL UNIQUE
                 CHECK(length(trim(id)) > 0 AND length(id) <= 128 AND id = trim(id)),
  created_at   TEXT NOT NULL
                 CHECK(length(trim(created_at)) > 0 AND length(created_at) <= 64 AND created_at = trim(created_at)),
  owner_id     TEXT NOT NULL
                 CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  profile_id   TEXT NOT NULL UNIQUE
                 REFERENCES sf_companion_profile(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  bound_at     TEXT NOT NULL
                 CHECK(length(trim(bound_at)) > 0 AND length(bound_at) <= 64),
  CHECK(id = profile_id),
  CHECK(owner_id <> id)
);

CREATE TRIGGER trg_sf_companion_identity_no_update
BEFORE UPDATE ON sf_companion_identity
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_identity is immutable');
END;

CREATE TRIGGER trg_sf_companion_identity_no_delete
BEFORE DELETE ON sf_companion_identity
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_identity is immutable');
END;

CREATE TABLE sf_companion_self_revisions (
  id                       TEXT PRIMARY KEY
                             CHECK(length(id) > 0 AND length(id) <= 128 AND id = trim(id)),
  companion_id             TEXT NOT NULL
                             REFERENCES sf_companion_identity(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  revision                 INTEGER NOT NULL CHECK(typeof(revision) = 'integer' AND revision >= 1),
  status                   TEXT NOT NULL
                             CHECK(status IN ('draft','proposed','active','retired','rejected','withdrawn')),
  author_kind              TEXT NOT NULL CHECK(author_kind IN ('owner','companion_model')),
  proposed_by              TEXT NOT NULL
                             CHECK(length(trim(proposed_by)) > 0 AND length(proposed_by) <= 128 AND proposed_by = trim(proposed_by)),
  approved_by              TEXT
                             CHECK(approved_by IS NULL OR (length(trim(approved_by)) > 0 AND length(approved_by) <= 128 AND approved_by = trim(approved_by))),
  reviewed_by              TEXT
                             CHECK(reviewed_by IS NULL OR (length(trim(reviewed_by)) > 0 AND length(reviewed_by) <= 128 AND reviewed_by = trim(reviewed_by))),
  decision_note            TEXT
                             CHECK(decision_note IS NULL OR (length(trim(decision_note)) > 0 AND length(decision_note) <= 1000)),
  expression               TEXT NOT NULL
                             CHECK(length(trim(expression)) > 0 AND length(expression) <= 1000),
  personality              TEXT NOT NULL
                             CHECK(length(trim(personality)) > 0 AND length(personality) <= 1000),
  work_principles          TEXT NOT NULL
                             CHECK(length(trim(work_principles)) > 0 AND length(work_principles) <= 2000),
  relationship_boundaries  TEXT NOT NULL
                             CHECK(length(trim(relationship_boundaries)) > 0 AND length(relationship_boundaries) <= 1000),
  parent_revision_id       TEXT
                             REFERENCES sf_companion_self_revisions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  rollback_of_revision_id  TEXT
                             REFERENCES sf_companion_self_revisions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  source_refs_json         TEXT NOT NULL
                             CHECK(json_valid(source_refs_json) AND json_type(source_refs_json) = 'array'
                                   AND length(source_refs_json) <= 16384),
  created_at               TEXT NOT NULL
                             CHECK(length(trim(created_at)) > 0 AND length(created_at) <= 64),
  updated_at               TEXT NOT NULL
                             CHECK(length(trim(updated_at)) > 0 AND length(updated_at) <= 64),
  activated_at             TEXT,
  retired_at               TEXT,
  reviewed_at              TEXT,
  version                  INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version) = 'integer' AND version >= 1),
  UNIQUE(companion_id, revision),
  CHECK(length(expression) + length(personality) + length(work_principles) + length(relationship_boundaries) <= 4000),
  CHECK(status <> 'draft' OR (
    author_kind = 'owner' AND approved_by IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL
    AND activated_at IS NULL AND retired_at IS NULL
  )),
  CHECK(status <> 'proposed' OR (
    author_kind = 'companion_model' AND approved_by IS NULL AND reviewed_by IS NULL AND reviewed_at IS NULL
    AND activated_at IS NULL AND retired_at IS NULL
  )),
  CHECK(status NOT IN ('active','retired') OR (
    approved_by IS NOT NULL AND approved_by <> companion_id
    AND reviewed_by IS NOT NULL AND reviewed_by = approved_by
    AND reviewed_at IS NOT NULL AND activated_at IS NOT NULL
  )),
  CHECK(status <> 'active' OR retired_at IS NULL),
  CHECK(status <> 'retired' OR retired_at IS NOT NULL),
  CHECK(status NOT IN ('rejected','withdrawn') OR (
    approved_by IS NULL AND activated_at IS NULL AND retired_at IS NULL
  )),
  CHECK(status <> 'rejected' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK(status <> 'withdrawn' OR (reviewed_by IS NULL AND reviewed_at IS NULL)),
  CHECK(author_kind <> 'companion_model' OR proposed_by = companion_id),
  CHECK(approved_by IS NULL OR approved_by <> companion_id),
  CHECK(rollback_of_revision_id IS NULL OR rollback_of_revision_id <> id),
  CHECK(parent_revision_id IS NULL OR parent_revision_id <> id)
);

CREATE UNIQUE INDEX uq_sf_companion_self_active
  ON sf_companion_self_revisions(companion_id)
  WHERE status = 'active';
CREATE INDEX idx_sf_companion_self_revision_list
  ON sf_companion_self_revisions(companion_id, revision DESC);
CREATE INDEX idx_sf_companion_self_revision_status
  ON sf_companion_self_revisions(companion_id, status, revision DESC);

-- Shared provenance columns can never be rewritten, even on a draft or proposal. The store
-- exposes no edit method: rejecting a proposal and submitting a new one is the only correction.
CREATE TRIGGER trg_sf_companion_self_content_immutable
BEFORE UPDATE OF id, companion_id, revision, author_kind, proposed_by, expression, personality,
  work_principles, relationship_boundaries, parent_revision_id, rollback_of_revision_id,
  source_refs_json, created_at
ON sf_companion_self_revisions
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_self_revisions content and provenance are immutable');
END;

CREATE TRIGGER trg_sf_companion_self_no_delete
BEFORE DELETE ON sf_companion_self_revisions
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_self_revisions rows cannot be deleted');
END;

-- Reject every UPDATE that is not one of the three legal lifecycle edges. In particular an
-- active revision has no self-update edge: it can only be retired by activating a newer one.
CREATE TRIGGER trg_sf_companion_self_transition
BEFORE UPDATE ON sf_companion_self_revisions
WHEN NOT (
  (OLD.status = 'draft' AND NEW.status = 'active')
  OR (OLD.status = 'proposed' AND NEW.status IN ('active','rejected','withdrawn'))
  OR (OLD.status = 'active' AND NEW.status = 'retired')
)
BEGIN
  SELECT RAISE(ABORT, 'invalid self revision transition; active content is immutable, create a new revision');
END;

CREATE TRIGGER trg_sf_companion_self_insert_state
BEFORE INSERT ON sf_companion_self_revisions
WHEN NEW.status NOT IN ('draft','proposed','active') OR NEW.version <> 1
BEGIN
  SELECT RAISE(ABORT, 'self revisions must start as draft/proposed/active at version 1');
END;

CREATE TRIGGER trg_sf_companion_self_owner_insert
BEFORE INSERT ON sf_companion_self_revisions
WHEN (
  NEW.author_kind = 'owner'
  AND NEW.proposed_by <> (SELECT owner_id FROM sf_companion_identity WHERE singleton = 1)
) OR (
  NEW.status = 'active' AND (
    NEW.approved_by IS NULL
    OR NEW.approved_by <> (SELECT owner_id FROM sf_companion_identity WHERE singleton = 1)
    OR NEW.reviewed_by IS NOT NEW.approved_by
  )
)
BEGIN
  SELECT RAISE(ABORT, 'owner-authored or active self revision must carry the bound owner approval');
END;

CREATE TRIGGER trg_sf_companion_self_active_update_approval
BEFORE UPDATE ON sf_companion_self_revisions
WHEN NEW.status = 'active' AND (
  NEW.approved_by IS NULL
  OR NEW.approved_by <> (SELECT owner_id FROM sf_companion_identity WHERE singleton = 1)
  OR NEW.reviewed_by IS NOT NEW.approved_by
)
BEGIN
  SELECT RAISE(ABORT, 'active self revision requires explicit approval by the bound owner');
END;

CREATE TRIGGER trg_sf_companion_self_rejection_approval
BEFORE UPDATE ON sf_companion_self_revisions
WHEN NEW.status = 'rejected' AND (
  NEW.reviewed_by IS NULL
  OR NEW.reviewed_by <> (SELECT owner_id FROM sf_companion_identity WHERE singleton = 1)
)
BEGIN
  SELECT RAISE(ABORT, 'rejected self revision requires review by the bound owner');
END;

CREATE TRIGGER trg_sf_companion_self_retire_guard
BEFORE UPDATE ON sf_companion_self_revisions
WHEN OLD.status = 'active' AND NEW.status = 'retired' AND (
  NEW.retired_at IS NULL
  OR NEW.approved_by IS NOT OLD.approved_by
  OR NEW.reviewed_by IS NOT OLD.reviewed_by
  OR NEW.reviewed_at IS NOT OLD.reviewed_at
  OR NEW.activated_at IS NOT OLD.activated_at
  OR NEW.decision_note IS NOT OLD.decision_note
  OR NEW.version <= OLD.version
)
BEGIN
  SELECT RAISE(ABORT, 'invalid active to retired transition');
END;

ANALYZE;
