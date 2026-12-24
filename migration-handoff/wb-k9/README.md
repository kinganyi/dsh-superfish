# wb-k9 · 运行设备与模型自动探测 — 迁移草稿交接说明

本目录是 K9（M-WB-K9-RUNTIME-DETECT）的迁移草稿与设计说明，不入正式迁移目录，由 PM 统一转正。

## 文件

| 文件 | 内容 |
| --- | --- |
| `0072_v87_runtime_node_catalog.sql.draft` | `sf_runtime_node_catalog`（设备与运行节点账本）、`sf_runtime_models`（可用模型账本） |
| `0073_v88_runtime_probe_log.sql.draft` | `sf_runtime_probe_runs`（探测记录账本）、`sf_runtime_assist_plans`（一键帮配方案账本） |

## 必须先看：委派表名撞名与处置（已实测）

委派书 0072 的表名 `sf_runtime_nodes` **与既有正式迁移 `0015_v32_remote_station.sql` 第 16 行建的表完全重名**。
既有 `sf_runtime_nodes` 是 v3.2 远程驻点表（列为 `name`、`transport`、`host`、`ssh_user`、
`port`、`work_dir`、`last_probe_status`…），并被 `sf_bots.runtime_node_id`（0016 加列）、
`sf_station_tasks.node_id`、`0023_v38_avatar_phase1.sql` 的 `node_id` 外键引用。
若按委派原样写 `CREATE TABLE IF NOT EXISTS sf_runtime_nodes (label …)`：在已跑 0015 的库上该语句
静默 no-op，随后所有按 `label`/`kind`/`status` 读写新账本的语句都会报 `no such column`。
因此本稿把**设备与运行节点账本**改名为 **`sf_runtime_node_catalog`**（表结构与列完全按委派契约），
`sf_runtime_models.node_id` 的外键同步指向 `sf_runtime_node_catalog(node_id)`；
`sf_runtime_models` 无重名，保留契约原名。**请 PM 转正时按此新表名登记，并知会任何引用原表名的文档。**

### 相对契约的追加列（可省）

- `sf_runtime_node_catalog.latency_ms REAL NOT NULL DEFAULT 0`、`priority INTEGER NOT NULL DEFAULT 0`：
  用于 `fast` 目标「按节点延迟或优先级」排序；缺省 0，不影响契约必填列。
- `sf_runtime_assist_plans.goal TEXT NOT NULL DEFAULT 'auto'`、`target_bot_id TEXT`、`score REAL`：
  保存推荐依据与 `applyDefaultModel` 需要的 targetBotId；均为追加列。

### 建表是幂等的

全部 DDL 都是 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`，可以重复执行。
测试按「先 `db.exec` 按文件名排序执行正式目录全部 `.sql`，再只执行正式目录里尚不存在的草稿 `.sql.draft`」
的顺序建库（转正后同名草稿会自动跳过，避免重复建表）。

## 代码入口（均新建于本线写面）

- `src/app/runtime-detect/runtime-catalog-service.ts`
  - `ProbePort`（`listLocalModels()` / `probeNode(nodeId)` / `probeModel(nodeId, modelKey)`，全 Promise）
  - `RuntimeCatalogService`：节点/模型账本读写、`probeAll` / `probeSingleNode` / `probeSingleModel`
    （`sf_runtime_probe_runs` 记一条，`summary_json` 存人话摘要）、`listProbeRuns`
  - `RUNTIME_ERROR_MESSAGES` / `describeRuntimeError(code)`：≥8 种错误码 → 中文人话，未知码走通用中文兜底
- `src/app/runtime-detect/partner-assist-service.ts`
  - `PartnerAssistService.recommendPlan({ goal, preferredModelKey?, targetBotId?, excludeNodeIds?, idempotencyKey?, ... })`
    → 最多 3 步人话步骤，写 `sf_runtime_assist_plans` 初始 `proposed`，同 `idempotencyKey` 幂等
  - `PartnerAssistService.applyPlan(planId, applyPort)` → CAS `proposed→applying`，事务外 `await applyPort.applyDefaultModel(...)`，
    成功 `applied`；失败 `failed` + `fail_code` + 中文 `fail_message_zh`，返回 `{ok:false, code, messageZh}`。
  - `applyPort` 的接口：`{ applyDefaultModel(input: {nodeId, modelKey, agentKind, targetBotId?}): Promise<{ok:boolean; errorCode?:string}> }`
- `src/host/routes/runtime-detect-routes.ts`
  - `RUNTIME_DETECT_PREFIX = "/superfish/api/v3/runtime"`，`createRuntimeDetectRouter({ catalog, assist, applyPort })`
  - 路由：`GET /nodes`、`GET /models`、`GET /probe-runs`、`GET /probe-runs/:id`、`GET /assist/plans`、`GET /assist/plans/:id`、
    `GET /error-codes`；`POST /probe`（owner）、`POST /assist/recommend`（纯预演，不拦）、
    `POST /assist/plans/:id/apply`（owner）、`POST /assist/plans/:id/dismiss`（owner）。
  - 非 owner 写操作 403 `OWNER_REQUIRED`；查询与纯预演放行。

## 待 PM 接线（不在本线写面，未改任何既有文件）

1. 把两份 `.sql.draft` 转正为 `src/storage/migrations/control/0072_v87_runtime_node_catalog.sql`、
   `0073_v88_runtime_probe_log.sql`（注意表名以本 README 的撞名处置为准）。
2. 在 `src/host/routes/waveb-kernel-dispatch.ts` 或 v3 dispatch 里挂 `createRuntimeDetectRouter`
   （`catalog: new RuntimeCatalogService(db)` 的 ProbePort 与 `applyPort` 由宿主接真实实现；本线测试全部注入替身）。
3. `RuntimeCatalogService` 构造器：`new RuntimeCatalogService(db, { probe?, now? })`；未提供 ProbePort 时账本查询可用、探测方法抛 `PROBE_PORT_MISSING`。

## 测试

`tests/v3-wb-k9-runtime-detect.test.ts`：`:memory:` 里 `PRAGMA foreign_keys=ON` 直跑全部正式 control `.sql` +
尚未转正的草稿；覆盖建表/外键 0 违规、部分探测失败不清表、错误码人话映射、四目标打分、幂等、
`applyPlan` 成功/失败、非 owner 403 与返回 JSON 全文不含工程术语。

实跑命令（工作树根目录）：

```
node scripts/build.mjs
node scripts/typecheck.mjs
node "I:\app\dsh-build\src-0.4.0-alpha.1\node_modules\vitest\vitest.mjs" run --root I:\app\sf3-worktrees\wb-k9-runtime-detect --maxWorkers=2 tests/v3-wb-k9-runtime-detect.test.ts
```
