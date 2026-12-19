# 受控 RSI 闭环 · Wave-3 垂直切片（静默结果采样 / 运行态隔离 / 预算制动）

> as-of: 2026-12-20 · 依据审计 `08_目标架构升级蓝图、ADR决策与分阶段重构方案.md` 的 **ADR-4** 与 **ADR-3**。
> 零新增 UI / 表单 / 拦截弹窗：全部为 L0 静默后端不变量。KR 人工验收主权、六层策略与四格归属不变。

## 1. 静默真实结果采样（`sf_function_outcome_samples`）

沿用既有 **0011** 表与 `uq_sf_func_outcomes_exec(revision_id, execution_id)` 唯一索引，**无新增迁移**
（control 仍为 v20 / 33 SQL / 39 构建产物；verify-all 仍为 108 门）。

模块：`src/domain/outcome-sampling.ts`（纯函数 + 可注入 recorder），接线点：

| 业务事实 | 触发点 | success | `note`（固定枚举，绝不写入自由文本） | `execution_id` |
|---|---|---|---|---|
| KR 交付验收 | `engine.acceptKeyResultDelivery`（业务事务提交后） | 1 | `kr_delivery_accepted` | `outcome:kr_delivery:<deliveryId>:accepted` |
| KR 交付退回 | `engine.rejectKeyResultDelivery`（业务事务提交后） | 0 | `kr_delivery_rejected` | `outcome:kr_delivery:<deliveryId>:rejected` |
| 委托结算（done） | `DelegationCoordinator.completeDelegation` → 事件事务提交后 `drainSettledOutcomes` → host `onDelegationSettled` | 1 | `delegation_done` | `outcome:delegation:<delegationId>:done` |

- **归属**：`actor_kind=plugin`、`actor_id=plugin:outcome_sampler`、`recorded_by=plugin:outcome_sampler`、
  `delegation_ref=plugin:outcome_sampler:v1`、`source=api`。样本只进 live 修订（`current_revision_id` 且
  `status=published`）；草稿/候选/阻塞职能跳过，试运行样本仍只走 owner/API。
- **只对关联 BOT/职能采样**：KR 路径只取该交付的 bot 提交者（`submittedByKind=bot`）；委托路径取该委托
  责任席位 `to_membership_id` 的 bot。采样器再用 `listProjectMemberships(projectId, {includeInactive:true})`
  校验 BOT 属于该项目名册；仅属于其他项目的 BOT 一律拒绝（双向跨项目单测覆盖）。
- **幂等**：同一业务事实的 `execution_id` 固定；重复审计/重放/补采样只返回 `deduplicated`，不重复计数，
  也不重复推高 live `failure_streak`。
- **失败隔离**：采样发生在业务事务 **提交之后**；recorder/查询/设置任一抛错均在采样器内捕获并计入
  `skipped`（engine 层另有一层 try/catch；coordinator 在事务回滚时丢弃 pending 队列，不会为未提交的
  结算写样本）。验收/退回/委托状态不受影响。
- **不泄漏正文**：`note` 来自封闭枚举；交付备注、URL、路径、用户文本、记忆正文均不进入本路径。
- **制动**：复用既有 `sf_settings_kv` 的设置键 `outcome_sampling`（无新 UI）：
  `{ "dailyCap": 200, "maxPerCall": 8, "enabled": true }`。`dailyCap` 是同一 `actor_id` 滚动 24h 的
  样本上限（默认 200，硬上限 100000）；`maxPerCall` 是单次结算最多尝试的职能数（默认 8，硬上限 64）；
  0 或 `enabled:false` 即关闭。计数查询 `countFunctionOutcomeSamplesByActorSince` 读失败时 **fail-closed**
  （本次不写样本，业务不受影响）。

## 2. 运行态 / 演化态隔离

- `M4DecisionEvolutionStore.assertDedicatedAnalysisSession`：`sf_sessions.project_id` / `stream_id`
  非空，或 `sf_project_memberships.session_uid` 绑定了该会话 → 视为普通业务会话。`pullNextAnalysisBatch`
  与 `markSessionAnalyst` 都会在**任何写入前**抛出 `AnalysisSessionIsolationError`
  （code `ANALYSIS_SESSION_NOT_DEDICATED`）；engine 保留该 code（`ANALYSIS_PULL_FAILED` 仅作兜底）。
- 工具层 `superfish_pull_analysis_batch` 因此不再给普通项目/成员绑定会话静默标 `is_analyst=1`，
  也不再返回批次；专用（未绑定项目）分析会话仍能拉取并被标 `is_analyst=1`；owner 手动拉取与
  `AnalysisAutoRunner` 的后端 `source:"backend_runner"` 路径（无 analystSessionUid）不受影响。
- `dsh-adapter` 自指过滤（`user/message`）：命中 `source.rpcId` 以 `sf-`/`sf_` 开头、`data.id` /
  `msgId` 以 `msg_sf_` 开头、或正文以 `[SuperFish` / `【SuperFish` 开头 → `skippedReason:
  "self_referential_superfish"`，不入语料、不加入 `dialogueSeqs`。仅在句中出现 SuperFish 的正常人类
  消息仍正常收录。

## 3. AnalysisRunner 接入 `sf_ai_budget`

`AnalysisRunner.checkAnalysisBudget` 在任何模型调用（甚至路由探测）之前执行：

- 优先取 `sf_ai_budget` 的 `scope="analysis"` 行，否则 `scope="global"`；无预算行 → 保持原有
  `maxLlmCallsPerBatch`（默认 64，配置 `analysisMaxLlmCallsPerBatch`）与 `AnalysisAutoRunner` 的
  `maxBatches` / 零进展 / 时长熔断，行为不变。
- 在途口径：1 个运行中的分析批次 = 1 unit + 正在运行的 `sf_ai_tasks` 的 `estimate_units` 之和；
  `inFlight + 1 > limit` → 批次直接 `failed`（消息含 `AI 预算已用尽（scope=…, limit=…, 当前在途=…）`），
  不调用模型、不消耗额度。沿用既有「设置 → 模型与预算」界面即可配置，无新表单。
- 预算表读取失败不阻断分析（旧库/无表兼容）。

## 4. 回归

`tests/w3-rsi-sampling-isolation.test.ts`（7 例，随双运行时 Vitest 门禁跑；Vitest 现 13 文件 / 83 例）：

1. 验收静默采样提交 BOT 的已发布职能且仅 1 条；re-accept 不再写；同 execution_id 重放 `deduplicated=1`；
   observed_json 折叠；样本行不含 URL/备注正文。
2. 退回写失败样本（固定 note）；跨项目 BOT 双向不采；recorder 抛错时验收仍 `achieved=true`。
3. 委托结算写 `delegation_done`；recorder 抛错时委托仍 `done`；二次 tick 不重复采样。
4. `outcome_sampling` 的 `dailyCap` / `maxPerCall` / `enabled:false` / 显式 0 制动。
5. 项目/成员绑定会话（uid 与 host session id 两种形态）拉取被拒且 `is_analyst` 仍 0；`markSessionAnalyst`
   被拒；工具层被拒；专用会话可拉取并标记；后端 runner 路径可拉取。
6. `dsh-adapter` 对 `sf-*`、`sf_*`、`msg_sf_*`、`[SuperFish …]`、`【SuperFish …】` 过滤，普通人类消息保留。
7. `AnalysisRunner`：`global=0` → 预算失败（不触模型路由）；`global=8` → 过闸（因测试无模型而失败于路由）；
   `analysis=0` 覆盖 `global=8` → 按 `scope=analysis` 预算失败。

已跑门禁（2026-12-20，本工作树）：typecheck 0 errors；build + build-artifact-check PASS；
boundary-check PASS（277 files / 0 violations）；privacy-check PASS（0 findings）；copy-lint PASS（278 files，
硬禁词 0）；verify-vitest 13 files / 83 tests PASS；verify-v29-loop-closure、verify-v31-kr-governance、
verify-phase-c-cognition、verify-delegations、verify-analysis-auto-run、verify-v23-hardening、
verify-corpus-v3、verify-m6、verify-v26-perf、verify-v28-session-hygiene、verify-v27-scorecard、
verify-v29-admission-ai、verify-function-admission、verify-r07-security、verify-all-selftest 均 exit 0。
**未宣称全量 108 门全跑**（例如 Electron 运行时与其余套件未逐一重跑）。

## 5. 残余（诚实边界）

- 未接「任意受控工具执行完成」的通用自动采样：当前 BOT 的 `mountedFunctions` 与 DSH 工具名之间没有稳定
  映射，硬挂钩会跨职能误采样；显式 `superfish_record_function_outcome` 与上述三类治理事实已闭环。
- 静默采样的 `dailyCap` 是单进程滚动计数（同一 SQLite 连接、同步），不做跨进程/多副本分布式配额。
- `AnalysisRunner` 的预算只做「启动批次前」的在途闸门；单批中途调用上限仍由 `maxLlmCallsPerBatch`
  与既有二分拆分自愈约束，未逐次调用扣减 `sf_ai_budget`。
- 未改 `function-admission.ts` 否定分句 / `output_digest` / 异源 judge（审计 ADR-4 第 4 点其余子项），
  它们不在本切片范围；留待后续。
