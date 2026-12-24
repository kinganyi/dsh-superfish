# K3 · WP1 三库真备份恢复与外部路径纳管 — 交接说明

本目录只放 control 库的迁移草案，不进入 `src/storage/migrations/`（迁移加载器只扫正式目录的 `^\d+_.+\.sql$`）。

## 草案清单

| 文件 | 目标库 | 表 | 关键约束 |
|---|---|---|---|
| `0060_v75_backup_catalog.sql.draft` | control | `sf_backup_runs` | `backup_id` 主键；`status` 三态；`verify_ok` 0/1；`size_total >= 0`；`created_at`、`status` 索引 |
| `0061_v76_external_path_registry.sql.draft` | control | `sf_external_roots` | `root_id` 主键；`UNIQUE(canonical_path, purpose)`；`purpose` 五类；`read_only`/`enabled` 0/1 |
| `README.md` | — | — | 本说明 |

## 合流接线（WP0）

1. 读集成树 `src/storage/migrations/control/` 实际最大前缀号，按连续号改名为正式 `.sql` 并放入该目录（同时删除本草稿）。
2. 这两个文件都依赖 control 现有正式迁移按序先执行（仅 `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS`，可重复执行）。
3. `sf_backup_runs` 目前由 `BackupRestoreService.createBackup` 的自校验成功后写入：`status='completed'`、`verify_ok=1`、`size_total=Σ sizeBytes`；`db` 未注入时不写账本。
4. 路由挂载：`createBackupRestoreRouter({ backups, paths, allowRoots })` 是纯函数，不自行注册 `webServer` 路由；宿主接线时把 `/superfish/api/v3/storage` 前缀的请求送进它，并传入 `isOwner`（来自宿主 owner 校验）。
5. `allowRoots` 只放宿主要求白名单的绝对路径（如测试沙箱）；生产建议走 `purpose='backup'` 的已登记根目录，不要依赖 allowRoots。
6. 全新 `sf_external_roots` 默认空表：先 `POST /roots/register` 登记（`purpose='backup'` 才能作为 restore-sandbox 目标根）。

## 代码入口

- `src/storage/backup-restore-service.ts`：`BackupRestoreService`、`BackupRestoreError`、`inspectSnapshotFile`、`evaluateRestoreFile`、`isPathWithin`
- `src/storage/path-governance-service.ts`：`PathGovernanceService`、`PathGovernanceError`、`canonicalizeExternalRootPath`、`isPathWithinRoot`
- `src/host/routes/backup-restore-routes.ts`：`createBackupRestoreRouter`、`BACKUP_RESTORE_ROUTE_PREFIX`、`BACKUP_RESTORE_ERROR_SPECS`
- `tests/v3-wb-k3-backup-paths.test.ts`：本线全部用例（≥13）

## 已知边界（如实）

- 本服务不打包 `vaultRoot` 文档、附件、配置（本单只覆盖三库 sqlite 快照 + 校验 + 沙箱恢复 + 轮转）。全量备份的其他资产归 WP1 的后续整合拍板。
- 快照生成优先用 DatabaseSync 实例 `.backup(path)` 若该运行时提供；本机 Node 26 的 `node:sqlite` 只暴露模块级 `backup()` 与实例无 `.backup`，故实际走 `VACUUM INTO`（已用未 checkpoint 的 WAL 写入实测包含全部已提交数据）。
- `restoreToSandbox` 不负责停机切换与生产数据目录覆盖（铁律：永不覆盖已有数据）；它只写全新沙箱。
- `verifyBackup` 只核 manifest.files 列出的条目，不要求固定三库齐全（允许部分库来源备份）。
- `PathGovernanceService.resolveWithinRoot` 的 `realPath` 字段为真实路径参考，成功主返回 `resolvedPath` 为词法 candidate（按任务书契约）。
