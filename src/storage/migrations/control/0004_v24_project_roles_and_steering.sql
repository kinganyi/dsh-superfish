-- SuperFish v2.4 Control DB Migration:
-- 1. First-class project role memberships (`sf_project_memberships`) with active-slot unique guards
--    and idempotent FK-safe backfill from `sf_projects.default_bot_id` & `sf_streams.leader_bot_id`
-- 2. Steering room threading, hop-limit circuit breaker, mentions & delivery audit columns on `sf_room_messages`
-- 3. Human-gated project goal change proposals (`sf_goal_proposals`)
-- 4. Bump `sf_meta.schema_edition` to `v2.4-unified`

CREATE TABLE sf_project_memberships (
  membership_id TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  stream_id     TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  bot_id        TEXT NOT NULL REFERENCES sf_bots (bot_id) ON DELETE RESTRICT,
  role          TEXT NOT NULL CHECK (role IN ('pm', 'leader', 'worker')),
  session_uid   TEXT REFERENCES sf_sessions (session_uid) ON DELETE SET NULL,
  preset_id     TEXT NOT NULL DEFAULT 'standard' CHECK (length(trim(preset_id)) > 0),
  title         TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  assigned_by   TEXT NOT NULL DEFAULT 'owner',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK (role <> 'pm' OR stream_id IS NULL),
  CHECK (role <> 'leader' OR stream_id IS NOT NULL)
);

CREATE UNIQUE INDEX uq_sf_pm_active
  ON sf_project_memberships (project_id)
  WHERE role = 'pm' AND status = 'active';

CREATE UNIQUE INDEX uq_sf_stream_leader_active
  ON sf_project_memberships (project_id, stream_id)
  WHERE role = 'leader' AND status = 'active' AND stream_id IS NOT NULL;

CREATE UNIQUE INDEX uq_sf_member_active_slot
  ON sf_project_memberships (project_id, bot_id, role, COALESCE(stream_id, ''))
  WHERE status = 'active';

CREATE INDEX idx_sf_project_memberships_project
  ON sf_project_memberships (project_id, status, role);

CREATE INDEX idx_sf_project_memberships_session
  ON sf_project_memberships (session_uid)
  WHERE session_uid IS NOT NULL;

-- Idempotent FK-safe backfill: existing project default_bot_id -> active PM (`super-agent-pm`)
INSERT OR IGNORE INTO sf_project_memberships (
  membership_id, project_id, stream_id, bot_id, role, session_uid,
  preset_id, title, status, assigned_by, created_at, updated_at
)
SELECT
  'pmb_mig_pm_' || p.project_id,
  p.project_id,
  NULL,
  p.default_bot_id,
  'pm',
  NULL,
  'super-agent-pm',
  '项目经理',
  'active',
  'migration_v24',
  p.created_at,
  p.updated_at
FROM sf_projects p
WHERE p.default_bot_id IS NOT NULL
  AND length(trim(p.default_bot_id)) > 0
  AND EXISTS (SELECT 1 FROM sf_bots b WHERE b.bot_id = p.default_bot_id);

-- Idempotent FK-safe backfill: existing stream leader_bot_id -> stream leader (`super-agent-pm`)
-- Note: `sf_streams` has no `updated_at` column; use `s.created_at`, and verify `leader_session_uid` in `sf_sessions`.
INSERT OR IGNORE INTO sf_project_memberships (
  membership_id, project_id, stream_id, bot_id, role, session_uid,
  preset_id, title, status, assigned_by, created_at, updated_at
)
SELECT
  'pmb_mig_ld_' || s.stream_id,
  s.project_id,
  s.stream_id,
  s.leader_bot_id,
  'leader',
  CASE
    WHEN s.leader_session_uid IS NOT NULL
      AND EXISTS (SELECT 1 FROM sf_sessions sess WHERE sess.session_uid = s.leader_session_uid)
    THEN s.leader_session_uid
    ELSE NULL
  END,
  'super-agent-pm',
  CASE WHEN length(trim(s.name)) > 0 THEN trim(s.name) || ' 负责人' ELSE '工作线负责人' END,
  CASE WHEN s.status = 'active' THEN 'active' ELSE 'inactive' END,
  'migration_v24',
  s.created_at,
  s.created_at
FROM sf_streams s
WHERE s.leader_bot_id IS NOT NULL
  AND length(trim(s.leader_bot_id)) > 0
  AND EXISTS (SELECT 1 FROM sf_bots b WHERE b.bot_id = s.leader_bot_id);

-- Extend `sf_room_messages` for threaded steering dispatch, hop-count circuit breaker & delivery receipts
ALTER TABLE sf_room_messages ADD COLUMN thread_id TEXT;
ALTER TABLE sf_room_messages ADD COLUMN hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0 AND hop_count <= 16);
ALTER TABLE sf_room_messages ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mentions_json));
ALTER TABLE sf_room_messages ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'recorded'
  CHECK (delivery_status IN ('recorded', 'pending', 'delivered', 'partial', 'skipped', 'failed'));
ALTER TABLE sf_room_messages ADD COLUMN delivery_detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(delivery_detail_json));

CREATE INDEX idx_sf_room_messages_thread
  ON sf_room_messages (room_id, thread_id, created_at ASC);

-- Human-gated Project Goal Proposals
CREATE TABLE sf_goal_proposals (
  proposal_id       TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  base_doc_id       TEXT REFERENCES sf_docs (doc_id) ON DELETE SET NULL,
  base_version      INTEGER NOT NULL DEFAULT 0 CHECK (base_version >= 0),
  title             TEXT NOT NULL CHECK (length(trim(title)) > 0),
  proposed_content  TEXT NOT NULL CHECK (length(trim(proposed_content)) > 0),
  rationale         TEXT NOT NULL DEFAULT '',
  source_message_id TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  proposed_by_kind  TEXT NOT NULL DEFAULT 'bot' CHECK (proposed_by_kind IN ('bot', 'human', 'panel')),
  proposed_by_id    TEXT NOT NULL CHECK (length(trim(proposed_by_id)) > 0),
  status            TEXT NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed', 'approved', 'rejected', 'superseded', 'withdrawn')),
  applied_doc_id    TEXT REFERENCES sf_docs (doc_id) ON DELETE SET NULL,
  decided_by        TEXT,
  decided_at        TEXT,
  decision_note     TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX idx_sf_goal_proposals_project
  ON sf_goal_proposals (project_id, status, created_at DESC);

UPDATE sf_meta
SET value = 'v2.4-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
