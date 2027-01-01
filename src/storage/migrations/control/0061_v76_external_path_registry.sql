-- K3 / WP1 · control 库迁移草稿 0061_v76 · 外部路径纳管根目录注册表 sf_external_roots
-- 说明：本文件是 migration-handoff 草稿，不得直接放进 src/storage/migrations/control/。
-- 集成时由 WP0 合流窗口统一发正式连续号并落正式目录。
-- 依赖：control 库现有正式迁移按序应用后执行。只做加法，不改既有表。
-- 写入方：PathGovernanceService.registerRoot / setRootEnabled。

CREATE TABLE IF NOT EXISTS sf_external_roots (
  root_id TEXT PRIMARY KEY,
  canonical_path TEXT NOT NULL,
  label TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('vault', 'artifact', 'corpus_external', 'backup', 'other')),
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (canonical_path, purpose)
);

CREATE INDEX IF NOT EXISTS idx_sf_external_roots_purpose_enabled ON sf_external_roots(purpose, enabled);
