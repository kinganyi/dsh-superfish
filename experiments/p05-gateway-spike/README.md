# P0-5 — Native Host → Host Gateway → fake handler 最小纵向 Spike

状态：**6/6 场景通过**（2026-12-21，本机 Electron 44.11.5 / Node 24.22.3；从安装的 DSH `0.3.0-rc.4` 公开包加载）。
全部运行代码与产物都在本目录；未改生产入口、未 commit、未写生产库、未启 GUI/真实模型/网络、未挂用户 profile 或凭据。

## 怎么运行

PowerShell：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& 'I:\app\DSH-Home\app\DeepSeek Harness.exe' 'I:\app\dsh-superfish\scratch\p05-spike\run-spike.mjs'
```

- 从 Electron 的 `run as node` 模式启动，能直接读取 `app.asar` 内的公开包；不需要安装依赖。
- 运行前把 `DSH_HOME` 指向本目录的空 `.empty-dsh-home/`，并清除 provider/profile 前缀环境变量。
- 结果写 `report.json`（无 token）；最后退出码 0 表示全部通过。S0a 的单独只读加载 smoke 是 `probe-boot.mjs`。

## 实际结果（`report.json` / `last-run.log`）

| 场景 | 验证到的结果 |
|---|---|
| `normal-vertical-and-isolation` | 真实 AgentLoop 发出 2 次请求；fake model 首轮 canonical tool-call → 代理 `proxy_echo` → 经认证的本机命名管道 → 独立 Gateway 进程 → 假 handler 恰 1 次 → canonical `role:'tool'` 消息原样进入第 2 次请求 → `SPIKE_FINAL_OK`；`turn/end` completed。真实 `attemptId=p05-normal-1:1`、`callId=call-p05-normal-1`。非法 token/session/call/attempt/tool/args 全被拒且 handler=0；重复 call 返回 `DUPLICATE_CALL`，handler 仍=1。两轮 usage/cache 块写入 durable `assistant/message`，token-meter 合计 uncached=31、output=11、cacheRead=75、cacheWrite=4、pressure=91。cwd 确实为 canary 目录且 4 类 canary 文本均不在请求/会话中。 |
| `cancel-hung-stream` | fake stream 挂起 → `agent.cancel({kind:'user'})` → `whenIdle` 收敛、状态 idle、`turn/end` 为 aborted/user；等待宽限期后 fake model 仍只调用 1 次、无 `tool/call` 或 `tool/result`、Gateway `handlerCalls=0`。 |
| `owner-confirm-allow` | 经独立 mediator 通道：审批挂起时查询 Gateway 统计为 `handlerCalls=0, pendingApprovals=1`；发送 allow 后 `handlerCalls=1`，工具结果为成功证据 `approval:'allowed'`，最终 `SPIKE_CONFIRMED_OK`。 |
| `owner-confirm-deny` | 挂起时 handler=0；deny 后 handler 仍=0、`approvalsDenied=1`；canonical 工具消息 `isError:true` 含 `OWNER_DENIED`，模型第二轮仍正常收尾。 |
| `owner-confirm-timeout` | 挂起时 handler=0；不发送决定，Gateway 超时后 handler 仍=0、`approvalsTimedOut=1`；canonical 错误工具消息含 `OWNER_APPROVAL_TIMEOUT`，模型第二轮正常收尾。 |
| `usage-missing-is-unknown` | 不产 usage 块的 fake 模型：durable `assistant/message.usage === undefined`；`tokenUsage.last === null`；`tokenMeter.contextPressure(session)` 为 `{}` 且 projection 无 `pressureTokens`。缺失用「不存在」表达，不伪造已测得的 0。 |

## 真与假（不要混称）

**真实（直接加载安装包公开入口 `lib/index.js`）**：Cordis `Context`/生命周期；`dsh-llm` 运行时；`dsh-session-store` 内存事件日志/消息推导；`dsh-session-data-persisted`（不挂 persistence backend，因此内存）；`dsh-session-projection`；`dsh-system-prompt`；`dsh-tools`；`dsh-tool-registry-native`；`dsh-agent`；`dsh-agent-loop`；`dsh-token-meter`。真实工具管线、canonical stream 装配、消息与 usage 落盘、工具调用/取消/回合收尾都由这些包执行。

**假（仅 spike）**：`ScriptedAdapter` 模型与脚本；complete system prompt 文本（在真实 Agent `setup` 里注册）；`proxy_echo` 工具声明及仅做转发的 body；独立进程 `gateway-worker.mjs` 与其 echo handler；测试审批 mediator；仅内存 IPC token；`owner-confirm` 策略。它是手写的 CORDIS 核心组合，不是生产 `dsh` profile launcher/完整 Desktop Host，也不是生产网关实现。

## 关键源码合同发现

- 真实最小服务图：`dsh-llm`、`dsh-session-store`、`dsh-session-data-persisted`、`dsh-session-projection`、`dsh-system-prompt`、`dsh-tools`、`dsh-tool-registry-native`、`dsh-agent`、`dsh-agent-loop`、`dsh-token-meter`。`dsh-session-data-persisted` 在无 `sessionPersistence` 时就是内存数据服务，无需自造 session store。
- `ctx.llm.registerAdapter([provider], adapter)` 是真实注册；adapter 只需实现 `stream(GenerateOptions): AsyncIterable<StreamChunk>`，chunk 用 `block-start/tool-call-delta/block-end/usage/finish`。
- `ToolRunContext` 直接给 `exec.agent.id`、`exec.callId`、`exec.rootCallId`、`exec.name`、`exec.arguments` 与 `exec.signal`，**不直接给 attemptId**。本 spike 的 bridge 订阅真实 `agent/assistant-stream` 的 `start`（拿 attemptId/turn/step）与 tool-call chunk，把真实 `callId → attemptId` 关联后随请求发给 Gateway。Gateway 用仅内存 known-expected 值与真实 tool/args 逐项比对；这是测试内绑定，生产需独立可信证明/授权设计（见下）。
- `defineTool` 的 output schema 是作者 DSL：对象属性必填写 `{ required: true }`，不是 JSON-Schema 的 `required: [...]` 数组。
- 取消：真实 `LlmRuntime` 把 adapter 的 abort throw 规整为 aborted finish；AgentLoop 记录 aborted/user 的 `turn/end` 且不派发工具。
- `owner-confirm` 是本 spike Gateway 自己的策略，不是 DSH 内置 `dsh-user-approval` UI；未挂真实审批插件，避免假造 UI 成功。

## 文件

| 文件 | 用途 |
|---|---|
| `run-spike.mjs` | 6 场景总控、断言、汇总；输出 `report.json` 与绿/红结果。 |
| `native-host.mjs` | 真实 Cordis/DSH 核心组合；fake adapter 注册；程序化 Agent + `setup` complete section + `proxy_echo` 声明；attempt 关联与转发 body。 |
| `gateway-worker.mjs` | 独立进程 Gateway：命名管道 token 认证、expected call 验证、去重、owner-confirm、审批超时、假 handler。 |
| `gateway-process.mjs` | 启动/停止 worker，内存 token 生成/传递（stdin，不打印）。 |
| `gateway-client.mjs` | host 与 mediator 共用 token 认证 newline-JSON 管道客户端。 |
| `probe-boot.mjs` | S0a 只读加载 smoke（仅真实核心插件挂载、服务探测、dispose）。 |
| `report.json` / `last-run.log` / `s0a-boot.log` | 最近一次 6/6 通过的报告、总控输出与 S0a 只读加载输出；不含 token。 |
| `canary-cwd/` | 存在 AGENTS.md、skills、MEMORY.md、mcp.json 的 cwd canary 夹具。 |

## 边界与下一步建议（生产前仍需）

1. 这是核心包的 **spike composition**，未使用生产 profile loader / Desktop Host；若产品要复用，需把同一最小插件图落成受审 composition 与生命周期/配置加载方案，不能把本文件的 `new Context()` 当生产入口。
2. 当前仅覆盖 one session / one tool call / 串行单 flight。生产需处理并发同 call、重试幂等（durable approval/result 账本）、Gateway 崩溃恢复、超时/取消时的 in-flight 收敛。
3. `owner-confirm` 测试 mediator 走独立的已认证 named pipe，但生产必须接真实可信审批源（umbrella Host UI / policy service）并记录谁批准、何时、何 scope；不能接受模型或代理工具自报的 approval。
4. 认证目前是 `randomBytes(32)` 内存 token + 仅当前用户可连接的 Windows named pipe；生产需考虑 OS ACL、token 轮换/寿命、请求 nonce/防重放、消息上限与审计。当前 expected attempt/call 绑定是测试专用强校验，不能直接当生产授权协议。
5. 真实 provider、真实 fs/network/MCP/skills/AGENTS 隔离、真实 Desktop Host 组合、UI、持久化审批、成本/限额不在本 spike 范围；均未验证，不能据本报告宣称生产可用。
