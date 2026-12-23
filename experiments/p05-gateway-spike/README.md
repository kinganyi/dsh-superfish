# P0-5 · Native Host → Host Gateway → 假 handler 最小纵向 Spike

状态：**6/6 场景通过**（2026-12-21；Electron 44.11.5 / Node 24.22.3；从安装的 DSH `0.3.0-rc.4` 公开包加载）。全部运行代码与产物都在本目录；未改生产入口、未写生产库、未启真实 GUI/模型/网络、未挂用户 profile 或凭据。

## 怎么运行

PowerShell（把占位符替换为你本机的安装/仓库路径；不要把个人绝对路径写回本目录）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$env:P05_DSH_PACKAGES_DIR = '<DSH_INSTALL_DIR>\app\resources\app.asar\dsh\node_modules\@deepseek-ai'
& '<DSH_INSTALL_DIR>\app\DeepSeek Harness.exe' '<REPO_DIR>\experiments\p05-gateway-spike\run-spike.mjs'
```

- 以 Electron 的 `run as node` 模式启动，可直接读取 `app.asar` 内的公开包；不需要安装依赖。
- 运行前脚本把 `DSH_HOME` 指向本目录空 `.empty-dsh-home/`，并清除 provider/profile 前缀环境变量。
- 结果写 `report.json`（无 token；本机路径用占位符表示）；退出码 0 表示全部通过。S0a 单独只读加载 smoke 是 `probe-boot.mjs`，同样读取 `P05_DSH_PACKAGES_DIR`。

## 实际结果（`report.json` / `last-run.log`）

| 场景 | 验证到的结果 |
|---|---|
| `normal-vertical-and-isolation` | 真实 AgentLoop 发 2 次请求；假模型首轮 canonical tool-call → 代理 `proxy_echo` → 经认证的本机命名管道 → 独立 Gateway → 假 handler 恰 1 次 → canonical `role:"tool"` 消息进入第 2 次请求 → `SPIKE_FINAL_OK`；`turn/end` completed。真实 `attemptId=p05-normal-1:1`、`callId=call-p05-normal-1`。非法 token/session/call/attempt/tool/args 全拒且 handler=0；重复 call 返回 `DUPLICATE_CALL`，handler 仍=1。两轮 usage/cache 写 durable assistant/message，token-meter 合计 uncached=31、output=11、cacheRead=75、cacheWrite=4、pressure=91；cwd canary 四类文本均不在请求/会话中。 |
| `cancel-hung-stream` | 假流挂起 → `agent.cancel({kind:'user'})` → `whenIdle` 收敛、状态 idle、`turn/end` aborted/user；宽限期后假模型仍只调用 1 次、无 tool/call 或 tool/result。Gateway `handlerCalls=0`。 |
| `owner-confirm-allow` | 审批挂起时 Gateway 统计 `handlerCalls=0,pendingApprovals=1`；发 allow 后 handler=1，工具结果为证据 `approval:'allowed'`，最终 `SPIKE_CONFIRMED_OK`。 |
| `owner-confirm-deny` | 挂起时 handler=0；deny 后 handler 仍 0、`approvalsDenied=1`；canonical 工具消息 `isError:true` 含 `OWNER_DENIED`，模型第二轮仍正常收尾。 |
| `owner-confirm-timeout` | 挂起时 handler=0；不发决定，Gateway 超时后 handler 仍 0、`approvalsTimedOut=1`；canonical 错误工具消息含 `OWNER_APPROVAL_TIMEOUT`，模型第二轮正常收尾。 |
| `usage-missing-is-unknown` | 不产 usage 块的假模型：durable `assistant/message.usage === undefined`，`tokenUsage.last === null`，`tokenMeter.contextPressure(session)` 为 `{}` 且 projection 无 `pressureTokens`。缺失用“不存在”表达，不伪造已测得的 0。 |

## 真与假（不要混称）

**真正加载的真实包**：Cordis Context/生命周期、`dsh-llm` 运行时、`dsh-session-store`/`dsh-session-data-persisted`（不挂 persistence backend，因此内存）、`dsh-session-projection`、`dsh-system-prompt`、`dsh-tools`、`dsh-tool-registry-native`、`dsh-agent`、`dsh-agent-loop`、`dsh-token-meter`；真实工具管线、canonical stream 装配、消息与 usage 落盘、工具调用、取消/回合收尾由这些包执行。

**测试替身**：Scripted LlmAdapter 与脚本化模型、完整 system prompt 文本、`proxy_echo` 声明/转发 body、独立 Gateway worker 与 echo 假 handler、测试审批 mediator、仅内存的 IPC token、测试策略的 owner-confirm。这不是生产 Native launcher/完整 Desktop Host，也不是真实 provider 或真实低权 OS 隔离。
