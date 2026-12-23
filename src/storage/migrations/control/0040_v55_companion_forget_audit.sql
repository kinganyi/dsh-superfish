-- SuperFish control v54 -> v55 — Companion forget audit log.
--
-- Additive only. No existing table, row, trigger or migration ledger entry is modified.
-- One row per attempted CompanionForgetService.forgetRecord call that reached the service
-- (validation rejects and FORGET_NOT_FOUND are not logged). The row records only ids, counts
-- and fixed codes — never record text, summary text, a note, an error message, a stack or a
-- path. There is no foreign key to sf_companion_records because the record row is deleted.
--
-- The log is append-only: UPDATE and DELETE are rejected unconditionally. Rows survive the
-- record they describe. seq is the stable list order; audit_id is generated once per attempt
-- and UNIQUE. outcome is the result of the forget attempt (ok | partial | failed); ok alone
-- (with deleted=1) may be called a success. rolled_back=1 means the shared transaction rolled
-- everything back and every count below is zero.

CREATE TABLE sf_companion_forget_audit (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id      TEXT NOT NULL UNIQUE
                  CHECK (
                    typeof(audit_id) = 'text'
                    AND length(audit_id) BETWEEN 1 AND 128
                    AND audit_id = trim(audit_id)
                  ),
  at            TEXT NOT NULL
                  CHECK (
                    typeof(at) = 'text'
                    AND length(at) = 24
                    AND at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                    AND strftime('%Y-%m-%dT%H:%M:%fZ', at) IS at
                  ),
  record_id     TEXT NOT NULL
                  CHECK (
                    typeof(record_id) = 'text'
                    AND length(record_id) BETWEEN 1 AND 128
                    AND record_id = trim(record_id)
                    AND instr(record_id, char(0)) = 0
                  ),
  record_kind   TEXT
                  CHECK (record_kind IS NULL OR record_kind IN ('memory','commitment','reflection','origin')),
  outcome       TEXT NOT NULL
                  CHECK (outcome IN ('ok','partial','failed')),
  error_code    TEXT
                  CHECK (error_code IS NULL OR (
                    typeof(error_code) = 'text'
                    AND length(error_code) BETWEEN 1 AND 64
                    AND error_code GLOB '[A-Z0-9_]*'
                  )),
  stage         TEXT
                  CHECK (stage IS NULL OR stage IN (
                    'load_record','load_core_memory','load_thread','core_retire','core_reject',
                    'message_tombstone','thread_summary_invalidate','self_revision_taint','record_delete'
                  )),
  rolled_back   INTEGER NOT NULL CHECK (typeof(rolled_back) = 'integer' AND rolled_back IN (0,1)),
  deleted       INTEGER NOT NULL CHECK (typeof(deleted) = 'integer' AND deleted IN (0,1)),
  partial       INTEGER NOT NULL CHECK (typeof(partial) = 'integer' AND partial IN (0,1)),
  retired_core_memory_ids_json TEXT NOT NULL DEFAULT '[]'
                  CHECK (
                    json_valid(retired_core_memory_ids_json)
                    AND json_type(retired_core_memory_ids_json) = 'array'
                    AND json_array_length(retired_core_memory_ids_json) <= 64
                  ),
  rejected_core_memory_proposal_ids_json TEXT NOT NULL DEFAULT '[]'
                  CHECK (
                    json_valid(rejected_core_memory_proposal_ids_json)
                    AND json_type(rejected_core_memory_proposal_ids_json) = 'array'
                    AND json_array_length(rejected_core_memory_proposal_ids_json) <= 64
                  ),
  forgotten_message_ids_json TEXT NOT NULL DEFAULT '[]'
                  CHECK (
                    json_valid(forgotten_message_ids_json)
                    AND json_type(forgotten_message_ids_json) = 'array'
                    AND json_array_length(forgotten_message_ids_json) <= 64
                  ),
  tainted_self_revision_ids_json TEXT NOT NULL DEFAULT '[]'
                  CHECK (
                    json_valid(tainted_self_revision_ids_json)
                    AND json_type(tainted_self_revision_ids_json) = 'array'
                    AND json_array_length(tainted_self_revision_ids_json) <= 64
                  ),
  invalidated_threads_json TEXT NOT NULL DEFAULT '[]'
                  CHECK (
                    json_valid(invalidated_threads_json)
                    AND json_type(invalidated_threads_json) = 'array'
                    AND json_array_length(invalidated_threads_json) <= 64
                  ),
  invalidated_summary_candidate_count INTEGER NOT NULL DEFAULT 0
                  CHECK (typeof(invalidated_summary_candidate_count) = 'integer'
                    AND invalidated_summary_candidate_count >= 0),
  invalidated_self_suggestion_count INTEGER NOT NULL DEFAULT 0
                  CHECK (typeof(invalidated_self_suggestion_count) = 'integer'
                    AND invalidated_self_suggestion_count >= 0),
  warnings_json TEXT NOT NULL DEFAULT '[]'
                  CHECK (
                    json_valid(warnings_json)
                    AND json_type(warnings_json) = 'array'
                    AND json_array_length(warnings_json) <= 16
                  )
);

CREATE INDEX idx_sf_companion_forget_audit_record
  ON sf_companion_forget_audit(record_id, seq DESC);
CREATE INDEX idx_sf_companion_forget_audit_at
  ON sf_companion_forget_audit(at DESC, seq DESC);
CREATE INDEX idx_sf_companion_forget_audit_outcome
  ON sf_companion_forget_audit(outcome, seq DESC);

-- SQLite refuses subqueries inside CHECK constraints, so the per-element JSON shape rules
-- (text ids <= 128 chars; invalidated_threads only threadId/summaryId/version; warnings only
-- the two fixed codes) live in this BEFORE INSERT guard.
CREATE TRIGGER trg_sf_companion_forget_audit_json_guard
BEFORE INSERT ON sf_companion_forget_audit
WHEN
  EXISTS (SELECT 1 FROM json_each(NEW.retired_core_memory_ids_json) j
           WHERE j.type <> 'text' OR length(j.value) < 1 OR length(j.value) > 128)
  OR EXISTS (SELECT 1 FROM json_each(NEW.rejected_core_memory_proposal_ids_json) j
           WHERE j.type <> 'text' OR length(j.value) < 1 OR length(j.value) > 128)
  OR EXISTS (SELECT 1 FROM json_each(NEW.forgotten_message_ids_json) j
           WHERE j.type <> 'text' OR length(j.value) < 1 OR length(j.value) > 128)
  OR EXISTS (SELECT 1 FROM json_each(NEW.tainted_self_revision_ids_json) j
           WHERE j.type <> 'text' OR length(j.value) < 1 OR length(j.value) > 128)
  OR EXISTS (SELECT 1 FROM json_each(NEW.invalidated_threads_json) e
           WHERE e.type <> 'object'
              OR json_type(e.value, '$.threadId') IS NOT 'text'
              OR length(json_extract(e.value, '$.threadId')) < 1
              OR length(json_extract(e.value, '$.threadId')) > 128
              OR EXISTS (SELECT 1 FROM json_each(e.value) k
                          WHERE k.key NOT IN ('threadId','summaryId','version'))
              OR (json_type(e.value, '$.summaryId') IS NOT NULL AND (
                    json_type(e.value, '$.summaryId') <> 'text'
                    OR length(json_extract(e.value, '$.summaryId')) < 1
                    OR length(json_extract(e.value, '$.summaryId')) > 128))
              OR (json_type(e.value, '$.version') IS NOT NULL AND (
                    json_type(e.value, '$.version') <> 'integer'
                    OR json_extract(e.value, '$.version') < 1)))
  OR EXISTS (SELECT 1 FROM json_each(NEW.warnings_json) w
           WHERE w.type <> 'text'
              OR w.value NOT IN ('DEPENDENCY_STORE_NOT_CONFIGURED','FORGET_AUDIT_NOT_RECORDED'))
BEGIN
  SELECT RAISE(ABORT, 'invalid companion forget audit payload');
END;

CREATE TRIGGER trg_sf_companion_forget_audit_no_update
BEFORE UPDATE ON sf_companion_forget_audit
BEGIN
  SELECT RAISE(ABORT, 'companion forget audit is append-only');
END;

CREATE TRIGGER trg_sf_companion_forget_audit_no_delete
BEFORE DELETE ON sf_companion_forget_audit
BEGIN
  SELECT RAISE(ABORT, 'companion forget audit is append-only');
END;

ANALYZE;
