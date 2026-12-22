# Companion 只读工具循环最小模块（Phase II P3，默认关闭）

日期：2026-12-23 · 本模块无新迁移、无新表（沿用已有 control v57/v58 的 grant 与 request 账本）

## 0. 状态与边界

本文记录 Companion 只读工具循环的**最小、默认关闭**模块：`src/app/companion-tool-loop.ts`，
配套 fake-LLM 单测 `tests/companion-tool-loop.test.ts`（44 个 `it`）。
2026-12-23 Phase II P3 接续补上 Host 可选接线（默认关闭）：`src/host/companion-v2-config.ts`
新增 `companionV2.toolLoop.enabled`（即 `companion-v2.json` 的 `toolLoop: { enabled: boolean }`，
缺省 false），`src/host/index.ts` 在同时显式开启时构造 `CompanionToolLoop` 并挂在可选句柄
`SuperfishRuntimeHandle.companionToolLoop`；配套 `tests/companion-tool-loop-host-wiring.test.ts`
（12 个 `it`）。详见 §5.1。

它把已经存在、尚未互相接线的积木接成一条可测的端到端链：

```
DSH AgentLoop / Tools → 只读 capability（superfish_system_status）
  → owner grant request → grant store → Gateway.executeWithOwnerGrant
  → tool result → final
```

**Phase II P3 接续已完成 Host 可选接线，但默认仍关闭。** `src/host/companion-v2-config.ts` 的
`CompanionV2EnabledConfig` 新增 `toolLoop: { enabled: boolean }`，缺省归一为 `{ enabled: false }`；
只有 `companion-v2.json` 根 `enabled:true` 且 `toolLoop.enabled === true` 时，`src/host/index.ts`
的 `bootRuntime` 才在既有 Companion V2 block 内用已有 `capabilityGateway` /
`capabilityGrantRequestService` / `capabilityRegistry` 调 `createCompanionToolLoop({ enabled: true,
... })`，并把实例挂在可选句柄 `SuperfishRuntimeHandle.companionToolLoop`。默认/缺省/false/整个 V2
未启用时**不调用 `createCompanionToolLoop`，句柄为 `undefined`，零构造零效果**。接线边界见 §5.1：
不调用 `installCompanionToolLoop`、不注册工具或 host hook、不改 agent setup、不增 route/UI、
不接 model/provider、也不自动启用任何 owner policy。现有 Companion 对话、Direct/V2 与
`streamLlmText` 的默认路径完全不变（未改 `llm-runtime-helper.ts`）。

**不接真实 provider / 不写生产。** 没有真实模型调用、网络、profile、生产 DB、真实 DSH 包导入；
测试全部是 `:memory:` SQLite + 脚本化 fake LLM + 内存里的 DSH 合约形状 harness。真实 rc.4
AgentLoop 的隔离证据仍以 [`experiments/p31-tool-loop-spike/REPORT.md`](../experiments/p31-tool-loop-spike/REPORT.md)
为准（本模块不改变其结论）。

复用的既有宿主内部积木（未改其行为）：

- `CompanionCapabilityGrantStore` / `CompanionCapabilityGateway.executeWithOwnerGrant()`（control v57，0042）
- `CompanionCapabilityGrantRequestStore` / `CompanionCapabilityGrantRequestService` + 5 条 owner route + 待确认 UI（control v58，0043）
- 唯一内建只读能力 `superfish:builtin.system_status.v1`（`registerCompanionBuiltinCapabilities`）及其固定安全 reader
  `readCompanionBuiltinSystemStatus`。

## 1. 模块 API（`src/app/companion-tool-loop.ts`）

```ts
export const COMPANION_TOOL_LOOP_TOOL_NAME = "superfish_system_status"; // 唯一模型可见工具名
export const COMPANION_TOOL_LOOP_SCOPE = "global:read";                  // 唯一 exact scope
export const COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS = 60_000;
export const COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS = 55_000;
export const COMPANION_TOOL_LOOP_DEFAULT_POLL_INTERVAL_MS = 20;

export function createCompanionToolLoop(options: CompanionToolLoopOptions): CompanionToolLoop | null;
export function installCompanionToolLoop(loop, host): () => void;  // 只调 host 的 register/on，不改宿主
```

`CompanionToolLoopOptions`：

| 项 | 含义 |
| --- | --- |
| `enabled` | **默认关闭闸门**：只有字面 `true` 才构造；其余（缺省/false/0/"true"）返回 `null`，且在任何 option 校验前就返回。 |
| `gateway` | `CompanionCapabilityGateway`（只调用 `execute` / `executeWithOwnerGrant`） |
| `grantRequestService` | `CompanionCapabilityGrantRequestService`（只调用 `submit` / `get` / `cancel` / `expireDue` / `redeemForToolCall`） |
| `registryStore` | 读 `resolveCapabilityPolicy`（live policy）；构造时校验 capability manifest |
| `invocationsStore` | 可选：预算预检读同一张 `sf_companion_capability_invocations` 的 `countExecutedInWindow` |
| `capabilityId` | 可省：默认从 registry 的 `superfish:builtin.system_status.v1` stableKey 解析 |
| `now` / `requestTtlMs` / `approvalTimeoutMs` / `pollIntervalMs` | 可注入钟与限（TTL 1..120000 默认 60000；宿主等待 1..120000 默认 55000；poll 1..5000 默认 20） |

`CompanionToolLoop` 的公开面（均为普通方法/只读字段，无 host import）：

- `tool` — DSH `ToolDefinition` 形状：`name: "superfish_system_status"`，`parameters` 是
  `{type:"object", properties:{}, additionalProperties:false}` 空对象 schema，`output.render`
  把 `CompanionToolLoopToolValue` JSON 化成一条 `{type:"text", text}`。
- `preExecute(exec, next?)` — 挂 `tools/pre-execute` 的 waterfall handler，返回
  `{kind:"allow"} | {kind:"deny", reason} | {kind:"ask", reason}`。
- `onApprovalRequest(req, next?)` — 挂 `approval/request` 的 waterfall handler，返回
  `allowed-once | rejected | cancelled | unavailable`。
- `restrictAgentTools(agentCtx)` — 在 agent `setup(agentCtx)` 里调用：转调
  `agentCtx.tools.restrict({ allow: ["superfish_system_status"] })`。工具必须注册在根/全局
  scope（`host.tools.register(loop.tool)`），因为 scope 自己的 `agentCtx.tools.register` 不被
  restrict 过滤。
- `listPendingApprovals()` / `pendingApprovalCount()` / `getDiagnostics()` / `dispose()`。
- `installCompanionToolLoop(loop, host)` — 便利接线：`host.tools.register(loop.tool)` +
  `host.on("tools/pre-execute", loop.preExecute)` + `host.on("approval/request", loop.onApprovalRequest)`，
  返回 disposer。**本批没有调用它**，只是给未来 host 接线的形状。

DSH 形状是本文件里的小型 structural interface（`CompanionToolLoopToolExecContext` 等，不是
`@deepseek-ai/*` 的 import）：`exec.name / exec.callId / exec.arguments / exec.agent.id /
exec.agent.session.id / exec.signal`，与 p31 Spike 实测的 rc.4 形状一致。

## 2. 一次 owner-confirm 工具循环的顺序

1. 宿主（未来）以 `ctx.agents.create(...)` 建 Companion agent，在 `setup(agentCtx)` 调
   `loop.restrictAgentTools(agentCtx)`；模型可见工具经 `tools.restrict` 只剩 `superfish_system_status`。
2. 模型（fake LLM）发 canonical `tool-call` block：`name: "superfish_system_status", arguments: "{}"`。
3. DSH tools pipeline 调 `tools/pre-execute → loop.preExecute`：
   - 名字不是唯一 allowlist → `{kind:"deny", reason:"TOOL_NOT_ALLOWED"}`（「allowlist 墙」，即使
     restrict 被绕过也到不了 handler）；
   - `exec.arguments` 不是空对象（模型伪造 capabilityId/scope/grantId/ownerConfirmed）→
     `{kind:"deny", reason:"UNEXPECTED_TOOL_ARGUMENTS"}`；
   - 读 `registryStore.resolveCapabilityPolicy(capabilityId, { scope: "global:read", now })`：
     `deny` → `{kind:"deny", reason:"CAPABILITY_POLICY_DENIED:<reasonCode>"}`；
     `auto_allowed`（allowAuto=true）→ `{kind:"allow"}`（走 §2.1）；
     `owner_confirm` → `{kind:"ask", reason: COMPANION_TOOL_LOOP_ASK_REASON}`。
   - 有 `invocationsStore` 时先做只读预算预检：`countExecutedInWindow >= maxCallsPerWindow` →
     `{kind:"deny", reason:"CAPABILITY_BUDGET_EXCEEDED"}`，**不向主人发新 request**。
4. DSH ApprovalService 收到 `ask` → `approval/request → loop.onApprovalRequest`：
   - 只对 `toolName === "superfish_system_status"`、有 `agent.id`/`agent.session.id`/`callId` 的
     请求处理；其他调 `next()`；缺身份 → `unavailable`；
   - `grantRequestService.submit({capabilityId, scope, callId, agentId, sessionId, ttlMs: requestTtlMs})`
     写**一条 pending request**。此刻 grant=0、invocation=0、handler=0。
   - 之后每 `pollIntervalMs` 读 `service.get(requestId).state`：`allowed` → 解析 `allowed-once`；
     `denied` → `rejected`；`cancelled`/`expired` → `cancelled`；`consumed` → `cancelled`；
     到 `expiresAt` → 先 `service.expireDue(now)`；到 `approvalTimeoutMs` → `service.cancel(...)`
     后 `cancelled`；`req.signal` abort → `service.cancel(...)` 后 `cancelled`。
5. 主人通过既有 owner 路由（`POST .../owner/requests/:requestId/allow`）→ `decideAsOwner(allow)`：
   同一 immediate 事务里 `pending→allowed` 并 `grantStore.issue(...)` 恰好一张单次 grant；明文
   grantId 只在 service 的内存 vault。**本模块从不调用 issue/decide**。
6. 桥看到 `allowed` 返回 `allowed-once` → DSH 记 `approval/decided: allowed-once` → ToolsService
   调 `loop.tool.execute(args, exec)`：
   - 再次验空对象 args（否则 `UNEXPECTED_TOOL_ARGUMENTS`）、name、agent/callId；
   - 先查 `callRecords`（`onApprovalRequest` 提交时按 `(sessionId, callId)` 记的 requestId）；
     没先走审批 → `OWNER_GRANT_REQUEST_MISSING`；已执行过同一 callId → `CALL_ID_REPLAYED`；
   - `grantRequestService.redeemForToolCall(requestId, {capabilityId, scope, callId, agentId, sessionId})`
     → 内部 `gateway.executeWithOwnerGrant(capabilityId, { scope, grantId, callId, agentId, sessionId })`
     → Gateway 的门 + `grantStore.redeem` 原子核销 → `started` 审计（`OWNER_GRANT`）→ 固定 safe
     reader（`readCompanionBuiltinSystemStatus`）→ `executed` 审计（`OWNER_GRANT`）→
     `executedVia: "owner_grant"`；
   - tool 返回 `{ ok: true, output: { service: "superfish", companion: "online", readOnly: true },
     executedVia: "owner_grant" }`；
   - DSH 组装 role=`tool` 的 canonical tool result；下一次模型请求看到它 → `final` 文本。
7. 失败路径：owner deny → `rejected` → DSH tool result `isError: true` → 假模型仍能收尾；
   超时/取消同；policy deny → `TOOL_NOT_ALLOWED`/`CAPABILITY_POLICY_DENIED:*` → `isError` 无
   Gateway 审计（审批层拒绝，不伪造 `ownerConfirmed`）。

### 2.1 允许的例外：allowAuto=true 的 auto 路径

`preExecute` 的 `auto_allowed` → `{kind:"allow"}` → `tool.execute` 调
`gateway.execute(capabilityId, { scope })`（不是 grant 通道）→ 审计 `AUTO_ALLOWED`，返回
`executedVia: "auto_allowed"`；不经 approval/request，无 request/grant。这是同一 owner 配置的
既有 auto 语义，权限同样只看 live policy 的 exact scope。

### 2.2 错误 / 拒绝映射（固定短码，绝不回显 raw 异常或原始参数）

| 场景 | 位置 | 结果 |
| --- | --- | --- |
| 非 allowlist 名（含 decoy、未知工具） | `preExecute` | `deny` `TOOL_NOT_ALLOWED`，handler 0 |
| 非空 args / 模型注入 capabilityId、scope、ownerConfirmed | `preExecute` + `execute` | `UNEXPECTED_TOOL_ARGUMENTS` |
| 无 agent 身份 | `preExecute` / `execute` | `NO_AGENT` |
| policy disabled / deny | `preExecute` | `CAPABILITY_POLICY_DENIED:<reasonCode>`，无 request |
| 预算用尽（有预检） | `preExecute` | `deny` `CAPABILITY_BUDGET_EXCEEDED`，无 request |
| 预算用尽（无预检，Gateway 兜底） | `executeWithOwnerGrant` | `CAPABILITY_BUDGET_EXCEEDED` + `budget_exceeded` 审计，handler 0（首次除外） |
| owner deny | approval bridge | `rejected` → DSH tool error → final |
| 请求过期 / approvalTimeout / AbortSignal | approval bridge | `cancelled` → DSH tool error → final |
| 同 callId 再来 | `onApprovalRequest` / `execute` | `rejected` / `CALL_ID_REPLAYED`，无新 request，handler 仍 0/1 |
| 同 grant 二次核销 | Gateway `redeem` | `GRANT_ALREADY_CONSUMED`，handler 仍 1 |
| 未审批直接 execute | `execute` | `OWNER_GRANT_REQUEST_MISSING` |
| 已 consumed request 再 redeem | `service.redeemForToolCall` | `GRANT_REQUEST_NOT_PENDING` |

## 3. 安全不变量（模块内硬约束，全部 fail-closed）

1. **唯一能力**：构造时 `registryStore.getCapability(capabilityId)` 的 `stableKey` 必须是
   `superfish:builtin.system_status.v1` 且 must be enabled + productionReady + host_gateway +
   read + idempotent + none_read；其他 capability 用 TypeError 拒绝（`G03`）。`capabilityId`
   从不来自模型参数。
2. **唯一工具名 / 空参数**：`COMPANION_TOOL_LOOP_TOOL_NAME` 是常量；`preExecute` 与 `execute`
   都拒绝非空对象（`UNEXPECTED_TOOL_ARGUMENTS`）；没有 capabilityId/scope/grantId/ownerConfirmed
   参数面。scope 固定 `global:read`。
3. **allowlist 双层**：`restrictAgentTools(agentCtx)` 调真实
   `agentCtx.tools.restrict({allow:["superfish_system_status"]})` 隐藏 inherited decoy
   （`E06`），`preExecute` 对任何非该名一律 `TOOL_NOT_ALLOWED`（`P01` / `E08`）。工具必须根
   scope 注册；setup 内不得自注册（restrict 不滤 scope 自身注册，Spike §4.5 已记）。
4. **不伪造 owner 确认**：本模块不调用 `executeOwnerConfirmed`，不存在 `ownerConfirmed:true`
   字面量；owner 同意只经 `decideAsOwner('allow')` 的 `grantStore.issue` → 单次 grant →
   `Gateway.executeWithOwnerGrant` 的原子 `redeem`。没有 route 新增、没有 submit route。
5. **一次性**：`callRecords` 按 `(sessionId, callId)` 记 request；`executedCallKeys` 阻止同
   callId 二次 `execute`（`CALL_ID_REPLAYED`）；`onApprovalRequest` 见已有 call 直接
   `rejected`；DB 层 unique、GrantStore 一 grant 一消费；`gateway` 预算/审计共享原表。
6. **预算**：`invocationsStore.countExecutedInWindow` 预检（只读）在 `ask` 前挡；不轻信、缺
   store 时仍有 Gateway 的 shared sliding-window 强制（`B01`），审计 `budget_exceeded`。
7. **超时/取消**：DSH `ApprovalService` 没有 timeout 语义（`ApprovalOutcome` 仅
   allowed-once/rejected/cancelled/unavailable）——超时是宿主包装：`approvalTimeoutMs` 到点
   `service.cancel`，请求 TTL 到点 `service.expireDue`，`req.signal` abort 立即 cancel；一律
   `cancelled`、未签 grant、handler 0（`A07`–`A09` / `E03`–`E04`）。
8. **最小泄漏**：错误只返回上述固定码；`listPendingApprovals` 只有 requestId/callId/agentId/
   sessionId/expiresAt（无 token）；`getDiagnostics` 只计数；不存原文/输出。
9. **`dispose()`**：清所有 timer、pending 变 `unavailable`；之后 preExecute 拒绝、approval
   `unavailable`（`A11`）。`installCompanionToolLoop` 返回的 disposer 会调用它。

## 4. 测试（`tests/companion-tool-loop.test.ts`，44 个 `it` / 6 个 describe）

| 组 | 编号 | 数量 | 覆盖 |
| --- | --- | --- | --- |
| 默认关闭/构造 | G01–G05 | 5 | 缺省/非 true → null；只接受 builtin system_status；默认 capabilityId；install 只注册 1 工具 + 2 钩子 |
| 唯一工具定义 | T01–T06 | 6 | 名字/schema/描述；render JSON；拒绝所有模型参数；未审批 execute；名不符/无 agent；空对象边界 |
| pre-execute gate | P01–P08 | 8 | 非 allowlist 名、非空 args、无 agent、policy deny、owner_confirm ask、auto allow、预算预检、无 store |
| approval/request 桥 | A01–A11 | 11 | next 透传、缺身份、首次 submit pending 零执行、allow、deny、owner cancel、TTL 过期为 cancelled、AbortSignal、approvalTimeout、同 callId replay、dispose |
| fake LLM 端到端 | E01–E09 | 9 | owner-confirm 全链（2 次模型、tool result、OWNER_GRANT 审计）、deny、timeout、cancel、allowAuto、tools.restrict 隐藏 decoy、注入参数、未知工具、canonical role=tool 消息 |
| budget / replay | B01–B05 | 5 | Gateway 预算兜底 budget_exceeded、CALL_ID_REPLAYED、consumed 再 redeem、grant 二核销、重复 callId → rejected |

「DSH AgentLoop/Tools」是测试里的内存 harness（`FakeDshToolLoop`）：按 rc.4 Spike 验证过的
文档语义模拟 `tools/pre-execute` 的决策链、`approval/request` 的 outcome 链、`tools.execute`
→ tool result → 下一次 fake LLM 请求 → final 文本；无真实包、无网络、无 provider。每例
`:memory:` SQLite 新建（真实 `ensureMigrations`），结束 close。

跑法：

```powershell
node scripts/typecheck.mjs
# 用本仓库的 vitest 工具链只跑本文件：
node <dsh-root>/node_modules/vitest/vitest.mjs run --root . tests/companion-tool-loop.test.ts
# 全量：node scripts/verify-vitest.mjs
```

本轮实测（Phase II P3 接续后）：`typecheck` PASS (0 errors)；`tests/companion-tool-loop.test.ts`
**44 passed (44)**；`tests/companion-tool-loop-host-wiring.test.ts` **12 passed (12)**；
`tests/companion-v2-config.test.ts` **21 passed (21)**。
本轮 gates：`build` + `build-artifact-check` PASS；`boundary-check` / `copy-lint` / `privacy-check`
/ `host-upgrade-check` 全 PASS；`verify-vitest` 114 files / 1817 tests PASS；`verify-all --only`
6/6 静态门 PASS（子集，非全量）。

## 5. 首版没做 / 留给接线（§5.1 已接续 Host 可选接线）

- **首版无 host 接线（§5.1 已补默认关闭的可选句柄）**：首版没有在
  `bootRuntime`/`companionV2Runtime` 构造、没有新 config 字段/开关读取器；§5.1 现在只补
  config 读取 + 可选对象构造 + `companionToolLoop` 句柄。仍没有
  `ctx.on("tools/pre-execute")` / `approval/request` 的真实注册调用、没有 `host.tools.register`。
- **无真实 DSH 包 import**：全部 structural；不声明已经跑过真实 rc.4 AgentLoop（P3.1 Spike
  的 13/13 是它自己的隔离证据，不能算本模块）。
- **无真实 provider / 生产 DB / 网络 / UI**：不写 control.sqlite；无迁移。
- **后续才能做**：把 loop 真正挂到 DSH tool/approval 事件与 agent setup（需要先定 session
  归属/隐藏契约）、补 prompt 文字与 owner 路由的 pending 展示联动、真 provider 小流量验收。
  这些不在 §5.1。

## 5.1 Phase II P3 接续：Host 默认关闭的可选接线（2026-12-23）

**配置（`companion-v2.json`，仅根 `enabled:true` 的文档才解析 `toolLoop`）**：

```json
{
  "enabled": true,
  "context": { "...": "原有字段不变" },
  "attempt": false,
  "toolLoop": { "enabled": true }
}
```

- `toolLoop` 可省略：归一为 `{ "enabled": false }`；`toolLoop: {}` 同为 false；`enabled` 只认
  boolean 字面 `true`。只有根 `enabled:true` 且 `toolLoop.enabled === true` 才构造。
- 非法文档 fail-closed：`toolLoop` 不是普通对象 → `invalid_tool_loop`；有未知键 → `unknown_key`；
  `enabled` 非 boolean → `invalid_type`，整份 enabled 文档 invalid、保持旧路径。根
  `enabled:false` 时不解析 `toolLoop`（随便写也仍 disabled）。
- 关闭（缺省/`toolLoop` 缺失/`enabled:false`/整个 V2 未启用）时 **不调用
  `createCompanionToolLoop`**，`SuperfishRuntimeHandle.companionToolLoop === undefined`，无对象、
  无写入、无计时器、无模型调用。
- 开启时 `bootRuntime` 在既有 `if (companionV2Config.enabled)` block 内、既有
  `capabilityGateway` / `capabilityGrantRequestService` / `capabilityRegistry` 建好后调
  `createCompanionToolLoop({ enabled: true, gateway: capabilityGateway,
  grantRequestService: capabilityGrantRequestService, registryStore: capabilityRegistry })`。
  复用现有实例，不新建 store，不传 `invocationsStore`（可省；Gateway 的滑动窗口预算仍兜底）。
  `companionV2Runtime.companionToolLoop` → 对外可选 `SuperfishRuntimeHandle.companionToolLoop:
  CompanionToolLoop`；`teardownServicesSync` 调它的 `dispose()`。
- **没有做**：没调用 `installCompanionToolLoop`；没有 `host.tools.register`、`tools/pre-execute`、
  `approval/request` 挂载；没改 agent `setup(agentCtx)` / `restrictAgentTools`；没增
  route/UI/迁移/环境变量；没接模型/provider；不自动启用 owner 配置（`listOwnerConfigs()` 仍
  `[]`，`preExecute` 默认返回 `CAPABILITY_POLICY_DENIED:DISABLED`）。这个句柄只是“宿主可达的
  对象”，不是已注入模型的工具环。
- 测试：`tests/companion-tool-loop-host-wiring.test.ts` 12 个 `it`（TLH01–TLH12）覆盖默认关闭
  零构造、显式 false、显式 true 的句柄可达/依赖是既有实例、默认 deny、owner 显式 allowAuto
  后的 shared Gateway 调用、owner_confirm ask、dispose、非法配置 fail-closed、default ask 不变、
  根 disabled 忽略、无新路由；`tests/companion-v2-config.test.ts` 增 C16–C21 共 6 个 `it`。
