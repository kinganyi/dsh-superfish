# Companion 模型调用审计账本（Phase II P2 · modelrun-ledger）

日期：2026-12-22 · control schema v56 · migration `0041_v56_companion_model_call_audit.sql`

这是 P2 持久 ModelRun 账本的旁路小切片：只新增一张 `sf_companion_model_call_audit`
（一行 = 一次真实发出的辅助模型调用），外加三个 generator 的 best-effort hook。不改
`sf_companion_model_runs`，不改 `sf_companion_attempts`，不造 attempt，不做 UI、不接上下文。
它不是成功记录：成功仍只看现有 final + assistant message + turn 的现行判据。

## 表

`sf_companion_model_call_audit` 的列（只允许 ids / 枚举 / 计数 / 时间）：
`seq`（INTEGER PK AUTOINCREMENT，稳定列表序）、`call_id`（UNIQUE，`mca_<ULID>`，也是
summary 的 `model_run_id` 值）、`owner_id`、`source_kind`
(`summary_manual`|`summary_auto`|`candidate_extract`|`self_suggest`)、`source_id`（可空，
candidate/self = 摘要 snapshot.id）、`thread_id`、`provider`、`model`、`started_at`、
`finished_at`（24 字 UTC；finished = started + duration_ms）、`outcome`
(`ok`|`error`|`aborted`|`timeout`)、`finish_kind`（可空五值）、`error_code`（可空白名单：
`provider_error`|`provider_timeout`|`provider_aborted`|`transport_error`|`invalid_output`|
`unknown_error`）、`input_tokens`、`output_tokens`、`cache_read_tokens`、
`cache_write_tokens`、`reasoning_tokens`（均可空 >=0；NULL=未知，0=真 0，不估算）、
`duration_ms`（可空 >=0，性能单调钟）、`job_id`（v1 恒 NULL）、`recorded_at`。

**没有 prompt / text / messages / response / reasoning / tool_args / error_message /
raw_error / stack / input_digest / api_key 列。** 不加任何 FK（thread/summary 可删，审计留
id）。索引：`(owner_id, started_at DESC, seq DESC)`、`(owner_id, thread_id, started_at DESC)`、
`(owner_id, source_kind, source_id, started_at DESC)`。UPDATE 无条件 ABORT；DELETE 除
store 内部 per-owner 上限清理外 ABORT。`CHECK(outcome<>'ok' OR error_code IS NULL)` 与
`CHECK(outcome='ok' OR error_code IS NOT NULL)`、`finished_at>=started_at` 等约束在 DDL。

## 写入与 hook

`src/storage/companion-model-call-audit-store.ts` 的 `CompanionModelCallAuditStore`
（构造必带 `ownerId`、可注入 `now`/`newId`）提供 `record(entry)`（返回
`DomainResult<{callId, seq}>`）、`list({limit,sourceKind,threadId,outcome})`、`count(filter)`、
`getByCallId(callId)`。`record()` 在同一事务内插入并做 per-owner cap 清理：每个 owner 最多
`10000` 行（`COMPANION_MODEL_CALL_AUDIT_MAX_ROWS_PER_OWNER`），插入后超出的最旧行被删，
另一 owner 不受影响；没有对外 delete API/路由。`record()` 永不 throw：未知字段、类型错、
约束拒绝返回 DomainResult err 不写。

`src/app/companion-model-call-audit.ts` 的
`recordCompanionModelCallAuditBestEffort(sink, draft): string | null` 用 try/catch 包住
`sink.record`，成功返回 call_id，否则 null（吞掉任何 throw / DomainResult error，无重试）。
三个 generator 的 options 新增可选 `modelCallAudit?: CompanionModelCallAuditSink`（缺省
no-op，旧测试零改）。观察点只在 `streamLlmText(...)` 返回后：

- `companion-thread-summary-generator.ts`（summary_manual / summary_auto 共用）
- `companion-summary-candidate-generator.ts`（candidate_extract）
- `companion-self-suggestion-generator.ts`（self_suggest）

`outcome` 优先级：`timeout`（reply.timedOut）→ `aborted`（signal.aborted 或
finishKind='aborted'）→ `error`（threw / ok=false / finishKind!='stop' / 文本校验失败）→
`ok`。**所有 outcome 都记，不只成功**；`streamLlmText` 之前的失败（无 llm、无 route、
signal 已 aborted、参数校验、up_to_date、SUMMARY_ROLLUP_REQUIRED 等）**0 行**。
`error_code` 只取固定白名单，`reply.errorMsg` 永不写入；五个 token 只取 `reply.usage` 的
非负安全整数，未报 = NULL。`started_at` 在调用前取 wall-clock；`duration_ms` 用
`performance.now()` 差值；`finished_at` 由 started_at + duration_ms 派生。

## modelRunId 与 source_kind

只有成功摘要把 `call_id` 写回既有的 `sf_companion_thread_summaries.model_run_id`：generator
在 audit 写成功后返回 `{text, modelRunId: callId}`，service 原路径透传到 recordGenerated。
audit 写失败/无 sink → `modelRunId: null`，摘要照旧落库。candidate/self 无 modelRunId 字段
（不改表），按 `source_kind + thread_id + source_id` 查审计。`source_kind`/`source_id`
只由宿主 service 内部传入（`CompanionThreadSummaryRunOptions.sourceKind`，默认
summary_manual，auto scheduler 传 summary_auto；candidate/self service 传 snapshot.id），
从不来自 HTTP body / 模型输出。

## Host 接线与可选 owner API

`src/host/index.ts` 只在 `companionV2Config.enabled` 的既有 V2 try 块里构造
`CompanionModelCallAuditStore(storage.controlDb, {ownerId: COMPANION_V2_OWNER_ID})`，作为同一个
sink 传给三个 generator factory（runtime handle 同时暴露 `companionModelCallAuditStore`）。
禁用 V2 一个对象都不建，不写、无 timer。

可选只读 owner API：`GET /superfish/api/companion/model-call-audit?limit=1..200（默认 50）
&sourceKind=&threadId=&outcome=` → `{items, count}`，按 `started_at DESC, seq DESC`。
item 逐字段白名单：callId/sourceKind/sourceId/threadId/provider/model/startedAt/finishedAt/
durationMs/outcome/finishKind/errorCode/inputTokens/outputTokens/cacheReadTokens/
cacheWriteTokens/reasoningTokens；无 owner_id、无 seq、无任何文本。非法 query → 400；
store 缺 → 404；无 POST 写入口。

## 验证

`tests/companion-model-call-audit-store.test.ts` T01–T11：迁移/旧库升级/列集/CHECK/
token NULL vs 0/UTC 时间/UNIQUE 与 seq/append-only/owner 隔离/10000 cap/删 thread 后存活。
`tests/companion-model-call-audit-hooks.test.ts` T12–T24：四路 source_kind、timeout、
aborted、error、invalid output、0 调用、best-effort 吞错、modelRunId、usage 无估算、计数。
`tests/companion-model-call-audit-routes.test.ts` T25–T28：owner-only API、非法 query、白名单
响应、host wiring 与主聊天不双计。
