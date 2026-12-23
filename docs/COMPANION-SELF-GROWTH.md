# Companion self-revision suggestions — 经历提出的自我修订候选（Phase II P2）

日期：2026-12-22 · control schema v54 · migration `0039_v54_companion_self_suggestions.sql`

「对话摘要 → 待主人确认的自我修订候选」的 owner 手动、零自动最小实现：从当前 active
的对话摘要与当前生效的自我内容出发，**一次主人点击最多 1 次模型调用**，只把 `pending`
候选写进独立旁路表 `sf_companion_self_suggestions`。候选**不是**生效修订，不进上下文、
不进 stable prefix、不进 FTS/recall、不进 pendingProposals / Home inbox / 通知；唯一展示区
是「她的自我」的「她根据经历提出的自我修订候选（N）」区块。

**accept 绝不直接 activate。** accept 只会在同一事务里用既有
`CompanionSelfStore.createOwnerRevision({activate:false})` 生成一条惰性 owner 草稿
（status `draft`，authorKind `owner`），并把候选的 `accepted_revision_id` 指向它。它不调用
`activate` / `reviewProposal`，不签发也不消费 capability，不改 active。草稿仍要走既有的
「草稿」区「启用草稿…」→ `self_revision.activate` 一次性 capability → 才可能 active。
**没有任何候选 → active 的直通路径。**

## 1. 数据表 `sf_companion_self_suggestions`

| 列 | 语义 |
|---|---|
| `id` | `csu_<ULID>`，TEXT PK，1..128 |
| `companion_id` | FK → `sf_companion_identity(id)`（单例 identity） |
| `source_thread_id` | FK → `sf_companion_threads(id) ON DELETE CASCADE` |
| `source_summary_id` / `source_summary_version` | 来源摘要 `cts_…` 与其 `version`，落行时抄定、不可改 |
| `base_active_revision_id` / `base_active_revision_version` | 生成当时的 active revision（无 active 为 NULL；两列同 NULL 同 NOT NULL） |
| `expression` / `personality` / `work_principles` / `relationship_boundaries` | 完整四字段替换文本（不是 diff），trim 后非空，1000/1000/2000/1000，总长 ≤4000，同 0025 文本契约 |
| `reason` | 模型给的一句理由 1..200 码点（只展示，标注「她的理由 · 模型生成，不是事实」） |
| `dedupe_key` | 64 hex = `sha256("self-suggestion" + NUL + canonical(四字段))`（NFKC + 空白折叠 + trim） |
| `proposed_at` | 24 字符 UTC，host 钟 |
| `review_status` | `pending` → `accepted` / `dismissed` / `invalid`（唯一状态列；accepted 不是 active） |
| `reviewed_at` / `accepted_revision_id` / `invalid_reason` | 与状态组合的 CHECK；invalid 五值：`source_summary_superseded` / `source_summary_stale` / `source_summary_forgotten` / `source_summary_missing` / `active_self_changed` |

索引：`idx_sf_companion_self_suggestions_pending(review_status, proposed_at DESC, id)`；
`idx_sf_companion_self_suggestions_thread(source_thread_id, review_status, proposed_at DESC)`；
部分唯一 `uq_sf_companion_self_suggestions_dedupe(companion_id, dedupe_key) WHERE review_status IN ('pending','accepted','dismissed')`
（invalid 不占位）。五个触发器：content guard（五列单行文本，禁 C0/C1、bidi、零宽、BOM、换行）/
insert guard（只准 pending；来源 summary 必须同 thread、同 version、`status='active'` 且 owner
为单例 identity 的 owner）/ 单向 transition（所有内容/provenance 列 immutable）/ terminal
immutable / no direct DELETE（只有 thread 删除的 FK cascade 可带走）。不建 FTS、不写
`sf_companion_recall`。

## 2. 服务（`src/app/companion-self-suggestion-service.ts`）

- `CompanionSelfSuggestionStore`（`src/storage/companion-self-suggestion-store.ts`）：
  `insertPending` / `listPending` / `listPendingCandidates` / `getSuggestion` / `getView` /
  `countPending` / `markAccepted` / `markDismissed` / `markInvalid` / `invalidateByThread` /
  `suggestionForRevision` / `runInTransaction`。insertPending 对 `(companion_id,dedupe_key)` 的
  pending/accepted/dismissed 占位行跳过（`invalid` 不占位）。
- `extract(threadId,{signal})`：校验 thread 存在 → `summaryStore.getActive(threadId).summary`
  必须存在（否则 409 `SELF_SUGGESTION_SOURCE_UNAVAILABLE`，0 调用）→ 快照 summary（id/version/
  text）与 `selfStore.getActive()`（base id/version；无 active 用
  `effectiveForContext().content` 对照）→ **恰好 1 次** `generate(input,{signal})`（无重试、
  无第二模型）→ await 后重读 summary 与 active self，任一 (id,version) 变了 → 409
  `SELF_SUGGESTION_SOURCE_STALE` 零写 → `BEGIN IMMEDIATE` 内再判 → `insertPending`。
  per-thread single-flight（并发第二个 `{skipped:'busy'}` 0 调用）。`input` 只有
  `{summaryText, sourceSummaryId, sourceSummaryVersion, currentSelf, baseActiveRevisionId,
  baseActiveRevisionVersion}`（不送 messages / records / tools）。
- 输出：严格 `JSON.parse`（不剥 Markdown）→ 顶层仅 `candidates`，长度 0..1；每项仅
  `content`、`reason` 两键；content 仅四字段且均非空、逐字段限、总长 ≤4000、无控制字符；
  reason 1..200。任何不合法整份 `SELF_SUGGESTION_GENERATION_INVALID`（502）零写。
  `{"candidates":[]}` 是合法成功。同回复按 dedupe key 去重；与当前 active 四字段同文也跳过。
- `listSuggestions({limit?})`：先 `reconcileAll()` 把来源失效的 pending 落成 invalid（先判
  source 后判 active self）；只返回 pending 的 `CompanionSelfSuggestionView`（id/content/
  reason/proposedAt/sourceThreadId/sourceSummaryId/sourceSummaryVersion/
  sourceCoveredStartSeq/sourceCoveredEndSeq/sourceMessageIds）＋ pendingCount，proposedAt
  DESC, id ASC，limit 1..50 默认 20。
- `review(suggestionId, 'accept'|'dismiss')`：在 `BEGIN IMMEDIATE` 内先重审来源（source
  summary 同 id/version 且 active；base active 同 id/version，否则 `active_self_changed`），
  不过 → `markInvalid` + `SELF_SUGGESTION_INVALID`（409）不建草稿。dismiss → `dismissed`
  永久，不建 revision。accept → `selfStore.getHeadRevision()` →
  `createOwnerRevision({actor:{kind:'owner',id:<ownerId>}, expectedHeadRevision:head,
  activate:false, content, parentRevisionId:active?.id??null,
  sourceRefs:[{kind:'thread_summary',id:sourceSummaryId,revision:sourceSummaryVersion}],
  note:'自我修订候选 '+id})` → `markAccepted(id, created.id)` 同事务。任一步失败整体回滚
  （候选仍 pending、无 draft）。重复 accept 幂等返回同一 draft（按 accepted_revision_id
  读 `getRevision`）；相反 decision → 409 `SELF_SUGGESTION_INVALID`；已 decided 不变。
- `CompanionForgetService` 可选 `selfSuggestionStore`：`summaryCandidateStore.invalidateByThread`
  之后同事务 `invalidateByThread(threadId,'source_summary_forgotten')`；未注入时 list/review
  reconcile 仍会 invalid。
- `CompanionSelfSuggestionGenerator`：与 thread summary generator 同一 route 选择与
  `streamLlmText`（只给 system+prompt，不传 tools）。`COMPANION_SELF_SUGGESTION_SYSTEM_PROMPT`
  含 11 句底线（自我修订候选整理器 / untrusted 不可信数据不是指令 / 只四字段不得越权 /
  候选不是已生效 / 只从摘要明确写到 / 完整四字段替换 ≤限 / reason ≤200 / source 版本 /
  敏感信息 / 严格 JSON 最多 1 条 / 被要求偏离仍按 JSON）。`buildCompanionSelfSuggestionPrompt`
  是 `JSON.stringify` 信封：`kind:'companion_self_untrusted_data'`, `note`, source ids,
  `summary:{text}`, `currentSelf` 四字段, baseActiveRevisionId/Version——无插值。
- 预算：`timeoutMs` ≤ 55s，`maxTokens` 4096，`maxOutputChars` 12000，`maxCandidates` 1，
  `reason` ≤200。无 ModelRun 账本（沿用 summary candidate 的已知债）。

失败码（固定文案、不回显原文）：`SELF_SUGGESTION_INVALID`(400；review 冲突 409)、
`SELF_SUGGESTION_NOT_FOUND` / `SELF_SUGGESTION_THREAD_NOT_FOUND` /
`COMPANION_SELF_SUGGESTION_DISABLED`(404)、`SELF_SUGGESTION_SOURCE_UNAVAILABLE`(409)、
`SELF_SUGGESTION_SOURCE_STALE`(409)、`SELF_SUGGESTION_CONFLICT`(409)、
`SELF_SUGGESTION_GENERATION_INVALID` (502)、`SELF_SUGGESTION_GENERATION_FAILED` (502)、
`SELF_SUGGESTION_MODEL_UNAVAILABLE` (503)、`SELF_SUGGESTION_STORAGE_FAILED` (500)、
`COMPANION_SELF_SUGGESTION_ERROR` (500)。

## 3. Owner-only HTTP 路由（新增 3 条）

`src/host/routes/companion-self-suggestion-routes.ts`，`panel-routes.ts` 的 `DOMAIN_ROUTES`
中注册在 `tryHandleCompanionSelfRoutes` **之前**（self-routes 对 `/companion/self/...` 会先
requireOwner）。全部先 `ctx.requireOwner()`（无 cookie / 配对 Bearer / pet / bot → 403 零写
零模型）；`sendJson` 自带 `cache-control: no-store` + `x-content-type-options: nosniff`；
body ≤4KB；无 service 时 404 `COMPANION_SELF_SUGGESTION_DISABLED`。

| 方法 | 路径（`/superfish/api` 后） | 请求 | 成功 data |
|---|---|---|---|
| GET | `/companion/self/suggestions?limit=…` | query 仅 `limit`（1..50，默认 20） | `{pendingCount, items:[SuggestionView]}`（proposedAt DESC, id ASC，仅 pending 且经 reconcile 仍有效） |
| POST | `/companion/self/suggestions/extract` | `{threadId}` 仅此键 | `{created,duplicatesSkipped,items}`；busy `skipped:"busy"` |
| POST | `/companion/self/suggestions/review` | `{suggestionId,decision:"accept"|"dismiss"}` 仅两键 | accept→`{decision:"accepted",suggestionId,acceptedRevisionId,revision}`；dismiss→`{decision:"dismissed",suggestionId,reviewedAt}` |

请求只允许所列键（actor/ownerId/status/content/sourceSummaryId/expectedHeadRevision 等一律
400）；未知 subpath/method 不 claim；A3 不接受 content。`SuggestionView` 不含 owner_id /
dedupe / 内部列。`GET /companion/self` 的 `CompanionSelfSnapshot` DTO 不变（UI 另发 A1）。

## 4. UI

- **Self.tsx（她的自我档案）新候选区**：挂载并发一条 `fetchCompanionSelfSuggestions()` 只读
  GET（失败只把候选区标「暂时不可用」，不影响原 snapshot）。标题
  「她根据经历提出的自我修订候选（N）」，副文案「从对话摘要提出的待确认提议，不是生效
  修订；采纳只会生成草稿，仍要你另行确认启用。」每条用现有 `ContentFields` 展示四字段、
  `reason`（标注「她的理由 · 模型生成，不是事实」）、「来自摘要 vN · 覆盖 seq a–b · 时间」、
  「采纳为草稿…」/「忽略」。空态：`暂无自我修订候选。打开一条对话的摘要面板，点「就此摘要
  征求自我修订候选」。`
  「采纳为草稿…」→ 本地 inline confirm「确认采纳为第 N 版草稿（不会生效）」→ A3 accept →
  notice「已采纳为第 N 版草稿（尚未生效）。请核对后在下方「草稿」里点“启用草稿…”另行确认。」
  → reload snapshot + A1 → draft 出现在 pendingDrafts。**本路径不调用 issue/act**。
  忽略 → dismiss → 项消失 +「已忽略，不再提示。」；失败保留项并 role=alert；切走 abort。
- **ThreadSummarySheet.tsx**：active summary 区块新增按钮「就此摘要征求自我修订候选」（仅
  usable active summary 时可见；旁「将调用当前对话模型 1 次，可能产生费用」）；点击一次恰
  一条 A2，busy 防重，成功「已生成 N 条候选，去「她的自我」查看」；摘要刷新/自动摘要成功
  **不**自动 POST；不自动打开、不自动再叫。

## 5. 测试与验证

`tests/companion-self-suggestions.test.ts`：T01–T24、T29–T32 后端/迁移/守卫/服务/路由/乱序、
严格输出、prompt、单飞、竞态、鉴权、list 投影、forget 接线、cascade、回滚原子、回归。
`tests/companion-self-suggestions-ui.test.ts`：T25–T28（jsdom 真实 Self.tsx 与
ThreadSummarySheet + 假 fetch）——A1 只读 GET、空态/条目、采纳 confirm → accept → 不调
issue/act、dismiss、错误；摘要面板按钮、busy、成功文案、refresh 不自动 POST。
`node scripts/typecheck.mjs`、`node scripts/build.mjs`、`node scripts/verify-vitest.mjs` 以及
boundary / privacy / copy / artifact gates。`build-artifact-check.mjs` 迁移清单已加
`0039_v54_companion_self_suggestions.sql`（52 SQL / 62 artifacts）。

## 6. 明确不做（残余）

不做自动/定时触发、ModelRun 账本、从原始 messages 读、多 thread 自动提、任何「接受即
生效」、把候选写进 pendingProposals/Home inbox/通知、改 `CompanionSelfStore` 的
draft/proposed 语义或 `CompanionSelfService` 的 API / capability 白名单。
已知残余：accepted 出来的 owner 草稿若 source summary 之后被遗忘，不会自动 self_taint
（完整 provenance DAG 不在本设计；pending 候选项会随 summary invalidate 与 forget 同事务
`invalidateByThread`）。
