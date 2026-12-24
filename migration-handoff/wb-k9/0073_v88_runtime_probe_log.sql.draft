-- K9 · 运行设备与模型自动探测 — 探测记录账本与一键帮配方案账本（v88）。

CREATE TABLE IF NOT EXISTS sf_runtime_probe_runs (
  probe_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('all','single_node','single_model')),
  target_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('completed','partial','failed')),
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_probe_runs_created ON sf_runtime_probe_runs(created_at);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_probe_runs_scope ON sf_runtime_probe_runs(scope, created_at);

CREATE TABLE IF NOT EXISTS sf_runtime_assist_plans (
  plan_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  node_id TEXT,
  model_key TEXT,
  agent_kind TEXT,
  goal TEXT NOT NULL DEFAULT 'auto',
  target_bot_id TEXT,
  steps_json TEXT NOT NULL CHECK (json_valid(steps_json)),
  score REAL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','applying','applied','failed','dismissed')),
  fail_code TEXT,
  fail_message_zh TEXT,
  actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_assist_plans_status ON sf_runtime_assist_plans(status, created_at);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_assist_plans_created ON sf_runtime_assist_plans(created_at);
