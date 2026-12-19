# ADR-2 薄委托底账 `sf_delegations` 与事件驱动续做

> 归属：`task_id=i8-w2-delegations` · `delegation_ref=tree-bc441b21be00afba/i8-w2-delegations@v1` · `actor=w2-delegations`
> 范围：Wave 2 / ADR-2 的最小可合并垂直切片。**零新增 UI / 零新增用户表单 / 零新外部渠道**。

## 1. 它解决什么

群聊（`SteeringConsole`）同时承担聊天、派单、完工交接，受两跳防风暴限制，不能自动续做。
本切片增加一本由系统维护的**薄委托底账**：一条委托只记录"谁（唯一责任席位/会话）在等什么、交付条件是什么、绑到哪个 KR 版本与工作线、还能自动续做几次"。
当可信事件到达（KR 交付提交 / 退回、独立验证通过或失败、依赖解除、超时）时，`DelegationCoordinator` **只唤醒该委托绑定的那一个本机 DSH 责任会话一次**，复用现有 `SteeringDispatcher.promptSession`（归档检查、模型就绪探测、initiator 还原等全部保留）。

不做什么：

- 不改 `SteeringConsole`、会话页、项目页等任何前端；不新增表单、按钮、工具或群聊广播。
- 不绕过 KR 人审：`delegation.validation_passed` 只是"独立验证通过"，KR 绑定的委托仍停在 `waiting_validation`，直到所有者 `acceptKeyResultDelivery` 产生 `project.kr_achieved` 才 `done`。
- 不自动对外发送；不向远端驻点/外部渠道投递（`host !== 'dsh'` 直接 `blocked`）。
- 不自动创建委托（复杂派工自动建档留作残余，见 §8）；本切片提供系统调用的领域 API。

## 2. 数据模型（control 迁移 `0020_v36_delegations.sql`，v19 → v20）

纯增量；`schema_edition` 保持 `v3.2-unified`；不改任何已应用迁移。

| 表 | 作用 |
|---|---|
| `sf_delegations` | 薄委托底账（见下） |
| `sf_delegation_wakeups` | 每个"自动续做槽位"：`pending → delivering → dispatched / failed / uncertain / cancelled`；`UNIQUE(delegation_id, event_key)` 去重；**部分唯一索引**约束每个委托最多一个 open 槽位（`pending`/`delivering`） |
| `sf_delegation_transitions` | 只追加的因果链：`(delegation_id, transition_key UNIQUE)`、`cause`、`event_id`、`event_seq`、`from_status → to_status`、`detail_json` |
| `sf_delegation_state` | 单例事件泵游标 `last_event_seq`；升级时以 `MAX(sf_events.seq)` 为初值（**历史事件永不回放成新唤醒**） |
| `sf_delegation_budgets` | 可选的 `budget_ref` 预算：`max_followups / used_followups`，用尽即熔断 |

`sf_delegations` 字段：`delegation_id`、`project_id`、`kr_id`/`kr_version`（可空、成对出现并带 CHECK）、`stream_id`、`from_session_uid`/`from_membership_id`、`to_membership_id`/`to_session_uid`、`depends_on_json`、`status`、`write_scopes_json`、`source_message_id`、`delivery_condition`（非空）、`max_auto_followups`（默认 3，0..50）、`budget_ref`、`attempts`、`last_event_id`、`resume_state_json`、`evidence_ref`、`blocked_reason`、`idempotency_key`（UNIQUE）、`completed_at`、`created_at`、`updated_at`、`row_version`（乐观锁，每次 patch +1）。
外键：项目 `ON DELETE CASCADE`；KR / 工作线 / 来源消息 `SET NULL`；责任席位 `RESTRICT`（席位只做逻辑停用，不物理删）。

### 状态机

```
queued ──依赖满足/事件──▶ active ──KR 交付提交──▶ waiting_validation
  ▲                        │                            │
  │                        ├─ 验证失败/交付退回 ────────▶ needs_rework ──(返工回交)──▶ waiting_validation
  │                        ├─ KR achieved ─────────────▶ done
  └── 手动恢复 ◀── blocked ◀─ 熔断：无会话/撤权/暂停/版本变更/预算/最大次数/投递失败 ──┘
终态：done / cancelled（所有者“停”）/ failed
```

- `blocked` 只能经 `resumeDelegation`（写 `delegation.resumed` 事件，受同一组闸门约束）回到 `queued/active`。
- 每次状态变化都写 `sf_delegation_transitions`；`followup_dispatched` 也有一条同状态转移记录证明"谁在第几次被真实投递"。

### 依赖（`depends_on_json`）

`[{ "kind": "kr" | "delegation" | "task" | "event", "ref": "...", "on": "...", "version"?: n, "satisfied"?: true }]`

- `kr` 依赖创建时自动钉住当时的 KR 版本；`on` 可为 `submitted` / `rejected` / `accepted` / `achieved`。
- `task` / `event` 依赖由 `signalDependencyReleased({kind, ref, on})` 写入 `delegation.dependency_released` 事件解除。
- 只有 `queued` 委托会因事实解除而唤醒；全部依赖满足才唤醒一次（`kr_submitted` 或 `dependency_released` 原因）。
- 验证方（`delegation.validation_failed` 的报告方）在验证失败后被复位为 `queued` 并重置其 KR 依赖的 `satisfied`，等待下一次提交再被唤醒复测。

## 3. 消费的事件与效果

只消费 `sf_events` 中以下可信事实（其余事件只推进游标；带 `payload.krId` 的事件都会先触发版本/退役护栏）：

| 事件 | 效果 |
|---|---|
| `project.kr_delivery_submitted` | KR 绑定的非终态委托 → `waiting_validation` + `evidence_ref=deliveryId`（旧/重复 delivery 忽略）；解除 `kr@submitted` 依赖 → 一次唤醒 |
| `project.kr_delivery_rejected` | 证据匹配的 `waiting_validation/active/queued` KR 绑定委托 → `needs_rework` + 唤醒责任会话（`kr_delivery_rejected`） |
| `project.kr_delivery_accepted` | 仅解除 `kr@accepted` 依赖；不替代 `kr_achieved` |
| `project.kr_achieved` | 版本匹配的 KR 绑定委托 → `done` |
| `project.kr_definition_edited` / `project.kr_reopened` / `project.kr_retired` / 任意带 `krId` 的事件 | KR 不存在/版本不一致/退役 → 受影响非终态委托 `blocked`（`KR_VERSION_CHANGED` 等），取消未投递槽位 |
| `delegation.validation_failed` | 目标委托（`targetDelegationId` 或 KR 下匹配 `waiting_validation` 且 `evidenceRef` 一致者）→ `needs_rework` + 一次唤醒；验证方复位 `queued`；晚到的旧 `deliveryId` 结论忽略 |
| `delegation.validation_passed` | 目标（非 KR 绑定）→ `done`；KR 绑定 → 仅置 `resumeState.validationPassed=true`，仍待所有者验收；验证方 → `done` |
| `delegation.timeout` | 责任会话一次超时唤醒（计 `attempts`/预算） |
| `delegation.dependency_released` | 按 `{kind,ref,on,version?}` 解除依赖 |
| `delegation.cancelled` / `delegation.resumed` | 所有者“停” / 恢复（`resetAttempts` 可选） |
| `project.membership_removed` | 对应 `to_membership_id` 的非终态委托 → `blocked`（`RESPONSIBLE_MEMBERSHIP_INACTIVE`） |
| `project.membership_session_bound` | 席位绑定的会话发生变化（含从无到有）→ `blocked`（`RESPONSIBLE_SESSION_CHANGED`），**绝不自动改绑** |
| `project.role_session_retired` | 责任会话被退役 → `blocked`（`RESPONSIBLE_SESSION_RETIRED`） |

引擎只为 4 个已有 KR 事件 payload 增加了 `krVersion` 字段（`submitted / accepted / rejected / withdrawn`），其余事件结构不变。

新增事件（由本切片的协调器自身写入，纯追加）：`delegation.created`、`delegation.followup_dispatched`、`delegation.validation_failed`、`delegation.validation_passed`、`delegation.timeout`、`delegation.dependency_released`、`delegation.cancelled`、`delegation.resumed`。全部走现有 `sf_events` 哈希链，无新审计旁路。

## 4. 幂等、乱序、重启

- **游标**：`sf_delegation_state.last_event_seq` 与状态变化/槽位写入在**同一 SQLite 事务**中提交（`store.runInTransaction`）。失败则游标不前进，下轮重试。
- **重复/重放**：`UNIQUE(delegation_id, event_key)`、每委托最多一个 open 槽位、状态守卫（`evidenceRef === deliveryId` 跳过；`needs_rework` 后再来失败结论不重复唤醒）共同保证不叠唤醒、不多发 prompt。把游标重置为 0 重放整个事件日志也不产生新唤醒（测试覆盖）。
- **延迟/乱序**：旧 `deliveryId` 的验证结论不作用于已替代的新交付；`project.kr_delivery_submitted` 只会接受 `supersedesDeliveryId` 链或 `createdAt` 更新的交付。KR 版本变更后，绑定旧版本的委托 `blocked`，钉在旧版本上的依赖不会被新版本事实解除。
- **离线重试**：投递返回可重试错误（`SESSION_CONTROLLER_UNAVAILABLE`、`MODEL_UNAVAILABLE`、`PROMPT_TIMEOUT` 等）时槽位回到 `pending`，`next_attempt_at = now + retryBackoffMs × tries`；`tries ≥ maxDeliveryTries`（默认 3）→ `failed` + 委托 `blocked`。干净失败的尝试不计 `attempts`、不扣预算。
- **崩溃/重启**：`pending` 槽位由下一次启动的 tick 投递一次；`delivering` 槽位（已交给宿主但可能已被接收）在下次启动被标 `uncertain` 并 `blocked`（`WAKEUP_OUTCOME_UNCERTAIN_ON_RESTART`），**绝不重投**（避免重复唤醒）。`attempts` 在 prompt 被宿主受理（`{ok:true}`）时才 +1 并扣预算；`DISPATCHER_DISPOSED` 归还原 `pending`。

## 5. 熔断与 fail-closed 闸门（投递前实时复查，不看创建时的快照）

1. `max_auto_followups`：`attempts ≥ max` → `blocked` `MAX_FOLLOWUPS_REACHED`。
2. `budget_ref`：预算不存在 → `BUDGET_REF_NOT_FOUND`；`used ≥ max` → `BUDGET_EXHAUSTED`；每次真实受理扣 1。
3. 项目不存在 / `status != 'active'`（paused、archived）→ `blocked`（`PROJECT_PAUSED` / `PROJECT_NOT_ACTIVE`）。
4. KR：缺失/跨项目/版本不一致/退役/已达成/非可行动生命周期 → `blocked`（`KR_VERSION_CHANGED`、`KR_RETIRED`…）。
5. 责任席位：不存在/`status != 'active'`/属别项目/属别工作线 → `blocked`；`membership.session_uid !== delegation.to_session_uid` → `RESPONSIBLE_SESSION_CHANGED`。
6. 责任会话：必须是同一 BOT、`host === 'dsh'`、非 `closed/lost`（→ 可重试 `RESPONSIBLE_SESSION_OFFLINE`）、有原生 `host_session_id`。**绝不回退到同 BOT 的其它席位、其它项目或其它会话。**
7. 无绑定会话的席位在创建时即被拒（`NO_BOUND_SESSION`）；`from_session_uid`/`from_membership_id`/`source_message_id` 均校验归属同一项目。

并发：`tick()` 单飞（同一时刻只有一个泵在跑，途中新到事件合并到下一轮）；存储写入用 `row_version` 乐观锁；SQLite 为单写者同步事务，prompt 只在事务提交后 `await`。

## 6. 宿主接入（`src/host/index.ts`）

- 构造：`M1DelegationsStore(storage.controlDb)` + `DelegationCoordinator({ store, promptSession: (p) => steeringDispatcher.promptSession(p), appendEvent: storage.appendEvent, autoWakeEnabled, logger })`，挂在运行时句柄 `handle.delegations`。
- 事件驱动：`storage.onEventAppended(listener)`（`SqliteStorage` 新增的 append 后观察者）；宿主只 `queueMicrotask(() => coordinator.tick())` —— 引擎在同步外层事务中写事件，微任务一定在外层事务返回（提交/回滚）之后运行，保证**先落账再投递**。
- 启动期对账：同 `outboxReconcileTimer`（`setTimeout 0`）里执行首次 `tick()`：先做 `delivering → uncertain` 恢复，再投递上一进程遗留的 `pending` 槽位。
- 兜底泵：`setInterval`（默认 2000ms，`unref()`）避免纯事件观察者遗漏（如离线重试到期、直接写库）。
- 关闭清理：`teardownServicesSync()` 清 interval、退订观察者、`coordinator.dispose()`（`tick()` 立即短路；进行中的 `promptSession` 失败时槽位归还原 `pending`）。
- 配置：`delegationAutoWake`（默认 true）、`delegationCoordinatorOnBoot`（生产默认 true，**`applyForTest` 默认 false**：测试手动 `await handle.delegations.tick()`，无后台定时器竞态）、`delegationTickIntervalMs`。
- 未在真实桌面 DSH 宿主重启验证前，live 生效一律视为 `unjudgeable`；本仓库只证明单测/合成 DB/构建产物层面。

## 7. 领域 API（系统调用；无 UI）

`handle.delegations`（`DelegationCoordinator`）：

- `createDelegation(input)` → `DomainResult<DelegationView>`（幂等；校验席位/会话/KR 版本/依赖/预算）
- `getDelegation(id)` / `listDelegations(filter)` / `listWakeups()` / `listTransitions(id)`
- `recordValidationOutcome({ delegationId, result, krId?, deliveryId?, targetDelegationId?, note? })`
- `recordTimeout(delegationId, note?)`、`signalDependencyReleased({ kind, ref, on, projectId? })`
- `cancelDelegation(id, reason?)`（所有者“停”）→ 取消未投递槽位
- `resumeDelegation(id, { resetAttempts? })` → `Promise<DomainResult<DelegationView>>`
- `tick()` → `{ eventsProcessed, wakeupsCreated, wakeupsDelivered, wakeupsFailed, blocked, completed }`

存储层：`src/storage/m1-delegations-store.ts`（`M1DelegationsStore`，已从 `lib/index.js` 导出）。
纯领域规则：`src/domain/delegations.ts`（类型、状态机表、依赖匹配、唤醒文案、幂等键）。

## 8. 残余 / 后续可扩展点（本切片明确未做）

- **自动建档**：在推进组明确点名派工 / 返工时由 dispatcher 自动 `createDelegation`（含"先写席位/委托再投递"的一体化改造）尚未接线；当前委托由系统 API 建立（测试即模拟系统调用）。
- **复杂 KR 绑定**：一个 KR 多人/多工作线的角色分工、任务树 `sf_*_tasks` 一级依赖、证据 `evidence_ref` 细粒度版本化与 `revalidation`。
- **前端展示**：原 `SessionLog` / 项目页行内"做什么 / 最近变化 / 等谁 / 下一步"展示与手动恢复/停止入口（零新增表单约束下的只读呈现）。
- **远端驻点**：`host !== 'dsh'` 的席位目前直接 `blocked`；远端投递协议未接。
- **预算来源**：当前只有 `sf_delegation_budgets` 的显式每引用上限；未接入 `sf_ai_budget` 的模型用量口径。
- **宿主 live 验证**：真实桌面 DSH 进程内的 `sessionController.prompt` 端到端唤醒仍 `unjudgeable`（单测用注入的 prompt 端口）。
- **自动重试退避**：固定线性退避（默认 500ms × tries）；无指数退避/抖动。

## 9. 验收与证据

- 单测/集成：`tests/delegations.test.ts`（7 个 Vitest 用例，合成临时 DB + 真实 `applyForTest` 引擎/迁移；覆盖最小样例、重放/延迟、隔离/撤权/无绑定、熔断、生产接线(事件观察者微任务 + 启动对账)、离线/重启/不确定投递、fresh/upgrade 迁移）。
- 构建产物套件：`scripts/verify-delegations.mjs`（经 `lib/index.js` 跑通 D1–D3；已登记进 `verify-all.mjs` 的 `SUITES`；ADR-2 合并时为 48 套件 / 108 门，Wave3 属性门禁并入后现状为 49 套件 / 110 门）。
- 计数同步：`build-artifact-check.mjs`（33 SQL / 39 文件）、`verify-all-selftest.mjs`（110 门）、`verify-w2-storage.mjs`、`verify-v26-perf.mjs`、`verify-v29-loop-closure.mjs`、`verify-v31-kr-governance.mjs`、`verify-v32-remote-station*.mjs`、`README.md`、`CONTRIBUTING.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT-LIBRARY.md`。
- 详见提交信息与回执；未实跑的门不宣称通过。
