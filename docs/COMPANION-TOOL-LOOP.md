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
... })`，并把实例挂在可选句柄 `SuperfishRuntimeHandle.companionToolLoop`；同一开关下还构造
`SuperfishRuntimeHandle.companionToolLoopRunner`（§5.3：真实 DSH AgentLoop 的 host runner）。
默认/缺省/false/整个 V2 未启用时**不调用 `createCompanionToolLoop`/runner，句柄为 `undefined`，
零构造零效果**。§5.1 只构造 loop 对象（不调用 `installCompanionToolLoop`、不注册工具或 host
hook、不改 agent setup）；§5.3 的 runner 在开启时才走 `ctx.agents.create` → agentCtx scoped 的
`tools/pre-execute` / `approval/request` → `sessionController.prompt` → `sessionController.wait` → `handle.dispose()`。
不增 route/UI、不自动启用任何 owner policy。现有 Companion 对话、Direct/V2 与
`streamLlmText` 的默认路径完全不变（未改 `llm-runtime-helper.ts`）。

**不接真实 provider / 不写生产。** 没有真实模型调用、网络、profile、生产 DB、真实 DSH 包导入；
测试全部是 `:memory:` SQLite + 脚本化 fake LLM + 内存里的 DSH 合约形状 harness。§5.3 runner 的
E2E 仍用 fake DSH AgentRegistry（不是真实 rc.4 包）；真实 rc.4 AgentLoop 的隔离证据仍以
[`experiments/p31-tool-loop-spike/REPORT.md`](../experiments/p31-tool-loop-spike/REPORT.md)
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

## 5.2 Phase II P3 配置面：「工具能力」页「对话工具循环（实验）」（2026-12-23）

`toolLoop.enabled` 不再只能手改 `companion-v2.json`：`CapabilityCenter` 顶部由
`src/client/companion/CompanionToolLoopConfigSection.tsx` 固定渲染「对话工具循环（实验）」区，
只经 owner 鉴权的配置路由读写同一个 `dataDir/companion-v2.json`。**默认仍关闭，不会自动开启；
不接 model/provider，不产生任何模型调用。**

**界面**（`CapabilityCenter.tsx` → `CompanionToolLoopConfigSection`）：

- 标题「对话工具循环（实验）」，状态 pill「已关闭（默认）」/「已开启」；正文明确
  `当前 toolLoop.enabled：false|true` 与「默认关闭、只有主人可配置」。
- 可编辑（Companion V2 已启用的有效文档）时显示开关；`checked = snapshot.enabled`。
  **开启必须二次确认**：先出现 `TOOL_LOOP_CONFIG_CONFIRM_TEXT`（「开启后会开启模型工具调用，
  可能消耗模型调用额度」），点「确认开启（可能产生模型调用）」才发出唯一一次
  `POST {enabled:true, confirm:true}`；「取消」零请求。关闭直接把 `{enabled:false}` POST，
  不再确认（关闭总是安全）。提交中 `busyRef` 单飞，双击最多一次 POST；无轮询、无自动重试。
- `companionV2` 为 `missing`/`disabled`/`invalid` 时 `editable:false`：不显示开关，只显示
  固定原因（invalid 只给 content-free `code`），**不会新建/修复配置文件**。
- `reloadRequired:true`（磁盘值 != 本进程启动时 `loadCompanionV2Config` 读到的值）显示
  「已保存的改动需要重启或重新加载 SuperFish 宿主后生效」。`bootRuntime` 只在启动时读一次
  `companion-v2.json`，**没有运行时热替换**（不构造新 loop）；保存落盘后重载宿主才会
  `createCompanionToolLoop`。`reloadRequired:false` 的已开启才是当前进程实际加载的值。

**owner-only 路由**（仍挂在 `tryHandleCompanionToolCapabilitiesRoutes`，整段先过
`ctx.requireOwner()`；非 owner 403 `OWNER_REQUIRED`）：

- `GET  /superfish/api/companion/tool-capabilities/tool-loop-config` →
  `{enabled, editable, companionV2:"enabled"|"disabled"|"missing"|"invalid", code, reloadRequired}`。
  纯读：不改文件，`cache-control: no-store`、`x-content-type-options: nosniff`。
- `POST /superfish/api/companion/tool-capabilities/tool-loop-config` body **严格白名单**
  `{enabled:boolean, confirm?:true}`：任何其他键/非 boolean → 400 `TOOL_LOOP_CONFIG_INVALID`；
  `enabled:true` 无 `confirm:true` → 400 `TOOL_LOOP_CONFIG_CONFIRM_REQUIRED`；`enabled:false`
  只需 `{enabled:false}`。成功 200 返回同一 snapshot（`reloadRequired:true`）。
  文档未启用/缺失/无效 → 409 `TOOL_LOOP_CONFIG_UNAVAILABLE`（不创建/不改字节）；
  写失败 → 500 `TOOL_LOOP_CONFIG_WRITE_FAILED`。无 actor/ownerId/approvedBy 等字段可传。
- 无 `companionToolLoopConfigService` 依赖时旧行为 404 `COMPANION_CAPABILITY_DISABLED`。

**持久化（`src/host/companion-tool-loop-config.ts`，`CompanionToolLoopConfigService`）**：只在既有
**有效且 `enabled:true`** 的 `companion-v2.json` 上改 `toolLoop.enabled`（其余字段原样）；
写前用 `parseCompanionV2ConfigText`（自 `companion-v2-config.ts` 的 `loadCompanionV2Config`
拆出的同一套严格校验）对**完整候选文档**再验一遍，非法即 `TOOL_LOOP_CONFIG_INVALID` = fail-closed；
同值不写（no-op）；写盘用同目录临时文件 + `renameSync` 原子替换（0600，失败清理临时文件）。
服务在 `bootRuntime` 里随 `dataDir` 无条件构造（只读读文件，无计时器/无 DB/无模型调用），并在
`routeDeps.companionToolLoopConfigService` 注入；`SuperfishRuntimeHandle` 的
`companionToolLoop` 语义不变（仍只在启动加载到 `toolLoop.enabled:true` 时构造）。

**测试**：`tests/companion-tool-loop-config-routes.test.ts` 19 个 `it`（TLC01–TLC19：GET 快照/
default-off/三段状态/owner gate/header；POST 确认/白名单/类型/403；成功 enable→host loader 读到
true、disable、reloadRequired、missing/invalid fail-closed、no-op、no-store/nosniff、malformed）；
`tests/companion-tool-loop-config-ui.test.ts` 14 个 `it`（TLU01–TLU14：默认关闭、状态、不可编辑、
二次确认文案、确认 POST、取消零请求、关闭、失败安全文案、双击单飞、GET 重试、reload 提示、
转义、CapabilityCenter 集成）。既有 `tests/companion-tool-capabilities-ui.test.ts` /
`tests/companion-capability-grant-request-ui.test.ts` 的 fetch fake 只补该新 GET 的默认 200 分支。

## 5.3 P3 真实 provider 工具循环 host runner（2026-12-23）

新增 `src/host/companion-tool-loop-runner.ts`（全部 structural interface，无 `@deepseek-ai/*`
import、无网络、无 provider 客户端）：把已有 `CompanionToolLoop` 挂到真实 DSH `ctx.agents.create`
的 agent scope 上，补上 §5.1 明说「没有做」的 host 接线。**默认仍关闭**：只在
`companionV2.enabled === true && companion-v2.json toolLoop.enabled === true` 时，`bootRuntime` 的
Companion V2 block 才在 `companionToolLoop` 之后 `createCompanionToolLoopRunner({enabled:true,
loop, getAgents, llm: dynamicLlm, agentDefaultModel: dynamicDefaultModel})`；挂在可选句柄
`SuperfishRuntimeHandle.companionToolLoopRunner`（`CompanionV2Runtime.companionToolLoopRunner`
同字段），`teardownServicesSync` 先 `runner.dispose()` 再 `loop.dispose()`。关闭/缺省/false 时
runner 为 `undefined`：无 agent、无 hook、无模型调用。**没改 UI、没增 route**。§5.4 追加了
Direct 对话入口的最小 dispatch 接线（同一开关、默认关闭）；见 §5.4。

**一个 turn**（`runner.runTurn({text, signal?, sessionId?, timeoutMs?})`）：

1. 预检（任一失败固定短码，不抛 raw 异常）：`disposed → TOOL_LOOP_RUNNER_DISPOSED`；并发 →
   `BUSY`（**单飞**，同一 runner 同时只允许一个 turn）；空文本 → `INVALID_INPUT`；无
   `agents.create` → `AGENTS_UNAVAILABLE`；`loop.peekPolicy()`（只读）→ `deny` →
   `CAPABILITY_POLICY_DENIED:<reasonCode>`，`auto_allowed` → **`TOOL_LOOP_RUNNER_AUTO_ALLOWED_REFUSED`**，
   `budgetExhausted` → `CAPABILITY_BUDGET_EXCEEDED`。`peekPolicy()` 是新增在
   `CompanionToolLoop` 上的只读快照（`outcome/reasonCode/autoAllowed/budgetExhausted`），不写
   request/grant/invocation/audit；权威门仍是 preExecute。
2. 选路：`selectCompanionModelRoute({agentDefaultModel, modelRef})`（复用 live
   `dynamicDefaultModel.currentSelection()`，或显式 `provider/model` modelRef）→ 无 route
   `MODEL_ROUTE_UNAVAILABLE`；`llm.isModelInCatalog` 返回 false → `MODEL_NOT_IN_CATALOG`；
   lookup 抛错 → `MODEL_LOOKUP_FAILED`。默认 selection 的 `reasoningEffort` 原样带进
   `agentOptions`。
3. `agents.create({ sessionId, agentOptions: {provider, model,
   reasoningEffort?}, setup(agentCtx, agent) { ... } })`，`setup` 里**只在该 agent 的 scoped
   agentCtx** 上（**不传 `meta.origin: "subagent"`**：DSH 按 `session.header.origin === "subagent"`
   把会话归 subagent 路由（`hasApiSessionSubagentOwner`），`sessionController.prompt` 的 ordinary Session
   域会以 `session/agent-busy` / "use subagent delivery for this child session" 拒绝）：
   `agentCtx.tools.restrict({ allow: [] })`（隐藏**全部** inherited DSH 工具；空
   allow 是合法 restriction，own registration 不受影响）→
   `agentCtx.tools.register(loop.tool)`（不外泄到 root；别的 DSH agent 看不见）→
   `agentCtx.on("tools/pre-execute", guardedPreExecute)` →
   `agentCtx.on("approval/request", loop.onApprovalRequest)` →
   `agentCtx.systemPrompt.section({name:"superfish:companion-tool-loop", text:...})`。
   **不在 root ctx.on(...) 挂任何全局 hook**（全局 `preExecute` 会把其他 DSH 会话的工具全墙掉）。
4. 真实 DSH 的 Agent 只有 `{readonly id}`，没有 followup/whenIdle/session.readEvents；改走
   `ctx.sessionController`（可选注入 `sessionController` / live `getSessionController`）：
   `sessionController.prompt({requestId: randomUUID(), sessionId, mode:"queue",
   content:[{type:"text",text}]}, signal)` → `sessionController.wait({sessionId, timeoutMs}, signal)`
   （默认 `turnTimeoutMs` 120000，最大 300000；`timeoutMs` 可逐次覆盖）。`wait.reason` 为
   `idle` 才算成功（`timeout` → `TOOL_LOOP_RUNNER_TURN_TIMEOUT` 并 `sessionController.cancel`，
   `input-required` = 审批等待中，sleep 100ms 后继续 wait 直到 owner 答复或 deadline，其它 → `TOOL_LOOP_RUNNER_TURN_FAILED`；
   signal abort → `TOOL_LOOP_RUNNER_ABORTED`）→ 取 `output.records`（可为 `{type:"event",event}`
   包裹，newest-first 按 seq 还原时间序）交给现有 `readAssistantText`：取最后一条非空
   `assistant/message` 的 text blocks 为 `text`，数 `tool/call`（及 assistant content 的
   `tool-call` block）为 `toolCalls`，`turn/end.reason.kind !== "completed"` →
   `TOOL_LOOP_RUNNER_TURN_INCOMPLETE`；成功返回 `{ok:true, text, sessionId, toolCalls}`。
   `sessionController` 缺失 → `TOOL_LOOP_RUNNER_SESSION_CONTROLLER_UNAVAILABLE`（不建 agent）。
5. `finally` **一定** `await handle.dispose()`（成功/失败/超时都走，恰一次）；`runTurn` 的
   `diagnostics` 只计数（turns/failures/timeouts/aborts/activeTurns）；可选 `onDiagnostics?: (code) => void`
   只在 `fail()` 收到固定失败码（host 接 `ctx.logger?.warn?`，不记正文）。

**不绕过 auto_allowed 的两道闸**：`guardCompanionToolLoopPreDecision(decision)` 把
`CompanionToolLoop.preExecute` 唯一的 `{kind:"allow"}`（= live policy `auto_allowed`）改为
`{kind:"deny", reason:"TOOL_LOOP_RUNNER_AUTO_ALLOWED_REFUSED"}`；turn 预检的 `peekPolicy()`
同样在 `auto_allowed` 时直接拒绝、不建 agent（策略可能在 turn 中间被改，所以两道都要）。
**runner 只在 `owner_confirm → approval/request → grantRequestService.submit → owner 路由 allow
→ grantStore.issue → redeemForToolCall → Gateway.executeWithOwnerGrant` 这条链上执行**；
从不调 `gateway.execute`（auto 入口）、从不调 `executeOwnerConfirmed`，没有
`ownerConfirmed:true` 字面量。`allow_auto=1` + `allowed_scopes` 含 `global:read` 的配置会被
拒绝（要 owner_confirm 先把 `allowAuto` 设 false，allowedScopes 显式含 `global:read`）。

**预算预检**：`bootRuntime` 现在显式建**一个** `CompanionCapabilityInvocationStore` 并同时传给
`CompanionCapabilityGateway({invocationsStore})` 与 `createCompanionToolLoop({invocationsStore})`
（之前两者都没传，loop 的 preExecute 预算预检为空）。因此 `preExecute` 在 `ask` 前就按同一个
sliding window `countExecutedInWindow` 判 `CAPABILITY_BUDGET_EXCEEDED`（不写新 request）；Gateway
仍是事后兜底。**TTL ≤ 60s**：沿用 `COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS = 60000` 与
`COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS = 55000` 的默认，不再放大；runner 的 turn timeout
不是审批 TTL。空 args / 唯一只读 `superfish_system_status` 原样由 loop 的 `preExecute` +
`tool.execute` 把守（`UNEXPECTED_TOOL_ARGUMENTS` / `TOOL_NOT_ALLOWED`）。

**测试**：`tests/companion-tool-loop-runner.test.ts` 45 个 `it`（R01–R45）— 默认关闭/构造
（R01–R05）、预检门（R06–R15）、owner-confirm 全链（R16–R26：restrict 只留一工具、allow 前
handler=0/invocations=0/pending=1、allow 后 tool result JSON、OWNER_GRANT 两个审计同
attemptId、dispose、system prompt、modelRef/reasoningEffort）、负例（R27–R35：deny/timeout/
abort/伪造 args/其他工具名/预算/中途 allow_auto 仍拒）、scoped 隔离与超时（R36–R40：普通
DSH agent 仍见 inherited 工具、无 root 全局 handler）；R41–R45 覆盖真实 sessionController 的
prompt→wait→output.records→assistant text、无 followup 调用、缺失 fail、timeout→fail、
input-required/failed→fail。全是内存 fake DSH AgentRegistry +
scripted fake LLM + `:memory:` SQLite，无 `@deepseek-ai/*`、无网络、无 provider。
`tests/companion-tool-loop-host-wiring.test.ts` 增 TLH13–TLH21（共 21 个 `it`）：默认无
runner、开启时 runner.loop 就是同一个 loop 实例、`disposeAsync` 处置 runner、显式 false 无
runner、`getSessionController` 注入/晚挂载/缺失 null/默认关闭不构造；TLH04 改断言
`invocationsStore` 已传入。**本轮没跑真实 provider、没改生产
`companion-v2.json`/control.sqlite、没新增 capability/迁移。**

## 5.4 P3 真实 provider 工具循环 Direct 对话 dispatch（2026-12-23 追补）

§5.3 的 `runTurn()` 原先没有生产调用方（最终审查 RISK）。本轮把最小真实调用接到 Direct 对话的
**共用 seam** `askContextV2`（`src/app/companion-inquiry.ts`；`/superfish/api/companion/ask` 的
`home.ask`、`/v1/chat` 的 `chat` 回调、`/v1/chat/stream` 的 `startStreamingAsk` 都经过这里）。
**门槛不变且默认关闭**：只有 `companionV2Config.config.toolLoop.enabled === true` 且
`companionToolLoopRunner` 已构造（同一 literal switch）时，`src/host/index.ts` 的 `contextV2`
字面量才展开 `toolLoopRunner: companionToolLoopRunner`；否则字段缺失，原路径逐字节不变。

**dispatch**：`askContextV2` 完成既有 route/catalog 校验并 `hooks.beforeStream(route)`（attempt →
`sent`）后、调用 `streamLlmText` 前，若 `contextV2.toolLoopRunner` 存在则先调
`runner.runTurn({ text: input.text, signal, sessionId? })`。`ok:true` 且文本经既有 `modelAnswer`
校验后作为 `CompanionReply` 返回（`model = provider/model`，sources = 既有 context sources，
并发 `observeModelRun` 一条 direct/stop observation），走原 `commitTurn → attempt finalize →
stream final` 路径；**不再调 streamLlmText**。任何非成功（`ok:false`、抛异常、输出不可用）都
`return null` 原样落入既有 `streamLlmText` 兜底（attempt 保持 `sent` 后由现有失败安全路径结算），
绝不外抛 raw 异常/文本。attempt 存在时 `HomeService.askCore` 只把已校验的 `input.requestId`
经 `contextV2.toolLoopRequestId` 传给 `companionToolLoopSessionId(requestId)`（sha256 前 24 hex，
`sf-companion-tool-loop-...`）作 runner sessionId；无 runner 时不改 contextV2 对象。

**测试**：`tests/companion-tool-loop-dispatch.test.ts` 16 个 `it`（TLD01–TLD16，全 mock
runner）：无 runner 原路不变（01）、ok 成功不调 streamLlmText（02）、requestId→sessionId
mapping（03）、ok:false/throw/空文本均兜底（04–06）、local 短路不调 runner（07）、replay 只
调一次（08）、attempt ledger 成功/失败兜底（09–10）、startStreamingAsk 成功/失败（11–12）、
observeModelRun（13）、host boot + `/superfish/api/companion/ask` 的 enabled/disabled/失败
兜底（14–16）。`node scripts/typecheck.mjs` PASS；新文件 16/16 PASS；6 个既有
tool-loop/context-v2/attempt/stream 回归 153/153 PASS。无真实 provider 调用。
