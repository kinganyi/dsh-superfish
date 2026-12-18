-- SuperFish v3.2 Control DB — Remote Station data layer (v14 -> v15), purely additive.
--
-- Remote runtime nodes registered on this machine (no credentials stored: SSH relies on the
-- operator's existing OpenSSH config / key trust) and durable station tasks for BOTs whose
-- runtime_node_id points at a remote node. NULL runtime_node_id keeps the historical local
-- runtime default; no row is seeded or backfilled.
--
-- Tables:
--   * sf_runtime_nodes   — local registration + probe / init / worker state per remote node.
--   * sf_station_tasks   — durable per (room_message_id, bot_id) tasks + exactly-once BOT reply.
--
-- Additive only: 0001..0014 are untouched. Foreign keys stay ON (no disable directive).
-- Deleting a runtime node keeps historical tasks (node_id SET NULL, name snapshot preserved),
-- while sf_bots.runtime_node_id is RESTRICT so a bound BOT can never silently fall back to local.

CREATE TABLE sf_runtime_nodes (
  node_id            TEXT PRIMARY KEY,
  name               TEXT NOT NULL CHECK (length(trim(name)) > 0),
  transport          TEXT NOT NULL DEFAULT 'ssh' CHECK (transport = 'ssh'),
  host               TEXT NOT NULL CHECK (length(trim(host)) > 0),
  ssh_user           TEXT NOT NULL CHECK (length(trim(ssh_user)) > 0),
  port               INTEGER NOT NULL DEFAULT 22 CHECK (port BETWEEN 1 AND 65535),
  work_dir           TEXT NOT NULL CHECK (length(trim(work_dir)) > 0),
  node_exe           TEXT NOT NULL DEFAULT '',
  dsh_entry          TEXT NOT NULL DEFAULT '',
  dsh_home           TEXT NOT NULL DEFAULT '',
  profile            TEXT NOT NULL DEFAULT 'superfish-station' CHECK (length(trim(profile)) > 0),
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_probe_status  TEXT NOT NULL DEFAULT 'unknown'
                     CHECK (last_probe_status IN ('unknown', 'needs_init', 'ready', 'offline', 'incompatible', 'error')),
  last_probe_detail  TEXT NOT NULL DEFAULT '',
  last_probe_at      TEXT,
  last_init_at       TEXT,
  worker_state_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(worker_state_json)),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX uq_sf_runtime_nodes_name ON sf_runtime_nodes (name);
CREATE INDEX idx_sf_runtime_nodes_enabled ON sf_runtime_nodes (enabled);

-- Nullable = local default. ON DELETE RESTRICT (never SET NULL) prevents silent runtime drift.
ALTER TABLE sf_bots ADD COLUMN runtime_node_id TEXT REFERENCES sf_runtime_nodes (node_id) ON DELETE RESTRICT;
CREATE INDEX idx_sf_bots_runtime_node ON sf_bots (runtime_node_id) WHERE runtime_node_id IS NOT NULL;

CREATE TABLE sf_station_tasks (
  task_id             TEXT PRIMARY KEY,
  node_id             TEXT REFERENCES sf_runtime_nodes (node_id) ON DELETE SET NULL,
  node_name_snapshot  TEXT NOT NULL DEFAULT '',
  bot_id              TEXT NOT NULL REFERENCES sf_bots (bot_id),
  bot_name_snapshot   TEXT NOT NULL DEFAULT '',
  project_id          TEXT,
  room_id             TEXT NOT NULL,
  room_message_id     TEXT NOT NULL REFERENCES sf_room_messages (message_id) ON DELETE CASCADE,
  membership_id       TEXT,
  thread_id           TEXT NOT NULL CHECK (length(trim(thread_id)) > 0),
  hop_count           INTEGER NOT NULL DEFAULT 0 CHECK (hop_count BETWEEN 0 AND 16),
  prompt_text         TEXT NOT NULL DEFAULT '',
  payload_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'submitted', 'accepted', 'running', 'completed', 'replied', 'failed')),
  attempts            INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at       TEXT,
  last_error          TEXT NOT NULL DEFAULT '',
  error_code          TEXT NOT NULL DEFAULT '',
  error_detail        TEXT NOT NULL DEFAULT '',
  result_text         TEXT NOT NULL DEFAULT '',
  result_json         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(result_json)),
  artifacts_json      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(artifacts_json)),
  session_id          TEXT NOT NULL DEFAULT '',
  reply_message_id    TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  submitted_at        TEXT,
  accepted_at         TEXT,
  started_at          TEXT,
  completed_at        TEXT,
  replied_at          TEXT,
  acked_at            TEXT,
  CHECK ((status <> 'replied') OR (reply_message_id IS NOT NULL AND replied_at IS NOT NULL)),
  CHECK (
    status NOT IN ('completed', 'replied')
    OR length(trim(result_text)) > 0
    OR json_array_length(artifacts_json) > 0
  )
);

-- One task per original room message × target BOT (replayed dispatch is get-or-create).
CREATE UNIQUE INDEX uq_sf_station_tasks_room_bot ON sf_station_tasks (room_message_id, bot_id);
CREATE INDEX idx_sf_station_tasks_node_status ON sf_station_tasks (node_id, status);
CREATE INDEX idx_sf_station_tasks_status_updated ON sf_station_tasks (status, updated_at);
CREATE INDEX idx_sf_station_tasks_room_message ON sf_station_tasks (room_message_id);

UPDATE sf_meta
SET value = 'v3.2-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
