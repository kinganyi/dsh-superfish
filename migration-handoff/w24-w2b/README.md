# W2-B（能力治理 / 伙伴三段建档 / 异步转发）迁移交接

**本批没有新增 SQL 迁移**（未改 `src/storage/migrations/`，无需 `build-artifact-check` 改动）。

- `src/app/capabilities/budget-reservation.ts` — 进程内同步预算预留台账（JS 单线程同步段即原子），
  不外写数据库；网关默认每个实例一份，跨网关共享时把同一个 `BudgetReservationLedger` 实例注入
  `CompanionCapabilityGatewayOptions.budgetReservations`。
- `src/app/provisioning/partner-saga-service.ts` — 三段 Saga 的状态台账是内存对象（plan 草稿、
  步骤、回执、未清资源），不写 `sf_*` 表，也绝不插 `superfish-managed` 假行。
- `src/app/forward-service.ts` 的 `deliverAsync` 回执按 `requestId` 存在实例内存中，幂等去重；
  原同步 `submit()` 与 `sf_forward_records` 表不变。

若后续要把预算预留或 Saga 台账做成跨进程持久化，可评估用现有 `sf_*` JSON 字段或另提新编号
（本批不占号）。本批未新增任何 DDL。

## 现状锚点（基线 81ba325，已修）

- `src/app/companion-capability-gateway.ts:602-611` `withCapabilityQueue`：`Map<capabilityId,
  Promise<void>>` 的 Promise 尾链串行；`execute`（626）、`executeOwnerConfirmed`（649）、
  `executeWithOwnerGrant`（680）、`executeTicketAuthorized`（716）与 `authorizeAndExecute`（745）
  都把包含 `await handler(...)` 的整个 `executeQueued` 包在链里 → 一个慢 handler 卡住同能力
  后续所有入口（含已获批票据）。现改为：预算判定 + 预留是 `executeQueued` 内的同步临界区，
  handler 在锁外执行；无预算的并发不受影响，同预算靠 `BudgetReservationLedger` 的
  `used + activeUnits + units <= capacity` 防超卖。
- `ForwardServiceOptions.promptSession/deliverPeer`（原 88-90）为 `void` 同步回调；
  `submit()`（原 307-446）的投递在 `inImmediateTx` 内 fire-and-forget。新增 `deliverAsync`
  不改变原 `submit()` 签名，`deliverPort` 可返回 Promise 或真实结果。
