# SuperFish 本地会话 × 远端持久分身 可执行架构设计

> 版本：`v0.1 设计稿`｜日期：2026-12-19｜主笔：Super Agent PM（超级肥鱼）｜状态：待独立异构盲审与 owner 决策；本文不实施业务代码。
> 取证基线：`I:\app\dsh-superfish @ ae3f896067f787d25b85afbce240759ce7cca13b`（main，2.11.0 本地集成）；DSH `0.3.0-rc.4` 源码 `I:\app\dsh-build\src-0.3.0-rc.4`。
> 证据报告（只读取证，本设计的事实底稿；路径相对 `I:\app\DSH-Home\workspace\superfish-工作区\.tmp\remote-station\design-research\`）：`dsh.md`（625 行，DSH 宿主能力）、`sf.md`（427 行，SuperFish 现状）、`remote.md`（536 行，Worker/部署）。
> 实施前置：`dsh-superfish_full_20261219` 审计为 **BLOCK**；Wave 0 红项（尤其 R-01/R-03/R-04/R-05/R-06/R-07/R-09）清零前不得在本设计上直接发布。本文设计以“审计修复后的安全/远程基线”为目标，worker v2 须与 R-03/R-04/R-05 修复合流，不能重复造两套实现。

---

## 0. 目标、范围与术语

### 0.1 目标

让用户在**花名册里的那个本地成员会话**中直接对话，由本地 BOT 保住项目记忆、角色上下文与用户入口，同时把真实工作交给远端设备上的**持久执行分身**；分身缺信息时能通过受控通道向本地 BOT/本地上下文请求，最终面向用户的仍只有这一条逻辑会话、一个声音、一套真相源。

### 0.2 非目标与边界

- 不新增 BOT、不新增花名册成员、不把远端做成第二套 SuperFish/第二大脑。
- 不让本地和远端两个模型同时竞答同一条用户消息；不默认镜像完整本地会话/凭据库到远端。
- 不修改远端 DSH 程序本体；远端只是标准 DSH + 专用 profile + 本项目的薄 Worker/桥接工具/配置。
- 不以“完全权限”绕过失败根因；远程权限是显式策略，不是默认继承本地权限。
- 不破坏既有产品红线：KR 人审、四格归属、六层策略、凭据不出宿主、零新增用户学习成本（参考 `I:\app\codex项目空间\output\SuperFish-项目跟进研判.md`：让人看得见成果、让 AI 接得住工作；不新增表单/流程术语）。
- 本文只交付设计；代码实施、迁移、真机验证、发布另行经 owner 拍板。

### 0.3 术语

| 术语 | 定义 |
| --- | --- |
| 逻辑成员会话 | 花名册的 `sf_project_memberships` 记录（`membershipId`）；面向用户的唯一会话身份，绑定一个 BOT、项目、角色/工作线、本地 DSH 会话 `sessionUid`。 |
| 本地前台 BOT | 绑定在该成员会话上的本地原生 DSH 会话（`hostSessionId`/`session_uid`）；DSH 回合的接收与回复者，拥有本地 SuperFish 工具、项目/角色记忆、资料/凭据入口（受权限控制）。 |
| 远端分身 | 该成员会话在某个远程驻点上的持久执行 DSH 会话；有独立 `remoteSessionId`、远端工作区、远端 DSH_HOME/profile；是执行体，不是 SuperFish 管理的 BOT/席位。 |
| 远端连接绑定 | 逻辑成员会话 × 远端驻点 × 专用 profile/DSH_HOME/工作区的绑定；`sf_avatar_endpoints`。 |
| 分身任务 | 本地前台发起的一次远端执行工作；`sf_avatar_jobs`。 |
| 协作桥 | 远端分身向本地发起的 `ask_local` 请求/应答通道；`sf_avatar_bridge_requests`。 |
| 上下文包 | 本地为该任务生成、明确授权传给远端的最小必要上下文与文件清单。 |
| Context Broker | 本地 SuperFish 内按任务/成员/角色策略自动回答只读上下文请求的确定性服务。 |

---

## 1. 代码取证结论（现状与差距）

### 1.1 DSH 0.3.0-rc.4 能力事实（详见 `design-research/dsh.md`）

1. **headless 默认是单次会话**：未指定会话时生成新的 `session-<uuid>`，`followup → whenIdle → flush → exit`；`--json` 输出 `session`/`final` 事件并携带 `sessionId`（`packages/headless/src/index.ts:357-367,403-433`；`json-stream.ts:320-327`）。
2. **可续聊的硬门槛**：`--session-id` 会 `agents.resume` 后追加用户消息；要求同一 cwd、profile 无 `agentPreset`、非 subagent、非 live、未被其他进程持写锁（`headless/src/index.ts:191-209,224-277`）。当前远端 worker 不传 `--session-id`，每次都新会话，故现有“远端 AI”无持久会话。
3. **JSONL 是会话权威存储**：`$DSH_HOME/sessions/<project>/<session>/*.jsonl`；SQLite 只是可选派生索引，headless/base 默认内存 FTS；写锁是整写句柄级内核锁（`base/cordis.patch.yml:142-170`；`format.ts:250-291`）。因此同一远端会话同一时刻只能一个执行进程（单写者天然约束）。
4. **长驻 SDK 表面存在**：`dsh --profile sdk` 是 stdio JSON-RPC，支持 `session/resume`、`session/prompt`（立即返回 messageId）、`session/wait`；可作为后续常驻/流式方案（`sdk/server/src/server.ts:363-383,449-467`）。本期 MVP 优先 `--session-id` resume，避免新建常驻守护进程。
5. **GUI 可见性取决于 DSH_HOME 与实际 sessions root，不取决于 profile**：GUI 从 `sessionQuery.listSessions()` 读取；独立 DSH_HOME 下普通 GUI 看不到；且 GUI 若在会话上跑过一轮会记录 `agentPreset`，之后裸 headless `--session-id` 会因 `preset!=null` 拒绝（`preset-registry/src/index.ts:80-94`；`session-controller/src/agent.ts:300-319`）。所以“远端 DSH GUI 可见并继续”只能作为可选阶段，不能破坏专用隔离与 resume 契约。
6. **本地回合与工具**：官方投递为 `ctx.sessionController.prompt({requestId, sessionId, mode, content})`（无 `promptSession` 符号）；`queue` 走 agent followup，`steer` 走 steer；`{accepted:true}` 仅表示入 Inbox，不等待回答；后台完成可唤醒仅当本地 Host 仍存活（`session-controller/src/index.ts:275-306`；`commands.ts:346-414`）。Cordis 工具用 `defineTool` 注册；现役 SuperFish 就是普通工具（`tools/src/index.ts:145-198`；`src/host/tool-primitives.ts:242-262`）。
7. **原生拦截点存在但本期不依赖**：`agent/pre-step` waterfall 可拒绝/重写用户消息，`llm/stream` 可包裹每次模型调用代答；但拦截会牵扯提示词/工具/取消/用量一致性（`agent/src/runtime-types.ts:338-374`；`agent-loop/src/agent.ts:286-311,612-622`）。本设计选择**本地 BOT 正常回合内调用工具编排**，不拦截/替换模型；未来若要做“纯代理主答”再评估。
8. **远端薄桥可行**：rc.4 有 `@deepseek-ai/dsh-mcp-client`，支持 stdio/streamable-http，工具名 `mcp__<server>__<raw>`；但 headless/base 只有 `mcp-resources`、没有 `mcp-manager`，需在专用 profile 直接加 `mcp-client` 配置行或引入其 manager（`mcp-client/README.zh.md:28-76`；`base/cordis.patch.yml:535-536`）。这支持在远端加一个薄 MCP 桥，而不装 SuperFish。
9. **权限语义**：`--approval-policy never` 是自动拒绝审批动作，不是自动批准；`workspace-write` 限 cwd(+`--add-dir`)；worker 固定使用二者（`user-approval/src/index.ts:60-77,291-304`；`worker.mjs:1460-1483`）。owner 在远端普通 GUI 改权限不会改变 worker 子进程的启动参数。

### 1.2 SuperFish 现状（详见 `design-research/sf.md`）

- **成员/会话**：`sf_project_memberships`（项目/工作线/BOT/角色/session_uid/标题/状态 + 0016 `runtime_node_id`）；一个原生会话只能绑定一个 active 席位，同一 BOT 可多席位（`migrations/control/0004:8-42`、`0016:16-17`；`engine.ts:6129-6144`）。
- **直接/推进组消息**：本地走 `promptSession → sessionController.prompt`；远程走 `createStationTaskIfAbsent` + `sf_station_tasks` 唯一键 `(room_message_id, membership_id)`；`steering-dispatcher.ts:2765-2821` 在成员绑远端驻点时**绕过 `hostSessionId`**，直接 enqueue 远程；本地无 `promptSession` 的普通聊天不会触发远程（`steering-dispatcher.ts:1437-1591,1356-1434`；`engine.ts:13345-13476`）。
- **任务表刚性**：`sf_station_tasks` 的 `room_message_id` 为 NOT NULL FK，只有“推进组消息→单席位→唯一最终回复”语义，且一任务一次 worker run；不能直接作为直接 DSH 对话/多轮分身/桥接任务表（`migrations/control/0015:46-86`）。
- **工具与上下文**：SuperFish 有本地 `superfish_*` 工具，角色上下文通过 `ctx.systemPrompt.context` 注入；没有 station/远端/bridge 工具；`ENGINE_FOR_TOOLS_METHODS` 排除所有 station 方法；station prompt 仅文本（≤64KiB），不传附件/记忆/凭据；远端无 SuperFish 工具（`tool-registry.ts:28-36`；`station-prompt.ts:10-17,81-170`；`engine.ts:13919-14046`）。
- **存储/审计**：control 当前 v16 / memory v8 / corpus v4；新增能力应新迁移（并行审计 R-09 可能占用 0017/0018，必须按合流后下一个空闲版本分配），保留现有不可改的迁移校验、哈希链、四格审计与拒绝优先。
- **Worker/Relay**：当前 worker 1.0.1/protocol 1，8 个单向 StationOp，scp(SFTP) 只传 `%TEMP%\sf-station-<32hex>.json`，固定 profile 仅 credentials 指针 + 默认模型；工作区 `<workDir>\workspace`、专用 HOME `<workDir>\home`、station 目录 `<workDir>\station`；无网络/无端口；worker 串行单任务，启动恢复不重跑（`worker.mjs:1460-1483,1966-2113`；`station-provisioner.ts:205-220`；`remote.md` §2–§4）。

### 1.3 结论

现有“运行位置=成员会话远程”仅覆盖**推进组单次远程执行**，不能实现 owner 的完整体验：

1. 用户直接和本地 DSH 会话对话时没有远程工具可调用；
2. 远程 worker 无持久 session、无本地项目记忆/文件、无向本地提问通道；
3. 推进组绕过了本地前台会话；
4. 远端 DSH GUI 可见性因专用 HOME/无界面而不存在，且 GUI 续聊有硬门槛。

需要新增的是**本地编排服务 + 持久远端会话 + 双向文件/MCP 协作桥 + 新任务表/协议**；不是修改 BOT/成员身份模型，也不是在远端再装 SuperFish。

---

## 2. 目标架构与不变量

### 2.1 六条架构不变量

1. **一个逻辑成员会话、一个用户前台**：`membershipId` 仍是唯一花名册身份；用户直接对话与推进组最终答复都由本地前台 BOT 产生；远端分身不另占花名册，不直接对用户冒充本地。
2. **本地为长期记忆与治理唯一真相源**：项目目标、角色/项目记忆、资料授权、凭据库、审计/事件、任务总状态都在本地；远端只持任务上下文、远端会话记忆与远端工作区。
3. **远端是持久的真实执行体**：一个成员会话在一个驻点上有一个远端 DSH 会话（`remoteSessionId`），同 cwd/profile 通过 `--session-id` 跨任务延续；远端工作区持久；任务间串行单写者。
4. **单向主执行 + 双向协作**：同一任务只有一个主执行方；本地 BOT 负责对话与总结，远端分身负责远端干活；远端可经受限 `ask_local` 向本地请求资料/澄清/协作，不能绕过本地策略直接读库或执行本地动作。
5. **默认最小权限、显式共享、可审计**：上下文/文件按任务显式打包和授权；凭据不通过桥或 prompt 自动外送；本地动作/对外发送/敏感资料走人类门禁；远端权限策略显式配置，不继承本地会话的“完全权限”。
6. **单写者、幂等、离线可恢复**：同一远端会话同时只一个 DSH 进程；同一 jobId/bridgeRequestId 重放不重复执行/不重复答复；离线/崩溃只恢复状态不静默重跑；绝不静默回落到本地或另一驻点。

### 2.2 拓扑

```mermaid
flowchart LR
  U[用户: 本地 DSH 会话/推进组] --> F[本地前台 BOT<br/>本地 DSH 会话]
  F -->|superfish_remote_avatar / status / respond_bridge| S[SuperFish 本地 Avatar 服务]
  S --> J[(sf_avatar_* 任务/请求/事件)]
  S --> C[Context Broker<br/>本地目标/角色记忆/资料/文件]
  S --> A[Avatar Relay / 现有 Station 传输]
  A <-->|SSH/scp inbox/outbox/state| W[远端 Worker v2]
  W -->|Node + DSH --session-id 续聊| R[远端持久 DSH 会话<br/>专用 profile/HOME/workspace]
  R <-->|MCP stdio tool ask_local| B[薄桥接脚本<br/>station bridge 文件队列]
  B <-->|bridge request/answer 文件| A
  S -->|异步结果/需本地协助事件| F
  S --> M[本地记忆/资料/审计/通知]
  R -. 可选: 专用GUI入口 .-> G[远端 DSH GUI<br/>仅只读/专用 profile]
```

### 2.3 职责边界

| 组件 | 负责 | 不负责 |
| --- | --- | --- |
| 本地前台 BOT（DSH 会话） | 接收用户回合、对话、理解需求、调用 `superfish_remote_avatar`、决定给远端的上下文/任务、回复用户；处理需判断的桥请求 | 不直接操作远端文件；不绕过本地 Human Gate；不把整个会话/凭据自动塞给远端 |
| SuperFish Avatar 服务（新） | 管理 `endpoint/job/bridge/event`、校验身份/范围、生成上下文包与授权、幂等/状态机、唤醒本地会话、审计 | 不自己当第二个对话者；不直接越过 PolicyEngine |
| Context Broker | 自动回答**只读、已授权、确定性**的本地上下文/文件请求；不造语义结论 | 不做本地写操作、不向外发送、不读凭据明文 |
| 本地前台模型（LLM） | 需要判断/创造性总结时处理桥请求；向用户报告 | 不能被远端请求当作“自动执行任意本地工具”的通道；跨权限/敏感动作必须人类确认 |
| 远端 Worker v2 | 原子领取 job、执行 DSH 持久会话、管理进程/锁/超时、采集结果/产物、桥文件交换、版本能力 | 不解析本地 `sfcred://`、不读本地库/文件；不直接向本地房间/用户发言 |
| 远端 DSH 分身 | 在远端 cwd 与权限内真实执行、读写远端工作区、用自己的模型凭据、调用远端可用工具/薄 MCP 桥 | 不是 SuperFish BOT 管理实体；不写本地持久记忆/项目资料；不授权自身更高权限 |
| 远端 DSH GUI（可选） | 打开同类会话查看/人工介入 | 不与 headless 同时写同一会话；不默认共享给其他远端用户 |

---

## 3. 回合、消息与异步协作流程

### 3.1 场景 A：用户直接在本地 DSH 会话对话（核心目标）

1. 本地 DSH 将用户回合交给本地前台 BOT（原生 DSH 回合，不能跳过其回复责任）。
2. 本地 BOT 在回合内调用新工具 `superfish_remote_avatar`（默认 `action:"dispatch"`，可 `status/cancel/respond_bridge`），传入 `objective`、可选 `contextRefs`（项目资料/知识库/文件引用/内存 scope）、`mode:"async"|"wait"`、`timeoutSec`。
3. Avatar 服务根据当前会话 `hostSessionId/sessionUid` 解析唯一 active 成员会话和 `endpoint`：
   - 若该成员为本机运行位置：工具直接返回 `{status:"not_remote"}`，本地 BOT 正常本地处理，不创建 job（或本地 BOT 本就不调用）。
   - 若为远端但 station/worker 不支持 v2：返回结构化 `AVATAR_UNAVAILABLE`/`LEGACY_REMOTE`，不静默降级成本地/V1 单次；本地 BOT 如实告知用户并给选择。
4. Avatar 服务校验调用方身份（session→membership→project/bot，仅允许操作**该成员自己的**远端分身；跨成员/跨项目派发不在 MVP，owner 需走专门权限功能另行设计）、PolicyEngine、权限/预算/频率、幂等键，创建 `sf_avatar_jobs`（`queued`）并生成 ContextBundle（见 §4）。
5. **默认异步**：工具立即返回 `{jobId,state:"queued",endpoint,...}`（本地 DSH 工具调用不长时间阻塞整回合）；本地 BOT 向用户说明已派给远端及当前状态，结束本轮。短小任务可选 `mode:"wait"`，但必须受本地工具调用时限/超时约束，不可无限占用回合。
6. Avatar Relay 将 job 的输入（prompt/context refs/workspace inbox 文件清单）通过现有 SSH/scp 通道送至远端 Worker v2 inbox；worker 原子领取；首次用新 session，后续以 `--session-id` 延续同一远端 DSH 会话；结果/产物/事件写入 outbox。
7. 本地 Relay 取回事件/结果；Avatar 服务校验 jobId/sessionId/sequence/哈希，更新 job 终态；产物落本地 `station-artifacts/<nodeId>/<jobId>/`（或统一 avatar-artifacts，保留内容哈希）；**不自动覆盖本地项目文件**，等待用户/本地 BOT 明确采用。
8. 终态通知：
   - 本地 Host 仍存活：Avatar 服务用 `ctx.sessionController.prompt`（`mode:"queue"`，携带结构化、不可伪造的 `avatar_event` 包）唤醒/排队本地会话一轮；本地 BOT 读取结果，面向用户汇报；若本地会话正忙由 queue 排队，不并发抢答。
   - 本地 Host 已退出/重启：事件持久化在本地 outbox/inbox；下次该会话启动时以一次性事件投递（幂等）；不丢结果，也不在用户不在时直接对外发言。

### 3.2 场景 B：项目推进组房间

**设计变更**：成员会话有远端分身时，不再由 `steering-dispatcher.ts` 直接绕过本地前台 BOT 入队远程；统一把推进组消息作为本地前台 BOT 的一轮输入（现有 `promptSession` 路径 + 新的结构化远端提示/状态），由本地前台 BOT 决定调用 `superfish_remote_avatar` 或本地回答。

- 消息的收件人解析仍以 `membershipId` 为唯一寻址（`@bot:` 最高治理席位规则保持不变）。
- 本地前台 BOT 最终通过既有推进组发言/回复能力回房间，或由 Avatar 服务的完成事件触发本地 BOT 下一轮回复；两者只能有一个最终可见回复。
- 回执/投递详情记录 `local host session delivery` + `avatar jobId` + `remote node/session` 关联；`sf_station_tasks` 的旧远程路径不再被 v2 avatar 成员使用（保留兼容旧协议成员/旧任务）。
- 房间的 hop 限制、防自唤醒、发言者归属与 `superfish_post_steering` 安全规则继续生效；Avatar 任务内部不算房间 BOT↔BOT 跳数，完成事件不是新用户消息，不得递归触发新任务（由 jobId/parentJobId/深度上限和幂等键限制）。

### 3.3 场景 C：远端分身向本地要信息/请求协作（`ask_local`）

远端薄桥（见 §5.3）提供工具 `ask_local({kind, question, refs?})`。本地 Avatar 服务收到 `bridge request` 后按以下路由：

1. **Context Broker 自动应答（默认，只读）**
   - `project_context.read`：当前项目目标/版本、工作线摘要、相关项目公开资料元数据；
   - `role_memory.search`：仅该成员会话对应的项目/角色/BOT scope 的可见记忆（不跨项目/角色）；
   - `file.read`：仅任务 ContextBundle 已授权/项目工作区白名单内的文件（相对路径、大小/类型/哈希校验）；
   - `status.read`：本地任务/委托/进度只读摘要（不暴露其他项目）。
   - 响应带 `answerId, refs, contentHash, redactions, expiresAt`；禁止凭据明文/DPAPI 密文/本地绝对路径清单自动下发；超过权限/范围返回 `denied`。
2. **本地前台 BOT 判断（异步，避免死锁）**
   - 需要理解用户意图、取舍、跨文档综合或写操作时，Avatar 服务创建“本地协作请求”事件，在本地会话空闲时通过 `sessionController.prompt(queue)` 投递（带 requestId、远端问题与已知选项），不阻塞远端 worker 进程；请求处于 `pending` 时远端 `ask_local` 等待有上限（可配置，如 120–600s），超时返回 `LOCAL_BUSY`，远端以 `needs_local` 结束本轮（结果不丢失），本地 BOT 处理后可续聊同一远端会话（同一 sessionId）或取消。
3. **人类门禁**
   - 涉及本地写操作、对外发送、敏感资料/任何凭据或非白名单本地动作 → 不允许 Broker/BOT 自批；必须成为人类可见的待确认请求（复用现有 `superfish` 人门/面板），请求不通过则返回 `denied`。MVP 明确只支持只读上下文/文件/澄清；`local_action` 仅保留协议扩展位，不开放执行。

**防死锁原则**：默认 `dispatch` 为异步，不在本地 BOT 的同一工具调用中长时间阻塞等待远端；若使用 `wait` 模式，Broker 只能自动回答只读安全请求，任何需要本地 BOT 参与的问题都超时返回 `needs_local`，让工具调用先返回。这样不会出现“本地 BOT 等远端、远端等本地 BOT”的循环等待。

### 3.4 权限切换、离线、取消与恢复

- **切回本机**：owner 在项目管理→运行位置改回本机；Avatar endpoint 进入 `paused`；不得终止已在暂存/交付阶段的远端结果（设计为：正在运行的 job 允许完成并回报，或显式 cancel；新消息只走本地 BOT）。重新切远程时恢复同一远端会话（sessionId/workspace 延续）。
- **本地离线**：已派出的远端 job 可继续完成，结果在远端 outbox 等待本地 Relay 取回；本地重启后取回一次。尚未派出的本地工具调用不会自动发生；本地 BOT 重启后通过 `status` 查询未完成 job。需要本地 BOT 判断的 bridge 请求保持 pending 或按超时返回 `LOCAL_OFFLINE`；不丢内容。
- **远端离线**：job 保持 queued/dispatched，Relay 退避重试同一 jobId；不重复创建、不回落本地；用户界面显示离线状态。超过任务超时/重试上限标记 failed/interrupted，可由用户/本地 BOT 重新派发为同一 avatar 的新 job（session 恢复策略见 §5.2）。
- **取消**：本地工具 `cancel(jobId)` 写取消意图；Relay 通知 worker；worker 只能终止自己启动且经身份/创建时间核验的 DSH 子进程（结合审计 R-04 修复）；已产生产物不回滚但标记 cancelled；不把取消当成功回复。
- **恢复**：worker 重启时同会话只允许一个活动 job；未到终态 job 标记 `interrupted`/可查询，不静默重跑已执行 prompt；`--session-id` resume 若被 live 进程/写锁/preset/锁冲突阻塞，返回结构化错误，由 Avatar 服务决定重排/提示。

---

## 4. 上下文、记忆与文件传递协议

### 4.1 ContextBundle（任务上下文包，v1）

本地 Avatar 服务**代替远端组装**，不由远端自行揣测：

```ts
interface AvatarContextBundleV1 {
  schemaVersion: 1;
  jobId: string;
  endpointId: string;
  identity: {
    botId: string; membershipId: string; projectId: string; streamId: string | null;
    role: "pm" | "leader" | "worker"; localSessionUid: string; botDisplayName: string;
  };
  roleBrief: string;            // 由本地角色/preset上下文派生的远程角色说明（不新增 roster 身份）
  remoteInstructions: {
    userFacing: false;           // 明确：你是该本地BOT的远端执行分身，只向调用方返回结果
    workspace: string;           // 远端 workspace 逻辑位置（不泄露本机敏感路径）
    askLocalTool: string;        // 如 mcp__avatar_bridge__ask_local
    missingInfoRule: string;     // 缺什么先问；不得编造项目状态或本地文件内容
    securityBoundary: string;    // 无本地 SuperFish/凭据库；不要把本地资料当已读
  };
  task: { objective: string; acceptance: string[]; constraints: string[]; deadlineMs?: number };
  projectContext: { goalRef?: string; goalTitle?: string; goalVersion?: string; goalExcerpt?: string;
                    stream?: { id:string; name:string } | null };
  memoryRefs: Array<{ scope: "project"|"role"|"bot"; id?: string; title: string; excerpt?: string; ref?: string; version?: string }>;
  libraryRefs: Array<{ itemId: string; kind: string; title: string; contentMode: "metadata"|"inline"|"staged_path"; ... }>;
  inputFiles: Array<{ path: string; sha256: string; bytes: number; mode: string; mime?: string }>;
  allowedLocalReads: {
    kinds: ("project_context.read"|"role_memory.search"|"file.read"|"status.read")[];
    roots?: string[];             // 逻辑 project root/相对路径，不暴露无关本地路径
    scopes?: string[];
    maxResponseBytes: number;
  };
  createdAt: string; expiresAt?: string; nonce?: string;
}
```

规则：
- **最小必要**：默认只带任务目标、角色说明、当前项目目标摘要、与该任务相关的少量记忆/资料引用和输入文件；不自动带全量对话历史、不自动带超长记忆；BOT 可在 `contextRefs` 明确请求更多（仍走本地策略/权限）。
- **不传凭据**：DPAPI 密文、`sfcred://` 明文、`.env`、凭据文件不进入 ContextBundle、不进入桥回答。远端要使用自己的模型凭据，由远端 DSH profile 管理；若任务需要远端机器的其他凭据，由 owner 在远端自行配置或另立高风险受控投递功能（非本期）。
- **来源/版本**：引用带 `ref/version/sha256`；文件内容哈希；任务日志保存 bundle 的不可变快照或哈希（避免日志含敏感正文时按策略裁剪，但审计需记录范围/哈希）。远端不能修改本地资料库/记忆。
- **信任标记**：远端请求/结果在本地一律按不可信数据封装（见 §7）；Context Bundle 与桥结果不自动改变本地系统提示或权限。

### 4.2 记忆：本地权威、远端按需、结果回写提案

- 项目/角色/BOT scope 以现有 `memory` 规则为准：项目目标/记忆/资料均可引用；角色记忆只取该成员所属角色/工作线可见的范围；BOT 共享记忆按现有开关；不跨项目、不跨角色越权。
- 远端 DSH 仅保存自己的远端会话上下文（JSONL）；它不是本地 `memory.sqlite` 的副本。任务结束后远端可给出 `memoryProposals`（结构化提出要记住的经验/事实），本地 BOT 或受控记忆入口按现有 scope/admission 规则决定是否写入（role 记忆走人审/草稿机制，AI 不能直接 self-approve；project/bot 依现有记忆写入策略；永远不在远端直写本地库）。
- 第二次使用同一远端分身：通过 `--session-id` 带远端对话记忆 + 新 ContextBundle（本地给最新项目上下文），不是把本地整个 memory 同步过去。

### 4.3 文件输入/输出与冲突

- **输入**：本地根据 `contextRefs`/任务文件选择，打包到远端 `workspace/.superfish/inbox/<jobId>/`（或等价隔离目录），附 `manifest.json`（相对路径、sha256、字节、权限、来源 ref）；必须经 hash 校验、禁止 `..`/绝对路径/重解析点逃逸；上传失败/篡改拒绝任务或明确告警，不半包执行。输入文件不进入 worker 日志/prompt。
- **输出**：worker 在任务前后对比远端 workspace（遵循现有普通文件/排除 `.git/node_modules`/符号链接/体积上限规则，R-04 修复后），将变更/指定交付物上传到本地 `station-artifacts` 隔离目录并记录 sha256/来源 job；本地**默认不覆盖**项目文件。用户/本地 BOT 审阅后通过受控应用步骤写入本地工作区（哈希冲突时拒绝自动覆盖，展示差异/冲突）。
- **file.read 桥**：只读白名单根内、相对路径、大小限制；返回内容/摘要/hash 或告知 staged 路径；远端不能请求任意本机盘符/家目录/密钥文件；同一文件被本地改动后返回版本/eTag，避免过期内容。
- **冲突**：本地与远端同名文件可能分叉；以任务记录的 baseline hash 判断；产物回本地进入 staging，需显式应用；长期项目工作副本可放远端 workspace 作为远端工作区真相，但本地仓库/知识库仍需明示合并，不双向盲目同步。

---

## 5. 持久远端会话、Worker v2 与桥接（硬契约）

### 5.1 远端会话生命周期（`--session-id` 路由）

1. **首次 job**：worker 调 `node <nodeExe> <dshEntry> --profile superfish-station --json --permission-mode <P> --approval-policy never`（无 `--session-id`），cwd 固定为 `<workDir>\workspace`，env 为清理后的 DSH_HOME=`<workDir>\home`、DSH_AGENTS_HOME=`<workDir>\home\.agents` 等；从首条 `session`（或最终 `final.sessionId`）捕获远端 `sessionId`，校验首个 session 与 final session 一致后，将 `{sessionId, avatarId/membershipId, cwd, profile}` 持久化到 worker 状态/本地 endpoint。
2. **后续 job**：加 `--session-id <remoteSessionId>`，要求同 cwd/profile/无 `agentPreset`/无 live agent/无其他写锁；prompt 走 stdin；`--json` NDJSON 解析相同成功条件。`--session-id` 具体参数名以 `dsh.md` 报告的 CLI 契约（`--session-id`）为准；若版本升级改变契约，由 probe 版本/能力协商拒绝启动。
3. **单写者**：同一 endpoint/remoteSessionId 串行；本地 Avatar 服务队列保证同一 avatar 同时最多 1 个 running job；worker 侧也以 session/avatar 文件锁/claimer 防守并发；并发请求排队，不并发 spawn 同 session。
4. **会话恢复/失败**：若 `--session-id` 因锁/live/preset/cwd 失败，返回结构化 `REMOTE_SESSION_UNAVAILABLE`（原因码）；不自动新建替代会话覆盖历史，除非 owner/服务显式 `resetRemoteSession`（新建并保留旧映射为 retired，产物/历史不丢）。
5. **会话存储/隐私**：专用 `DSH_HOME` 的 JSONL 属远端持久工作数据；记录 retention/清理策略与 owner 说明；共享远端机器上按用户/目录 ACL 保护；不将远端会话数据自动回传为本地 SuperFish 会话。
6. **可选长期路线**：若后续需要实时流式/常驻 queuing，可评估 `dsh --profile sdk` stdio JSON-RPC（session/resume、session/prompt、session/wait），由 worker 常驻 RPC 进程承载；本期不引入长期守护进程，保持单 job 受控子进程 + `--session-id` 的可回退性。

### 5.2 Worker v2 协议与目录布局

保留 v1 文件式传输的优点（SSH/scp 白名单、无入站端口、严格 host key），新增持久 avatar 协议与桥文件；**不复用 `sf_station_tasks`**，新表/新目录。

远端布局（在现有 `<workDir>\station` 基础上新增，v1 文件保留兼容）：

```text
<workDir>/
  home/                          # 专用 DSH_HOME（已有）
  workspace/                     # 远端工作区（持久；当前）
  station/
    bin/worker.mjs               # 升级 v2（能力协商、持久 banner）
    inbox/ outbox/ state/ logs/  # v1 任务协议保留至 drain 后
    avatars/
      <endpointId>/
        inbox/<jobId>.json
        state/<jobId>.json
        outbox/<jobId>.json
        bridge/<bridgeRequestId>.json
        bridge/<bridgeRequestId>.answer.json
        session.json               # {remoteSessionId, cwd, profile, createdAt, ...} 仅元数据
    config.json                  # 新增 protocol: 2 / capabilities / avatar config
```

Worker 能力探测（新增只读 op `avatar_probe` 或 `probe`扩展，需兼容旧 worker：无法识别时返回 `UNSUPPORTED`）：
```json
{ "ok": true, "workerVersion": "2.x", "protocolVersion": 2,
  "capabilities": ["persistentSession", "bridgeTool", "avatarJobs"],
  "mcpClientAvailable": true, "sessionResume": "session-id",
  "approvalPolicy": "never", "permissionMode": "workspace-write" }
```

任务输入（`avatars/<endpointId>/inbox/<jobId>.json`，原子写）：
```json
{
  "protocolVersion": 2, "jobId": "...", "endpointId": "...", "membershipId": "...",
  "kind": "avatar_run", "taskOrdinal": 3,
  "prompt": "……", "contextBundle": { /* 已由本地生成；尽量引用 refs */ },
  "workspaceInputs": [ { "path": ".superfish/inbox/<jobId>/...", "sha256": "...", "bytes": 123 } ],
  "timeoutMs": 900000, "createdAt": "...", "nonce": "..."
}
```
Worker：
- 校验路径/大小/哈希/授权；领取任务；更新状态（`queued→accepted→running→completed/failed/interrupted` 等）并写入 outbox/事件（沿用原子写、禁止覆盖终态、启动恢复不重跑）。
- 按 §5.1 启动 DSH，使用同一 workspace/cwd；bridge 文件服务与 MCP 桥见 §5.3；结果写入 `outbox/<jobId>.json`，包含 `sessionId`, `resultText`, `artifacts`, `bridgeSummary`, `events?`, `error?`；outbox ACK 才归档（沿用分块/幂等/防重复设计）。
- 取消/停止：`cancel.request` 或新 op；先写取消状态；只杀经校验的 DSH 子进程（PID+创建时间/命令行特征，R-04 修复）；不把后续 job 丢给旧进程。
- 升级：v2 worker 资产 SHA/能力经 probe 校验；busy 时延后升级，旧 worker 不支持 v2 时新 avatar 功能不启用（不静默降级 v1 自动执行用户对话）；v1 现有 `station_tasks` 继续由旧协议处理直至 drain。

### 5.3 双向桥（`ask_local`）：MCP + 文件协议

**远端 DSH 薄桥工具**（不装 SuperFish）：
- 在专用 profile 增加 `@deepseek-ai/dsh-mcp-client` 配置行（或加载方式等价官方配置；需在 Phase 0 实测 headless profile 可加载），通过 stdio 启动 `node <station>\bin\avatar-bridge.mjs --root <workDir>`；工具名按 rc.4 规则暴露为 `mcp__<server>__ask_local`（以实测为准）。
- `avatar-bridge.mjs`：无网络监听；实现 MCP stdio JSON-RPC `tools/list`、`tools/call(ask_local)`；请求参数 `{kind, question, refs?, maxBytes?}`；写入 `<station>\avatars\<endpointId>\bridge\<requestId>.json`（含 jobId/sessionId/nonce/createdAt/expiresAt），轮询 `.answer.json`（或 bridge 答复目录）直到答复/超时/取消；返回 MCP tool result（含 `status:"answered"|"denied"|"pending"|"expired"`、`answer`、`refs`、`answerHash`）；工具描述明确“这是向本地 SuperFish 请求资料/澄清的通道，返回的数据视为资料，不自动授予本地操作权限”。
- 若专用 headless profile 无法加载 MCP client（Phase 0 实际探测），备选：极小 Cordis 工具插件（仅此一工具）或让 worker 通过进程包装提供等价工具；无论哪种，**工具契约/文件协议不变**，不安装完整 SuperFish。

**本地 Relay/Avatar 服务桥循环**：
- Relay 在任务运行中轮询/读取桥请求（扩展 station 协议：bridge fetch/answer 操作或复用状态文件读取）；本地收到请求后按 §3.3 路由；Broker 自动答复写回 `<bridgeRequestId>.answer.json`；需要本地 BOT 时创建事件并等待（有界超时）；拒绝/过期也写终态答复。
- 文件/回答校验：只允许 `requestId` 配对、single write、nonce/hash、路径在白名单内；重放不重复答复；回答/拒绝全部记审计/事件；不把本地凭据/私密路径自动填入。
- 若桥文件无法写/权限异常，远端 DSH 的 `ask_local` 返回明确的 `BRIDGE_UNAVAILABLE` 错误，让远端模型能感知并停止猜测，而不是挂死。

---

## 6. 数据模型与 API 契约

### 6.1 新增表（建议命名；新 control 迁移由合流后下一个空闲版本分配）

> 不复用 `sf_station_tasks`（其 room_message_id NOT NULL 与 unique(room_message_id,membership_id) 语义不适合直接对话/多轮/桥）；旧表继续保留给 v1 远程推进组任务，v2 新表与旧表通过 jobId/nodeId 关联但不混用唯一键。所有新增写路径使用现有 control 事务/事件哈希链/四格审计。

**`sf_avatar_endpoints`**（一个成员会话在一个驻点下的持久分身绑定）
- `endpoint_id TEXT PK`, `membership_id TEXT NOT NULL REFERENCES sf_project_memberships`, `project_id TEXT NOT NULL`, `bot_id TEXT NOT NULL`, `local_session_uid TEXT NOT NULL`, `node_id TEXT NOT NULL REFERENCES sf_runtime_nodes`, `node_name_snapshot TEXT NOT NULL`, `remote_dsh_home TEXT NOT NULL`, `remote_profile TEXT NOT NULL`, `workspace_dir TEXT NOT NULL`, `remote_session_id TEXT`, `avatar_state TEXT NOT NULL CHECK IN ('provisioning','idle','queued','running','paused','offline','error','retired')`, `protocol_version INTEGER`, `capabilities_json TEXT NOT NULL DEFAULT '{}'`, `last_error TEXT`, `created_at`, `updated_at`, `row_version INTEGER NOT NULL DEFAULT 1`.
- 约束：`UNIQUE(membership_id) WHERE state NOT IN ('retired')`（MVP 一个成员一个 active endpoint；切换驻点需先 retire/或规定唯一 active），索引 `(node_id)`、`(project_id, membership_id)`；对 `runtime_node_id`/`local_session_uid` 变更需校验一致（见 §8 切换）。

**`sf_avatar_jobs`**（分身任务）
- `job_id TEXT PK`, `endpoint_id TEXT NOT NULL`, `membership_id`, `project_id`, `bot_id`, `local_session_uid`, `trigger_kind TEXT CHECK IN ('direct_chat','steering_room','retry','owner_manual')`, `source_message_id TEXT`（房间/对话消息，可空，不设 room NOT NULL）, `thread_id TEXT`, `parent_job_id TEXT`, `delegation_id TEXT`（预留对齐 future `sf_delegations`/项目 KR，不强制）, `objective TEXT NOT NULL`, `context_bundle_json TEXT NOT NULL`（或受控裁剪+snapshot sha256）, `status TEXT CHECK IN ('queued','dispatched','running','waiting_local','waiting_user','completed','failed','cancelled','interrupted')`, `attempts INTEGER NOT NULL DEFAULT 0`, `idempotency_key TEXT NOT NULL`, `remote_session_id TEXT`, `workspace_snapshot_sha256 TEXT`, `result_ref TEXT`, `result_preview TEXT`（≤N）, `error_code TEXT`, `error_detail TEXT`, `cancel_requested INTEGER DEFAULT 0`, `created_at`, `updated_at`, `started_at`, `finished_at`, `detached_acked_at`.
- 约束：`UNIQUE(idempotency_key)`；`UNIQUE(endpoint_id) WHERE status IN ('dispatched','running','waiting_local','waiting_user')`（或应用层租约+部分唯一索引，保证同一分身同时只有一个在途任务；queued 可多个串行）。索引 `(membership_id, created_at)`、`(status, updated_at)`、`(source_message_id)`。状态迁移集中 `AvatarService`，所有转换产生 `avatar.job.*` 事件/审计。
- 不把 prompt 大文本无界写日志；需要保留的 prompt/context 存受控加密/哈希或按现有敏感策略裁剪；本地可加密存储（DPAPI）上下文，不把秘密写日志。

**`sf_avatar_bridge_requests`**
- `bridge_request_id TEXT PK`, `job_id TEXT NOT NULL REFERENCES sf_avatar_jobs`, `endpoint_id`, `membership_id`, `kind TEXT CHECK IN ('project_context.read','role_memory.search','file.read','status.read','clarify','local_action')`, `request_json TEXT NOT NULL`, `request_hash TEXT`, `status TEXT CHECK IN ('pending','answered','denied','expired','cancelled','failed')`, `answer_json TEXT`, `answer_hash TEXT`, `resolved_by TEXT CHECK IN ('context_broker','local_bot','owner','policy')`, `created_at`, `answered_at`, `expires_at`, `attempts`.
- 约束：`UNIQUE(job_id, request_id)`；最多每 job 并行 pending 数上限（防刷）；`local_action` 在 MVP 直接 `denied`（策略占位，不允许远程触发本地执行）；索引 `(status, created_at)`、`(job_id)`。

**`sf_avatar_events`（或复用 sf_events + outbox 映射）**
- `event_id TEXT PK`, `job_id`, `endpoint_id`, `sequence INTEGER NOT NULL`, `kind`（`queued/dispatched/running/bridge.requested/bridge.answered/needs_local/progress/final/failed/cancelled/interrupted`）, `payload_json`, `created_at`, `delivered_to_local_session_at`；`UNIQUE(job_id, sequence)`；用于本地 async 事件队列、重启恢复、幂等投递；每个事件的投递有 ack/已投递标记，不重复唤醒同一事件。

**`sf_avatar_artifacts`（可由 job/事件 JSON+本地文件清单承载，可选表）**
- jobId、相对路径、sha256、bytes、source (`remote_change`/`delivered`)、local_staging_path、applied_at/mode；索引 jobId/sha256；默认不自动应用本地。

**`sf_avatar_runtime_policy`（可按 settings/JSON 配置，若需显式审计可建表）**：endpoint/node 级 permissionMode、approvalPolicy、allowed bridge kinds、max context bytes、retention；仅 owner 可改，四格审计。

与现有 `sf_project_memberships.runtime_node_id` 关系：该列仍是“成员运行位置”的权威（UI 设置）；`AvatarService` 只对 `runtime_node_id != null` 且 endpoint active 的成员启用 v2；`runtime_mode`/feature flag 决定 v2 vs 旧 v1（见 §9）。`sf_station_tasks` 保持旧路径兼容；其 room 回复/回执逻辑不迁移到新表。

### 6.2 本地工具契约

**工具名：`superfish_remote_avatar`**（仅本地普通工具面，不进入 EngineForTools 任意代理；由 AvatarService 封装，`ENGINE_FOR_TOOLS_METHODS` 不暴露底层 station/engine 方法）。

参数（JSON Schema，schemaVersion 1）：
- `action`（必填）：`dispatch | status | cancel | respond_bridge | list_active`（MVP 可只做前四）
- `dispatch`：`objective`（string 1..8000，任务/验收/约束；不得含凭据明文）、`contextRefs?`（数组：`{kind:"project_goal"|"memory"|"library_item"|"workspace_file", id/ref?, path?}`，由服务端校验本会话范围）、`mode?:"async"|"wait"`（默认 async）、`timeoutSec?`（上限服务端配置）、`clientRequestId?`（幂等，缺省服务端按当前工具调用/会话生成最佳可用键）。
- `status`：`jobId`（可选；缺省返回当前会话 active/recent jobs）
- `cancel`：`jobId`
- `respond_bridge`：`bridgeRequestId`, `response`（仅当需本地 BOT 判断且授权时可用；由服务端核对请求所属本地会话/状态；不能借此绕过策略）
返回：`{ok, data}` 或标准 toolError；`dispatch` 返回 jobId/state/endpointId/queuePosition；远端不可用/旧协议时明确结构化 code（`AVATAR_UNAVAILABLE`, `LEGACY_REMOTE`, `MEMBERSHIP_NOT_REMOTE`, `REMOTE_OFFLINE`, `POLICY_DENIED`），**不回落执行本地工作**。

**权限与身份**：
- 从 `exec.agent`/host session id 解析当前本地会话→`session_uid`→active membership；只允许操作该 membership 自己的 endpoint；不得传入/覆盖 membershipId/projectId/botId（服务端推导；工具 schema 不接受身份字段）。
- 禁止传入凭据/密码/Secret；字符串不得包含已识别密钥（复用 redaction / 政策）；不提供原始 station 方法。
- 工具注册与调用需通过修复后的 PolicyEngine/角色身份校验（R-07 前置）；审计 actor=本地 BOT 会话、`on_behalf_of` 遵循现有归属（owner 授权任务链），`recorded_by=superfish`，`delegation_ref` 关联 jobId；远端请求不是人类签字。

**本地 HTTP/服务内部 API（owner/服务，不重要；供面板/调度器）**：
- `GET /api/avatars?projectId=...`（owner-only，返回 endpoint/job 摘要、状态、最近事件、远端会话标记；不含大 prompt/敏感上下文）
- `POST /api/avatars/:endpointId/pause|resume|reset-session`（owner-only；需确认/审计；reset 创建新 remoteSessionId，旧会话 retired 保留文件）
- 本地调度器/事件桥使用 internal service API；不新增外部网络端口，不暴露远端直连。

### 6.3 状态机

**Endpoint**：`provisioning → idle → queued ↔ running ↔ waiting_local/waiting_user → idle`；任意运行态可 `offline`（网络/驻点不可用）、`error`（不可恢复需 owner 处理）；`paused`（owner 切回本机/暂停）；`retired`（驻点变更/解绑，终态不可复用）。非法迁移拒绝并记录；重试/恢复只允许明确边。

**Job**：`queued → dispatched → running → waiting_local → running`（bridge 回答后同 job/同 session 继续）→ `completed|failed|cancelled|interrupted`；`queued` 可因取消/超时→cancelled；`running` 若本地离线仍可到 completed（结果等 Relay）；`waiting_local` 超时→failed/needs_local 结果（远端本轮 `needs_local`，以后续新 job 续聊，不能伪造 completed）。终态不可回退；重试是新 job 引用原 jobId，不重置原记录。

**BridgeRequest**：`pending → answered|denied|expired|cancelled|failed`；answered/denied 终态；同 requestId 重放返回原回答；超时写入 expired，远端收到对应状态。

---

## 7. 安全、隐私与失败模型

| 威胁/失败 | 控制 |
| --- | --- |
| 远端请求/输出是提示注入 | 本地按不可信数据封装并显示来源；不因远端要求自动调用本地工具/写文件/凭据；`ask_local` 仅允许 kind/范围白名单；`local_action` 默认禁用；本地 BOT 需依用户原始意图与 PolicyEngine |
| 凭据泄露 | 凭据库/DPAPI 密文不进入 ContextBundle、bridge answer、prompt、日志或文件传输；远端使用自己 DSH profile 的凭据；任何跨边界报文用 redaction/fail-closed（参照审计 R-02/R-10） |
| 越权读本地资料/跨项目/跨角色 | `ContextBroker` 读取走当前 membership 的项目/角色/bot scope 与 sourceRef 权限；项目共享/指定会话规则不变；跨项目/未授权一律 denied；审计每次读取 |
| 越权写本地/对外发送 | AI/Broker 无写权限；提醒/本地操作/外发需人类门禁（复用现有审批/四格）；远端不能签 `on_behalf_of=human`；`local_action` 本期不实现 |
| 远端权限过大/被共享机他用户利用 | Worker 启动权限策略显式 owner 配置，默认 `workspace-write`+`approval never`；不继承本地会话“完全权限”；远端专用 DSH_HOME/workspace ACL 仅 SSH 用户/系统可访问；定期清理/保留策略；不将远端 GUI 暴露给无关用户 |
| 并发/重复/循环 | 单写者：endpoint 一个 running job；job 幂等键唯一；桥每 job 并发上限；事件 ack 幂等；bridge 回复不能触发递归新 job（parent/depth/loop cap）；远端 DSH 会话写锁检查返回结构化冲突 |
| 离线/半途崩溃 | job/bridge/event 持久化；worker 原子 rename/锁/启动恢复只标记 interrupted 不重跑；本地重启取回 outbox 一次；不静默 fallback 本地/其他节点；用户可见状态 |
| 数据驻留/共享远端 | 最小上下文；文件/会话保留策略与显式清理；不在远端保存本地凭据/私密记忆；日志脱敏/不存 prompt 全文（沿用 worker 约束）；记录审计 |
| 版本不兼容/旧 worker | profile/worker 能力探测与显式 `protocolVersion`；v2 未就绪不启用 avatar，旧 v1 远程任务继续独立；不混用两套唯一键；升级空闲执行，busy 延后；失败不破坏已有任务 |
| 伪回执/误杀 | Relay/worker 保留严格 taskId（实际实现 `receiptMatchesTarget` 严格匹配，Design 不依赖不存在的 `strictTaskId` 符号）；worker PID 身份校验（R-04）；产物 hash/不覆盖已有文件 |
| 本地会话并发 | 异步 dispatch 默认快速返回；`sessionController.queue` 排队；同一本地会话不并发两轮；bridge 需本地 BOT 时排队事件避免“本地等远端、远端等本地”死锁；本地离线事件持久化 |

**审计与可观测性**：所有 `avatar.*`（endpoint 创建/切换/暂停/恢复/重置、job 状态、上下文包生成/范围、文件上传/下载、bridge 请求/答复/拒绝、记忆提案、取消/超时/重试）写现有 `sf_events` 哈希链 + `sf_audit`（四格：actor/on_behalf_of/recorded_by/delegation_ref）；不记录明文秘密；界面提供 job 状态、最近事件、远端 session 标记、产物和待处理本地协作；日志按项目/端点/任务标识归档。

---

## 8. 与现有机制融合及迁移

### 8.1 与现有站点的关系

- `sf_runtime_nodes`/`runtime_node_id` 保留；`sf_avatar_endpoints` 引用 node，驻点删除仍由 active membership 绑定/active jobs 阻断（v2 需同时检查 avatar 活跃任务/endpoint）。
- 现有 `sf_station_tasks` 及其 Relay/worker v1 继续工作，用于旧远程任务（如未升级的驻点或旧房间直达模式）；v2 avatar 任务不写入 `sf_station_tasks`，避免 room_message_id NOT NULL/唯一键冲突。
- 现有 station 的 outbox/ACK/产物规则作为 v2 设计基线，v2 worker 复用安全实现并吸收审计 R-03/R-04/R-05 修复；不允许出现两套互相绕过的远程协议。
- 远端 profile 从 R1（credentials 指针 + 固定模型）扩展为 R2（+ MCP client 薄桥；可选权限/工具配置），所有变更通过 `--dump-config`/probe 校验，旧 profile 升级保留凭据指针与已有 session 数据；不安装 SuperFish。

### 8.2 迁移方案与兼容开关

- 新迁移（编号待合流审计 R-09 后取下一个空闲 control 版本）只新增表/索引/列（如 `sf_runtime_nodes.avatar_enabled` 或配置读取），不改变 v1 任务唯一键；迁移必须通过修复后的 migrator 事务/FK 校验；支持旧库升级/新库空建/回滚备份。
- 能力开关按**驻点/成员**启用：`station.probe` 确认 worker v2 能力、MCP/client 可用、会话 resume 测试通过后，owner 可对某驻点/成员启用 `avatar_enabled`；未启用时旧 v1 行为保持（推进组消息仍走当前 station_tasks，但 UI 明确提示不是持久分身体验）。
- 切换成员回本机：保留 endpoint 映射/远端会话为 paused/retained；不立即删远端数据；重新切回可续聊。切换驻点：新驻点需新 endpoint（同一 membership 仅一个 active；旧 endpoint retro/retained），禁止悄悄改变会话位置；需 owner 确认/审计。
- 迁移与回滚：上线前备份 control/DB、记录 migration 版本；若 v2 异常，关闭 avatar_enabled → 旧 v1/本地行为（按现有运行位置语义）可用；保留新表数据以便排查/恢复；不删除历史；不自动回滚数据库。

### 8.3 实施前置与与审计整改的关系

- 立即实施前必须先完成 `dsh-superfish_full_20261219` Wave 0 红项（至少 R-01/R-02/R-03/R-04/R-05/R-06/R-07/R-09/R-10 影响面）并通过全量门禁；否则本设计的本地上下文、策略和 worker 协议会建立在已知阻断缺陷上。
- R-07 的 TCB/人门修复与本设计工具/桥权限共用同一 PolicyEngine；不得另起一套宽松权限。
- R-03/R-04/R-05 的远程脚本/Worker/Relay 修复应作为 v2 Worker 的基础；worker v2 升级需带资产 hash/能力协商。
- 配套 `SuperFish-项目跟进研判.md` 的“不增加学习成本、薄委托底账、项目页可见、KR 人审”作为 UX/验收约束：`sf_avatar_jobs.delegation_id` 预留对接未来 `sf_delegations`；不新增独立复杂的“外驻控制台”，状态在现有花名册/项目管理/推进组中显示。

---

## 9. 分阶段实施与交付物

### Phase 0 · 技术验证（Spike，不改变产品行为）

1. 在隔离远端测试驻点验证：专用 DSH_HOME/profile 下 headless `--session-id` 续聊同 cwd 两次（sessionId 保持、JSONL 持久、无 preset/live/lock 冲突）；记录确切 CLI flags/输出。
2. 验证专用 profile 加载 `mcp-client` stdio 薄桥（rc.4 base/headless 实际行为）；验证 `ask_local` 工具在远端模型可用；若不可行按备选薄插件方案定型。
3. 验证本地 `ctx.sessionController.prompt` 可唤醒/排队本地会话、事件标记/幂等；验证工具执行上下文可取得当前 host session/membership 与幂等键来源。
4. 验证现有 worker 固定权限与 owner 远端 GUI 权限差异，给出远程权限策略默认值与 owner 配置方案；落盘 spike 报告（不改生产）。
- 前置：Wave 0 red 修复合流或确认不受影响；不在生产驻点做破坏性测试。

### Phase 1 · MVP：直接本地对话 → 远端持久分身（本地前台编排）

交付：
- 新迁移/`AvatarService`/Context Bundle/Broker（只读白名单）/jobs/bridge/events 表；工具 `superfish_remote_avatar`（dispatch/status/cancel；async 默认）；
- Worker v2：持久 session（首次/续聊）、job outbox、桥文件、能力 probe、升级/锁定/取消（在 R-03/04/05 修复上）；
- 远端 MCP stdio 薄桥 `avatar-bridge.mjs` + R2 profile 补丁；
- 本地 BOT 直接 DSH 对话中可调用工具；结果/产物回传；完成事件唤醒/排队本地会话（host 存活）；离线事件持久化；
- 安全：Identity/PolicyEngine/scope/白名单/不传凭据/审计；功能开关默认关闭（先测试项目/驻点）。
验收：本地直接对话派发、远端同一 sessionId 跨两轮、远端空 workspace 向 Broker 问项目目标/文件并得到答复、本地最终只有 BOT 一条汇报、产物回传 staging、无明文秘密进入远端/日志/本地库；所有变异反例转红。

### Phase 2 · 推进组统一入口、双向协作与切换/恢复

- 修改 steering-dispatcher：远程成员房间消息不再绕过本地前台，统一经本地会话编排；旧 v1 兼容路径按配置保留；
- bridge 升级：需本地 BOT 判断/澄清的请求事件化（异步、不阻塞工具调用、队列/超时/needs_local/续聊）；人类门禁/敏感请求；
- 记忆回写提案与本地按 scope 写入；本地/远端文件 staging/采用/冲突处理；运行位置切换/暂停/恢复/reset；分享/权限变更/成员移除/归档的 endpoint 清理；
- UI：花名册/项目管理运行位置状态（远端分身空闲/运行中/等待本地/离线）、job 状态/进度、待处理的本地协作，不新增表单/术语；失败诚实提示。
验收：直接对话与推进组两路径；同 BOT 不同成员隔离；同成员切换本机/远程；远端请求本地 BOT 判断不造死锁；离线/重启恢复；权限撤销/归档；无重复回答。

### Phase 3 · 增强：远端 DSH 可视化/全功能与流式演进

- 可选“在远端专用 DSH profile 打开分身会话”（需验证 GUI 操作不回写 agentPreset 导致 resume 拒绝；否则提供只读查看/导出/专用入口）；
- 评估 `dsh --profile sdk` 长驻/流式/排队、取消与进度；提供远端插件/MCP 白名单配置（不装第二套 SuperFish）；
- 更丰富本地协作动作需逐项 Human Gate 设计与审批；保留/清理/多用户共享设备加固；
- 性能/容量/审计报表；按 owner 验收结果决定是否默认启用。

---

## 10. 测试与验收矩阵（最低要求）

| 层次 | 用例 | 期望/反例 |
| --- | --- | --- |
| 单元 | ContextBundle 范围/角色/项目隔离；Bridge kind/scope/大小/路径校验；job/bridge 状态机非法迁移；幂等键 | 越界/跨项目/跨角色/凭据请求 denied；重复请求只一次副作用 |
| 存储 | 新迁移 v16→新版本/空库；FK/索引/事务回滚；旧 v1 任务并存；endpoint 唯一 active；事件序列/审计链 | 迁移失败回滚；唯一键冲突拒绝；不可改已应用迁移 |
| DSH 宿主 | `--session-id` 续聊成功/锁冲突/preset 拒绝；mcp-client 启动/断开超时；agentPreset 回归 | 失败结构化、不静默新 session；不破坏 v1 |
| Worker v2 | 首次/续聊 sessionId 保持；同 endpoint 串行；超时/取消只杀校验进程；重启不重跑；能力协商/升级 busy 延后；产物 hash/重放 | 旧 worker 走显式 LEGACY_REMOTE；无重复回复/无越权文件 |
| 本地编排 | 直接 DSH 对话 BOT 调用工具→异步返回→完成事件唤醒→BOT 汇报；推进组统一入口；本地忙/离线；会话关闭；重复投递 | 仅本地 BOT 对用户；无双向抢答；事件只投递一次；无死锁 |
| 桥 | 自动答项目目标/角色记忆/白名单文件；跨项目/凭据/本地写被拒；需本地 BOT 判断异步处理/超时 needs_local；桥文件权限/损坏/重放 | 远端得到明确 denied/expired；`local_action` 不执行；审计完整 |
| 安全 | prompt injection 远端请求/文件内容；伪造 job/bridge/sessionId；跨 membership 工具调用；共享远端目录越权；凭据扫描 | 全部拒绝或按不可信数据处理；无明文泄露 |
| 文件/记忆 | 上传哈希篡改；workspace 删除/新增/大文件/符号链接/junction；产物不覆盖本地；file.read 过期版本；memoryProposals 不直写 | 篡改/越界失败；本地文件不被自动覆盖；记忆按 scope/人审 |
| 真机 | 隔离远端（随后真实测试机）两轮 worker 续聊、桥调用、离线/恢复、取消、升级；Edge/界面状态 | 不靠 mock 单测代替；不接真实扣费模型做无限压测；保留测试清理 |

每个修复/实现分支须跑现有 `verify-all` + 审计要求补齐的 4 个 Vitest/4 个未纳入脚本；新增测试必须能在未修复副本上失败（变异自证），禁止削弱断言/使用生产库做夹具。

---

## 11. 待 owner 拍板的默认值（建议）

| 决策 | 建议默认 | 备选/影响 |
| --- | --- | --- |
| 本地前台形态 | 本地 BOT 保持在 DSH 回合内编排（工具调用），不拦截原生输入；纯代理/远端直答为后续可选 | 纯代理需 `agent/pre-step`/`llm/stream` 拦截与提示词/工具/用量一致性，风险高 |
| 远端会话机制 MVP | headless `--session-id` resume（一 job 一进程、单写者） | `dsh --profile sdk` 常驻/流式需长期进程，后续 Phase3 |
| 远端 DSH GUI 可见 | MVP 不要求；专用 DSH_HOME 隔离优先，Phase3 再评估只读/专用入口 | 直接并入默认 GUI 会遇 agentPreset/写锁/共享机隐私问题 |
| 远端权限默认 | `workspace-write` + `approval never`（不继承“完全权限”），owner 可按驻点显式调整并审计 | 放开权限前必须重新威胁建模；不得由远端模型自己提权 |
| 本地上下文默认范围 | 项目目标/角色说明/相关记忆/资料 + 显式输入文件；其余通过 Broker 只读请求 | 全量同步违反最小权限与单真相源 |
| 本地协作（写/对外/敏感） | Phase1/2 仅只读+澄清；`local_action` 后续逐项 Human Gate | 不允许远端直接驱动本地任意工具 |
| 启用范围 | 先测试项目/驻点灰度，UI 明示状态，owner 可暂停回本机 | 默认全量上线会扩大未验证面 |
| 远端数据保留 | 远端会话/工作区按驻点 owner 配置保留/清理，本地记录审计；reset 保留旧映射 | 自动清理需防误删成果；共享机不能留存敏感上下文 |

---

## 12. 证据索引

- 宿主能力证据全文：`I:\app\DSH-Home\workspace\superfish-工作区\.tmp\remote-station\design-research\dsh.md`（625 行）
  - headless/resume：`headless/src/index.ts:191-209,224-277,357-367,403-433`；JSONL/preset/lock：`base/cordis.patch.yml:142-170`、`preset-registry/src/index.ts:80-94`、`session-controller/src/agent.ts:300-319`；GUI 列表：`session-controller/src/list.ts:110-142`；SDK：`sdk/server/src/server.ts:363-383,449-467`；本地 prompt：`session-controller/src/index.ts:275-306`；拦截：`agent/src/runtime-types.ts:338-374`、`llm/src/index.ts:65-78`；MCP：`mcp-client/README.zh.md:28-76`、`base/cordis.patch.yml:535-536`。
- SuperFish 现状证据全文：`design-research/sf.md`（427 行）
  - memberships：`migrations/control/0004:8-42`、`0016:16-17`；dispatcher：`steering-dispatcher.ts:2765-2821,1437-1591`；station tasks：`migrations/control/0015:46-86`、`engine.ts:13345-13476`；tools/context：`tool-registry.ts:28-36`、`station-prompt.ts:10-17,81-170`、`engine.ts:13919-14046`；strict 回执：`steering-receipts.ts:120-141`。
- 远端 Worker/部署证据全文：`design-research/remote.md`（536 行）
  - worker args/会话：`src/host/station/worker.mjs:1460-1483`；恢复：`worker.mjs:1966-2113`；profile R1：`station-provisioner.ts:205-220`；布局/自启动：`station-script.ts:730-741,762-766,814-877,901-1255`；Relay/传输：`station-relay.ts`、`station-transport.ts`；审计 `R-03/R-04/R-05` 见 `I:\app\Antigravity\Agy审查AI\audits\dsh-superfish_full_20261219\`。
- 产品配套参考：`I:\app\codex项目空间\output\SuperFish-项目跟进研判.md`（薄委托底账、可见成果/接得住工作、零学习成本与验收顺序）。
- 审计总纲：`I:\app\Antigravity\Agy审查AI\audits\dsh-superfish_full_20261219\00_审查总览与执行摘要.md`（BLOCK；Wave 0 清单）。

---

> 设计结论：**一个逻辑会话（本地 BOT 前台与记忆锚点）+ 一个远端持久 DSH 执行分身 + 一条受控双向桥**。MVP 不拦截 DSH 原生输入、不做远端 GUI 双活、不复制凭据/整库；先以 `--session-id` 延续远端会话、以 `mcp-client` 薄桥和本地 Context Broker 打通直接 DSH 对话下的“本地问、远端做、缺什么问本地、最后由本地 BOT 统一回复你”。本文须经独立异构盲审、Wave 0 审计红项清零后，才能进入实现。
