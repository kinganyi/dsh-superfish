-- SuperFish 3.0 P0-07 (SEC-T06 外发一次消费 / SEC-T07 撤权传播) — additive draft.
-- NOT a numbered migration: lives under migration-handoff/wp3-egress/ for the WP0 promotion window.
-- Apply AFTER every shipped control migration on a fresh database (single execution; not idempotent
-- for ALTER TABLE ADD COLUMN — the importer runs it exactly once per database).
--
-- Schema evidence (shipped control migrations):
--   * 0001_v21_control.sql L546-568 defines sf_approvals.status CHECK IN
--     ('pending','approved','rejected','expired','withdrawn') — 'consumed' is NOT a legal value.
--     There is no UPDATE trigger on sf_approvals anywhere in control/*.sql (0043 is the unrelated
--     sf_companion_capability_grant_requests ledger and never mentions sf_approvals).
--     SQLite cannot alter a CHECK in place; rebuilding a 20-column governance table would be risky
--     (FK references sf_approvals.subject_id are polymorphic, no FK). Therefore this draft keeps
--     the legal decision status `approved` unchanged and makes `consumed_at IS NOT NULL` the one
--     authoritative "已消费" truth, enforced by the triggers below plus the conditional UPDATE.
--   * 0001_v21_control.sql L566 already has `expires_at TEXT` — NOT added again here. The other
--     three columns (consumed_at, consumed_by_action, bound_action_digest) do not exist before.
--
-- All statements are additive (ALTER ADD COLUMN / CREATE TABLE IF NOT EXISTS / CREATE TRIGGER).
-- No new foreign keys, no data rewrite of history rows.

-- ── 1. sf_approvals outbound one-time consumption columns ────────────────────────────────────
ALTER TABLE sf_approvals ADD COLUMN consumed_at TEXT
  CHECK (consumed_at IS NULL OR length(consumed_at) > 0);
ALTER TABLE sf_approvals ADD COLUMN consumed_by_action TEXT
  CHECK (consumed_by_action IS NULL OR length(consumed_by_action) > 0);
ALTER TABLE sf_approvals ADD COLUMN bound_action_digest TEXT
  CHECK (bound_action_digest IS NULL OR (
    length(bound_action_digest) = 64 AND bound_action_digest NOT GLOB '*[^0-9a-f]*'
  ));

CREATE INDEX IF NOT EXISTS idx_sf_approvals_outbound_bound
  ON sf_approvals (bound_action_digest)
  WHERE bound_action_digest IS NOT NULL;

-- The only legal non-null consumption transition: an approved executor_outbound row with a bound
-- 64-hex action digest sets consumed_at exactly once and names a non-empty consumer. Any attempt
-- to consume another subject kind / non-approved row / digest-less row is aborted.
CREATE TRIGGER trg_sf_approvals_outbound_consume_guard
BEFORE UPDATE OF consumed_at ON sf_approvals
WHEN NEW.consumed_at IS NOT NULL AND OLD.consumed_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'OUTBOUND_APPROVAL_INVALID_OR_CONSUMED')
  WHERE OLD.subject_kind <> 'executor_outbound'
     OR OLD.status <> 'approved'
     OR OLD.bound_action_digest IS NULL
     OR length(OLD.bound_action_digest) <> 64;
  SELECT RAISE(ABORT, 'OUTBOUND_APPROVAL_CONSUMER_REQUIRED')
  WHERE NEW.consumed_by_action IS NULL OR length(trim(NEW.consumed_by_action)) = 0;
  SELECT RAISE(ABORT, 'OUTBOUND_APPROVAL_BINDING_IMMUTABLE')
  WHERE NEW.bound_action_digest IS NOT OLD.bound_action_digest;
END;

-- A consumed row is frozen: no un-consume, no consumer rewrite, no status rewrite.
CREATE TRIGGER trg_sf_approvals_consumed_immutable
BEFORE UPDATE ON sf_approvals
WHEN OLD.consumed_at IS NOT NULL
 AND (NEW.consumed_at IS NOT OLD.consumed_at
   OR NEW.consumed_by_action IS NOT OLD.consumed_by_action
   OR NEW.bound_action_digest IS NOT OLD.bound_action_digest
   OR NEW.status IS NOT OLD.status)
BEGIN
  SELECT RAISE(ABORT, 'OUTBOUND_APPROVAL_CONSUMED_IMMUTABLE');
END;

-- Once a digest is bound it can never be re-bound to a different action (anti swap).
CREATE TRIGGER trg_sf_approvals_bound_digest_immutable
BEFORE UPDATE OF bound_action_digest ON sf_approvals
WHEN OLD.bound_action_digest IS NOT NULL AND NEW.bound_action_digest IS NOT OLD.bound_action_digest
BEGIN
  SELECT RAISE(ABORT, 'OUTBOUND_APPROVAL_BINDING_IMMUTABLE');
END;

-- ── 2. Global policy epoch + persistent revocation command ledger ──────────────────────────
-- policy_epoch lives in sf_meta under key 'policy_epoch' (TEXT counter, seeded here at 0).
INSERT OR IGNORE INTO sf_meta (key, value, updated_at) VALUES ('policy_epoch', '0', '2026-01-01T00:00:00.000Z');

-- The persistent revocation command table replaces a pure in-memory EffectsOutbox: every
-- revokePolicy success writes one clear_policy_cache row plus (for avatar.* policies) one row
-- per affected execution record (cancel_remote_worker for in-flight jobs / recheck_claim for
-- queued+dispatched jobs) in the SAME transaction. A dispatcher/poller consumes pending rows.
CREATE TABLE IF NOT EXISTS sf_policy_revocation_commands (
  command_id    TEXT PRIMARY KEY,
  policy_id     TEXT NOT NULL,
  policy_epoch  INTEGER NOT NULL CHECK (typeof(policy_epoch) = 'integer' AND policy_epoch >= 1),
  command_kind  TEXT NOT NULL CHECK (command_kind IN ('clear_policy_cache', 'cancel_remote_worker', 'recheck_claim')),
  target_ref    TEXT NOT NULL DEFAULT '',
  payload_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'done', 'failed', 'cancelled')),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_policy_revocation_commands_status
  ON sf_policy_revocation_commands (status, policy_epoch, created_at);

-- Affected-record flags: set to 1 inside revokePolicy's transaction; never cleared by a caller.
ALTER TABLE sf_avatar_jobs ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 0
  CHECK (revocation_pending IN (0, 1));
ALTER TABLE sf_avatar_bridge_grants ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 0
  CHECK (revocation_pending IN (0, 1));
ALTER TABLE sf_avatar_bridge_requests ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 0
  CHECK (revocation_pending IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_sf_avatar_jobs_revocation_pending
  ON sf_avatar_jobs (revocation_pending) WHERE revocation_pending = 1;

ANALYZE;
