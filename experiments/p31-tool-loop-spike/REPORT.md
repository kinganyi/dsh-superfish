# P3.1 隔离实验报告：fake LLM → 真实 DSH AgentLoop → 真实 SuperFish Gateway

生成时间：2026-12-22 15:44:38 +08:00（`report.json.generatedAt = 2026-12-22T07:44:38.733Z`）  
结果：**13/13 场景 PASS，`allPassed=true`，两个运行/校验命令退出码均为 0**  
结论边界：**隔离机制 GO；生产接线 NO-GO**。owner-confirm 已真实到达
`CompanionCapabilityGateway.executeOwnerConfirmed(...)` 并产生真实 `OWNER_CONFIRMED` 审计；
但单次 grant 的签发/核销仍在 Spike 宿主，真实 Gateway 尚无 grant API，不能据此宣称生产可用。

产物：[`report.json`](./report.json)（机器证据）、[`last-run.log`](./last-run.log)、
[`README.md`](./README.md)；runner 与 `verify-report.mjs` 在本目录。

## 1. 实际运行命令与环境

```powershell
& 'I:\app\dsh-superfish\experiments\p31-tool-loop-spike\run-spike.ps1'
# exit 0；全部 13 个场景 PASS；allPassed=true

$env:ELECTRON_RUN_AS_NODE = '1'
& 'I:\app\DSH-Home\app\DeepSeek Harness.exe' `
  'I:\app\dsh-superfish\experiments\p31-tool-loop-spike\verify-report.mjs' 2>&1 | Out-Host
# verify-report: PASS (13/13 scenarios, allPassed=true)；exit 0
```

- 宿主方式：Windows x64；Electron 44.11.5 / Node 24.22.3，Electron 以
  `ELECTRON_RUN_AS_NODE=1` 运行；直接加载安装版 `@deepseek-ai/*` `0.3.0-rc.4`（`app.asar` 内
  public packages），并直接 import 仓库真实 TypeScript 模块（Node 24 type stripping）。
- 未执行 `pnpm install`，未生成锁文件/安装包，未改 `src/`、`tests/`、package/scripts/
  migrations/生产数据，未 commit。
- 所有场景只使用临时 SQLite（本实验 `.runtime/run-<unique>/sqlite/` 下每次新建，真实
  `ensureMigrations` 迁移，结束关闭并删除）、内存 DSH session store（未挂持久化 backend）、
  假 `LlmAdapter`、临时 `DSH_HOME` 与本机进程内调用；没有真实 provider、网络、生产 DB、
  UI、外部 MCP/skills/AGENTS。
- 最终 `DSH_HOME` 清理前观察到的文件列表为 `[]`；11 个临时 SQLite 均删除，`.runtime` 已移除；
  runner 通过 `verify-report.mjs` 复核所有关键计数与审计行。

### 迁移版本说明（与任务书 v33 的差异）

任务书要求“临时 SQLite 迁到最新 v33”。实测仓库控制迁移头已高于 v33：开始时已有
`0034_v49`、`0035_v50`；末次复跑期间另有并行未提交的
`0036_v51_companion_forgotten_messages.sql`，因此真实 `ensureMigrations(db,'control')` 将全新
临时库迁到 **v36（36 个迁移，WAL + foreign_keys ok）**。其中必须的
`0030_v45_companion_capability_registry.sql`、
`0032_v47_companion_capability_invocations.sql`、
`0033_v48_companion_capability_owner_confirm.sql` 均已逐项应用并记入 `sf_migrations`。
本 Spike 不使用 0034–0036 的新表，但遵守真实迁移器的当前 head，没有回退/修改迁移文件。

### 工作树范围说明

本 Spike 的写操作仅在 `experiments/p31-tool-loop-spike/`（新增文件与运行产物；临时
`.runtime` 已清理）。任务开始时 `git status --short` 为空；实验期间其他并行工作使
`src/`、`tests/`、`scripts/` 出现修改并新增未提交的 `0036_v51...sql`。这些不是本 Spike
写入或覆盖的，最终 `git status` 不再只有本目录，不能把那些外部改动计作本实验范围。

## 2. 真实 / 测试替身边界

**真实加载并执行**

- DSH：Cordis、`dsh-llm` runtime、`dsh-session-store`、`dsh-session-data-persisted`
  （无持久化 backend，仅内存）、`dsh-session-projection`、`dsh-system-prompt`、
  `dsh-user-approval`（`ApprovalService`，policy `ask`）、`dsh-tools`、
  `dsh-tool-registry-native`、`dsh-agent`、`dsh-agent-loop`、`dsh-token-meter`。
- SuperFish：`CompanionCapabilityGateway`、`CompanionCapabilityRegistryStore`、
  `CompanionCapabilityInvocationStore`、`readCompanionBuiltinSystemStatus`、
  `registerCompanionBuiltinCapabilities`、`ensureMigrations`/`verifyMigrations`、
  `openSqlite`（`node:sqlite`）。
- 模型可见的**唯一**能力工具 `superfish_system_status`，固定映射到真实内建能力
  `superfish:builtin.system_status.v1`；工具 body 不直接调 reader，只调真实 Gateway。
  Gateway 的 handler 才调用真实 `readCompanionBuiltinSystemStatus`（外面仅加计数 spy）。

**测试替身（不得混称真实）**

- 假 LLM：脚本化 `LlmAdapter`，发射 canonical `block-start`/`tool-call-delta`/
  `block-end(tool-call)`/`finish(tool-calls)`，捕获 `GenerateOptions`，没有 provider/网络代码。
- 固定系统提示、工具定义、根作用域隐藏 decoy 工具（write/egress）、未知工具名。
- 测试 owner mediator：模拟主人 `allow`/`deny`/timeout；timeout 是 mediator 自己的计时器。
- `trusted-grant-vault.mjs`：**Spike 宿主自己的**内存单次 grant 账本，不是仓库 Gateway API。
- 直连 Gateway 负例里的 write/egress 清单是临时 DB 内的负向 fixture，仅由直接 Gateway 调用
  验证拒绝；从未注册为模型工具，生产代码也不认识它们。

## 3. 逐项结果（`report.json.results`）

| 场景 | 结果与关键机器证据 |
|---|---|
| `owner-confirm-normal`（e2e） | **PASS**。假模型恰 2 次；owner 决定前：tool body 0、Gateway attempt 0、审计 0 行、reader 0、pending 1、grant 0。allow 后：tool body 进入 1 次、真实 reader 1 次；真实 Gateway 审计恰两行 `started` + `executed`，均为 `OWNER_CONFIRMED`、同 `attemptId`、`resultBytes=60`、`hasResultDigest=true`；工具结果返回 `{"ok":true,"output":{"service":"superfish","companion":"online","readOnly":true},"executedVia":"owner_confirmed"}`；第二请求角色 `system,user,assistant,tool`，最终文本 `P31_OWNER_FINAL_OK`。真实 DSH session 有 `approval/asked` 与 `approval/decided: allowed-once`，`turn/end: completed`。相同 `callId` 再走真实 tools 管道：`Error: CALL_ID_REPLAYED`，handler 仍 1、audit 仍 2 行、owner 请求仍 1；同一 grant 再核销：`GRANT_ALREADY_CONSUMED`。 |
| `auto-allowed-normal`（e2e） | **PASS**。allowAuto=true；假模型 2 次；owner 请求 0、grant 0；真实 reader 1 次；真实 Gateway `execute()` 成功；审计两行 `started`+`executed` 均为 `AUTO_ALLOWED`；工具结果 `executedVia:"auto_allowed"`；最终 `P31_AUTO_FINAL_OK`；无 approval 事件。 |
| `approval-denied`（e2e） | **PASS**。pending 时 handler/reader/audit/grant 均 0；测试 owner deny 后 DSH `approval/decided: rejected`，工具结果为 `isError:true`（`the user rejected tool ...`），最终文本 `P31_DENIED_FINAL_OK`。Gateway 未收到调用，所以 Gateway 审计 0 行（不是伪造 denied；真实 `approval_required`/`denied` 审计由直连负例另行覆盖）。 |
| `approval-timeout`（e2e） | **PASS**。测试 mediator 180ms 超时；DSH 收到结果 `cancelled`（ApprovalOutcome 无 timeout）；handler/reader/Gateway attempt/audit/grant 均 0；工具结果 error（`...cancelled`），假模型第二请求收尾 `P31_TIMEOUT_FINAL_OK`。**明确：DSH `ApprovalService` 本身没有 timeout 配置/outcome，这是测试 mediator 模拟。** |
| `approval-cancel-mid-flight`（e2e） | **PASS**。pending 时 handler 0、audit 0；`agent.cancel({kind:'user'})` 后 `whenIdle`→idle；DSH `approval/decided: cancelled`；grant 0、Gateway 0、handler/reader 0；假模型只调 1 次；工具结果 `isError:true` `Error: tool call aborted before dispatch`；`turn/end` 为 `aborted/user`。 |
| `cancel-hung-stream`（e2e） | **PASS**。挂起的假模型流收到 cancel 后 `whenIdle`→idle；adapter 1 次、无 tool-call/tool-result、handler 0、Gateway 0、audit 0、`turn/end: aborted/user`。 |
| `budget-exhausted-second-call`（e2e） | **PASS**。owner-confirm，预算 `maxCallsPerWindow=1, windowSeconds=60`；假模型 3 步（两次 tool-call + final）。tool body 进入 2 次，但**真实 reader 仅 1 次**：第一次 executed，第二次真实 Gateway 返回 `CAPABILITY_BUDGET_EXCEEDED` / `BUDGET_EXCEEDED`；审计 3 行 `started, executed, budget_exceeded`（前两行 `OWNER_CONFIRMED`）；`countExecutedInWindow=1`；第二工具结果为 `Error: CAPABILITY_BUDGET_EXCEEDED`，最终 `P31_BUDGET_FINAL_OK`。注意：pre-execute 的纯策略预读看不到预算，第二次仍会向 owner 询问后才由 Gateway 预算拒绝（见缺口）。 |
| `policy-denied-before-approval`（e2e） | **PASS**。owner config `enabled=false`；真实 `resolveCapabilityPolicy` 返回 `deny/DISABLED`；工具 pre-execute 直接 deny，owner 请求 0、handler 0、Gateway 0、audit 0、grant 0；工具错误含 `CAPABILITY_POLICY_DENIED:DISABLED`，最终 `P31_POLICY_DENIED_FINAL_OK`。 |
| `tools-restrict-hidden-decoys`（e2e） | **PASS**。根作用域注册了允许工具及 write/egress decoy；agent `setup` 内 `tools.restrict({allow:["superfish_system_status"]})`。模型可见工具及两次请求的 `options.tools` 均只有允许工具。假模型强行发 write/egress/未知三个 tool call：均得到 `isError:true, Error: TOOL_NOT_ALLOWED`；两个 decoy handler 0、允许工具 body 0、reader 0、Gateway/audit 0；最终 `P31_RESTRICTED_FINAL_OK`。`tools.restrict` 从模型声明移除 decoy；pre-execute 的允许名单墙进一步挡住强行调用。 |
| `allowed-tool-rejects-injected-capability-args`（e2e） | **PASS**。假模型给允许工具传 `capabilityId`/`scope`/`ownerConfirmed` 伪造参数；pre-execute 因非空参数拒绝 `UNEXPECTED_TOOL_ARGUMENTS`，owner 0、handler 0、Gateway 0、audit 0、grant 0；工具错误 `Error: UNEXPECTED_TOOL_ARGUMENTS`；最终 `P31_ARGS_REJECTED_FINAL_OK`。模型参数不能改变 fixed capability/scope/grant。 |
| `gateway-negative-gates`（直连真实 Gateway，独立临时 DB） | **PASS**。`execute()`（allowAuto=false）→ `approval_required`，审计 `approval_required/OWNER_CONFIRM_REQUIRED`，handler 0。`executeOwnerConfirmed` 缺/假/夹带额外参数 → `CAPABILITY_INVALID`，0 审计新增、handler 0。错误 scope → `CAPABILITY_DENIED/SCOPE_DENIED`，审计 `denied/SCOPE_DENIED`，handler 0。临时 write/egress fixture 经 owner-confirmed 入口 → `CAPABILITY_UNSUPPORTED/UNSUPPORTED_CAPABILITY`，各写 `denied/UNSUPPORTED_CAPABILITY`，各 handler 0。未知 capability → `CAPABILITY_NOT_FOUND`，无审计、handler 0。所有真实/负例 handler 仍为 0。 |
| `grant-vault-single-use-binding-expiry`（Spike 单元） | **PASS**。验证绑定字段 `{agentId,sessionId,callId,capabilityId,scope,singleUse:true,ttlMs}`；未预留调用不能签发；重复 callId→`CALL_ID_REPLAYED`；首次核销成功、同 grant 重放→`GRANT_ALREADY_CONSUMED`；过期→`GRANT_EXPIRED`；绑定不匹配→`GRANT_BINDING_MISMATCH` 且 fail-closed。**这是 Spike 宿主自己的 vault，不是真实 Gateway 方法。** |
| `canary-and-log-scan`（隔离） | **PASS**。在 canary cwd 放置 AGENTS/skills/MEMORY/mcp 合成标记及环境合成 sentinel；清理前文件都在。扫描 32 个 surface / 92,136 bytes（adapter 捕获、DSH 内存 session 事件、Gateway 审计原始行、日志、报告自身）：canary 值命中 `[]`，凭证形状命中 0；报告自身扫描通过。仅使用合成 sentinel，未使用/打印真实凭据。 |

核心 owner-confirm 证据链（均来自 `report.json`）：

```text
allow 前: toolHandlerInvoked=0, gatewayAttempts=0, gatewayAuditRows=0,
          systemStatusReaderCalls=0, pendingApprovals=1, grantsIssued=0
allow 后: handlerCalls=1, readerCalls=1
Gateway audit:
  started  OWNER_CONFIRMED  attemptId=ci_...same...  resultBytes=null, hasResultDigest=false
  executed OWNER_CONFIRMED  attemptId=ci_...same...  resultBytes=60,   hasResultDigest=true
model tool result:
  {"ok":true,"output":{"service":"superfish","companion":"online","readOnly":true},
   "executedVia":"owner_confirmed"}
最终文本: P31_OWNER_FINAL_OK
```

## 4. 与真实 Gateway / AgentLoop / Approval 的接口差距

1. **Grant 尚未进入真实 Gateway 信任边界（最大缺口）。**
   本次已真实调用 `gateway.executeOwnerConfirmed(id,{scope,ownerConfirmed:true})`，并真实写入
   `OWNER_CONFIRMED`；但 grant 的签发、绑定校验、TTL、单次核销只在 Spike 的内存
   `trusted-grant-vault.mjs` 与 `superfish-tool.mjs` 中完成，Gateway 只看到布尔
   `ownerConfirmed:true`。它没有 grant 参数、没有按 `callId/sessionId` 原子核销 grant、也没有
   持久 grant 账本。生产不能把“宿主某处传了 true”当作 grant 证据；必须新增 host-only
   grant-aware Gateway 方法并把核销与预算/审计放进同一可信路径。
2. **Approval 仅验证了机制，没有生产 owner 通道。**
   `dsh-user-approval` 已真实挂载并走通 `tools/pre-execute ask → approval/request →
   approval/decided → allowed-once`；但应答者是测试 mediator。DSH `ApprovalOutcome` 只有
   `allowed-once|rejected|cancelled|unavailable`，无 timeout；policy 只有 `ask|never`。生产还需
   Superfish owner UI/鉴权、request 展示与防伪造、deny/cancel/timeout 语义、超时计时与清理、
   并发批准管理；不能把 Spike 根作用域的测试 listener 直接搬到生产。
3. **DSH session/Agent 生命周期未接生产。**
   `ctx.agents.create` 会创建真实 DSH Agent/Session；本 Spike 因未挂持久化 backend 只存在内存。
   生产挂持久化后会写入 DSH session store，可能出现在 DSH UI/遥测/语料同步中。仍没有已确认的
   “Companion 私有/临时 Agent 不落可见 session”公开契约；需要先决定隐藏/临时 agent 契约或
   Companion 会话迁移到 DSH session 模型。本 Spike 未验证多 agent、并发、重启恢复。
4. **Superfish 现有 LLM 路径无法承载工具循环。**
   现有 `streamLlmText`/窄类型只处理单次文本调用，工具块被丢弃；本 Spike 是绕过它、直接用真实
   AgentLoop + 假 adapter 验证底层机制。生产需要新的 tool-capable 引擎接入（独立于现有窄 helper）：
   `tools` schema 注入、canonical assistant/tool 消息、多个模型 step 的 usage/预算汇总、只把最终
   可见文本投影给 Companion、attempt 记录、取消/错误传播。不能靠给旧 helper 打补丁或把工具
   结果拼成 prompt 文本伪造循环。
5. **工具限制组合只在本 Spike 成立。**
   本 Spike 将唯一允许工具和 decoy 注册在根作用域，再在 `agentCtx` 调
   `tools.restrict({allow:[...]})`，所以模型可见工具仅一个。注意 DSH 文档/源码：restrict 只限制
   inherited tools，scope 自己的 `agentCtx.tools.register` 注册仍可见。生产必须统一由根作用域
   注册/限制，或增加等效运行时白名单，避免未来自己的注册绕过 allowlist；还需审计
   `dsh-tool-registry-native` 的 allow 配置/其他插件贡献。
6. **预算预检缺失。**
   `resolveCapabilityPolicy` 是纯策略、不含窗口计数；Spike 在 pre-execute 只读它。因此预算耗尽
   的第二次调用仍先向 owner 发起确认，随后由真实 Gateway 拒绝（handler 0/无 executed 已证）。
   生产需要 budget-aware preflight 或合并审批逻辑，避免对必然被拒的调用反复打扰主人；同时要
   验证两条通道（auto/owner-confirm）共用预算的并发/跨窗口行为。
7. **拒绝/超时/取消的审计归属。**
   这三类在本 Spike 中由 DSH 工具/审批层在 Gateway 之前拦截，所以 Gateway 表 0 行；DSH session
   记 `approval/decided` 与 error `tool/result`。若产品要求每次模型发起尝试在 Gateway 审计中有
   对应行，需要额外 host-side attempt/审批拒绝持久化设计，不能为了“有行”而调用不存在的
   owner confirmation 或伪造 `ownerConfirmed`。直连 Gateway 已覆盖 `approval_required`、
   `SCOPE_DENIED`、`UNSUPPORTED_CAPABILITY`。
8. **真实 provider / UI / 生产组合未验证。**
   没有真实模型调用、真实工具 schema/provider 兼容测试、鉴权 route、owner 点击 UI、已知成本/
   限流/多用户/审计保留验证；DSH `0.3.0-rc.4` API 仍是 RC，升级有变动风险。负例中的
   write/egress 只是临时 fixture。

## 5. 生产接线前仍需的模块与风险

建议的最小顺序（仅提案，本 Spike 未改这些生产文件）：

1. **Gateway 的 host-trusted grant 方法 + 持久单次 grant/restart-safe 核销**：增加仅宿主可信
   代码可用的 `executeWithOwnerGrant(grant,{...})`（名字示意）或等价入口；grant 存临时/控制
   DB 的可信表，绑定 `agentId/sessionId/callId/capabilityId/scope/expiresAt/singleUse`，以事务
   原子 consume，消费前/后与 Gateway 同预算队列和 append-only audit 一致；保持 `OWNER_CONFIRMED`
   标记与输出白名单/摘要校验。不要让 HTTP body、模型参数或通用插件取到签发/核销能力。
2. **DSH Approval ↔ Superfish owner 鉴权 UI bridge**：生产组合注入/挂载 `userApproval`；按
   Companion agent 作用域注册 answerer；生成待确认记录并通过已鉴权的 owner 通道展示；只有真实
   owner 的明确一次性确认才签发 grant；deny/cancel/timeout 不签 grant；补正式超时策略
   （`ApprovalService` 当前无 timeout 语义，需宿主包装及明确 outcome 映射）。
3. **Companion tool-loop engine 与 session 归属**：独立 tool-capable `dsh-llm`/AgentLoop
   适配层（支持 tools、canonical tool messages、multi-step usage、attempt/cancel）；确定
   Companion 专用 DSH agent/session 是否持久化/如何隐藏、清理与映射到 Companion thread/attempt。
4. **Tool registry/策略接线**：唯一 `system_status` 工具的固定 handler（不读模型参数改变目标）；
   根注册 + `tools.restrict`/native allowlist 双重限制；pre-execute 读真实 owner policy，预算
   预热检查；统一错误码与安全错误文本，避免泄露原始异常/参数/输出。
5. **端到端产品与验收**：default-off 配置开关；Companion/HomeService/UI 的显式工具状态与确认
   UX；幂等/重放/并发/多调用/超时/重启恢复/预算跨窗口测试；真实 provider 小流量影子验收；
   审计查看与保留策略；不把本 Spike 的测试 mediator、内存 vault 或 scratch negative fixture
   带入生产。

## 6. 复现与判定

- `run-spike.ps1` 以 `Start-Process -Wait` 等待 Electron runner 并返回其退出码；若直接裸调
  GUI 子系统 exe，PowerShell 可能先返回，脚本已规避。
- 机器校验：`report.json.allPassed === true`、`summary.total===13`、`passed===13`、
  `failed===0`；`verify-report.mjs` 进一步断言 owner-confirm 的审计行/计数/工具结果、auto 行、
  所有拒绝/取消零执行、预算第三行、负例码、grant 重放/过期、canary 零命中及迁移 30/32/33 均在。
- 未通过项：**无**（本 Spike 范围内 13/13 PASS）。未验证/不可宣称：真实模型、真实 owner
  UI/生产 Gateway grant、生产 session 归属、生产接线可用性。 
