-- SuperFish v3.1 Control DB — Patrol follow-ups (v13 -> v14), purely additive.
--
-- Owner-only persistent follow-ups for real-time patrol reminders (stream alerts / write-scope
-- overlaps). Patrol itself stays derived on every read; closing a follow-up never clears an alert.
--
-- Tables:
--   * sf_patrol_followups        — one active row per (project_id, condition_key); closed history kept.
--   * sf_patrol_followup_urges   — per-urge message ledger (created / explicitly re-urged).
--
-- No backfill, no old migration edited. Unique active index is partial (closed rows free the key).

CREATE TABLE sf_patrol_followups (
  followup_id            TEXT PRIMARY KEY,
  project_id             TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  stream_id              TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  stream_name            TEXT NOT NULL DEFAULT '',
  reminder_key           TEXT NOT NULL,
  reminder_kind          TEXT NOT NULL CHECK (reminder_kind IN ('patrol_alert', 'scope_overlap')),
  condition_key          TEXT NOT NULL,
  summary                TEXT NOT NULL,
  snapshot_json          TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  assignee_role          TEXT NOT NULL CHECK (assignee_role IN ('leader', 'pm')),
  assignee_membership_id TEXT REFERENCES sf_project_memberships (membership_id) ON DELETE SET NULL,
  assignee_bot_id        TEXT NOT NULL REFERENCES sf_bots (bot_id),
  assignee_bot_name      TEXT NOT NULL DEFAULT '',
  assignee_session_uid   TEXT,
  room_id                TEXT REFERENCES sf_rooms (room_id) ON DELETE SET NULL,
  status                 TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'urged', 'goal_formed', 'explained', 'closed')),
  goal_ref_kind          TEXT CHECK (goal_ref_kind IS NULL OR goal_ref_kind IN ('key_result')),
  goal_ref_id            TEXT,
  explanation            TEXT NOT NULL DEFAULT '',
  response_by_bot_id     TEXT,
  response_at            TEXT,
  response_message_id    TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  message_id             TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  thread_id              TEXT,
  urge_count             INTEGER NOT NULL DEFAULT 1 CHECK (urge_count >= 1),
  last_urged_at          TEXT,
  last_delivery_status   TEXT,
  last_error             TEXT,
  close_reason           TEXT CHECK (close_reason IS NULL OR close_reason IN ('goal_formed', 'explained_accepted', 'dismissed')),
  close_note             TEXT NOT NULL DEFAULT '',
  created_by             TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  closed_by              TEXT,
  closed_at              TEXT,
  CHECK (length(trim(reminder_key)) > 0),
  CHECK (length(trim(condition_key)) > 0),
  CHECK (length(trim(summary)) > 0),
  CHECK (
    status <> 'goal_formed'
    OR (goal_ref_kind = 'key_result' AND goal_ref_id IS NOT NULL AND length(trim(goal_ref_id)) > 0)
  ),
  CHECK (status <> 'explained' OR length(trim(explanation)) > 0),
  CHECK (
    (status = 'closed' AND closed_at IS NOT NULL AND closed_by IS NOT NULL AND close_reason IS NOT NULL)
    OR (status <> 'closed' AND closed_at IS NULL AND closed_by IS NULL)
  )
);

CREATE UNIQUE INDEX uq_sf_patrol_followups_active
  ON sf_patrol_followups (project_id, condition_key)
  WHERE status IN ('pending', 'urged', 'goal_formed', 'explained');
CREATE INDEX idx_sf_patrol_followups_project
  ON sf_patrol_followups (project_id, status, updated_at DESC);
CREATE INDEX idx_sf_patrol_followups_condition
  ON sf_patrol_followups (project_id, condition_key, created_at DESC);
CREATE INDEX idx_sf_patrol_followups_assignee
  ON sf_patrol_followups (assignee_bot_id, status, updated_at DESC);

CREATE TABLE sf_patrol_followup_urges (
  followup_id  TEXT NOT NULL REFERENCES sf_patrol_followups (followup_id) ON DELETE CASCADE,
  urge_no      INTEGER NOT NULL CHECK (urge_no >= 1),
  message_id   TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  actor_id     TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  PRIMARY KEY (followup_id, urge_no)
);

CREATE INDEX idx_sf_patrol_followup_urges_time
  ON sf_patrol_followup_urges (followup_id, created_at);

UPDATE sf_meta
SET value = 'v3.1-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
