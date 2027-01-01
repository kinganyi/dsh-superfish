-- v98 / control v83: device-scoped agent links.
-- Host session identity (bindings.session_uid) and external target locator
-- (targets: app + device_id + profile_id + workspace + native_id) are separate keys.
-- LinkBinding.generation is the single persistent monotonic version for the binding:
-- every new bind, rebind, creation intent, target creation/replacement, clear/unbind/revoke
-- and interrupted-dispatch recovery advances it and never reuses a value.
-- Selection facts (tier/mode/model/keep_context) are never overwritten by delivery or verification.

CREATE TABLE IF NOT EXISTS sf_agent_link_bindings (
  session_uid        TEXT PRIMARY KEY,
  app                TEXT NOT NULL CHECK (app IN ('dsh', 'chatgpt', 'codex', 'antigravity', 'workbuddy', 'zcode')),
  device_id          TEXT NOT NULL,
  profile_id         TEXT NOT NULL,
  workspace          TEXT NOT NULL,
  native_id          TEXT,
  title              TEXT NOT NULL DEFAULT '',
  generation         INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  tier               TEXT NOT NULL CHECK (tier IN ('sidebar', 'background', 'task', 'connector')),
  mode               TEXT NOT NULL CHECK (mode IN ('self', 'command', 'direct')),
  model              TEXT,
  keep_context       INTEGER NOT NULL DEFAULT 0 CHECK (keep_context IN (0, 1)),
  create_unknown     INTEGER NOT NULL DEFAULT 0 CHECK (create_unknown IN (0, 1)),
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
                       'pending', 'ready', 'deleted', 'archived', 'busy', 'auth', 'offline',
                       'mismatch', 'unknown', 'unsupported', 'setup', 'revoked', 'cleared', 'unbound'
                     )),
  verification_json  TEXT,
  last_verified_at   TEXT,
  last_checked_at    TEXT,
  last_check_status  TEXT,
  active_request_id  TEXT,
  revoked_at         TEXT,
  cleared_at         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  CHECK (native_id IS NULL OR length(native_id) > 0)
);

CREATE INDEX IF NOT EXISTS idx_sf_agent_link_bindings_target
  ON sf_agent_link_bindings (app, device_id, profile_id, workspace, native_id);

CREATE INDEX IF NOT EXISTS idx_sf_agent_link_bindings_active_request
  ON sf_agent_link_bindings (active_request_id) WHERE active_request_id IS NOT NULL;

-- One row per bound/created target, keyed by the binding generation that introduced it.
-- Replaced targets remain inspectable; one external target may be actively bound by one session.
CREATE TABLE IF NOT EXISTS sf_agent_link_targets (
  session_uid    TEXT NOT NULL REFERENCES sf_agent_link_bindings (session_uid) ON DELETE CASCADE,
  generation     INTEGER NOT NULL CHECK (generation >= 1),
  app            TEXT NOT NULL CHECK (app IN ('dsh', 'chatgpt', 'codex', 'antigravity', 'workbuddy', 'zcode')),
  device_id      TEXT NOT NULL,
  profile_id     TEXT NOT NULL,
  workspace      TEXT NOT NULL,
  native_id      TEXT NOT NULL CHECK (length(native_id) > 0),
  title          TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL CHECK (status IN ('active', 'deleted', 'superseded', 'cleared')),
  created_at     TEXT NOT NULL,
  retired_at     TEXT,
  PRIMARY KEY (session_uid, generation)
);

CREATE INDEX IF NOT EXISTS idx_sf_agent_link_targets_locator
  ON sf_agent_link_targets (app, device_id, profile_id, workspace, native_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sf_agent_link_targets_one_active
  ON sf_agent_link_targets (app, device_id, profile_id, workspace, native_id)
  WHERE status = 'active';

-- Authorized plain-text conversation only. No system/tool roles are representable here.
CREATE TABLE IF NOT EXISTS sf_agent_link_turns (
  session_uid    TEXT NOT NULL REFERENCES sf_agent_link_bindings (session_uid) ON DELETE CASCADE,
  generation     INTEGER NOT NULL,
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  role           TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text           TEXT NOT NULL,
  event_id       TEXT NOT NULL,
  request_id     TEXT,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (session_uid, seq)
);

CREATE INDEX IF NOT EXISTS idx_sf_agent_link_turns_once
  ON sf_agent_link_turns (session_uid, request_id, role)
  WHERE request_id IS NOT NULL;

-- Persistent request ledger: request_id is the idempotency key across restarts.
-- Non-terminal states recover as uncertain (and advance the binding generation), never resent.
CREATE TABLE IF NOT EXISTS sf_agent_link_requests (
  request_id     TEXT PRIMARY KEY,
  session_uid    TEXT NOT NULL REFERENCES sf_agent_link_bindings (session_uid) ON DELETE CASCADE,
  generation     INTEGER NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'turn' CHECK (kind IN ('turn')),
  payload_hash   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('claimed', 'creating', 'dispatching', 'accepted', 'completed', 'uncertain', 'rejected')),
  result_json    TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_agent_link_requests_session
  ON sf_agent_link_requests (session_uid, created_at);
