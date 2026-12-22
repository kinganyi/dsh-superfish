-- SuperFish control v34 -> v35 — Companion automatic-summary owner policy (opt-in, default OFF).
--
-- Additive only. No existing table, binding, message, thread summary or migration ledger is
-- touched, and NO row is seeded: the absence of a row is the safe default (disabled, version 0,
-- minNewMessages=8, cooldownSeconds=300). Only an explicit owner POST through the owner-gated
-- route/store creates a row; an enabled row exists only after the owner opts in.
--
-- One row per host-authenticated owner (`owner_id` primary key). Values are numeric switches and
-- thresholds only: no conversation text, model output, credentials, provider metadata or
-- free-form note can be stored here. `updated_by` is the fixed literal 'owner'; `version` is the
-- optimistic CAS token and must strictly advance on every update. Rows are never deleted or
-- recreated through the app (disable by updating `enabled` to 0); a trigger rejects DELETE and a
-- guard trigger rejects updates that change owner/updated_by or fail to advance version/time.

CREATE TABLE sf_companion_summary_auto_policy (
  owner_id        TEXT PRIMARY KEY
                  CHECK (
                    typeof(owner_id) = 'text'
                    AND length(owner_id) BETWEEN 1 AND 128
                    AND owner_id = trim(owner_id)
                    AND instr(owner_id, char(0)) = 0
                  ),
  enabled         INTEGER NOT NULL DEFAULT 0
                  CHECK (typeof(enabled) = 'integer' AND enabled IN (0, 1)),
  min_new_messages INTEGER NOT NULL DEFAULT 8
                  CHECK (typeof(min_new_messages) = 'integer' AND min_new_messages BETWEEN 1 AND 50),
  cooldown_seconds INTEGER NOT NULL DEFAULT 300
                  CHECK (typeof(cooldown_seconds) = 'integer' AND cooldown_seconds BETWEEN 30 AND 86400),
  version         INTEGER NOT NULL DEFAULT 1
                  CHECK (typeof(version) = 'integer' AND version >= 1),
  updated_at      TEXT NOT NULL
                  CHECK (
                    typeof(updated_at) = 'text'
                    AND length(updated_at) = 24
                    AND updated_at GLOB '????-??-??T??:??:??.???Z'
                    AND strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at
                  ),
  updated_by      TEXT NOT NULL DEFAULT 'owner'
                  CHECK (typeof(updated_by) = 'text' AND updated_by = 'owner')
);

CREATE TRIGGER trg_sf_companion_summary_auto_policy_no_delete
BEFORE DELETE ON sf_companion_summary_auto_policy
BEGIN
  SELECT RAISE(ABORT, 'companion summary auto policy rows cannot be deleted');
END;

CREATE TRIGGER trg_sf_companion_summary_auto_policy_update_guard
BEFORE UPDATE ON sf_companion_summary_auto_policy
WHEN NOT (
  NEW.owner_id IS OLD.owner_id
  AND NEW.updated_by = 'owner'
  AND NEW.version = OLD.version + 1
  AND NEW.updated_at >= OLD.updated_at
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion summary auto policy update');
END;

ANALYZE;
