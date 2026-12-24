-- K7 自动转述跳数上限护栏（SQL 草案，非正式迁移；PM 集成时统一转正）
-- 每条自动转述链一条预算行；一次性放行凭证独立记账，不改链的长期上限。

CREATE TABLE IF NOT EXISTS sf_loop_guard_chains (
  chain_id TEXT PRIMARY KEY,
  root_origin_actor TEXT NOT NULL,
  hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
  window_started_at TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  pause_reason TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_loop_guard_grants (
  grant_id TEXT PRIMARY KEY,
  chain_id TEXT NOT NULL REFERENCES sf_loop_guard_chains (chain_id),
  granted_by TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope = 'single_next_hop'),
  used_at TEXT,
  used_for_handoff_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_loop_guard_grants_chain
  ON sf_loop_guard_grants (chain_id, used_at, expires_at);
