-- K3 / WP1 · control 库迁移草稿 0060_v75 · 备份账本表 sf_backup_runs
-- 说明：本文件是 migration-handoff 草稿，不得直接放进 src/storage/migrations/control/。
-- 集成时由 WP0 合流窗口统一发正式连续号并落正式目录。
-- 依赖：control 库现有正式迁移按序应用后执行。只做加法，不改既有表。
-- 写入方：BackupRestoreService.createBackup（成功自校验后写一条 completed 记录）。

CREATE TABLE IF NOT EXISTS sf_backup_runs (
  backup_id TEXT PRIMARY KEY,
  dest_dir TEXT NOT NULL,
  label TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  manifest_sha256 TEXT,
  size_total INTEGER NOT NULL DEFAULT 0 CHECK (size_total >= 0),
  verify_ok INTEGER NOT NULL DEFAULT 0 CHECK (verify_ok IN (0, 1)),
  actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_backup_runs_created_at ON sf_backup_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sf_backup_runs_status ON sf_backup_runs(status);
