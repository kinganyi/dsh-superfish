# Companion SelfRevision 遗忘源污染（source taint）

Phase II P2 残余「SelfRevision taint / rollback 不复活」的最小安全闭环。
`COMPANION-QA-BLOCKERS-20261222.md` 的“未修/残余”所列；本文件只描述本次新增。

## 模型

- 新表 `sf_companion_self_source_taints`（control v36 → v37，`0037_v52_companion_self_taints.sql`）：
  `revision_id TEXT PRIMARY KEY REFERENCES sf_companion_self_revisions(id) ON DELETE CASCADE`，
  `record_id TEXT NOT NULL`，`tainted_at TEXT NOT NULL`（UTC 24 字符），`reason TEXT NOT NULL`。
  只有 id / 时间 / 固定短 reason（默认 `source_record_forgotten`），没有自我文案或记录正文。
- append-only：UPDATE 一律拒绝；普通 DELETE 在其 revision 仍存在时拒绝（父行删除的级联
  允许，和 0036 tombstone 同一模式）。
- 污染定义保守：`CompanionSelfStore.taintByRecord(recordId, { now?, reason? })` 扫描本
  Companion 的**所有状态**修订，`sourceRefs` 任何一项 `id === recordId` 就插入一行 taint
  （幂等，`INSERT` 前比对；返回 `{ recordId, taintedRevisionIds, newlyTaintedRevisionIds }`，
  仅 id）。不相关 id / 前缀 / 后缀不污染（精确相等）。
- `tainted_at` 只写调用方给的 `now` 或 store 的 `now()`；测试可确定。

## 读路径

- `getActive()` **不变**：owner UI / snapshot 仍能看到 active 行与原文（状态不改）。
  `listWithTaint()` 是 owner 列表视图，追加以非持久列方式计算的 `tainted: boolean`；
  `CompanionSelfService.snapshot().taintedRevisionIds` 也列出被污染修订 id。
- `getActiveForContext()`：active 未污染才返回该修订；active 被污染返回 null。
  `effectiveForContext()` 与 `effectiveFallback()` 同形，但不是 active 时给内置
  `COMPANION_SAFE_FALLBACK_PERSONA`。
- `companion-context-adapter.ts` 的 `resolveContextV2Self()` 改读 `effectiveForContext()`：
  被污染 active 不再进入 stable prefix，退到 neutral-safe fallback；`activeSelection`
  若仍指被污染 active 会按原来的 current-active 校验拒绝（CONTEXT_INPUT_INVALID）。
- `isTainted(id)` / `listTainted(recordId?)` / `hasTaintedLineage(id)` 是只读查询。

## 写路径（不复活）

- `activate` / `reviewProposal(decision:'approve')` 进入 `activatePending` 时若该修订已被
  污染 → `CompanionSelfError('SELF_TAINTED')`，状态不变。reject 不拦（安全终态）。
- `rollback` 目标自身或 `parentRevisionId` / `rollbackOfRevisionId` 传递链上任何修订被污染
  → `SELF_TAINTED`，不能借回滚把旧内容或 lineage 复活；新建的新 revision 也不会产生。
- 新建/提议 revision 的 `sourceRefs` 指向已知 taint 的 `record_id` → `SELF_TAINTED`
  （防遗忘后再写引用）。没有已污染 record 时行为不变。
- DB 另有 `trg_sf_companion_self_tainted_no_activate`：UPDATE 到 active 且已有 taint 行时
  RAISE，是服务层检查的兜底。
- 新错误码 `SELF_TAINTED`（`CompanionSelfErrorCode`）；`companionSelfErrorStatus` → 409，
  文案固定「该自我修订引用的来源已被遗忘，不能生效。」。

## Forget 接入

- `CompanionForgetServiceOptions.selfRevisionStore?`（`Pick<CompanionSelfStore,
  "getIdentity" | "taintByRecord">`）。构造时校验 `getIdentity().ownerId === "owner"`。
- `forgetRecord` 顺序：… message tombstone → **self_revision_taint** → thread summary
  invalidate → record delete。`CompanionForgetReport.taintedSelfRevisionIds: string[]`
  是第一等报告字段（ids only），新 stage `self_revision_taint`，新失败码
  `FORGET_SELF_REVISION_FAILED`。
- 同库（`store-database.ts` 的 `registerStoreDatabase`）时整个 forget 一次
  `BEGIN IMMEDIATE` 原子提交/回滚；taint 是其中一步。包装 store 时走原来的顺序降级
  并如实 `partial`。
- 未注入 selfRevisionStore：照常删记录，`warnings` 带既有
  `DEPENDENCY_STORE_NOT_CONFIGURED`（与其它可选依赖一致），`taintedSelfRevisionIds: []`。
- Host `src/host/index.ts` 的 V2 opt-in 分支把既有的 `selfStore` 传入
  `CompanionForgetService({ ..., selfRevisionStore: selfStore })`；HTTP 报告的
  `safeForgetReport` 重建包含 `taintedSelfRevisionIds`。

## 边界 / 未做

- 不做通用 provenance DAG（只做 sourceRefs 精确匹配 + 两条 lineage 指针的传递闭包），
  不物理删除/改写任何 revision 文案或历史，不清 provider 缓存。
- taint 是「被遗忘后的保守不可用」，不是对文本相似度或间接引用的推断。
- 不新建 UI 交互（snapshot 可看到 tainted 列表即可）；不自动修复、不自动新版本。

## 验证

`tests/companion-self-taint.test.ts`：migration 0037 fresh/旧升级、PK/FK/级联/索引/
append-only/激活兜底、taintByRecord 各种状态（active/draft/proposed/retired/rejected/
withdrawn）命中与不相关、幂等、重开持久、listWithTaint/snapshot、getActive 不变而
getActiveForContext 回退 safe fallback、context adapter 不注入、approve/activate/rollback
拒绝、lineage 传递、新建 sourceRefs 拒绝、forget 报告/共享事务/失败/缺依赖 warning、
Host wiring。既有 `companion-self-revision` / `companion-forget-*` / `companion-context*`
套件全量回归。
