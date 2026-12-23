-- SuperFish control v57 -> v58 — Companion capability owner-grant request ledger.
--
-- Additive only. The existing capability registry / owner config / invocation audit and the
-- single-use owner-grant ledger (0042) are unchanged. This migration adds the host-trusted
-- "waiting for the owner to decide" request ledger for the owner-approval flow:
--   * one row = one read-only capability call request bound to capability_id + exact non-wildcard
--     scope + owner_id + call_id + agent_id + session_id (all required here);
--   * the row stores ids, closed enums and timestamps only: no prompt, arguments, output, note,
--     actor, approved_by or any token hash column;
--   * a request is NOT a grant. It starts pending and only an owner allow in the same immediate
--     transaction may mint exactly one CompanionCapabilityGrantStore.issue() grant:
--       pending -> allowed | denied | cancelled | expired
--       allowed -> consumed | expired
--     Every other transition is rejected by the update guard; terminal rows are immutable and
--     DELETE is always rejected.
--   * grant_ref is the non-secret ledger id (cg_...) of the issued grant — never a grant token.
--
-- The request ledger is additive only: no FK to sf_companion_capability_grants (same stance as
-- 0042); a unique partial index over grant_ref gives the 1:1 reconciliation link.

CREATE TABLE sf_companion_capability_grant_requests (
  seq               INTEGER PRIMARY KEY AUTOINCREMENT,
  id                TEXT NOT NULL UNIQUE
                      CHECK (length(id) BETWEEN 5 AND 128 AND id = trim(id)
                             AND id GLOB 'crq_?*' AND id NOT GLOB '*[^A-Za-z0-9_-]*'
                             AND instr(id, char(0)) = 0),
  owner_id          TEXT NOT NULL
                      CHECK (length(owner_id) BETWEEN 1 AND 128 AND owner_id = trim(owner_id)
                             AND instr(owner_id, char(0)) = 0),
  capability_id     TEXT NOT NULL
                      CHECK (length(capability_id) BETWEEN 4 AND 128 AND capability_id = trim(capability_id)
                             AND capability_id GLOB 'cp_?*' AND capability_id NOT GLOB '*[^A-Za-z0-9_-]*'
                             AND instr(capability_id, char(0)) = 0),
  scope             TEXT NOT NULL
                      CHECK (length(scope) BETWEEN 1 AND 128 AND scope = trim(scope)
                             AND scope NOT GLOB '*[^A-Za-z0-9_.:@/-]*'
                             AND instr(scope, '*') = 0 AND instr(scope, '?') = 0
                             AND instr(scope, char(0)) = 0),
  call_id           TEXT NOT NULL
                      CHECK (length(call_id) BETWEEN 1 AND 128 AND call_id = trim(call_id)
                             AND instr(call_id, char(0)) = 0 AND instr(call_id, ' ') = 0
                             AND instr(call_id, char(9)) = 0 AND instr(call_id, char(10)) = 0
                             AND instr(call_id, char(13)) = 0),
  agent_id          TEXT NOT NULL
                      CHECK (length(agent_id) BETWEEN 1 AND 128 AND agent_id = trim(agent_id)
                             AND instr(agent_id, char(0)) = 0 AND instr(agent_id, ' ') = 0
                             AND instr(agent_id, char(9)) = 0 AND instr(agent_id, char(10)) = 0
                             AND instr(agent_id, char(13)) = 0),
  session_id        TEXT NOT NULL
                      CHECK (length(session_id) BETWEEN 1 AND 128 AND session_id = trim(session_id)
                             AND instr(session_id, char(0)) = 0 AND instr(session_id, ' ') = 0
                             AND instr(session_id, char(9)) = 0 AND instr(session_id, char(10)) = 0
                             AND instr(session_id, char(13)) = 0),
  requested_at      TEXT NOT NULL
                      CHECK (length(requested_at) = 24 AND requested_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(requested_at) IS NOT NULL),
  expires_at        TEXT NOT NULL
                      CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(expires_at) IS NOT NULL),
  state             TEXT NOT NULL
                      CHECK (state IN ('pending','allowed','denied','cancelled','expired','consumed')),
  decided_at        TEXT
                      CHECK (decided_at IS NULL OR (
                        length(decided_at) = 24 AND decided_at GLOB '????-??-??T??:??:??.???Z'
                        AND julianday(decided_at) IS NOT NULL)),
  grant_ref         TEXT
                      CHECK (grant_ref IS NULL OR (
                        length(grant_ref) BETWEEN 5 AND 128 AND grant_ref = trim(grant_ref)
                        AND grant_ref GLOB 'cg_?*' AND grant_ref NOT GLOB '*[^A-Za-z0-9_-]*'
                        AND instr(grant_ref, char(0)) = 0)),
  grant_expires_at  TEXT
                      CHECK (grant_expires_at IS NULL OR (
                        length(grant_expires_at) = 24 AND grant_expires_at GLOB '????-??-??T??:??:??.???Z'
                        AND julianday(grant_expires_at) IS NOT NULL)),
  consumed_at       TEXT
                      CHECK (consumed_at IS NULL OR (
                        length(consumed_at) = 24 AND consumed_at GLOB '????-??-??T??:??:??.???Z'
                        AND julianday(consumed_at) IS NOT NULL)),
  last_audit_id     TEXT
                      CHECK (last_audit_id IS NULL OR (
                        length(last_audit_id) BETWEEN 4 AND 128 AND last_audit_id = trim(last_audit_id)
                        AND last_audit_id GLOB 'ci_?*' AND last_audit_id NOT GLOB '*[^A-Za-z0-9_-]*'
                        AND instr(last_audit_id, char(0)) = 0)),
  close_reason      TEXT
                      CHECK (close_reason IS NULL OR close_reason IN (
                        'OWNER_DENIED','OWNER_CANCELLED','REQUEST_EXPIRED',
                        'GRANT_EXPIRED_UNUSED','OWNER_GRANT_CONSUMED')),
  CHECK (julianday(expires_at) > julianday(requested_at)),
  CHECK (julianday(expires_at) <= julianday(requested_at, '+120 seconds')),
  CHECK (grant_expires_at IS NULL OR julianday(grant_expires_at) <= julianday(expires_at)),
  CHECK (
    (state = 'pending' AND decided_at IS NULL AND grant_ref IS NULL AND grant_expires_at IS NULL
      AND consumed_at IS NULL AND last_audit_id IS NULL AND close_reason IS NULL)
    OR (state = 'allowed' AND decided_at IS NOT NULL AND grant_ref IS NOT NULL
      AND grant_expires_at IS NOT NULL AND consumed_at IS NULL AND last_audit_id IS NULL
      AND close_reason IS NULL)
    OR (state = 'denied' AND decided_at IS NOT NULL AND grant_ref IS NULL AND grant_expires_at IS NULL
      AND consumed_at IS NULL AND last_audit_id IS NULL AND close_reason = 'OWNER_DENIED')
    OR (state = 'cancelled' AND decided_at IS NOT NULL AND grant_ref IS NULL AND grant_expires_at IS NULL
      AND consumed_at IS NULL AND last_audit_id IS NULL AND close_reason = 'OWNER_CANCELLED')
    OR (state = 'expired' AND decided_at IS NULL AND grant_ref IS NULL AND grant_expires_at IS NULL
      AND consumed_at IS NULL AND last_audit_id IS NULL AND close_reason = 'REQUEST_EXPIRED')
    OR (state = 'expired' AND decided_at IS NOT NULL AND grant_ref IS NOT NULL
      AND grant_expires_at IS NOT NULL AND consumed_at IS NULL AND last_audit_id IS NULL
      AND close_reason = 'GRANT_EXPIRED_UNUSED')
    OR (state = 'consumed' AND decided_at IS NOT NULL AND grant_ref IS NOT NULL
      AND grant_expires_at IS NOT NULL AND consumed_at IS NOT NULL
      AND close_reason = 'OWNER_GRANT_CONSUMED')
  )
);

CREATE UNIQUE INDEX uq_sf_companion_capability_grant_requests_call
  ON sf_companion_capability_grant_requests(owner_id, session_id, call_id);
CREATE UNIQUE INDEX uq_sf_companion_capability_grant_requests_grant_ref
  ON sf_companion_capability_grant_requests(grant_ref) WHERE grant_ref IS NOT NULL;
CREATE INDEX idx_sf_companion_capability_grant_requests_owner_state_expiry
  ON sf_companion_capability_grant_requests(owner_id, state, expires_at ASC, seq ASC);
CREATE INDEX idx_sf_companion_capability_grant_requests_expiry
  ON sf_companion_capability_grant_requests(expires_at);

CREATE TRIGGER trg_sf_companion_capability_grant_requests_insert_guard
BEFORE INSERT ON sf_companion_capability_grant_requests
WHEN NEW.state <> 'pending' OR NEW.decided_at IS NOT NULL OR NEW.grant_ref IS NOT NULL
  OR NEW.grant_expires_at IS NOT NULL OR NEW.consumed_at IS NOT NULL
  OR NEW.last_audit_id IS NOT NULL OR NEW.close_reason IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'companion capability grant request must start pending');
END;

-- The only allowed UPDATEs are the six legal transitions. Identity/binding fields are immutable.
CREATE TRIGGER trg_sf_companion_capability_grant_requests_update_guard
BEFORE UPDATE ON sf_companion_capability_grant_requests
WHEN NOT (
  NEW.seq IS OLD.seq
  AND NEW.id IS OLD.id
  AND NEW.owner_id IS OLD.owner_id
  AND NEW.capability_id IS OLD.capability_id
  AND NEW.scope IS OLD.scope
  AND NEW.call_id IS OLD.call_id
  AND NEW.agent_id IS OLD.agent_id
  AND NEW.session_id IS OLD.session_id
  AND NEW.requested_at IS OLD.requested_at
  AND NEW.expires_at IS OLD.expires_at
  AND (
    (OLD.state = 'pending' AND NEW.state = 'allowed'
      AND NEW.decided_at IS NOT NULL AND NEW.grant_ref IS NOT NULL AND NEW.grant_expires_at IS NOT NULL
      AND NEW.consumed_at IS NULL AND NEW.last_audit_id IS NULL AND NEW.close_reason IS NULL)
    OR (OLD.state = 'pending' AND NEW.state = 'denied'
      AND NEW.decided_at IS NOT NULL AND NEW.grant_ref IS NULL AND NEW.grant_expires_at IS NULL
      AND NEW.consumed_at IS NULL AND NEW.last_audit_id IS NULL AND NEW.close_reason = 'OWNER_DENIED')
    OR (OLD.state = 'pending' AND NEW.state = 'cancelled'
      AND NEW.decided_at IS NOT NULL AND NEW.grant_ref IS NULL AND NEW.grant_expires_at IS NULL
      AND NEW.consumed_at IS NULL AND NEW.last_audit_id IS NULL AND NEW.close_reason = 'OWNER_CANCELLED')
    OR (OLD.state = 'pending' AND NEW.state = 'expired'
      AND NEW.decided_at IS NULL AND NEW.grant_ref IS NULL AND NEW.grant_expires_at IS NULL
      AND NEW.consumed_at IS NULL AND NEW.last_audit_id IS NULL AND NEW.close_reason = 'REQUEST_EXPIRED')
    OR (OLD.state = 'allowed' AND NEW.state = 'consumed'
      AND NEW.decided_at IS OLD.decided_at AND NEW.grant_ref IS OLD.grant_ref
      AND NEW.grant_expires_at IS OLD.grant_expires_at
      AND NEW.consumed_at IS NOT NULL AND NEW.close_reason = 'OWNER_GRANT_CONSUMED')
    OR (OLD.state = 'allowed' AND NEW.state = 'expired'
      AND NEW.decided_at IS OLD.decided_at AND NEW.grant_ref IS OLD.grant_ref
      AND NEW.grant_expires_at IS OLD.grant_expires_at
      AND NEW.consumed_at IS NULL AND NEW.last_audit_id IS NULL
      AND NEW.close_reason = 'GRANT_EXPIRED_UNUSED')
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion capability grant request transition');
END;

CREATE TRIGGER trg_sf_companion_capability_grant_requests_no_delete
BEFORE DELETE ON sf_companion_capability_grant_requests
BEGIN
  SELECT RAISE(ABORT, 'companion capability grant request is append-only');
END;

ANALYZE;
