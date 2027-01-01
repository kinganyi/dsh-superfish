-- K9 · 运行设备与模型自动探测 — 设备与模型账本（v87）。
--
-- 撞名说明：委派书原表名 sf_runtime_nodes 已被 0015_v32_remote_station.sql 的远程驻点表占用
-- （该表列是 name/transport/host/ssh_user/...，语义与列结构都不同）。若沿用旧名，
-- CREATE TABLE IF NOT EXISTS 会静默命中旧表并导致后续列缺失。本稿改用 sf_runtime_node_catalog，
-- 详情与证据见同目录 README.md。sf_runtime_models 无重名，保留原契约表名。
--
-- 追加列：latency_ms、priority 仅用于 fast 目标的排序（缺省 0，不改变原契约的必填列）。

CREATE TABLE IF NOT EXISTS sf_runtime_node_catalog (
  node_id TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('local','lan_dsh','remote_ssh','cloud')),
  endpoint_hint TEXT,
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('online','offline','degraded','unknown')),
  last_checked_at TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(capabilities_json)),
  latency_ms REAL NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_node_catalog_status ON sf_runtime_node_catalog(status);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_node_catalog_kind ON sf_runtime_node_catalog(kind);

CREATE TABLE IF NOT EXISTS sf_runtime_models (
  model_key TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES sf_runtime_node_catalog(node_id),
  label TEXT NOT NULL,
  agent_kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  quality_score REAL NOT NULL DEFAULT 70 CHECK (quality_score >= 0 AND quality_score <= 100),
  cost_tier TEXT NOT NULL DEFAULT 'standard' CHECK (cost_tier IN ('cheap','standard','premium')),
  last_checked_at TEXT,
  PRIMARY KEY (node_id, model_key)
);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_models_model_key ON sf_runtime_models(model_key);
CREATE INDEX IF NOT EXISTS idx_sf_runtime_models_enabled ON sf_runtime_models(node_id, enabled);
