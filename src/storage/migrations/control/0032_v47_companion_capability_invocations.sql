-- SuperFish control v31 -> v32 — Companion capability invocation audit (host-only Gateway).
--
-- Additive only. Existing capability registry / owner config / registry audit tables are untouched.
--
-- Scope: this schema records the host-internal read-only capability Gateway's audit trail and the
-- window counter used for owner-configured call budgets. It stores NO output body, NO raw input
-- arguments, NO scope, NO token, NO owner note and NO handler error text. Only whitelisted outcome
-- and reason codes, timestamps/duration, config version, the bound owner id (for provenance) and
-- fixed-width SHA-256 digests plus a bounded result byte count are persisted.
--
-- One invocation attempt is represented by append-only events sharing `attempt_id`:
--   * `started`  — written BEFORE the handler runs; proves intent and is the reservation gate. It is
--                  NOT counted as a successful call by the budget window. Exactly one per attempt.
--   * `executed` — written AFTER the handler returned a validated safe output; carries resultDigest
--                  (hash only) and resultBytes. This is the only outcome counted by the budget.
--   * `error`    — written after a handler error or rejected output (never an `executed` row).
--   * `denied`, `approval_required`, `budget_exceeded` — single-row decisions where no handler ran.
-- Rows are never updated: a failed handler leaves `started` + `error`, never a rewritten `started`.
-- The budget window counts `outcome = 'executed'` rows for a capability whose started_at falls in
-- (now - windowSeconds, now]. Budget refusals are audited as `budget_exceeded` and are not counted.
-- All rows are append-only: UPDATE and DELETE are rejected by triggers.

CREATE TABLE sf_companion_capability_invocations (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE
                    CHECK(length(id) BETWEEN 4 AND 128 AND id = trim(id) AND id GLOB 'ci_?*'),
  attempt_id      TEXT NOT NULL
                    CHECK(length(attempt_id) BETWEEN 4 AND 128 AND attempt_id = trim(attempt_id)
                          AND attempt_id GLOB 'ci_?*'),
  capability_id   TEXT NOT NULL
                    REFERENCES sf_companion_capability_registry(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  owner_id        TEXT NOT NULL
                    CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  config_version  INTEGER NOT NULL
                    CHECK(typeof(config_version) = 'integer' AND config_version >= 0),
  outcome         TEXT NOT NULL
                    CHECK(outcome IN ('started','executed','denied','approval_required','error','budget_exceeded')),
  reason_code     TEXT NOT NULL
                    CHECK(length(reason_code) BETWEEN 1 AND 64
                          AND substr(reason_code, 1, 1) GLOB '[A-Z]'
                          AND reason_code NOT GLOB '*[^A-Z0-9_]*'),
  started_at      TEXT NOT NULL
                    CHECK(length(started_at) = 24 AND started_at GLOB '????-??-??T??:??:??.???Z'
                          AND julianday(started_at) IS NOT NULL),
  ended_at        TEXT
                    CHECK(ended_at IS NULL OR (
                      length(ended_at) = 24 AND ended_at GLOB '????-??-??T??:??:??.???Z'
                      AND julianday(ended_at) IS NOT NULL
                      AND julianday(ended_at) >= julianday(started_at)
                    )),
  duration_ms     INTEGER
                    CHECK(duration_ms IS NULL OR (typeof(duration_ms) = 'integer'
                          AND duration_ms BETWEEN 0 AND 3600000)),
  args_digest     TEXT NOT NULL
                    CHECK(length(args_digest) = 64 AND args_digest NOT GLOB '*[^0-9a-f]*'),
  result_digest   TEXT
                    CHECK(result_digest IS NULL OR (length(result_digest) = 64
                          AND result_digest NOT GLOB '*[^0-9a-f]*')),
  result_bytes    INTEGER
                    CHECK(result_bytes IS NULL OR (typeof(result_bytes) = 'integer'
                          AND result_bytes BETWEEN 0 AND 4096)),
  CHECK((outcome = 'started') = (ended_at IS NULL)),
  CHECK((outcome = 'started') = (duration_ms IS NULL)),
  CHECK((outcome = 'executed') = (result_digest IS NOT NULL)),
  CHECK((outcome = 'executed') = (result_bytes IS NOT NULL))
);

-- At most one started row and one terminal row per attempt. Single-row decisions use
-- id = attempt_id and therefore cannot collide with a terminal row.
CREATE UNIQUE INDEX idx_sf_companion_capability_invocations_started
  ON sf_companion_capability_invocations(attempt_id) WHERE outcome = 'started';
CREATE UNIQUE INDEX idx_sf_companion_capability_invocations_terminal
  ON sf_companion_capability_invocations(attempt_id) WHERE outcome <> 'started';

CREATE INDEX idx_sf_companion_capability_invocations_capability_time
  ON sf_companion_capability_invocations(capability_id, started_at DESC, seq DESC);
CREATE INDEX idx_sf_companion_capability_invocations_budget
  ON sf_companion_capability_invocations(capability_id, outcome, started_at);

CREATE TRIGGER trg_sf_companion_capability_invocations_insert_guard
BEFORE INSERT ON sf_companion_capability_invocations
WHEN NEW.owner_id <> (SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton = 1)
  OR (NEW.config_version = 0 AND EXISTS (
        SELECT 1 FROM sf_companion_capability_owner_configs c WHERE c.capability_id = NEW.capability_id))
  OR (NEW.config_version > 0 AND NOT EXISTS (
        SELECT 1 FROM sf_companion_capability_owner_configs c
         WHERE c.capability_id = NEW.capability_id
           AND c.config_version = NEW.config_version
           AND c.owner_id = NEW.owner_id))
  OR (NEW.outcome IN ('started','executed','budget_exceeded') AND NEW.config_version < 1)
  OR (NEW.outcome IN ('started','executed') AND NEW.reason_code <> 'AUTO_ALLOWED')
  OR (NEW.outcome = 'approval_required' AND NEW.reason_code <> 'OWNER_CONFIRM_REQUIRED')
  OR (NEW.outcome = 'budget_exceeded' AND NEW.reason_code <> 'BUDGET_EXCEEDED')
  OR (NEW.outcome = 'denied' AND NEW.reason_code NOT IN (
        'CAPABILITY_NOT_ENABLED','DISABLED','EXPIRED','SCOPE_DENIED',
        'UNSUPPORTED_CAPABILITY','HANDLER_NOT_FOUND'))
  OR (NEW.outcome = 'error' AND NEW.reason_code NOT IN ('HANDLER_ERROR','OUTPUT_INVALID','OUTPUT_TOO_LARGE'))
  OR (NEW.outcome = 'started' AND NEW.id <> NEW.attempt_id)
  OR (NEW.outcome IN ('denied','approval_required','budget_exceeded') AND NEW.id <> NEW.attempt_id)
  OR (NEW.outcome IN ('denied','approval_required','budget_exceeded','executed','error')
      AND (NEW.ended_at IS NULL OR NEW.duration_ms IS NULL))
  OR (NEW.outcome IN ('executed','error') AND NOT EXISTS (
        SELECT 1 FROM sf_companion_capability_invocations s
         WHERE s.attempt_id = NEW.attempt_id
           AND s.outcome = 'started'
           AND s.capability_id = NEW.capability_id
           AND s.owner_id = NEW.owner_id
           AND s.config_version = NEW.config_version
           AND s.started_at = NEW.started_at))
BEGIN
  SELECT RAISE(ABORT, 'invalid companion capability invocation audit');
END;

CREATE TRIGGER trg_sf_companion_capability_invocations_no_update
BEFORE UPDATE ON sf_companion_capability_invocations
BEGIN
  SELECT RAISE(ABORT, 'companion capability invocation audit is append-only');
END;

CREATE TRIGGER trg_sf_companion_capability_invocations_no_delete
BEFORE DELETE ON sf_companion_capability_invocations
BEGIN
  SELECT RAISE(ABORT, 'companion capability invocation audit is append-only');
END;

ANALYZE;
