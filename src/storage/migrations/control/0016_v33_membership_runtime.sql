-- SuperFish v3.3 Membership Runtime Scope (control v15 -> v16), additive + task-idempotency index swap.
--
-- Runtime location is moved from the BOT-level sf_bots.runtime_node_id to the project membership
-- (project member session) sf_project_memberships.runtime_node_id. The legacy BOT column is kept
-- only so old foreign-key rows remain readable during rollout; it is cleared below and never read
-- or written by application code again.
--
-- * Existing BOT bindings are copied to all ACTIVE memberships of that BOT (preserves old behavior
--   for the common single-seat case), then all legacy BOT bindings are cleared.
-- * Station tasks become idempotent per (room_message_id, membership_id): the old unique index on
--   (room_message_id, bot_id) is dropped and replaced by a partial unique index for legacy rows
--   without membership_id plus a partial unique index for (room_message_id, membership_id).
-- * Partial index keeps NULL runtime_node_id unlimited (local runtime).
-- schema_edition stays 'v3.2-unified' (additive migration; no edition break).

ALTER TABLE sf_project_memberships
  ADD COLUMN runtime_node_id TEXT REFERENCES sf_runtime_nodes (node_id) ON DELETE RESTRICT;

CREATE INDEX idx_sf_project_memberships_runtime_node
  ON sf_project_memberships (runtime_node_id)
  WHERE runtime_node_id IS NOT NULL;

UPDATE sf_project_memberships
SET runtime_node_id = (
  SELECT b.runtime_node_id FROM sf_bots b WHERE b.bot_id = sf_project_memberships.bot_id
)
WHERE status = 'active'
  AND runtime_node_id IS NULL
  AND EXISTS (
    SELECT 1 FROM sf_bots b
    WHERE b.bot_id = sf_project_memberships.bot_id AND b.runtime_node_id IS NOT NULL
  );

UPDATE sf_bots SET runtime_node_id = NULL WHERE runtime_node_id IS NOT NULL;

DROP INDEX IF EXISTS uq_sf_station_tasks_room_bot;

CREATE UNIQUE INDEX uq_sf_station_tasks_room_membership
  ON sf_station_tasks (room_message_id, membership_id)
  WHERE membership_id IS NOT NULL;

CREATE UNIQUE INDEX uq_sf_station_tasks_room_bot_legacy
  ON sf_station_tasks (room_message_id, bot_id)
  WHERE membership_id IS NULL;
