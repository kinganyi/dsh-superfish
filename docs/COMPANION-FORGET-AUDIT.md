# Companion 遗忘审计表（Phase II P2 S1）

日期：2026-12-22 · control schema v55 · migration `0040_v55_companion_forget_audit.sql`

这是 companion forget 的 S1 纯加法切片：一张新表 `sf_companion_forget_audit` + 一个 append-only
store + `CompanionForgetService` 的 best-effort 记账。不建 provenance DAG、不做物理 purge、
不改任何既有 forget 的成败语义或既有表。

## 表（只有 ids/counts/codes，没有 text）

`sf_companion_forget_audit` 列：
`seq`（INTEGER PK AUTOINCREMENT，列表序）、`audit_id`（UNIQUE，`cfa_<ULID>`）、`at`（24 字
UTC）、`record_id`（1..128，无 FK，record 删除后保留）、`record_kind`、`outcome`
(`ok`|`partial`|`failed`)、`error_code`（固定大写 code，≤64）、`stage`（固定 enum）、
`rolled_back` / `deleted` / `partial`（0/1）、五个 id 数组的 JSON 列
(`retired_core_memory_ids_json`、`rejected_core_memory_proposal_ids_json`、
`forgotten_message_ids_json`、`tainted_self_revision_ids_json`、`invalidated_threads_json`)、
`invalidated_summary_candidate_count`、`invalidated_self_suggestion_count`、`warnings_json`。

全部数组 JSON 限长 64（warnings 16）且元素必须为 text（id≤128）；`invalidated_threads_json`
元素只许 `threadId` / `summaryId` / `version` 三键；`warnings_json` 只许
`DEPENDENCY_STORE_NOT_CONFIGURED` 与 `FORGET_AUDIT_NOT_RECORDED`。这些逐元素规则由
`trg_sf_companion_forget_audit_json_guard` 的 BEFORE INSERT 守卫执行（SQLite 的 CHECK 不允许
子查询，列级 CHECK 只负责 json_valid/array/length）。没有 note、原文、summary text、
error.message、stack、path 列。

append-only：`trg_sf_companion_forget_audit_no_update` 与 `..._no_delete` 无条件 ABORT。
无 FK 指向 `sf_companion_records`；三个索引：`(record_id, seq DESC)`、`(at DESC, seq DESC)`、
`(outcome, seq DESC)`。

## 写入口与失败语义

`src/storage/companion-forget-audit-store.ts` 的 `CompanionForgetAuditStore.append(entry)`
（返回 `DomainResult<{auditId, seq}>`，自己生成 `audit_id` / `at`）只接受 ids、counts 与
固定 code；未知字段（如 `note`）与未知 code 被拒。

`CompanionForgetService` 新增可选 `auditStore`（`CompanionForgetAuditSink` 结构）。有 sink 时，
成功路径在共享事务的 `inImmediateTx` 回调内、主写入完成后用独立 `SAVEPOINT sf_forget_audit`
插入；插入失败只 `ROLLBACK TO SAVEPOINT sf_forget_audit; RELEASE` 后继续原 commit。非共享
回退路径在 return 前 try append。**审计永远不是 forget 的前置条件**：失败只让 report 多
`auditId: null` + `warnings: ['FORGET_AUDIT_NOT_RECORDED']`，`ok/deleted/partial` 不变。
`auditId` 是 `CompanionForgetReport` 的新增可选字段，并由 home-routes 的 `safeForgetReport`
白名单透传。无 sink / 无表 → 旧 report 原样（没有 auditId 字段）。

记账范围：`ok:true` → `outcome='ok'`（`deleted=report.deleted`、`partial=report.partial`）；
`ok:false` 且有 `detail.report` → `report.partial===true` 时 `outcome='partial'` 否则 `failed`；
共享事务整体回滚 → `outcome='failed'`、counts 全 0、`rolled_back=1`。
`FORGET_INVALID` / `FORGET_FORBIDDEN` / `FORGET_NOT_FOUND` 不记。`stage` / `error_code`
只来自 `CompanionForgetStage` / `CompanionForgetErrorCode` 的固定枚举，绝不抄异常 message。

## Host 接线与读

`src/host/index.ts` 仅在 `companionV2Config.enabled` 的既有 V2 分支里新建
`CompanionForgetAuditStore(storage.controlDb)`，注入 `CompanionForgetService({..., auditStore})`，
并在 runtime handle / routeDeps 暴露 `companionForgetAuditStore`。owner-only
`GET /superfish/api/companion/forget/audit?limit=50` 返回 `{ items, count }`（逐键白名单的
`CompanionForgetAuditRecord`，无 text）。**没有任何 HTTP 写审计的入口。**

## 验证

`tests/companion-forget-audit.test.ts` 的 T01–T16（16 条）：v54→v55 迁移与列集、旧库带数据升级、
无 FK/重开持久、CHECK/守卫、append-only 与 seq、成功行与 report 对账、无 text 断言、
审计 insert 失败被吞、共享回滚、非共享 partial、NOT_FOUND/INVALID 零行、并发唯一、
owner-only GET、warnings 枚举、无 sink/无表回退。

不做：provenance DAG、H1–H4 缺口、物理 purge、哈希链/签名、自动过期删除、任何 UI 按钮。
审计不是授权依据，也不显示正文。
