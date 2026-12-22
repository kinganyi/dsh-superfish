# P3.1 隔离工具循环 Spike（fake LLM → 真实 DSH AgentLoop → 真实 SuperFish Gateway）

这是只读、隔离的实验目录。目标是验证：**假 LLM 发出的 canonical tool-call，经真实的已安装
DSH `0.3.0-rc.4` AgentLoop / ApprovalService / ToolsService，到达真实
`CompanionCapabilityGateway`（临时控制库 SQLite、只注册 `system_status` 内建能力、真实安全
reader、临时 owner），最后 canonical tool result 回到假 LLM 并产出 final。**

它不是生产接线，也没有开放真实对话工具调用。完整结果、逐项证据与未解决缺口见
[`REPORT.md`](./REPORT.md) 和 [`report.json`](./report.json)。

## 运行

无需 `pnpm install`、不生成锁文件；直接以安装的 Electron-as-Node 方式运行（读取
`app.asar` 内已安装的 DSH public packages）：

```powershell
& 'I:\app\dsh-superfish\experiments\p31-tool-loop-spike\run-spike.ps1'
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$env:ELECTRON_RUN_AS_NODE = '1'
& 'I:\app\DSH-Home\app\DeepSeek Harness.exe' `
  'I:\app\dsh-superfish\experiments\p31-tool-loop-spike\verify-report.mjs' 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

若安装位置不同，给 `run-spike.ps1` 传 `-DshExe` / `-DshPackagesDir`（后者是
`<DSH_INSTALL>\app\resources\app.asar\dsh\node_modules\@deepseek-ai`）。脚本先设置
`ELECTRON_RUN_AS_NODE=1` 与 `P31_DSH_PACKAGES_DIR`，再 `Start-Process -Wait` 等 runner 结束。

运行后覆盖本目录的 `report.json`、`last-run.log`；临时 DSH home、canary 工作目录与 SQLite 都在
本目录的 `.runtime/run-<unique>/`，结束前关闭并删除。运行前设置 `DSH_HOME` 到该空临时目录并
剥离 provider/profile 前缀环境变量；不挂 profile、不接真实 provider、不调用网络、不启动 GUI。

## 文件

| 文件 | 作用 |
|---|---|
| `run-spike.ps1` | PowerShell 启动器：Electron-as-Node、等待退出码 |
| `run-spike.mjs` | 13 个场景的 runner、断言、canary 扫描、报告写入、临时目录清理 |
| `verify-report.mjs` | 只读机器校验 `report.json`；不通过则非零退出 |
| `report.json` | 机器可读证据（`allPassed`、逐场景 evidence、迁移/canary/隔离摘要） |
| `last-run.log` | 本次运行 PASS/FAIL 摘要与退出状态 |
| `dsh-host.mjs` | 只挂真实 DSH 核心包（Cordis、LLM runtime、memory session、projection、system prompt、approval、tools、native registry、agent、agent-loop、token-meter） |
| `scripted-llm.mjs` | 假 `LlmAdapter`：canonical chunk 发射与请求捕获；不导入 provider |
| `spike-gateway.mjs` | 临时 SQLite + 真实迁移/注册表/调用审计 store + 真实 `CompanionCapabilityGateway`；handler 仅包装真实 `readCompanionBuiltinSystemStatus` |
| `superfish-tool.mjs` | 唯一模型可用工具定义、隐藏 write/egress decoy、`tools/pre-execute` 策略门 |
| `owner-mediator.mjs` | 测试用 owner 应答者：manual allow/deny、timeout；并入真实 `approval/request` waterfall |
| `trusted-grant-vault.mjs` | **仅 Spike 宿主侧**单次 grant：绑定 agent/session/callId/capabilityId/scope/expiry/single-use；真实 Gateway 尚无 grant 方法 |

## 真实 / 测试替身

**真实执行**：已安装 DSH `0.3.0-rc.4` 的 `dsh-agent-loop`、`dsh-tools`、
`dsh-tool-registry-native`、`dsh-user-approval`（ApprovalService policy=`ask`）、
`dsh-llm` runtime、`dsh-session-store`/`dsh-session-projection`、`dsh-token-meter`，以及仓库
真实 TypeScript 模块 `src/app/companion-capability-gateway.ts`、
`src/storage/companion-capability-registry-store.ts`、
`src/storage/companion-capability-invocation-store.ts`、
`src/storage/migrator.ts`、`src/storage/sqlite-engine.ts`、
`src/app/companion-capability-builtin.ts`。

**测试替身**：假模型（脚本化 `LlmAdapter`）、系统提示文本、工具定义/隐藏 decoy、测试 owner
决策与超时计时器、Spike 自己的单次 grant vault、以及仅在直连 Gateway 负例里使用的临时
write/egress 清单。没有真实模型、真实 owner UI/鉴权、生产数据库、网络、MCP、skills、AGENTS
加载器或生产 Gateway 改造。

## 安全边界摘要

- 只新增 `experiments/p31-tool-loop-spike/` 内文件，不改 `src/`、`tests/`、包配置、迁移、
  安装包或生产数据；不 commit、不联网、不打印凭据。
- 每个场景使用独立临时 SQLite，经真实 `ensureMigrations(db, 'control')` 迁移后关闭并删除。
- owner-confirm 正常路径：真实 `executeOwnerConfirmed(..., ownerConfirmed: true)` 被调用，
  Gateway 真实写 `started` + `executed`，`reason_code=OWNER_CONFIRMED`。
- **重要缺口**：grant 的签发/单次消费只在 Spike 宿主 `trusted-grant-vault.mjs` 与工具 handler
  中；真实 Gateway 只看到 `ownerConfirmed: true`，没有 grant API/原子核销。生产化前必须把这
  一层变成 Gateway 的 host-trusted 入口和持久单次 grant 账本（见 REPORT §缺口）。
- 拒绝/超时/取消在 `tools/pre-execute`/ApprovalService 结束，不调用 Gateway，因此 Gateway 审计
  为 0 行；直连 Gateway 负例另行验证 `approval_required`、`denied SCOPE_DENIED`、
  `UNSUPPORTED_CAPABILITY` 等真实审计。
- 当前仓库并行出现了未提交的 0036/v51 等外部改动；不是本 Spike 写的。实际迁移到控制库头版本
  以 `report.json.migrationSnapshot` 为准（本轮是 v36，包含 0030/0032/0033）。
