-- W24-W2C · D5 统一 sf:// 路径注册表 — control.sqlite 的 sf_path_roots（交接件）
-- PM 集成时按正式序号改名放入 src/storage/migrations/control/ 并登记迁移。
-- 幂等：IF NOT EXISTS，可重复执行；代码侧 ensurePathRootSchema(db) 执行同一份 DDL。

CREATE TABLE IF NOT EXISTS sf_path_roots (
  alias     TEXT PRIMARY KEY,
  kind      TEXT NOT NULL CHECK (kind IN ('data', 'vault', 'project', 'ext')),
  abs_path  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_path_roots_kind ON sf_path_roots (kind);
