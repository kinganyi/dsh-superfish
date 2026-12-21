-- SuperFish control v32 -> v33 — Companion capability owner-confirmed execution audit marker.
--
-- Additive, in-place guard replacement only: the append-only invocation audit table, its columns,
-- indexes and UPDATE/DELETE triggers are unchanged. The host-internal Gateway gained a separate
-- owner-confirmed read-only execution channel (`executeOwnerConfirmed`) that writes the existing
-- `reason_code` column with the new closed marker `OWNER_CONFIRMED` on its `started` / `executed`
-- rows. The automatic `execute()` path keeps writing `AUTO_ALLOWED`; `approval_required` keeps
-- writing `OWNER_CONFIRM_REQUIRED` and still never executes a handler.
--
-- No new column is added: `reason_code` is the trigger/provenance marker, so no output body, raw
-- argument, scope, token, note or handler error text is persisted. The insert guard is tightened
-- in the same step: an `executed` row must reference a `started` row with the same provenance
-- (reason code), so an owner-confirmed attempt cannot be rewritten as automatic or vice versa.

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
      AND NEW.reason_code NOT IN ('AUTO_ALLOWED','OWNER_CONFIRMED'))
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
