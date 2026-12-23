# Companion 能力 owner 授权凭据（单次 grant）账本与 Gateway 入口（Phase II P3 生产化基础）

日期：2026-12-23 · control schema v57 · migration `0042_v57_companion_capability_grants.sql`

## 0. 状态与边界

本文只做 **宿主内部、默认未接线** 的生产化基础：持久单次 owner grant 账本
`CompanionCapabilityGrantStore`，以及 `CompanionCapabilityGateway.executeWithOwnerGrant()`。
**它还没有接任何模型 / provider / AgentLoop / 工具注册 / HTTP 路由 / UI / 环境变量。**没有
调用真实模型，没有改变现有 `execute()`、`executeOwnerConfirmed()` 或 owner-confirm route 的
任何行为。grant 只是宿主侧积木：将来的 owner 确认桥由可信宿主代码在真实 owner 明确确认后
签发，再把 token 交给宿主内部 Gateway；任何模型参数、HTTP body 或通用插件都拿不到签发或
核销能力。不要把本账本误读成“对话工具循环已开放”。

## 1. 为什么需要 grant

`executeOwnerConfirmed` 只接受布尔 `ownerConfirmed: true` 证据：这是「owner 刚刚点过确认」
的同一请求通道，不可以被模型循环反复复用。给未来工具循环的只是**一条凭证**：一次 owner
确认最多换一张，只能用一次、只对 `{capabilityId, scope, callId, agentId, sessionId}` 精确
匹配、很短 TTL。它把「怎么确认」与「怎么只执行一次」分开：

- 签发：仅可信宿主代码（未来 owner confirm 桥）调用 `CompanionCapabilityGrantStore.issue()`。
- 核销：仅宿主内部 `CompanionCapabilityGateway.executeWithOwnerGrant()` 调用
  `grantStore.redeem()`；无 route，无模型 tool，无自动回退。
- 不改变 `executeOwnerConfirmed`：旧通道的 `OWNER_CONFIRMED` 审计标记与行为原样保留。

## 2. 表结构（control v41 → v42）

新增表 `sf_companion_capability_grants`（`0042_v57_companion_capability_grants.sql`，纯增量；
同迁移只原地重建 invocation 审计的 insert guard，见 §6）：

| 列 | 约束/含义 |
| --- | --- |
| `seq` | `INTEGER PRIMARY KEY AUTOINCREMENT`，内部序号 |
| `id` | 非秘密账本记录 id，`cg_<ULID>`，`UNIQUE` |
| `token_hash` | `grt_` bearer token 的 SHA-256 小写 hex（64 位），`UNIQUE`。**绝不存明文 token** |
| `capability_id` | `cp_...` 能力 id，精确绑定 |
| `scope` | 1..128 的精确 scope token：不允许 `*`、`?`、空白；与注册表 scope 语法一致 |
| `owner_id` | 绑定的 owner id（只用 host 传入，不接受模型带） |
| `call_id` / `agent_id` / `session_id` | 可空；非空时 redeem 必须逐字相等 |
| `issued_at` / `expires_at` | 24 位 UTC ISO；`expires_at > issued_at` 且 TTL ≤ 300 秒 |
| `consumed_at` | 可空。仅 `consumed_at IS NULL` 的 `UPDATE` 能把它置为 now，即为唯一一次核销 |
| `outcome` | 只有 `issued` / `consumed` 两态，与 `consumed_at` 的 NULL 性及 `reason_code` 成对 CHECK |
| `reason_code` | `OWNER_GRANT_ISSUED` / `OWNER_GRANT_CONSUMED` |

约束/守卫（同迁移）：

- `CHECK`：scope 不通配（`instr(scope,'*')=0 AND instr(scope,'?')=0` 加字符类）、TTL
  `julianday(expires_at) <= julianday(issued_at,'+300 seconds')`、`consumed_at < expires_at`。
- `trg_sf_companion_capability_grants_insert_guard`：插入只能是 `issued`、`consumed_at IS NULL`。
- `trg_sf_companion_capability_grants_update_guard`：只允许一条完整的
  `unconsumed -> consumed` 转换（`outcome/reason_code/consumed_at` 变，其它任何列不变）；
  `OLD.consumed_at IS NOT NULL` 后任何 UPDATE 都被拒绝。
- `trg_sf_companion_capability_grants_no_delete`：DELETE 永远拒绝；无删除 API。
- 两个索引：`(owner_id, issued_at DESC, seq DESC)` 与
  `(capability_id, issued_at DESC, seq DESC)`。
- 不设 FK 到能力注册表（grant 是独立账本；是否存在/是否 enabled 由 Gateway 的真实
  `resolveCapabilityPolicy` 判断）。表行结构里没有 prompt/text/args/note/secret 字段；
  `token_hash` 是唯一和 token 有关的列，且安全 DTO 永远不包含它。

## 3. CompanionCapabilityGrantStore

`src/storage/companion-capability-grant-store.ts`，构造
`new CompanionCapabilityGrantStore(db, { ownerId, now?, newId?, newToken? })`（`now` 是
可注入 ISO 钟；`newToken` 只为测试）。`getBinding()` 返回 `{ownerId}`。

- `issue({capabilityId, scope, ownerId?, callId?, agentId?, sessionId?, ttlMs?, now?})
  → DomainResult<{grantId, id, issuedAt, expiresAt, ttlMs}>`
  - `grantId` 是 `grt_` + 32 随机字节 base64url（256-bit，明文仅此次返回一次）；
    DB 只写 `sha256Hex(grantId)`。默认 ttl 30000ms，允许 1..300000ms；`ownerId` 省略即 store
    bound owner，传入不同值 `GRANT_BINDING_MISMATCH`。
  - 非法 capability/scope/ttl/未知字段/缺字段 → `GRANT_INVALID`，零写。
- `redeem(grantId, {capabilityId, scope, callId?, agentId?, sessionId?, ownerId?, now?})
  → DomainResult<CompanionCapabilityGrantRecord>`
  - 在一个 `inImmediateTx` 里：按 token hash 读行 → 已消费 `GRANT_ALREADY_CONSUMED` → 到期
    （`now >= expiresAt`，区间 [issuedAt, expiresAt) 有效）`GRANT_EXPIRED` → owner / capability
    / scope / 非空 call/agent/session 任一不等 `GRANT_BINDING_MISMATCH` → 条件
    `UPDATE ... SET consumed_at=?, outcome='consumed', reason_code='OWNER_GRANT_CONSUMED'
    WHERE seq=? AND consumed_at IS NULL`，`changes===1` 才成功；否则 `GRANT_ALREADY_CONSUMED`。
  - 未找到 `GRANT_NOT_FOUND`；畸形参数 `GRANT_INVALID`；存储异常 `GRANT_STORAGE_FAILED`。
  - 被拒的 redeem **不消费**（可在 TTL 内用正确绑定重试）；一次成功核销不可逆，即使之后
    handler 抛错也不复活、不重试。并发同 grant 只有一个 `changes=1` 的赢家。
- `peek(id)` / `getGrant(id)` 与 `listGrants({capabilityId?, limit?, offset?})` / `list(...)`
  → 安全记录（`seq,id,capabilityId,scope,ownerId,callId,agentId,sessionId,issuedAt,expiresAt,
  consumedAt,outcome,reasonCode`）。只用列白名单 SELECT，**不含 `token_hash` 或任何 token**；
  limit 上限 200，按 seq 新到旧。

错误码（固定）：`GRANT_INVALID`、`GRANT_NOT_FOUND`、`GRANT_EXPIRED`、
`GRANT_ALREADY_CONSUMED`、`GRANT_BINDING_MISMATCH`、`GRANT_STORAGE_FAILED`。
所有 message 固定短句，绝不复制 raw 输入/异常，不打印 token。

## 4. Gateway 新入口：executeWithOwnerGrant

`CompanionCapabilityGateway.executeWithOwnerGrant(capabilityId, { scope, grantId,
callId?, agentId?, sessionId?, ownerId?, now? }): Promise<DomainResult<...Executed>>`

构造时可注入 `grantsStore`（须同 owner；不传则在 registry store 的 SQLite handle 上自建），
与 `invocationsStore` 的同 owner 检查一致。它**不是** HTTP route、模型工具或 capability 参数
入口；仅宿主可信代码能调用。没有新增 route / UI / env / 模型注册。

固定顺序（fail-closed）：

1. 校验 capabilityId、options 严格白名单：`scope/now/grantId/callId/agentId/sessionId/ownerId`；
   `ownerConfirmed`、`args` 等未知字段一律 `CAPABILITY_INVALID`（写审计前）。`grantId` 必须
   `grt_` 形。
2. 与 `executeOwnerConfirmed()` 完全相同的 capacity policy 门：未注册 `CAPABILITY_NOT_FOUND`
   无审计；`resolveCapabilityPolicy` deny → `CAPABILITY_DENIED`（审计 denied）零 handler；
   manifest 必须是 enabled+productionReady+read+idempotent+none_read+host_gateway（
   auto_allowed_candidate 下限）；handler 必须存在。write/egress/execute/destructive 和带
   副作用 read 都 `CAPABILITY_UNSUPPORTED` 且 grant 不消费。
3. 与两个旧入口共用同一 per-capability 串行队列和滑动窗口预算：`executed` 计数来自同一张
   `sf_companion_capability_invocations` 表。预算用尽 → 写 `budget_exceeded` 审计并返回
   `CAPABILITY_BUDGET_EXCEEDED`，**不核销 grant**，零 handler。
4. 以上全部通过后，`grantsStore.redeem(grantId, {capabilityId, scope, callId?, agentId?,
   sessionId?, ownerId?, now})` 原子核销（见 §3）。失败按固定码返回并写一条 `denied` 审计
   （`OWNER_GRANT_NOT_FOUND` / `OWNER_GRANT_EXPIRED` / `OWNER_GRANT_ALREADY_CONSUMED` /
   `OWNER_GRANT_BINDING_MISMATCH`），零 handler。**核销成功即终局**：后续 `started` 审计
   写失败 / handler 异常 / 输出被拒，grant 都已消费，不能重试同 grant。
5. 追加 `started` 审计（`reason_code='OWNER_GRANT'`）→ 调用 handler 恰好一次（不重试）→
   同旧路径输出校验 → 追加 `executed` 审计（`OWNER_GRANT`，仅 digest+字节数）。
   成功 DTO 的 `executedVia` 是 `"owner_grant"`（旧值 `"auto_allowed"` / `"owner_confirmed"`
   不变）。
6. 审计 reason whitelist 由 0042 原地重建 invocation insert guard：started/executed 允许
   `OWNER_GRANT`（新增），denied 新增 `OWNER_GRANT_*` 四码；原来的 `AUTO_ALLOWED` /
   `OWNER_CONFIRMED` / `OWNER_CONFIRM_REQUIRED` / 旧 denied 码原样。`OWNER_GRANT` 不可用于
   denied，`OWNER_GRANT_*` 不可用于 started/executed（trigger 拒）。

安全要点：

- **不能**由 `execute()` 的调用方传 `grantId` / `ownerConfirmed` 进入；两个旧接口的 options
  白名单没放宽，旧测试全绿。`executeWithOwnerGrant` 也不接受 `ownerConfirmed`。
- grant 只在所有旧门禁通过后才核销；因此 deny/budget/expired 等拒绝不会白白烧掉一张真凭据。
- 但一旦核销成功，即使 handler 失败也不退还；所以同一 grant 永远最多让 handler 进入 1 次。
- 核销到 `started` 之间若进程崩溃：grant 已消费，handler 不会执行两次——fail-closed。
- 所有 DTO/审计不包含 token/hash/scope/ownerId；`JSON.stringify` 结果不含 grantId。

## 5. 测试与验收

`tests/companion-capability-grant-store.test.ts`（42 个 it，全部临时 SQLite / fake handler）：
G01–G06 迁移/约束；S01–S20 store；W01–W16 Gateway 新入口。覆盖：manifest/版本、v41→v42
旧库保旧、CHECK 通配/TTL、insert/update/delete 守卫、OWNER_GRANT 审计 whitelist、issue/hash、
TTL、逐项绑定（owner/cap/scope/call/agent/session）、expired 边界、already-consumed、并发
单次、无 token 泄漏、write/egress 拒绝、预算、handler 失败后仍消费、旧 owner-confirm 不变。

跑法：

```powershell
node scripts/verify-vitest.mjs           # 全量 tests/*.test.ts
node scripts/typecheck.mjs
node scripts/build.mjs
node scripts/build-artifact-check.mjs
```

## 6. 未接线 / 不做什么

- **没有**模型工具循环、AgentLoop、provider 调用、系统提示改动、tool registry 注册；没有
  创建真实载体、grant token 的签发者或 owner UI。grant 只能由未来可信 owner 确认桥签发。
- **没有**新增 HTTP 路由或修改 `companion-tool-capabilities-routes.ts`；没有新 env 开关；
  默认构造 Gateway 只会在已有 control DB 上建本账本（迁移无条件随 v42 执行），旧入口永不
  读写 grant。
- **不**改 fork，不写生产数据、不调真实模型、不 commit。
- 后续（另案/另批）：owner 确认 → `issue()` 的生产桥（绑定 agentId/sessionId/callId）、真实
  tool-loop 接线、审批超时策略、grant 审计 retention 策略。本批仅提供可验证的账本 + 宿主
  Gateway 入口单元。
