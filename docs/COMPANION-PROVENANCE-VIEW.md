# Companion 只读 ProvenanceView（Phase II P2 S2）

日期：2026-12-22 · control schema v55 · 无新 migration

`src/app/companion-provenance-view.ts` 的 `CompanionProvenanceView` 是一份只读的来源汇总：
给定 record id，用现有 FK 列与 `source_refs_json` / `source_message_ids_json` 数组在内存里
逐条算，不建 `sf_companion_provenance_edges`，不写任何表，不改 `CompanionForgetService`。
唯一的 HTTP 入口是 owner-only `GET /superfish/api/companion/provenance?recordId=...`。

## 返回字段（只有 id / 状态 / 版本 / 计数 / 时间，无 text）

- `recordId`；
- `record`：仍存在的当前 record（`id, kind, version, messageId, createdAt, updatedAt, versionCount`），
  已删则为 `null`；
- `forgottenMessages`：`{messageId, forgottenAt}`（v36 墓碑，`record_id` 或 record 的
  `message_id` 命中）；
- `staleSummaries`：`{summaryId, threadId, version, status}`，只列可达 thread summary 中
  `status='stale'` 的行；
- `selfTaints`：`{revisionId, taintedAt, revisionStatus}`（v37 `sf_companion_self_source_taints`，
  不带 reason 文本）；
- `forgetAudits`：该 `record_id` 的 `sf_companion_forget_audit` 行（最新在前，默认 50 条，
  另给 `counts.forgetAudits` 总数）；字段就是审计表的白名单字段（id/计数/固定 code 数组）；
- `acceptedCandidateLinks`：`accepted_record_id` 指向该 record 的 accepted summary candidate
  （candidateId/threadId/sourceSummaryId/sourceSummaryVersion/reviewedAt）；
- `acceptedSuggestionLinks`：可达的 accepted self suggestion（suggestionId/acceptedRevisionId/
  sourceThreadId/sourceSummaryId/sourceSummaryVersion/reviewedAt）；
- `nodes`：`CompanionProvenanceNode[]`（`kind,id,status,via`）；`edges`：从派生方到来源的
  `fromKind/fromId/toKind/toId/via`；`counts`（总节点/边、byKind 计数及上述各数组长度）；
- `truncated`：遍历上限（默认 4096 节点 / 深度 4 / 16384 边）或审计分页截断时为 `true`。

**绝不返回 text/prose**：view 的 SELECT 不取 `text`、`decision_note`、`reason` 等列，DTO 没有
text 字段。`assertNoSecrets` 测试对 record/message/summary/self/candidate/reason 的 secret
标记与递归的 `text` 键做负向断言。

## 边（DESIGN.md §2.4 的 Q1–Q6 / E01–E14 现有列直算）

`record.message_id → message`（E01）、`thread_summary.source_message_ids_json[] → message`
（E04）、`core_memory.source_refs_json[] → record`（E05，exact 字符串）、
`self_revision.source_refs_json[].id → record`（E06，任意 kind，exact）、self revision 的
`parent_revision_id` / `rollback_of_revision_id`（E07/E08）、
`self_revision.source_refs_json[{kind:'thread_summary'}].id → thread_summary`（E09，有
`revision` 时必须等于 summary.version）、`summary_candidate.source_summary_id → thread_summary`
（E10）、`summary_candidate.accepted_record_id → record`（E11）、
`self_suggestion.source_summary_id → thread_summary`（E12）、
`self_suggestion.accepted_revision_id → self_revision`（E13）及其反向的 accepted suggestion
（回查）；thread 只作整线程保守分支（message→同 thread 的全部 thread_summary，E03），不把
thread 当可传递节点。节点按 `(kind,id)` 排序、边按全键排序，重复读 JSON 相同。

forget 后 record 行已删：`forgotten_messages` 的 message id 仍作种子（`status:'forgotten'`），
所以 message→同 thread summary（stale）仍可达；`selfTaints` / `forgetAudits` 按 record_id
直读，`acceptedCandidateLinks` 按 `accepted_record_id` 仍可回查。view 自身不写；S3 之后
forget 按 H1/H2/H3 补闭包（accepted candidate 反查 thread、thread_summary sourceRefs taint），
view 如实列出已有证据。详见 `docs/COMPANION-PURGE.md` 的 S3 说明。

## 路由 / 权限 / 存在性

`src/host/routes/home-routes.ts` 的 `/companion/provenance` 分支与所有 `/companion/*` 共用
`ctx.requireOwner()` 的既有 owner gate（`peer.principal.kind==='owner'`）：pet、无 peer、
配对 Bearer 都是 403。`recordId` 必填且过 `SAFE_ID_RE`（1..128 的 `[A-Za-z0-9._:-]`），
缺失/非法/超长 400 `PROVENANCE_INVALID`。**无记录不泄存在 oracle**：没有任何 record 行且
没有墓碑/taint/审计/候选证据的 id 一律同形 404（固定 `PROVENANCE_NOT_FOUND` + 固定中文
message，不回显 recordId，不设 exists 字段）；有证据（例如被 forget）才 200。POST 不匹配
GET 分支，不是写入口。

## Host 接线

只在 `companionV2Config.enabled` 的既有 V2 分支里 `new CompanionProvenanceView(storage.controlDb)`
（无 ensureMigrations、无 registerStoreDatabase、无 timer、无模型、无 UI）。`CompanionV2HostRuntime`
→ route deps `companionProvenanceView` / `SuperfishRuntimeHandle.companionProvenanceView` 透传；
关闭 V2 时字段不存在，路由自然落到 404。`src/host/index.ts` re-export 类和各 DTO 类型。

## 验证

`tests/companion-provenance-view.test.ts` 共 19 条：T17 record→message 及 messageId=null；
T18 source_message_ids→message；T19 core sourceRefs exact（不命中后缀/大小写）；T20 self
revision 任意 kind 精确命中；T21 E09 的 revision 校验；H1/H3 accepted 链；
T22/T22b/T23 forget 后 record null + 墓碑时间 + stale summary + taint + audit 行；
T25a data_version / sqlite_master / 迁移数不变、无 provenance 表；T25b 确定性、
T25c maxNodes 超限 `truncated:true`；owner 200（无 secret）、pet/无 peer/Bearer 403、
非法 400、未知 record 同形 404、POST 非写入口。另跑 `node scripts/typecheck.mjs` 与
`node scripts/build.mjs` 门禁。`tests/companion-forget-host-wiring.test.ts` 的 HF07 还验
enabled V2 Host 的 owner-only 路由前后 200、pet 403。

本文件（S2）不做：新表/新 migration、写路径、UI、模型、改 forget 语义。S3/S4 另见
`docs/COMPANION-PURGE.md`；参见 `docs/COMPANION-FORGET-AUDIT.md`（S1 审计表）、`docs/COMPANION-SELF-TAINT.md`。
