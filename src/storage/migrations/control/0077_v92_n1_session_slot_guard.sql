-- Stage N1: replace legacy stream-role slot uniqueness on worker memberships with per-session uniqueness.
-- One partner BOT may participate in the same project through multiple native sessions (different
-- locations, executors or custom role titles). Per-session active uniqueness guards duplicate bindings
-- without blocking multiple sessions for the same BOT. Legacy uq_sf_pm_active and
-- uq_sf_stream_leader_active indexes and role/stream_id CHECK constraints remain untouched.

DROP INDEX IF EXISTS uq_sf_member_active_slot;

CREATE UNIQUE INDEX IF NOT EXISTS uq_sf_member_active_session
  ON sf_project_memberships (project_id, session_uid)
  WHERE status = 'active' AND session_uid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sf_member_active_bot_role
  ON sf_project_memberships (project_id, bot_id, role)
  WHERE status = 'active';
