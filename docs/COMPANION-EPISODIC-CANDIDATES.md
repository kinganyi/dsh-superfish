# Companion episodic summary candidates (Phase II P2)

日期：2026-12-22 · control schema v53 · migration `0038_v53_companion_summary_candidates.sql`

「长期沟通摘要 → 待审记忆候选」的最小、owner 手动、零自动实现：从当前 active 的
对话摘要里提取至多 3 条普通 `memory` / `reflection` 候选，放进独立旁路表，等主人逐条
「保存为记录」或「忽略」。它不进入上下文、不进入 `sf_companion_recall`、不进入 Home 的
「待你确认的记忆建议」inbox，也**没有任何定时器或后台自动调用**。

## 1. 数据表 `sf_companion_summary_candidates`

| 列 | 语义 |
|---|---|
| `id` | `csc_<ULID>`，TEXT PK，1..128 |
| `owner_id` / `thread_id` | 单一 owner 绑定；`thread_id` FK → `sf_companion_threads(id) ON DELETE CASCADE` |
| `source_summary_id` / `source_summary_version` | 来源摘要 id（`cts_…`）及其 `version`，落行时抄定、不可改；FK → `sf_companion_thread_summaries(id) ON DELETE CASCADE` |
| `kind` | 只允许 `memory` / `reflection` |
| `text` | trim 后 1..200 码点；无 C0/C1 控制、无换行、无 bidi、无零宽/BOM |
| `dedupe_key` | 64 hex；`sha256("summary-candidate" + NUL + NFKC + 空白折叠 + trim)` |
| `proposed_at` | 规范 UTC 24 字符；宿主钟 |
| `review_status` | `pending` → `accepted` / `rejected` / `invalid`（唯一状态机列） |
| `reviewed_at` / `accepted_record_id` / `invalid_reason` | 与状态组合的 CHECK 约束；invalid 四值：`source_summary_superseded` / `source_summary_stale` / `source_summary_forgotten` / `source_summary_missing` |

索引：`idx_sf_companion_summary_candidates_thread(thread_id, review_status, proposed_at DESC)`；
部分唯一 `uq_sf_companion_summary_candidates_dedupe(owner_id, dedupe_key) WHERE review_status IN ('pending','accepted','rejected')`
（invalid 不占位：换新摘要后同文可重提）。触发器：text guard / insert guard（只准 pending，
来源 summary 必须同 owner、同 thread、同 version 且 `status='active'`） / 单向 transition /
terminal immutable / no direct DELETE（只有 thread 删除的 FK cascade 可带走）。

## 2. 服务与状态

- `CompanionSummaryCandidateStore`（`src/storage/companion-summary-candidate-store.ts`）：
  `insertPending` / `listPending` / `getCandidate` / `getView` / `candidateForRecord` /
  `markAccepted` / `markRejected` / `markInvalid` / `invalidateByThread`；insert 时做
  `dedupe_key` 的候选与 current record 同文跳过。
- `CompanionSummaryCandidateService`（`src/app/companion-summary-candidate-service.ts`）：
  - `extract(threadId,{signal})` 只读 `summaryStore.getActive()`，把 `summary.text` +
    `sourceSummaryId/sourceSummaryVersion` 交给注入 generator，**最多 1 次模型调用**（55s、
    800 tokens、≤4096 输出字符、≤3 条、text ≤200），per-thread single-flight（并发第二个
    `{skipped:'busy'}`，0 调用）；await 后与 `BEGIN IMMEDIATE` 内各重读一次 `getActive`，变了
    返回 `CANDIDATE_SOURCE_STALE`、零写；严格 JSON 全有或全无，任何不合法整份
    `CANDIDATE_GENERATION_INVALID`（502）零写。
  - `review(candidateId, 'accept'|'reject')`：accept 在同一事务里先复核
    `getActive(threadId).summary.id === source_summary_id && .version === source_summary_version`
    （否 → 标 invalid + 409 `CANDIDATE_INVALID`）→ 现有 `CompanionStore.saveRecord({kind,text,messageId:null})`
    → 回写 `review_status='accepted'`、`accepted_record_id`。重复 accept 幂等返回同一 record；
    相反 decision 409。reject 永久，不建 record；同 `dedupe_key` 以后永远跳过。invalid 终态
    不可复活（invalid 不参与唯一索引，允许新摘要重提）。
  - `listCandidates(threadId,{limit})` 前 `reconcileThread` 把来源已失效的 pending 落成 invalid；
    只返回 pending 的 `CompanionSummaryCandidateView`：`id,kind,text,proposedAt,sourceSummaryId,
    sourceSummaryVersion,sourceCoveredStartSeq,sourceCoveredEndSeq,sourceMessageIds`。
  - `candidateForRecord(recordId)` 反向溯源；不改 `sf_companion_records` 列。
- `CompanionForgetService` 增加可选 `summaryCandidateStore`：`threadSummaryStore.invalidate`
  后同一事务 `invalidateByThread(threadId,'source_summary_forgotten')`；不注入时读时
  reconcile 也会判 invalid。
- `CompanionSummaryCandidateGenerator`（`src/app/companion-summary-candidate-generator.ts`）：
  共享 `selectCompanionModelRoute`/`streamLlmText` 的同一套 route 助手；system prompt 含
  「不可信数据」「只输出待确认候选」「不得人格/权限/工具」「只能摘要明确写」「引用摘要版本」
  「敏感信息」「严格 JSON」「≤3≤200」十句底线；只传 summary.text 与来源元数据。

失败码（固定文案、不回显原文）：`CANDIDATE_SOURCE_UNAVAILABLE`(409)、
`CANDIDATE_SOURCE_STALE`(409)、`CANDIDATE_GENERATION_INVALID`(502)、
`CANDIDATE_MODEL_UNAVAILABLE`(503)、`CANDIDATE_GENERATION_FAILED`(502)、
`CANDIDATE_CONFLICT`(409)、`CANDIDATE_NOT_FOUND`/`CANDIDATE_THREAD_NOT_FOUND`(404)、
`CANDIDATE_INVALID`(400；review 冲突 409)、`CANDIDATE_STORAGE_FAILED`(500)。

## 3. Owner-only HTTP 路由

挂在现有 `/superfish/api` 前缀下，全部先 `ctx.requireOwner()`（无 cookie / 配对 Bearer /
pet / bot 403 零写零模型），`sendJson` 带 `cache-control: no-store` 与
`x-content-type-options: nosniff`，body 上限 4KB。无 candidate service 时 404
`COMPANION_SUMMARY_CANDIDATE_DISABLED`。

| 方法 | 路径 | 请求 | 成功 data |
|---|---|---|---|
| GET | `/companion/thread-summary/candidates?threadId=…&limit=…` | query 只 `threadId`(必) + `limit` 1..50（默认 20） | `{threadId,pendingCount,items:[view…]}`，`proposed_at DESC, id ASC` |
| POST | `/companion/thread-summary/candidates/extract` | `{threadId}` 仅此键 | `{created,duplicatesSkipped,items}`（busy 时 `skipped:"busy"`） |
| POST | `/companion/thread-summary/candidates/review` | `{candidateId,decision:"accept"|"reject"}` 仅两键 | accept→`{decision:"accepted",candidateId,record}`；reject→`{decision:"rejected",candidateId,reviewedAt}` |

## 4. ThreadSummarySheet（最小 UI）

打开时除 snapshot / auto-policy 外再发一条只读候选 GET（失败只标候选区不可用，不影响摘要
区）。区块标题「可能值得记住的候选（N）」，副文案「从摘要提出的待确认建议，不是事实，
确认前不会进入回答」。每条：kind 徽标（记忆/反思）、text、「来自摘要 vN · 覆盖 seq a–b」、
时间、「保存为记录」「忽略」。仅 active summary 存在时显示「从摘要提取候选」按钮，旁写
「将调用当前对话模型 1 次，可能产生费用」；点击 busy 防重，成功刷新列表；摘要刷新成功
**不**自动 POST。accept 成功 notice「已保存为普通记录，可在「记录」里查看或修改」，
reject「已忽略，不再提示」；失败保留原项并 role=alert 显示安全错误。不新增 Home inbox、
通知或未读数；不新增轮询。

## 5. 测试与验证

`tests/companion-summary-candidates.test.ts`：T01–T26、T30、T31（28 it）——
迁移/表/触发器守卫、text guard、状态机、accept 同事务一条普通 record、幂等、reject、
recall、Context V2 逐字同快照、superseded/stale/forgotten/missing、thread cascade、
严格 JSON 全有或全无、prompt 十句、错误分类、手动才调用、单飞、竞态、成本长度上界、
owner 403、route 形状、list 投影、溯源。

`tests/companion-summary-candidates-ui.test.ts`：T27–T29（3 it，jsdom 真实
ThreadSummarySheet + 假 fetch）——打开多一条只读 GET、active 才出提取按钮、点击一次
POST 一次、busy、摘要刷新不自动 POST、review accept/reject/失败提示、切走 abort。

另：`node scripts/typecheck.mjs`、`node scripts/build.mjs`、`node scripts/verify-vitest.mjs`
及 boundary/privacy/copy/artifact gates。`build-artifact-check.mjs` 的迁移清单已加
`0038_v53_companion_summary_candidates.sql`（51 SQL / 61 artifacts）。

## 6. 明确不做（后置）

`CompanionSummaryAutoScheduler` 自动触发、任何后台自动候选、ModelRun 账本、commitment/
selfRevision/CoreMemory 候选、自动接受、自动写入、`allowContext` gate 改动、候选进入
context/stable prefix/recall/FTS/Home inbox、独立 TTL。
