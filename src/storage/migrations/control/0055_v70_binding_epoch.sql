-- P0-09 / SEC-T14 — 席位换绑单调代次 binding_epoch（SQL 草案，非正式迁移；不要放进正式迁移目录）
-- 目标：control 库在 0051 之后顺位应用。只做加法：不改旧列，不重建表，不改既有 CHECK / 触发器。
-- 语义：任何席位换会话、换角色、换 Placement 的成功更新都 binding_epoch = binding_epoch + 1；
--       所有派工 Attempt 携带创建时 bindingEpoch，执行前与回写前校验不一致即拒绝覆盖新席位。
-- 幂等执行：SQLite 的 ALTER TABLE ADD COLUMN 没有 IF NOT EXISTS。执行器须先读
--   PRAGMA table_info(sf_project_memberships) 确认没有 binding_epoch 列，再执行本文件；
--   已有该列则整份跳过（等价于 no-op）。默认值 0 回填全部存量席位。
-- 运行时兜底：m5-runtime-station-store.ensureBindingEpochColumn() 与
--   avatar-service.ensureLeaseFenceSchema() 会在首次使用时做同一加的列（PRAGMA 检查后才 ALTER）。

ALTER TABLE sf_project_memberships ADD COLUMN binding_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(binding_epoch) = 'integer' AND binding_epoch >= 0);
