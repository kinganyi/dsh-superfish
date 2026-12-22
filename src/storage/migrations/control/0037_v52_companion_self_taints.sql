-- SuperFish control v36 -> v37 — durable Companion SelfRevision source taints.
--
-- Additive only: no existing table, row, revision or migration ledger entry is modified or
-- deleted. A taint is an append-only fact keyed by self revision id: it stores only ids, a UTC
-- timestamp and a short reason — never self content, record text or owner id.
--
-- Meaning: this revision's sourceRefs names a record the owner forgot, so the revision can
-- never again be active context and can never be activated or rolled back. The stored
-- revision.status is deliberately NOT rewritten (the owner can still see history); the
-- context-facing store read and the activation/rollback paths enforce the taint.
-- ON DELETE CASCADE only fires when its owning revision is removed by the (normally blocked)
-- revision delete path; the conditional no-delete trigger still rejects ordinary deletes.

CREATE TABLE sf_companion_self_source_taints (
  revision_id TEXT PRIMARY KEY
                CHECK (
                  typeof(revision_id) = 'text'
                  AND length(revision_id) BETWEEN 1 AND 128
                  AND revision_id = trim(revision_id)
                )
                REFERENCES sf_companion_self_revisions(id) ON UPDATE RESTRICT ON DELETE CASCADE,
  record_id   TEXT NOT NULL
                CHECK (
                  typeof(record_id) = 'text'
                  AND length(record_id) BETWEEN 1 AND 128
                  AND instr(record_id, char(0)) = 0
                ),
  tainted_at  TEXT NOT NULL
                CHECK (
                  typeof(tainted_at) = 'text'
                  AND length(tainted_at) = 24
                  AND tainted_at GLOB
                    '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                  AND strftime('%Y-%m-%dT%H:%M:%fZ', tainted_at) IS tainted_at
                ),
  reason      TEXT NOT NULL
                CHECK (
                  typeof(reason) = 'text'
                  AND length(reason) BETWEEN 1 AND 200
                  AND instr(reason, char(0)) = 0
                )
);

CREATE INDEX idx_sf_companion_self_source_taints_record
  ON sf_companion_self_source_taints(record_id);

CREATE TRIGGER trg_sf_companion_self_source_taints_no_update
BEFORE UPDATE ON sf_companion_self_source_taints
BEGIN
  SELECT RAISE(ABORT, 'companion self source taints are append-only');
END;

CREATE TRIGGER trg_sf_companion_self_source_taints_no_delete
BEFORE DELETE ON sf_companion_self_source_taints
WHEN EXISTS (
  SELECT 1 FROM sf_companion_self_revisions r WHERE r.id = OLD.revision_id
)
BEGIN
  SELECT RAISE(ABORT, 'companion self source taints are append-only');
END;

-- DB-level backstop: a tainted revision cannot transition back to active (the store also
-- rejects with SELF_TAINTED before this trigger is reached).
CREATE TRIGGER trg_sf_companion_self_tainted_no_activate
BEFORE UPDATE OF status ON sf_companion_self_revisions
WHEN NEW.status = 'active'
  AND EXISTS (
    SELECT 1 FROM sf_companion_self_source_taints t WHERE t.revision_id = NEW.id
  )
BEGIN
  SELECT RAISE(ABORT, 'tainted self revision cannot become active');
END;

ANALYZE;
