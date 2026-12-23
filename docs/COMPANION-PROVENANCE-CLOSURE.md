# Companion provenance closure（Phase II P2 S3）

日期：2026-12-23 · control schema v59 · 无新 migration（沿用 v37 taint 表）

S3 把 DESIGN.md §2.3 的 H1 / H2 / H3 三个“忘记后仍能复述”的缺口在 `CompanionForgetService`
内补齐；`CompanionProvenanceView`（S2）本身仍是只读、不写。

## H1 — accepted summary candidate → record → thread

`CompanionSummaryCandidateService.accept` 落的是 `saveRecord({..., messageId:null})`，所以
`record.messageId` 为 null，旧 forget 的 `threadIdOfMessage` 路线为空，整条 thread summary
invalidate / pending candidate / suggestion 都没有走。现在 `execute()` 用已有
`CompanionSummaryCandidateStore.candidateForRecord(recordId)`（`accepted_record_id` 的 accepted 行）
拿到 `threadId`，与 message→thread 得到的 thread 一起（去重）走同一段 thread 级 invalidate。

- `CompanionSummaryCandidateView` 增加 `threadId: string`（id，不是正文；`VIEW_SELECT` 早已 join）。
- `CompanionForgetSummaryCandidateStore` 的 `candidateForRecord?` 是可选的（旧 fake 不实现照旧）。
- 候选本身是 terminal accepted（`terminal_immutable`）不能改状态：保留原样，只让它的 summary stale，
  并通过 H2 给 summary-source 的 revision 打 taint。

## H2 — thread_summary sourceRefs → self revision taint

旧 `taintByRecord` 只比 `ref.id === recordId`，永远不会命中
`{kind:'thread_summary', id:'cts_…', revision:N}`。新增
`CompanionSelfStore.taintByThreadSummary(summaryId, { recordId, summaryVersion?, now?, reason? })`：

- 同 v37 的 `sf_companion_self_source_taints` 表，不加列；`record_id` 存**导致**该 summary 失效的
  recordId（ids only）；
- 只匹配 `kind === 'thread_summary' && id === summaryId` 的 sourceRef；带 `revision` 时必须等于
  summaryVersion，**无 revision 保守也算**（与 E09 同口径）；
- 幂等（已在 taint 表里的 revision 跳过）；返回既有 `CompanionSelfTaintReport` 的 ids。
- `CompanionForgetService` 在 thread_summary invalidate 成功后（或 H1 candidate 的
  sourceSummaryId）调用；结果并入 `report.taintedSelfRevisionIds`（audit 同行同源）。

## H3 — accepted self suggestion → accepted_revision → draft

`SelfSuggestionService.accept` 写的 draft `sourceRefs` 正是
`{kind:'thread_summary', id:sourceSummaryId, revision:sourceSummaryVersion}`，因此 H2 的
summary 闭包就覆盖到 accepted suggestion 的 accepted_revision（无需另走 `suggestionForRevision`）。
after forget：`getActiveForContext()` 回 fallback，`activate()` 返回 `SELF_TAINTED`；
suggestion 的 `review_status='accepted'` 不变。

## 回归边界

- 旧 fake 的 `selfRevisionStore` 不带 `taintByThreadSummary`、`summaryCandidateStore` 不带
  `candidateForRecord` 时行为与 S2 完全一致（可选方法）。
- 无新增 model/timer/network；`permit` 只在原有事务/savepoint 内。
- 测试：`tests/companion-provenance-closure.test.ts` 14 条（H1a–c、H2a–f、H3a–b、S3-R1–R3）。
- `tests/companion-provenance-view.test.ts` T22 的 H2 断言由“未修=false”改为 true；
  `tests/companion-forget-audit.test.ts` 等 migration 计数由 43 → 44（因为 v59）。
