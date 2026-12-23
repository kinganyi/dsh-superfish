# Companion 自主推进影子提案（P5-A-0）

> 状态：**P5-A-0 影子提案 MVP，默认关闭，全部离线**。只做 `tick → AutonomyCandidate →
> PlanProposal → ProposalInbox → owner accept/reject` 的记录链；**不调模型、不签 grant、不执行、
> 无任何外部效果**。完整 P5-A 设计（`AutonomyContract`、`ExecutionCoordinator`、
> `AutonomyRun`、`BudgetLedger`、`AutonomyGrantIssuer`）不在本切片内。

## 1. 这一刀做什么

`companion-v2.json` 的 `autonomy.enabled` **缺省 false**。只有 `companionV2.enabled === true`
**且** `autonomy.enabled === true` 时，宿主才构造：

- `CompanionAutonomyStore`（control 迁移 0045 / v60，五张 `sf_autonomy_*` 表）；
- `CompanionAutonomyPulseScheduler`（60s unref 定时器；纯 DI `tick(now?)`）；
- `CompanionAutonomyProposalInboxService`（owner-only 列表 + accept/reject/defer）。

没有 scheduler/coordinator 执行实体；没有 `sf_autonomy_runs`、没有 `sf_autonomy_budget_ledger`；
没有 model provider 接入（宿主默认 planner 是确定性 no-op，永远 `no_action`）；没有任何
grant / gateway / steering / session 调用。

## 2. 配置（默认关闭）

`companion-v2.json` 新增一个可选顶层键：

```json
{ "enabled": true, "context": { … }, "autonomy": { "enabled": false } }
```

- 缺省 / 非字面 true → `{ enabled: false }`（与 `toolLoop.enabled` 同一 parse 风格）。
- `autonomy` 只接受 `enabled: boolean` 一个键；其它值整份配置 invalid（`invalid_autonomy` /
  `invalid_type` / `unknown_key`）。
- `companion-runtime-config` 的保存器会保留已有 `autonomy.enabled`（和其它 managed 字段一样），
  不会因保存其它配置而把它悄悄关掉；本区不提供 UI 开关（A0 只有 owner-only JSON API）。
- 开关 false：**不构造 store/scheduler/inbox，不建 timer，不读表，不写，不调模型**。
  `tick()` 在构造出来的 scheduler 上也会先读开关并返回 `{skipped:"disabled"}`。

## 3. 表（control v60，迁移 `0045_v60_companion_autonomy.sql`）

五张新表（additive only，不动任何旧表/旧 CHECK）：

| 表 | 作用 |
|---|---|
| `sf_autonomy_contracts` | 主人签的授权合同（范围/白名单/预算/安静/期限）；`active/paused/revoked/expired` |
| `sf_autonomy_state` | 每合同 `last_event_seq` 游标、`consecutive_failures`、`stop_epoch`、plan 预算计数 |
| `sf_autonomy_candidates` | 一次「值得看一眼」的候选（无权限）；`new→planning→proposed|discarded|expired` |
| `sf_autonomy_proposals` | ProposalInbox 一行；`pending_owner|auto_authorized|accepted|rejected|deferred|expired|withdrawn` |
| `sf_autonomy_audit` | append-only hash 链审计（ids/枚举/时间/摘要，无自由文本列） |

**没有** `sf_autonomy_runs` / `sf_autonomy_budget_ledger`（A1+ 才加）。没有 grant 表改动。
所有表 `DELETE` trigger ABORT；state-machine 非法边由 UPDATE trigger 拒绝（不只靠应用代码）。
`contract_version` 每次状态写 +1；旧版本对象 stale。

## 4. PulseScheduler.tick(now?) 与候选

返回固定 `skipped` 枚举之一，**从不返回正文、从不抛异常**：

`disabled | no_contract | quiet | no_new_fact | budget_empty | busy | stopped | candidate_created`

顺序（前一步失败/无事实就零模型，直接返回）：

1. `isEnabled() !== true` → `disabled`（零读、零写、零 planner）
2. 无 active contract → `no_contract`；只有 paused/revoked/expired → `stopped`；过期合同先 expire → `stopped`
3. `sf_autonomy_state.last_event_seq` 之后没有 `sf_events` → `no_new_fact`
4. 只接受合同 `allowedEvents`（默认 `COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS`：KR 交付/委托/
   巡查等真实变化，不含心跳）→ 无匹配 `no_new_fact`
5. 合同时区安静窗口 `[start,end)`（跨午夜支持）→ `quiet`
6. `maxPlansPerDay` / `maxPlansPerHour`（默认 3，上限 3）/ 开放提案 20 → `budget_empty`
7. **同一 BEGIN IMMEDIATE 事务**：插 1 条 candidate（`candidate_key=sha256(contract|version|
   from_seq|to_seq|canonical refs)` UNIQUE，重复幂等原 candidate）+ 推 `last_event_seq`
   （到本批最高 seq，只进不退）+ `candidate.created` 审计
8. 一次 CAS `new→planning` → 调注入的 `planner.plan(input)` → 严格 `p5a.plan.v1` 校验：
   - 非法/抛异常 → 候选 discarded，`plan.rejected`；`consecutive_failures+1`；
     ≥3 → contract 自动 paused `CONSECUTIVE_FAILURES`；不重试；计 1 次 plan 预算
   - `no_action` → 候选 discarded，无 proposal
   - 有效非 no_action → 按 disposition 落 proposal（见 §5）

单飞：`running` 时另一 tick 返回 `busy`。游标持久，重启不重放旧 seq。一个 tick 最多
1 个 candidate。

## 5. PlanProposal（`p5a.plan.v1`）与 host disposition

严格 JSON：恰好 10 个键，未知字段拒，≤4KiB，`summary≤240`，非 `no_action` 的
`evidenceRefs≥1`，`evidenceRef.{kind,id,revision}` 精确校验。`summary` 是唯一文本（会
collapse 空白，不进入执行路径）。模型/planner 的输出一律当不可信数据（无工具、无 gateway）。

**host 不信 planner 的 classification**（`decideCompanionAutonomyProposalState`）：

- `continue_original` → 只有 `allowOriginalContinue===true` + `classifyOriginal(evidenceRefs)`
  在某条 owner-authored、未终态、同 revision 的既有义务上命中 + `evaluateCompanionAutonomyActionGate`
  通过（ADM-08：`actionKind ∈ allowedActions`、`targetId ∈ allowedTargets`）→ `auto_authorized`；
  否则一律 `pending_owner`
- `in_scope_extra` → 默认 `pending_owner`；只有 `allowInScopeExtra===true` 且 action 白名单过 → `auto_authorized`
- `out_of_scope_improvement` / `needs_owner` → 永远 `pending_owner`
- `no_action` → candidate discarded（不建 proposal）

`plan_digest = sha256(canonical(plan))`，不存 prompt 原文。

## 6. ProposalInbox（owner-only）

路由（全部 `requireOwner()` 之后；响应 no-store+nosniff）：

- `GET  /superfish/api/companion/autonomy/proposals?state=&limit=&offset=` → `{total,limit,offset,items}`
- `POST /superfish/api/companion/autonomy/proposals/:id/accept|reject|defer`
  body **严格** `{expectedRevision:<当前 revision>, confirm:true}` → 只改 proposal 的 decision 字段
  + `revision+1` + 一条 `proposal.accepted|rejected|deferred` 审计
- `GET  /superfish/api/companion/autonomy/contracts` / `POST .../contracts`（owner-only create）
  / `POST .../contracts/:id/pause`（owner pause → pending 提案 withdrawn）

`accept` **只是主人意图记录（AutonomyDecision），不是 grant、不是授权凭证**：不签 grant、
不建 run、不调 handler/模型（A0 根本没有 coordinator）。二次同 revision accept → 409
`PROPOSAL_CONFLICT` 且无第二条 decision。`deferred` 只能 owner re-point 回 `pending_owner`
（服务方法 `reopen`，不自动 promote）。**没有** `/autonomy/execute` 或任何执行 action。

展示白名单：`proposalId, contractId, classification, state, title, summary, evidenceRefs,
requestedAction, estimatedCost, expiresAt, revision, createdAt, decidedAt, decisionKind`。
不含 planDigest/candidateId/ownerId/prompt/secret。

## 7. 审计

`sf_autonomy_audit` append-only（UPDATE/DELETE ABORT），每行 `audit_id aau_<ULID>`、`at`、
`actor owner|host:autonomy`、`event_type` 闭合枚举、`contract_id`、`candidate_id?`、`proposal_id?`、
`contract_version`、`reason_code`、`plan_digest?`…`prev_hash`/`hash`（`sha256(canonical(字段+prev))`）、
`event_key` UNIQUE。**无 prompt/text/args/secret 列**。每条合法状态边在同事务恰好一条；
`store.verifyAuditChain()` 验链。

## 8. 代码位置

- 域：`src/domain/companion-autonomy.ts`（枚举、DTO、quiet 时区、candidate_key、classifyOriginal、audit hash）
- 存储：`src/storage/companion-autonomy-store.ts`；迁移 `src/storage/migrations/control/0045_v60_companion_autonomy.sql`
- 调度：`src/app/companion-autonomy-pulse-scheduler.ts`（含 `COMPANION_AUTONOMY_POLL_INTERVAL_MS=60000`）
- planner：`src/app/companion-autonomy-planner.ts`（strict validator + no-op planner；无 provider）
- 收件箱：`src/app/companion-autonomy-proposal-inbox.ts`；路由 `src/host/routes/companion-autonomy-routes.ts`
- 接线：`src/host/index.ts`（仅 when both flags；构造 scheduler，无模型）；`src/host/companion-v2-config.ts`
- 测试：`tests/companion-autonomy-core.test.ts`（21）、`tests/companion-autonomy-inbox.test.ts`（15）、
  `tests/companion-autonomy-host-wiring.test.ts`

## 9. 明确不在 P5-A-0（留待后续独立批准）

`AutonomyRun` / `ExecutionCoordinator` / `AutonomyGrantIssuer` / `BudgetLedger` 的独立表 /
真 `call_capability` / `wake_session` / 真 provider / UI / 自动续期 / 自动扩大合同 /
任何 write/egress/execute/destructive。**不做** AI 工作线自动创建合并退役、shell.overlay。
`accept` 不会触发下一步；下一步要等 A1 的 coordinator 另行实现并重新过全门。

**红线未被触碰**：不改 `sf_companion_capability_grants` / `...grant_requests` / `...invocations` /
grant store / gateway / tool loop / change ledger 既有行为；只新增自己的表与 host 内部服务。
