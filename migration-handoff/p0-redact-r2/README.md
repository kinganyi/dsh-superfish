# P0 盲审 R2-A 组 · P0-09 O6 `binding_epoch` SQL 交接草案

本目录是 `p0-redact-r2` 的 migration handoff，不会被迁移执行器自动加载（执行器只认
`src/storage/migrations/control/*.sql` 的正式编号文件）。PM 合并时请把它排为 control 库的
下一号正式迁移（0051 之后）并同步 migration 清单的四处硬编码计数与相关断言。

## 文件

- `0001_binding_epoch.sql.draft` —— 给 `sf_project_memberships` 增加
  `binding_epoch INTEGER NOT NULL DEFAULT 0`（带 `typeof = 'integer' AND >= 0` CHECK）。
  只做加法：不重建表、不改旧列、不改既有 CHECK 或触发器。
  存量行全部由 DEFAULT 0 回填。

## 幂等 / 应用说明

SQLite 的 `ALTER TABLE ... ADD COLUMN` 没有 `IF NOT EXISTS`，请按以下二选一方式应用：

1. 幂等执行器：先查 `PRAGMA table_info(sf_project_memberships)`，无 `binding_epoch` 列才执行本
   SQL；已有该列则整份跳过（no-op）。
2. 或在 `0001_binding_epoch.sql.draft` 之后不再重复执行（正式迁移一次性）。

## 代码侧配套（本组同批改）

- `src/storage/m5-runtime-station-store.ts`
  - `ensureBindingEpochColumn()`：`PRAGMA table_info` 检查无列才 `ALTER TABLE ADD COLUMN`（独立短
    语句、同步，不在 `inImmediateTx` 里 `await`）；已存在则 no-op。
  - `setMembershipRuntimeNode(membershipId, runtimeNodeId, { expectedRuntimeNodeId?, expectedBindingEpoch? })`：
    同一事务内「读当前行 → 校验 expected 条件 → UPDATE 同时设 `runtime_node_id` 与
    `binding_epoch = COALESCE(binding_epoch,0)+1`」。expected 不符时返回 false 不更新，
    `engine.setMembershipRuntimeNode` 映射为 `BINDING_EPOCH_CONFLICT` / `RUNTIME_NODE_CONFLICT`。
  - `getMembershipBindingEpoch(membershipId)`：读取当前代次（缺列时先 ensure）。
- `src/domain/engine.ts` 的 `setMembershipRuntimeNode`：把读取、期望值校验与 CAS 更新全部移入
  `runControlTx`；返回结果新增 `bindingEpoch` 字段。
- `src/app/avatar-service.ts`：`ensureLeaseFenceSchema()` 同步 ensure `binding_epoch` 列；
  `bindEndpoint` 与 `switchEndpoint` 的 `runtime_node_id` 更新同时 `binding_epoch + 1`；
  `switchEndpoint` 增加旧 `binding_epoch` 条件 CAS。

## 验证

- `tests/v3-wp4-binding-epoch-cas.test.ts`：初始 `binding_epoch=0`，连续改运行位置为 1、2；
  过期 `expectedBindingEpoch: 1` / 旧 `expectedRuntimeNodeId` 的第二次写入被拒且数据库保持
  第一次写入的值不被覆盖。
- 沙箱临时库把现有控制库正式迁移按序应用后再按上面方式应用本草案，验证 `PRAGMA table_info`
  出现 `binding_epoch`、存量行默认 0、`user_version` 与表结构一致。
