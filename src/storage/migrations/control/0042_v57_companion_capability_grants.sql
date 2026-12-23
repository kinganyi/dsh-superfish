-- SuperFish control v41 -> v42 — Companion capability owner-grant ledger (single-use).
--
-- Additive only. Existing capability registry / owner config / invocation audit rows and their
-- tables are unchanged. This migration adds the host-trusted grant ledger used by the new
-- host-only Gateway entrypoint executeWithOwnerGrant:
--   * one row = one single-use grant, bound to capability_id + exact non-wildcard scope +
--     owner_id and optional call_id / agent_id / session_id ids;
--   * only the SHA-256 hex digest of the random bearer token (grt_...) is stored: no plaintext
--     token, ticket, secret, note or argument value is persisted;
--   * issued_at / expires_at are canonical UTC; TTL is capped at 300 seconds (300000 ms);
--   * a row is immutable after issue except the single permitted transition consumed_at NULL
--     -> consumed (outcome='consumed', reason_code='OWNER_GRANT_CONSUMED') enforced with a
--     conditional UPDATE ... WHERE consumed_at IS NULL by the store and by the UPDATE guard
--     below. After consumption nothing can change; DELETE is always rejected.
--   * no token / secret column takes part in any DTO; list/peek views use a column whitelist.
--
-- The invocation audit insert guard is widened in the same migration (in-place trigger
-- replacement only) so a grant execution can write the closed provenance marker OWNER_GRANT
-- on its started/executed rows and the fixed OWNER_GRANT_* denial reason codes on denied rows.

CREATE TABLE sf_companion_capability_grants (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE
                    CHECK (length(id) BETWEEN 5 AND 128 AND id = trim(id)
                           AND id GLOB 'cg_?*' AND instr(id, char(0)) = 0),
  token_hash      TEXT NOT NULL UNIQUE
                    CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  capability_id   TEXT NOT NULL
                    CHECK (length(capability_id) BETWEEN 4 AND 128 AND capability_id = trim(capability_id)
                           AND capability_id GLOB 'cp_?*' AND instr(capability_id, char(0)) = 0),
  scope           TEXT NOT NULL
                    CHECK (length(scope) BETWEEN 1 AND 128 AND scope = trim(scope)
                           AND scope NOT GLOB '*[^A-Za-z0-9_.:@/-]*'
                           AND instr(scope, '*') = 0 AND instr(scope, '?') = 0),
  owner_id        TEXT NOT NULL
                    CHECK (length(owner_id) BETWEEN 1 AND 128 AND owner_id = trim(owner_id)
                           AND instr(owner_id, char(0)) = 0),
  call_id         TEXT
                    CHECK (call_id IS NULL OR (
                      length(call_id) BETWEEN 1 AND 128 AND call_id = trim(call_id)
                      AND instr(call_id, char(0)) = 0)),
  agent_id        TEXT
                    CHECK (agent_id IS NULL OR (
                      length(agent_id) BETWEEN 1 AND 128 AND agent_id = trim(agent_id)
                      AND instr(agent_id, char(0)) = 0)),
  session_id      TEXT
                    CHECK (session_id IS NULL OR (
                      length(session_id) BETWEEN 1 AND 128 AND session_id = trim(session_id)
                      AND instr(session_id, char(0)) = 0)),
  issued_at       TEXT NOT NULL
                    CHECK (length(issued_at) = 24 AND issued_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(issued_at) IS NOT NULL),
  expires_at      TEXT NOT NULL
                    CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(expires_at) IS NOT NULL),
  consumed_at     TEXT
                    CHECK (consumed_at IS NULL OR (
                      length(consumed_at) = 24 AND consumed_at GLOB '????-??-??T??:??:??.???Z'
                      AND julianday(consumed_at) IS NOT NULL
                      AND julianday(consumed_at) >= julianday(issued_at)
                      AND julianday(consumed_at) < julianday(expires_at))),
  outcome         TEXT NOT NULL
                    CHECK (outcome IN ('issued', 'consumed')),
  reason_code     TEXT NOT NULL
                    CHECK (reason_code IN ('OWNER_GRANT_ISSUED', 'OWNER_GRANT_CONSUMED')),
  CHECK (julianday(expires_at) > julianday(issued_at)),
  CHECK (julianday(expires_at) <= julianday(issued_at, '+300 seconds')),
  CHECK (
    (outcome = 'issued' AND reason_code = 'OWNER_GRANT_ISSUED' AND consumed_at IS NULL)
    OR (outcome = 'consumed' AND reason_code = 'OWNER_GRANT_CONSUMED' AND consumed_at IS NOT NULL)
  )
);

CREATE INDEX idx_sf_companion_capability_grants_owner_issued
  ON sf_companion_capability_grants(owner_id, issued_at DESC, seq DESC);
CREATE INDEX idx_sf_companion_capability_grants_capability_issued
  ON sf_companion_capability_grants(capability_id, issued_at DESC, seq DESC);

CREATE TRIGGER trg_sf_companion_capability_grants_insert_guard
BEFORE INSERT ON sf_companion_capability_grants
WHEN NEW.outcome <> 'issued' OR NEW.reason_code <> 'OWNER_GRANT_ISSUED' OR NEW.consumed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'companion capability grant must start unconsumed');
END;

-- The only allowed UPDATE is the single unconsumed -> consumed transition. It must not change
-- any immutable field, and a consumed row can never change again (existing consumed_at is not NULL).
CREATE TRIGGER trg_sf_companion_capability_grants_update_guard
BEFORE UPDATE ON sf_companion_capability_grants
WHEN NOT (
  OLD.consumed_at IS NULL
  AND NEW.consumed_at IS NOT NULL
  AND NEW.outcome = 'consumed'
  AND NEW.reason_code = 'OWNER_GRANT_CONSUMED'
  AND NEW.seq IS OLD.seq
  AND NEW.id IS OLD.id
  AND NEW.token_hash IS OLD.token_hash
  AND NEW.capability_id IS OLD.capability_id
  AND NEW.scope IS OLD.scope
  AND NEW.owner_id IS OLD.owner_id
  AND NEW.call_id IS OLD.call_id
  AND NEW.agent_id IS OLD.agent_id
  AND NEW.session_id IS OLD.session_id
  AND NEW.issued_at IS OLD.issued_at
  AND NEW.expires_at IS OLD.expires_at
)
BEGIN
  SELECT RAISE(ABORT, 'companion capability grant is immutable after issue (single-use only)');
END;

CREATE TRIGGER trg_sf_companion_capability_grants_no_delete
BEFORE DELETE ON sf_companion_capability_grants
BEGIN
  SELECT RAISE(ABORT, 'companion capability grant is append-only');
END;

-- Widen the closed invocation audit guard (same in-place trigger replacement as v33 did for
-- OWNER_CONFIRMED): OWNER_GRANT is the provenance marker of executeWithOwnerGrant started /
-- executed rows. The four OWNER_GRANT_* codes are valid only on denied rows.
DROP TRIGGER trg_sf_companion_capability_invocations_insert_guard;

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
  OR (NEW.outcome IN ('started','executed')
      AND NEW.reason_code NOT IN ('AUTO_ALLOWED','OWNER_CONFIRMED','OWNER_GRANT'))
  OR (NEW.outcome = 'approval_required' AND NEW.reason_code <> 'OWNER_CONFIRM_REQUIRED')
  OR (NEW.outcome = 'budget_exceeded' AND NEW.reason_code <> 'BUDGET_EXCEEDED')
  OR (NEW.outcome = 'denied' AND NEW.reason_code NOT IN (
        'CAPABILITY_NOT_ENABLED','DISABLED','EXPIRED','SCOPE_DENIED',
        'UNSUPPORTED_CAPABILITY','HANDLER_NOT_FOUND',
        'OWNER_GRANT_NOT_FOUND','OWNER_GRANT_EXPIRED',
        'OWNER_GRANT_ALREADY_CONSUMED','OWNER_GRANT_BINDING_MISMATCH'))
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
  OR (NEW.outcome = 'executed' AND NOT EXISTS (
        SELECT 1 FROM sf_companion_capability_invocations s
         WHERE s.attempt_id = NEW.attempt_id
           AND s.outcome = 'started'
           AND s.capability_id = NEW.capability_id
           AND s.owner_id = NEW.owner_id
           AND s.config_version = NEW.config_version
           AND s.started_at = NEW.started_at
           AND s.reason_code = NEW.reason_code))
BEGIN
  SELECT RAISE(ABORT, 'invalid companion capability invocation audit');
END;

ANALYZE;
