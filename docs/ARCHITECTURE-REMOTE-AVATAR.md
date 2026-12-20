# SuperFish 本地会话 × 远端持久分身 可执行架构设计

> [!WARNING]
> **实现状态（as-of 2026-12-21）： §21 追加已记录 Phase1A 核心 + Phase1B deferred-only 桥的隔离分支实现；`avatarEnabled` 默认 false，生产/live 仍为旧驻点一次性 DSH 执行，生产启用/发布需独立验收，不得把隔离证据写成生产已启用。**
> §0–§20 保留 v0.9 盲审设计规范原文（不是生产启用或发布声明）；实现范围、动态清单 provisional→authoritative 口径、Broker post-ingest 语义、签名/公钥与残余以 §21 和 `docs/AVATAR-PHASE1A-CONTRACT.md` §11 为准。旧驻点一次性 DSH 逻辑保持不变：成员 `runtimeNodeId` 非空时，调度器直接派远端一次性 DSH headless 会话任务，不唤醒本地成员会话；`superfish_remote_avatar` 是默认关闭的独立 v2 路径。

> 版本：`v0.9 盲审修订稿` + §21 实现口径追加｜日期：2026-12-19 / 2026-12-21｜主笔：Super Agent PM（超级肥鱼）｜状态：§0–§20 已按独立异构盲审修订并作为冻结规范；§21 记录本分支隔离实现与残余；生产启用待 owner 决策与独立验收。
> **修订优先效力**：§13（v0.2）、§14（v0.3）、§15（v0.4）、§16（v0.5）为完整替代条款；优先级 **§20 > §19 > §18 > §17 > §16 > §15 > §14 > §13**（与前文冲突时依次适用）（尤其是 endpoint 唯一键、bridge 幂等/等待协议、异步通知来源、Worker 锁、MCP 回程、共享机 ACL、事件唯一账本、兼容矩阵、Wave 0 gate）。其余章节为背景与细节，仍须与 §13 合读。
> 取证基线：`dsh-superfish @ ae3f896067f787d25b85afbce240759ce7cca13b`（main，2.11.0 本地集成；文中源码行号以该取证基线为准）；DSH `0.3.0-rc.4` 源码（本机 `DSH_SOURCE` 检出）。
> 证据报告（只读取证，本设计的事实底稿；路径相对研发认知工作区 `.tmp/remote-station/design-research/`）：`dsh.md`（625 行，DSH 宿主能力）、`sf.md`（427 行，SuperFish 现状）、`remote.md`（536 行，Worker/部署）。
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
- 不破坏既有产品红线：KR 人审、四格归属、六层策略、凭据不出宿主、零新增用户学习成本（参考工作区留存的《SuperFish-项目跟进研判》：让人看得见成果、让 AI 接得住工作；不新增表单/流程术语）。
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
- **Worker/Relay**：当前 worker 1.1.0/protocol 1（1.0.1 起字段兼容；1.1.0 新增 worker.json `workspace` 只读 dirent 摘要与可选 `config.snapshotIgnoredDirs`），8 个单向 StationOp，scp(SFTP) 只传 `%TEMP%\sf-station-<32hex>.json`，固定 profile 仅 credentials 指针 + 默认模型；工作区 `<workDir>\workspace`、专用 HOME `<workDir>\home`、station 目录 `<workDir>\station`；无网络/无端口；worker 串行单任务，启动恢复不重跑（`worker.mjs:1460-1483,1966-2113`；`station-provisioner.ts:205-220`；`remote.md` §2–§4）。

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
8. 终态通知（v0.2 修订，详见 §13 R4）：**不把完成事件伪装成普通用户消息，也不以 `steer` 打断当前回合。** 完成事件先写本地持久 outbox（eventId、jobId、目标 session/room、状态）；若 Phase0 确认宿主支持可区分的内部事件来源，则仅在本地会话空闲时以 `queue` 投递一次结构化 `[SUPERFISH_AVATAR_EVENT]`（系统提示规定它是数据、只汇报一次、禁止自动再派发）；若宿主不支持非用户来源，则不自动注入模型回合，结果保留在“待本地 BOT 汇报”收件箱/原推进组线程，由下次用户交互时本地 BOT 用 `status` 读取，或在现有项目状态槽位只读呈现；具体呈现路径由 owner 在 §13.7 拍板。Host 退出/重启后按 eventId 幂等恢复，不重复唤醒、不丢结果、不在用户不在时对外发言。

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
2. **本地前台 BOT 判断（v0.2 修订：必须终结本轮并释放远端写锁，详见 §13 R3）**
   - 需要理解用户意图、取舍、跨文档综合或写操作时，**不在正在运行的 DSH 进程/会话锁内长时间等待**。`ask_local` 只允许在短的 `inlineDeadline`（小于 MCP `toolCallTimeoutMs`，建议 ≤20s，实际以 Phase0 探测的 MCP 超时为上界）内等待 Context Broker 的确定性只读答复；若不能在窗口内由 Broker 自动完成（需要本地 BOT 判断、用户确认、本地离线等），桥立即返回 `{status:"deferred", bridgeRequestId}`，远端任务必须以 `needs_local` **正常终结**并释放 DSH 会话写锁/worker endpoint 锁。本地 BOT/用户回答后，Avatar 服务创建**新的 job**（`parent_job_id=原job`，相同 endpoint/remoteSessionId，新 idempotency_key）resume 同一远端会话，把答案/追加指令作为新 prompt；原 job 终态为 `needs_local`（不是 completed/failed），不出现 `waiting_local→running` 的同 job 状态迁移；超时/取消/重启均按此终态处理。
3. **人类门禁**
   - 涉及本地写操作、对外发送、敏感资料/任何凭据或非白名单本地动作 → 不允许 Broker/BOT 自批；必须成为人类可见的待确认请求（复用现有 `superfish` 人门/面板），请求不通过则返回 `denied`。MVP 明确只支持只读上下文/文件/澄清；`local_action` 仅保留协议扩展位，不开放执行。

**防死锁原则（v0.2）**：默认 `dispatch` 为异步；`ask_local` 的同步等待只用于 Broker 自动只读答复（有严格上界）；任何需要本地 BOT/用户参与的问题都必须让远端本轮以 `needs_local` 安全结束并释放会话写锁，后续用新 job resume。没有“同 job 内等待本地 BOT 判断后再继续”的路径，杜绝本地等远端、远端等本地及同 session 并发写锁冲突。

### 3.4 权限切换、离线、取消与恢复（v0.3：以 §14 为准）

> 本小节旧表述已废弃：切回本机/在途任务策略、取消/超时终态竞争、`indeterminate` 不自动重跑、Bridge `deferred`/`needs_local` 与离线恢复，一律按 §14.1/§14.4/§14.5；旧“等待本地时保持同 job 运行/继续”的描述已删除。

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

### 5.3 双向桥（`ask_local`）：v0.3 以 §14.2/§14.3 为准

> 本节旧草案已废弃：远端仅通过专用 profile 的 `mcp-client` 薄工具调用 `ask_local`；本地 Broker 只在 `inlineDeadlineMs` 内对只读安全请求同步小答，否则返回 `deferred`，远端必须以 `needs_local` 正常结束并释放 DSH/worker 锁；本地回答后由 §14.3 原子创建唯一 child job resume。独立 bridge transport lane、超时/取消、请求身份与授权以 §14.2/§14.3/§14.6 为准；旧“远端轮询等待本地 BOT / 同 job 继续”不再有效。

## 6. 数据模型与 API 契约

### 6.1 新增表（建议命名；新 control 迁移由合流后下一个空闲版本分配）

> 不复用 `sf_station_tasks`（其 room_message_id NOT NULL 与 unique(room_message_id,membership_id) 语义不适合直接对话/多轮/桥）；旧表继续保留给 v1 远程推进组任务，v2 新表与旧表通过 jobId/nodeId 关联但不混用唯一键。所有新增写路径使用现有 control 事务/事件哈希链/四格审计。

**`sf_avatar_endpoints`**（一个成员会话在一个驻点下的持久分身绑定）
- `endpoint_id TEXT PK`, `membership_id TEXT NOT NULL REFERENCES sf_project_memberships`, `project_id TEXT NOT NULL`, `bot_id TEXT NOT NULL`, `local_session_uid TEXT NOT NULL`, `node_id TEXT NOT NULL REFERENCES sf_runtime_nodes`, `node_name_snapshot TEXT NOT NULL`, `remote_dsh_home TEXT NOT NULL`, `remote_profile TEXT NOT NULL`, `workspace_dir TEXT NOT NULL`, `remote_session_id TEXT`, `avatar_state TEXT NOT NULL CHECK IN ('provisioning','idle','queued','running','paused','offline','error','retired')`, `protocol_version INTEGER`, `capabilities_json TEXT NOT NULL DEFAULT '{}'`, `last_error TEXT`, `created_at`, `updated_at`, `row_version INTEGER NOT NULL DEFAULT 1`.
- 约束（v0.2）：`UNIQUE(membership_id) WHERE avatar_state <> 'retired'`（字段名统一为 `avatar_state`；仅允许一个非 retired endpoint；切换驻点必须在单一 control 事务/CAS 中完成：锁定 membership `row_version` + 确认无 active job → 旧 endpoint `retired` → 新 endpoint 创建/激活 → 同步更新 `runtime_node_id`；任一步失败整体回滚，返回 `ENDPOINT_SWITCH_IN_PROGRESS`）。索引 `(node_id)`、`(project_id, membership_id)`；`runtime_node_id` 与 active endpoint 的事务一致性见 §13 R1。

**`sf_avatar_jobs`**（分身任务）
- `job_id TEXT PK`, `endpoint_id TEXT NOT NULL`, `membership_id`, `project_id`, `bot_id`, `local_session_uid`, `trigger_kind TEXT CHECK IN ('direct_chat','steering_room','retry','owner_manual')`, `source_message_id TEXT`（房间/对话消息，可空，不设 room NOT NULL）, `thread_id TEXT`, `parent_job_id TEXT`, `delegation_id TEXT`（预留对齐 future `sf_delegations`/项目 KR，不强制）, `objective TEXT NOT NULL`, `context_bundle_json TEXT NOT NULL`（或受控裁剪+snapshot sha256）, `status TEXT CHECK IN ('queued','dispatched','running','waiting_local','waiting_user','completed','failed','cancelled','interrupted')`, `attempts INTEGER NOT NULL DEFAULT 0`, `idempotency_key TEXT NOT NULL`, `remote_session_id TEXT`, `workspace_snapshot_sha256 TEXT`, `result_ref TEXT`, `result_preview TEXT`（≤N）, `error_code TEXT`, `error_detail TEXT`, `cancel_requested INTEGER DEFAULT 0`, `created_at`, `updated_at`, `started_at`, `finished_at`, `detached_acked_at`.
- 约束（v0.2，详见 §13 R3/R4/R5）：`UNIQUE(idempotency_key)`；`UNIQUE(endpoint_id) WHERE status IN ('dispatched','running')`（只有真正占用远端 session/worker 的状态占锁；`queued/needs_local` 不占执行锁）；`status CHECK IN ('queued','dispatched','running','completed','needs_local','failed','cancelled','interrupted','indeterminate')`；增加 `cancel_requested_at/cancelled_by`、`lease_owner/lease_expires_at`、`remote_execution_id/outbox_seq/outbox_ack_at`、`row_version`；状态迁移集中 `AvatarService` 并以 CAS/row_version 条件更新，完成/取消/超时竞态以终态 CAS 裁决。索引 `(membership_id, created_at)`、`(status, updated_at)`、`(source_message_id)`。
- 不把 prompt 大文本无界写日志；需要保留的 prompt/context 存受控加密/哈希或按现有敏感策略裁剪；本地可加密存储（DPAPI）上下文，不把秘密写日志。

**`sf_avatar_bridge_requests`**
- `bridge_request_id TEXT PK`（与 wire `requestId` 同值）, `request_nonce TEXT NOT NULL`, `request_remote_seq INTEGER NOT NULL`, `job_id TEXT NOT NULL REFERENCES sf_avatar_jobs`, `endpoint_id`, `remote_session_id`, `membership_id`, `kind TEXT CHECK IN ('project_context.read','role_memory.search','file.read','status.read','clarify','local_action')`, `request_json TEXT NOT NULL`, `request_hash TEXT NOT NULL`, `status TEXT CHECK IN ('pending','answered','denied','expired','cancelled','failed')`, `answer_json TEXT`, `answer_hash TEXT`, `resolved_by TEXT CHECK IN ('context_broker','local_bot','owner','policy')`, `created_at`, `answered_at`, `expires_at`, `consumed_at`, `attempts`.
- 约束（v0.2，详见 §13 R2）：`UNIQUE(endpoint_id, request_nonce)` 与 `UNIQUE(job_id, request_remote_seq)`；`bridge_request_id` 由 worker 生成稳定 UUID/v7 并绑定 job/session，不允许远端模型自行换新 key；同 key+同 `request_hash` 只返回原答（幂等），同 key+不同 hash 返回 `REPLAY_MISMATCH` 并审计；每 job pending 上限；`local_action` MVP 直接 `denied`；索引 `(status, created_at)`、`(job_id)`。

**事件唯一事实与 outbox（v0.2，详见 §13 O5）**
- **`sf_events`（现有哈希链）是唯一事件事实源**；所有 avatar 语义事件写入 `sf_events`（带 jobId/endpointId/requestId 因果 refs/trace）。新增 `sf_avatar_outbox` 仅保存投递状态：`event_id`（FK/唯一）、`target_kind`（`local_session`/`room_thread`/`owner_panel`）、`target_id`、`delivery_state`（`recorded`/`queued`/`accepted`/`consumed`/`handled`/`failed`）、`attempt`、`lease_owner`、`lease_expires_at`、`accepted_at`、`consumed_at`、`handled_at`；`UNIQUE(event_id,target_kind,target_id)`，不重复保存语义 payload；每个状态有 CAS/幂等 ack；`delivered_to_local_session_at` 单时间戳废弃。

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

**Endpoint（v0.2）**：`provisioning → idle`，`idle ↔ queued`，`queued → running → idle`；`running` 远端正常结束（包括 `needs_local`）后释放执行槽；owner 可 `paused`（切回本机/暂停），网络不可用 `offline`，不可恢复 `error`，驻点切换/解绑 `retired`（终态）。非法迁移拒绝并审计；`paused/offline` 是否占 membership 唯一槽由 §13 R1 明确（active 标记 `avatar_state<>'retired'`；同时保留 `enabled` 控制是否可派发）。

**Job（v0.2）**：`queued → dispatched → running → completed|needs_local|failed|cancelled|interrupted|indeterminate`；`queued` 取消→cancelled；`running` 期间若 `ask_local` 不能由 Broker 在 inline 窗口内完成→**以 `needs_local` 终态结束并释放会话/endpoint 锁**；本地回答后创建新 job（parent_job_id、新 idempotency）resume。取消请求写 `cancel_requested_at` 由 CAS 与完成事件竞争，终态唯一；远端已执行但本地结果丢失时标记 `indeterminate`，禁止自动重试/盲重放，只允许人工确认后新 job 或查询恢复。终态不可回退；重试是新 job 引用原 jobId。

**BridgeRequest（v0.2）**：`pending → answered|denied|expired|cancelled|failed`；answered/denied 终态；同 requestId/nonce 重放返回原答，不同 hash 拒绝；超时写 expired；`deferred` 的 bridge 请求在远端本轮以 `needs_local` 结束后仍可被本地 BOT/用户回答（进入 answered），并通过新 job 续聊；未回答前过期/撤权则 expired/denied。

---

## 7. 安全、隐私与失败模型

> **v0.3**：本节旧泛化 ACL/HMAC/自动事件/共享机表述受 §14 修订优先覆盖；以 §14.2–§14.6 的威胁模型与门禁为准。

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

> **v0.3**：兼容矩阵、旧插件 unknown migration 行为、endpoint retired/outbox ACK pending 分列以 §14.7 为准。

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

### Phase 1 · MVP：直接本地对话 → 远端持久分身（v0.3：以 §14.8 的 1A→1B→1C 垂直切片为准；旧合并交付作废）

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

> **v0.3**：原“完成事件唤醒本地会话”的测试项作废，自动注入非用户来源在 rc.4 当前 API 不存在；以 §14.4/§14.9 的待汇报收件箱/下一次真实交互测试为准，其余仍适用。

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

- 宿主能力证据全文：研发认知工作区 `.tmp/remote-station/design-research/dsh.md`（625 行）
  - headless/resume：`headless/src/index.ts:191-209,224-277,357-367,403-433`；JSONL/preset/lock：`base/cordis.patch.yml:142-170`、`preset-registry/src/index.ts:80-94`、`session-controller/src/agent.ts:300-319`；GUI 列表：`session-controller/src/list.ts:110-142`；SDK：`sdk/server/src/server.ts:363-383,449-467`；本地 prompt：`session-controller/src/index.ts:275-306`；拦截：`agent/src/runtime-types.ts:338-374`、`llm/src/index.ts:65-78`；MCP：`mcp-client/README.zh.md:28-76`、`base/cordis.patch.yml:535-536`。
- SuperFish 现状证据全文：`design-research/sf.md`（427 行）
  - memberships：`migrations/control/0004:8-42`、`0016:16-17`；dispatcher：`steering-dispatcher.ts:2765-2821,1437-1591`；station tasks：`migrations/control/0015:46-86`、`engine.ts:13345-13476`；tools/context：`tool-registry.ts:28-36`、`station-prompt.ts:10-17,81-170`、`engine.ts:13919-14046`；strict 回执：`steering-receipts.ts:120-141`。
- 远端 Worker/部署证据全文：`design-research/remote.md`（536 行）
  - worker args/会话：`src/host/station/worker.mjs:1460-1483`；恢复：`worker.mjs:1966-2113`；profile R1：`station-provisioner.ts:205-220`；布局/自启动：`station-script.ts:730-741,762-766,814-877,901-1255`；Relay/传输：`station-relay.ts`、`station-transport.ts`；审计 `R-03/R-04/R-05` 见独立审计交付 `dsh-superfish_full_20261219`（`00_审查总览与执行摘要.md` 及对应分报告）。
- 产品配套参考：工作区留存的《SuperFish-项目跟进研判》（薄委托底账、可见成果/接得住工作、零学习成本与验收顺序）。
- 审计总纲：独立审计交付 `dsh-superfish_full_20261219/00_审查总览与执行摘要.md`（BLOCK；Wave 0 清单）。

---

---

## 13. v0.2 盲审修订与替代条款（优先于前文冲突处）

> 本节逐条回应独立异构盲审报告 `...\.tmp\remote-station\design-research\review-avatar-architecture.md` 的 **R1–R7（红）、O1–O8（橙）、Y1–Y3（黄）**。本节未实现代码；仍需复审、owner 决策及审计 Wave 0 清零。凡本节与前文不一致，以本节为准。

### 13.1 R1 · Endpoint 身份、唯一性与切换原子性

- `sf_avatar_endpoints` 主键 `endpoint_id`；唯一槽明确为 `CREATE UNIQUE INDEX uq_avatar_active_membership ON sf_avatar_endpoints(membership_id) WHERE avatar_state <> 'retired'`。**`paused`/`offline`/`error` 仍占槽**（同一成员保留原 endpoint/远端会话），只有 `retired` 释放槽；保留 `supersedes_endpoint_id TEXT` 记录切换来源，保留旧 endpoint 为 `retired` 供审计/恢复查询。
- `sf_project_memberships.runtime_node_id` 是 UI/权威运行位置；**唯一 active endpoint 与 `runtime_node_id` 必须在同一 control 事务内一致**。切换算法（CAS）：
  1. `BEGIN IMMEDIATE`；读 membership `row_version`、当前 endpoint、未终态 jobs；校验 owner 权限/目标 node probe `ready`+v2 能力+ACL 合格；
  2. 若有 `queued/dispatched/running` job：默认拒绝并返回 `AVATAR_SWITCH_BUSY`（或 owner 显式 cancel/pause 待其终态后再切），不在切换中静默丢弃/重定向在途任务；
  3. 旧 endpoint `avatar_state='retired'`，写 `supersedes_endpoint_id`；插入新 endpoint（`provisioning` 或 `idle`）并绑定同一 membership；更新 `runtime_node_id`、`row_version++`、审计/事件；COMMIT；
  4. 任一步失败整体回滚；重试同 row_version 的并发请求只有一个成功，另一个 `ENDPOINT_CONFLICT`。切换同一 node 但重置会话走显式 `reset-session`（新 endpoint，旧 retired，保留 JSONL/工作区元数据）。
- 约束/索引：`node_id` FK RESTRICT/不可删时保护（同时检查 active endpoint/active jobs）；`CHECK avatar_state IN (...)`；`protocol_version`/capabilities 由 worker probe 写入；禁止应用层仅改一边。
- 切换后新 endpoint 的远端 session/workspace 归属新 endpoint；旧远端 JSONL/工作区按 owner retention 保留，禁止把旧 remoteSessionId 直接挂到新 node。

### 13.2 R2 · Bridge 请求身份、重放与认证

- 统一字段：wire `requestId = bridge_request_id`（worker 生成的 UUIDv7/随机稳定 ID）；新增 `request_nonce`（每请求随机 128bit+，由 bridge 脚本生成，不由模型提供）、`request_remote_seq`（每 endpoint 单调递增）、`job_id`/`remote_session_id`/`endpoint_id`、`request_hash`（canonical JSON sha256）、`auth_tag`（对固定字段的 HMAC-SHA256）。
- 每 job 由本地 Avatar 服务生成一次性随机 `bridge_auth_key`（32B，随 job envelope 经 SSH/scp 交给 worker，仅注入 bridge MCP 子进程的受限 env/权限文件，不进 prompt/日志；本地仅保存 hash/密文）。`avatar-bridge.mjs` 只能使用该 key 生成/验证请求，模型传入的 `kind/question/refs` 经桥脚本规范化后签名；本地 Relay 在读取请求时验证路径（仅该 endpoint/job 的 bridge 目录）、job 活跃/归属、`bridge_auth_key`/hash/nonce/seq/expires；模型无法伪造/改变 requestId/answer。
- 唯一约束：`UNIQUE(endpoint_id, request_nonce)`、`UNIQUE(job_id, request_remote_seq)`；主键 `bridge_request_id`。幂等规则：**同 key + 同 request_hash → 返回原答（已 answered/denied 或原 pending 状态），不重复处理；同 key + 不同 hash → `REPLAY_MISMATCH` 并审计；新 nonce 但重复语义 → 允许但计入速率/pending 限额**。
- `answer` 由本地生成 `answer_hash`，写回 answer 文件时带 requestId/nonce/answer_hash/auth_tag；worker/bridge 验证后只消费一次（CAS `pending→answered`），重复写/重复答拒绝并记事件；本地撤权/权限失效会使关联 pending 请求立即 `denied`/`expired`，后续回答被拒；请求/回答大小/数量/期限硬上限。

### 13.3 R3 · `ask_local` 等待契约：Broker 同步快答 或 `needs_local` 终结（已选定）

- **不采用**“同一 DSH run 长时间阻塞等待本地 BOT/用户，同时在 waiting_local 里保留 session 写锁”。明确两种路径：
  - **路径 I（Inline Broker，唯一允许同 run 等待的情况）**：仅 `project_context.read`/`role_memory.search`/`file.read`/`status.read` 等**只读、确定性、预先授权**请求；本地 Context Broker 在 `inlineDeadlineMs`（建议 15s，必须 < 实测 MCP `toolCallTimeoutMs`，后者建议≤30s）内自动答复；远端 MCP `ask_local` 在超时前收到 `answered/denied`，DSH run 可继续；job 保持 `running`，不进入 waiting 状态，不延长本地工具调用。
  - **路径 II（Deferred / needs_local，其余一律）**：需要本地 BOT 判断、用户确认、敏感资料、本地写/动作、Broker 超时或本地离线/异常 → 桥在短等待后立即返回 `{status:"deferred", bridgeRequestId}`；远端 prompt 规则要求在收到 deferred 后**停止本轮，输出包含 `needs_local` 标记的最终答复并正常退出**。worker 校验标记/桥 deferred 状态，job 以 `needs_local` 终态结束，DSH 进程退出、JSONL 写锁释放、endpoint 执行槽释放；`bridge_request` 保持 pending。本地 BOT/用户/稍后服务回答（写 answered + 审计）后，由 Avatar 服务创建 **新 job**（`parent_job_id`=原 job，同一 endpoint/remoteSessionId，新 idempotency key，触发原因 `resume_from_bridge`，内容包含 answer + 原请求上下文摘要）resume 同一远端会话。旧 job 不迁移为 running；不允许同 job 在释放锁后偷偷续跑。
- 状态机删除 `waiting_local/waiting_user` 作为 job 运行态和 endpoint 锁状态；endpoint 在 `needs_local` 后回到 `idle`（可显示 `waiting_local` **仅作为 UI 派生状态/视图标签**，不占锁，不写入执行唯一索引）。`BridgeRequest` pending 可跨 job 存在，但必需 `expires_at`；回答后只能通过新 job 使用。
- 取消/超时顺序：先持久化 `cancel_requested_at`/CAS，worker 对经身份核验的子进程终止并写终态；若远端已正常写 outbox final，按 state_version/终态 CAS 裁决（已完成优先，不重复回滚；取消仅对未终态/显式中断生效）；旧进程释放后再允许新 job resume。所有路径单测/变异证明不得出现同 session 双进程。

### 13.4 R4 · 完成事件来源、用户可见性与防重复

- 事件是**程序事件**，不得伪装成普通用户消息：`event_id` 由本地生成并写入 `sf_events`（source=`superfish.avatar`、program actor），outbox 目标明确；内容使用固定不可伪造信封 `[SUPERFISH_AVATAR_EVENT v1]` + JSON（jobId/eventId/kind/status），系统提示明确规定：这是程序结果/提醒，不是用户指令；禁止根据它自动再 dispatch、写本地文件/调用敏感工具；只可汇报一次。
- **不要用 `steer`**。若 Phase0 证实 DSH 提供可区分的非用户来源/metadata 注入且不污染普通用户消息语义：本地 Host 空闲时以 `queue` 投递一次，忙时不插队；`sessionController.prompt` 的 `{accepted:true}` 只记 outbox `accepted`，不代表已消费/已汇报；以本地 BOT 在处理该事件后调用 `superfish_remote_avatar`/事件确认产生 `consumed`/`handled` 才闭环。若 DSH 不支持可区分来源：**不自动调用 `sessionController.prompt` 注入模型**；结果进入本地“待汇报”持久收件箱，在用户下次发消息时由本地 BOT 用 `status` 取回汇报，并在现有项目/推进组状态区只读显示；绝不把内部徽标/事件当普通消息让模型再次派单。
- 用户可见唯一结果路径（owner 拍板，默认建议见 §13.17）：本地直聊：原会话下一轮由本地 BOT 汇报（或宿主支持安全内部事件时的一轮程序事件汇报）；推进组：仅原 thread 一条本地 BOT 结果消息（通过现有发言/回复槽位；无第二条机器重复消息）。同一 `jobId` 的完成/失败/needs_local/cancel 只产生一个最终结果事件；重复 outbox/重投/多目标按 eventId+target 唯一幂等；用户发第二条消息、会话忙/冷/Host 退出、多个 job 同时完成、事件过期均需测试，结果不得被当作新任务递归派发。
- outbox 状态：`recorded → queued → accepted → consumed → handled`（失败分支明确记录）；一个事件可有多目标但每目标独立状态/唯一键；本地重启按 eventId 恢复；无 `handled` 前不重复触发模型；不把单一时间戳当交付完成。

### 13.5 R5 · Worker 会话锁与崩溃/并发协议

- **锁顺序（强约束）**：Worker 单实例锁（原机制）→ per-endpoint 原子锁目录/文件（`avatars/<endpointId>/lease.json`，独占创建 + `{leaseId, ownerWorkerId, pid, processStartTime, jobId, sessionId, acquiredAt, heartbeatAt, ttlMs}`，每秒心跳）→ DSH JSONL 内核写锁（最终仲裁）。所有锁按此顺序获取、逆序释放；持有 endpoint lease 时不得等待本地 BOT/用户（`needs_local` 前已释放）；任何失败先清理本 worker 自锁。
- 首次 session：worker 捕获 `--json` 首条 `session` 事件并在同一原子状态事务写 `{remoteSessionId, endpointId, cwd, profile, createdAt, firstJobId}`（`session.json` 原子 rename）；若本地已有不同 sessionId（并发/旧值）以 CAS 拒绝并报 `AVATAR_SESSION_CONFLICT`。后续 job 仅以该 `remoteSessionId` + 同 cwd/profile 调用 `--session-id`；即使本地误发也不得静默新建。
- 崩溃/恢复：进程存活判定使用 PID + 进程创建时间（Windows）+ 命令行特征（来自 R-04 修复），不能仅 PID；stale lease 仅在 heartbeat 过期且确认进程不存在/非本任务后回收；worker 崩溃恢复只把未终态 job 标 `interrupted/indeterminate`（保留远端 session），不重跑已发 prompt；不未验证强杀任何子进程（R-04 修复）；旧 worker lease 冲突返回 `REMOTE_SESSION_BUSY` 由 Avatar 服务排队。
- 并发：同一 endpoint 严格串行；同 worker 跨 endpoint 可串行（MVP 单线程），不得并行同 session；worker 清理/升级资产时若 busy 延后并拒绝 v2 新任务或返回明确 `UPGRADE_PENDING`；v1/v2 不在同一目录混跑。
- Phase0 必测负例（两进程竞争、live lock、preset 非空、cwd 不同、GUI 曾运行过、强杀后重启、时钟偏差）随后才能宣称 resume 能力；任一失败即禁用 v2 endpoint（保持旧 v1/本地）。

### 13.6 R6 · MCP 桥的可用回程、超时和传输通道

- **独立 Bridge 传输通道**：现有 station transport 按 node 串行会被长任务的 status/fetch 阻塞。v2 必须新增独立的 `bridge` 操作通道/每节点控制队列（单独 SSH/scp lane 或连接池，支持 `bridge_fetch`/`bridge_answer` 按 endpoint 游标/序号轮询与 ACK），与任务 enqueue/status/outbox 分开调度；本地 Relay 在 job 运行期间周期（≤1s 或由 worker side-channel 信号）拉取 bridge 请求并回写 answer；任何操作不得排在长周期 `status/fetch_outbox` 之后。Phase0/测试须证明长 job + 并发多 bridge + 慢应答 + 断网下 bridge 不被饿死。
- 远端 `mcp-client` 仅写入**专用 profile 的 R2 profile-only patch**（禁止 machine-level overlay），配置需在 Phase0 以 `--dump-config`/composed tree hash 校验；显式设置启动失败失败关闭（`failOnStartupError: true`，以 rc.4 实际 schema 为准）与 `toolCallTimeoutMs`（建议 30s，必须大于 inlineDeadlineMs 15s）；MCP server command 用绝对 Node 路径，cwd 位于 `<workDir>\station`，只传最小 env（不含 DSH_* 凭据/无关环境）；桥脚本不监听网络、不允许 HTTP transport（除非 owner 明确批准并做网络隔离）；它只可读写 `<workDir>\station\avatars\<endpointId>\bridge`，路径由 worker 绑定的 `endpointId/jobId` 强制，不接受模型传入的 root/路径。
- MCP 超时后 `ask_local` 立即返回 `deferred`/错误给远端模型，不把连接吊死；worker 把未回答 bridge 请求保留给后续 `needs_local` 流程；本地晚到 answer 仅通过新 job 使用（旧请求过期/取消）。桥文件格式/大小/seq/ACK、重放、损坏、断网、重启均有回归；若 Phase0 证实 `mcp-client` 在 headless profile 无法加载/无法可靠回程，则停在该功能门之前（不得用非受控 shell 临时绕过）；备选薄 Cordis 工具插件须经独立安全评审。

### 13.7 R7 · 共享远端机权限、ACL 与数据驻留

- **Phase 1 硬前置（建议 owner 采此默认）**：远端驻点只允许**独占的 Windows 登录账号/专用机器**；若多人共享同一 OS 账号或无法验证 ACL，v2 avatar 功能必须 **fail closed 禁用**（旧 v1 不受影响），不能只写“按 ACL 保护”。
- 初始化/`probe` 新增 ACL 检查：对 `<workDir>`、`home`、`workspace`、`station` 做 owner/继承/显式 ACE 校验（仅当前服务账号/SYSTEM/必需管理员组，拒绝 Users/Everyone/Authenticated Users 等非授权主体；拒绝 junction/reparse 继承逃逸），失败给出明确 `STATION_ACL_UNSAFE`；文档说明管理员/远端 GUI 用户信任面：能取得管理员权限者仍可读取远端 JSONL/工作区，owner 必须接受该信任模型；不把本地凭据送远端的规则不变（远端 DSH 自有凭据文件也需按此 ACL 保护）。
- 数据保留/清理由 owner 按驻点配置并审计；Session JSONL、上下文、桥请求/回答、工作区产物、日志按保留期清理；共享主机或不可信管理员场景不得启用敏感项目上下文。不默认启用“owner 可在 GUI 任意提权”——权限提升是独立受审计的宿主/驻点配置变更，不接受远端模型运行时提权。

### 13.8 O1 · Phase 0 证据型 Gate（可以失败）

Phase 0 每项交付可复查 artifact（命令、配置 hash、隔离 DSH_HOME 路径、日志/JSONL 片段、退出码）：
1. 两轮 `--session-id` resume 成功，sessionId 相同、cwd/profile/preset 校验；并验证 live 写锁、preset 非空、cwd 不同、GUI 曾运行四类负例。
2. 专用 headless profile 加载 `mcp-client` stdio：真实 `tools/list` 有 `ask_local`；若真实模型不可用则该子项标 `unjudgeable` 并不得宣称“模型可用”；用最小合成测试验证工具可见性；`failOnStartupError/toolCallTimeoutMs` 生效。
3. Bridge 回程压力：长任务同时发起 ≥3 并发桥请求 + 慢/超时/断网，验证独立 channel 不饿死、ACK/重放/取消/过期语义。
4. 本地 `ctx.sessionController.prompt`：确认 `queue`/`steer` 行为、是否支持非用户来源/metadata、`{accepted}` 与实际处理/完成的观察方式；若支持内部事件，给出可复现的回合来源证据，否则启用 §13.4 的“不自动注入、待汇报收件箱”回退。
5. 工具执行上下文：验证能以真实 `exec.agent`/host session 得到 hostSessionId/sessionUid、membership 和稳定幂等请求来源（如不可得，设计稳定键方案需 review，不允许“最佳可用键”猜测）。
6. SDK `--profile sdk` 对照：确认 session/resume/prompt/wait 能力及“无逐 prompt 结果归属/取消”限制；MVP 继续 one-shot resume 的决策依据落盘。
7. 远端共享机 ACL/探测正反例与 worker PID/崩溃恢复测试；未通过则 v2 保持禁用。

### 13.9 O2/O3/O7 · Profile、上下文与文件协议的安全执行细节

- **Profile/MCP（O2）**：R2 补丁只写专用 profile 目录（`home/profiles/<profile>/cordis.patch.yml` 或实测等价 profile-only 位置），不写 `$DSH_HOME/cordis.patch.yml` 机器 overlay；插件 allowlist（`@deepseek-ai/dsh-mcp-client` 精确版本/资产 hash），compose 后 config hash 校验并在 probe 记录；无网络监听的 bridge 脚本 env 白名单化；禁止继承任意 DSH_/DEEPSEEK_/云凭据变量；HTTP transport 默认禁用。profile R1→R2 升级保留 credentials 指针、model 设置与已有 session JSONL；升级前备份可回滚。
- **Context/file（O3）**：`contextRefs` 由本地服务端按 `membershipId+projectId+stream/role+jobId` 解析，调用者/远端模型不能传任意本地 root/绝对路径；每个文件用 `realpath` + no-follow/`O_NOFOLLOW`（平台等价）+ 拒绝 junction/symlink/reparse/ADS/硬链接逃逸 + Unicode/大小写归一化；强制单文件/总数/总字节/深度上限、MIME/魔数、禁止 `.ssh`/凭据/`.env`/系统目录；**内容正文默认拒绝，`libraryRefs` 默认 metadata；inline/staged 内容需要每任务显式授权策略/owner 确认**并审计；`memoryRefs` excerpt 经过 scope+redaction；上传/读取前后 sha256 校验；权限撤销/成员替换/项目暂停归档立即失效未回答桥请求与未下载上下文；采用结构化字段级 redaction（不依赖关键词猜测秘密）。远程输出/桥答案按不可信数据处理并做同样边界检查。
- **文件协议（O7）**：先上传所有输入文件到 staging（带 sha256/bytes/relative path/permissions），本地/worker 校验全清单哈希与白名单后才原子提交 manifest+job envelope（同一 manifest revision/hash）；任何失败/缺块 → job 不 claim、隔离/清理 staging 并记审计；不支持部分输入执行。v1 worker 只认 protocol 1 固定白名单，v2 使用独立目录/handler/协议版本；不得把 protocol2 envelope 发给旧 worker，能力不符显式 `AVATAR_UNAVAILABLE/LEGACY_REMOTE`。结果采集沿用真实 workspace 普通文件/排除/上限规则并新增“未采集/被跳过/删除/超限”明示报告；产物先 staging/本地 hash 校验，不覆盖本地既有文件，冲突需用户决定。

### 13.10 O4/O5/O6 · 取消/indeterminate、单一事件账本、兼容矩阵

- **取消/超时/恢复（O4）**：`cancel_requested_at/cancelled_by` 与 `row_version` CAS；远端完成事件/取消/超时并发只允许一个终态；取消在终态后不覆盖已完成，已产生结果可按规则仍报 cancelled-with-result；worker 只杀经 R-04 身份校验的子进程；Relay 失联恢复先核对远端 outbox/状态再决定终态；若远端可能已执行但本地无结果 → `indeterminate`，**禁止自动重试/盲重放**，必须 owner/用户确认后新 job（可先查询远端 outbox/artifacts 对账）；不把 `detached_acked_at` 混用作事件 ack，事件/outbox 状态分表/分字段明确定义。
- **事件账本（O5）**：`sf_events` 为唯一不可变 hash-chain 事实源；`sf_avatar_outbox` 仅存 event_id+target+投递状态/租约/attempt/时间，不重复语义 payload；`event_id` ↔ `SessionRequestId` 稳定映射（本地记录），`accepted/consumed/handled` 分离；每 target 唯一；重投按 eventId 幂等。本地结果/推送/审计都以 `sf_events` 的 `cause_event_id/trace` 关联 jobId/requestId；四格归属按动作类型预定义（程序事件 actor 为 service/bot session，非 human；敏感人门才由 owner 签）。
- **兼容矩阵（O6）**：

| 组合 | 读旧数据 | v1 station_tasks 派发 | v2 avatar 派发 | 说明 |
| --- | --- | --- | --- | --- |
| 旧插件 + v2 表/旧 worker | 可忽略新表（不迁移 schema 版本不兼容则拒绝启动） | 仅旧路径 | 不可 | 迁移失败不启用 v2；旧插件不得读新 schema |
| 新插件(flag off) + v1 worker | 可读 | 可（仅 v1 任务） | 不可（显式 LEGACY_REMOTE） | 默认兼容回退 |
| 新插件(flag on) + v1 worker | 可读 | 旧任务 drain 后可 | 不可（能力探测失败，fail closed） | 禁止静默降级 |
| 新插件(flag on) + v2 worker + endpoint | 可读 | 仅未迁移的旧任务（独立目录/唯一键） | 可 | 升级空闲；busy 延后/拒绝新 v2 |
| 新插件 + v2 worker 未 ACK/旧 endpoint retired | 可读 | 按旧规则 | 仅 active endpoint | retired endpoint 不接新 job |

- 迁移编号：合流审计 R-09 已新增 control/0017（root unbind）时，本设计迁移必须顺延取**下一个空闲编号**（预计 0018+；以合流后实际 `sf_migrations` 为准），不冲突；新版本需更新迁移计数/version/schema 断言；旧任务 `membership_id IS NULL` 行保留兼容；不可改已应用 migration hash；备份+升级+回滚演练通过后才启用 flag；`schema_edition` 是否递增由迁移规范/审计确认，不静默改。

### 13.11 O8 · Wave 0 解除 BLOCK 的硬门（不可由设计作者自证）

| 门禁项 | 必须满足 | 当前状态（本设计时） |
| --- | --- | --- |
| Wave 0 R-01…R-11（审计清单） | 每条已合并到同一集成树、修复 commit/证据/变异自证/独立复核；不得以“确认不受影响”代替审计责任人书面确认 | 并行修复中，未全合并/未验，**pending** |
| 全量动态门禁 | 系统 Node + DSH Electron Node 双运行时全部绿灯；按审计要求补齐 4 个 Vitest、worker 套件 24/24、presence/chat、PS 5.1 AST 静态门禁；**当前已过门禁不等于新实现通过** | 设计时基线与修复中，**pending** |
| 审计签字 | 由独立审计责任人（非设计/实现者）复核最终 commit 并明确解除 BLOCK；owner 发布授权另行取得 | 未取得 |
| 本设计实现门 | §13.8 Phase0 证据全部通过；复审（异构）0 红/0 橙；owner 拍板 §13.17 的决策 | 未开始 |

**发布结论**：任何 Wave 0 未清零、设计复审未通过、owner 未批准，均不得进入业务实现/迁移/启用/发布；本设计稿不是发布许可。

### 13.12 Y1/Y2/Y3 · 垂直切片、用户体验与 Owner 拍板

**Y1 拆分（避免 Phase1 大爆炸）**：
- **Phase 1A（无 bridge）**：新表/endpoint/job/outbox + Worker v2 持久 session + 工具 `dispatch/status/cancel` + 直接 DSH 对话派发与上下文/文件输入 + 结果 staging；结果先只存 outbox/面板/下一轮 `status`，不自动注入模型；验收：同一 sessionId 跨两轮 + 离线/重试/取消/单写者，不涉及 MCP/Broker。
- **Phase 1B（只读 Broker bridge）**：MCP 薄桥 + 独立 bridge lane + `project_context/role_memory/status/file.read` 自动答复（inline deadline）；deferred 请求返回 needs_local 并新建 job resume；验收：真机通道、超时、重放、权限撤销、无凭据；不涉及本地 BOT 判断。
- **Phase 1C（本地 BOT 异步协作）**：本地会话事件/待汇报收件箱 + 路径 II 回答/新 job resume + 只读/人类门禁；初始仅由下一次用户交互或安全的程序事件驱动；验收：不抢答、不重复、不递归、Host 离线/忙/冷恢复。
- **Phase 2**：推进组统一入口、本地 BOT 判断/人类门禁、切换/暂停/恢复/成员移除/权限撤销、staging 应用与记忆回写、UI 状态；旧 v1 兼容按矩阵。
- Phase 3：远端 GUI/只读查看协议、SDK 常驻/流式评估、更多远端 MCP/插件白名单、性能/容量；每项单独 ADR/评审。

**Y2 UX 默认（需 owner 确认）**：不新增“外驻控制台/术语表单”；花名册本地会话不变、只加“远端执行中/等待本地/待汇报”状态；直接对话的异步结果默认存在本地会话待汇报收件箱，在用户下一次发消息时由本地 BOT 汇报，不自动打断用户；如需主动完成提醒，优先复用现有桌面/SuperFish 项目页/推进组原 thread 单一槽位（见 §13.13 owner 决策），且同一 job 仅一条最终可见消息；用户当前回合/输入永不被 steer 抢占。

**Y3 / 必须 owner 拍板清单（新增/修正）**：
| # | 决策 | 建议默认（若 owner 不另行选择） |
| --- | --- | --- |
| 1 | 异步结果呈现唯一路径（本地会话下一轮 / 原推进组 thread / 项目页收件箱 / 安全内部事件） | 直接对话用待汇报收件箱+下一轮汇报；推进组用原 thread 一条本地 BOT 回复；不自动 steer；若用户要主动提醒，复用现有通知且仅重要/需决策 |
| 2 | 远端共享设备账号/ACL | 首期限独占 OS 账号/专用机；共享账号/ACL 不合格 fail closed，不支持 |
| 3 | 远端执行形态 MVP | one-shot headless `--session-id` resume；SDK 常驻/流式 Phase3 独立评估（承认无逐 prompt 归因/取消） |
| 4 | `ask_local` 续聊合同 | 已选 §13.3：Broker inline 短答；需要本地 BOT/用户 → `needs_local` 终结 + 新 job resume；不混用 |
| 5 | 上下文正文（memory/library/文件）授权 | 默认 metadata/摘要；正文逐任务显式授权+审计；凭据绝不传；文件 realpath/无跟随白名单 |
| 6 | 切换本机/远端/换驻点与在途任务 | 有在途任务默认拒绝切换（或 owner 显式 cancel）；endpoint 原子切换；旧 session/workspace 保留只读审计，不自动删除 |
| 7 | Wave0 “不受影响”签字与发布门 | 不接受设计作者自签；由审计责任人复核全部红项+双运行时/补测全绿；未解除 BLOCK 不实现/不发布 |
| 8 | 事件账本 | `sf_events` 唯一 append-only 事实；新 outbox 仅投递状态；不新建语义事件双轨 |
| 9 | v1/v2 混跑 | 按 §13.10 矩阵；v2 未 ready 不静默降级，v1 旧任务独立 drain；busy 延后升级 |
| 10 | 远端 GUI 可见/全功能 | Phase0 先验专用 profile/同 HOME 的 preset/lock 取舍；MVP 不要求 GUI 双活；只读查看/专用入口 Phase3 |
| 11 | 远端权限策略 | 默认 `workspace-write`+`approval never`（理解它是自动拒绝需审批动作，不等同 OS sandbox）；禁止远端模型运行时提权；提升权限需宿主/owner 显式配置与审计，不默认开放 GUI 调整 |
| 12 | 本设计实施启动 | Wave0 清零 + 异构复审通过 + Phase0 证据包 + owner 对本节 1–11 的书面选择；否则仅做隔离 Spike |

---

> 设计结论（v0.2）：**一个逻辑会话（本地 BOT 前台与记忆锚点）+ 一个远端持久 DSH 执行分身 + 一条受控双向桥**。MVP 不拦截 DSH 原生输入、不做远端 GUI 双活、不复制凭据/整库；先以 `--session-id` 延续远端会话、以 `mcp-client` 薄桥和本地 Context Broker 打通直接 DSH 对话下的“本地问、远端做、缺什么问本地、最后由本地 BOT 统一回复你”。本版已按盲审 R1–R7/O1–O8/Y1–Y3 修订，仍需独立复审通过、Wave 0 审计红项清零及 owner 对 §13.12 的拍板后，才能进入实现。

---

## 14. v0.3 第二轮盲审修订（最高优先，替代 §13 和一切前文冲突条款）

> 回应第二轮复审（报告末节）：四项阻塞橙 R2–R5，以及 O1–O5、Y1–Y4。仍待第三轮只读复审；不得进入实现。凡与 §13/前文冲突，以本节为准。旧 §3.4、§5.3、旧 Phase 1 已标注废弃；旧 §3.3/§6.1/§6.3 的修订版本与本节共同适用。

### 14.1 R2 · Bridge 信任模型：取消共享 HMAC，不把远端请求当“已认证的模型意图”

- **明确威胁模型**：远端驻点（Worker、MCP 薄进程、远端 DSH 会话、同 OS 账号下的其他进程）位于**被委托执行的半可信边界**。同一远端 OS 账号的任意代码都能读该账号可读文件；因此任何随 job 发往远端的对称密钥（原 `bridge_auth_key/HMAC`）只能证明“拿到该 key 的远端端点构造了请求”，**不能证明模型意图、不能防同账号恶意进程，也绝不能成为本地授予权限的依据**。原 HMAC `auth_tag` 方案作废。
- **采用**：① 请求/回答通道走宿主发起的受认证 SSH/scp 传输 + worker 单写目录（ACL，见 §14.6）；② 本地→远端**回答**由本地 Avatar 服务用**本地持有的 Ed25519 私钥**签名（私钥不出本地；远端仅带公钥验签，用于防答案文件被篡改/跨 job 串线，不证明模型意图）；③ 远端→本地**请求**不经远端密钥“认证”，而由本地按“job 活跃 + endpoint/session/绑定 + 允许的目录/文件 + Broker 只读策略 + 每 job 限额”校验，**一律视作不可信输入**；不因请求来自该 job 就放宽资料范围。④ 请求 `requestId` 定义为 MCP 工具首次调用生成的**稳定幂等 ID 并持久复用**（calls/retry 同 id），`nonce` 仅防重放/去重，`request_hash` canonical JSON（RFC 8785/JCS，字段排序固定）sha256；回答带 `requestId/answer_version/answer_hash/签名/公钥 keyId`，远端桥脚本验签后才返回 MCP 结果；本地公钥/私钥轮换与撤销写入配置/事件，旧 keyId 的未完成请求拒绝/过期；验签使用 constant-time 比较。
- 结论：**任何本文中“HMAC 证明请求来自合法模型/不可伪造”的语义删除**；桥的安全来自本地策略、只读 Broker、最小授权、审计与通道/ACL，不来自远端请求自证。远端模型可以通过 `ask_local` 影响请求参数（这是它的合法工具），因此 Broker 必须把它当普通不可信工具调用，不自动批准越权资料或任何本地动作。

### 14.2 R3 · `needs_local` → 唯一 child job 的原子幂等消费

- `sf_avatar_bridge_requests` 增加 `deferred_job_id`、`resume_job_id`、`answer_version INTEGER`（每回答一次递增；MVP 1）、`resume_state CHECK ('none','pending','enqueued','consumed','failed')`、`resume_idempotency_key`；`sf_avatar_jobs` 增加 `resume_from_bridge_id`、`consumed_answer_version`、`parent_job_id`；并新增唯一索引 `UNIQUE(bridge_request_id, answer_version)` 在 child job 表上（或独立 `sf_avatar_bridge_resumes` 表承载 `PRIMARY KEY(bridge_request_id, answer_version)`，推荐独立关联表避免 nullable 唯一陷阱）。
- 本地回答事务（单一 control `BEGIN IMMEDIATE`）：CAS `bridge_request.status='pending'→'answered'` 且写 `answer_json/answer_hash/answer_version`；对需要续聊的 answer，**同一事务**插入 `sf_avatar_bridge_resumes(bridge_request_id, answer_version, parent_job_id, child_job_id UNIQUE, resume_idempotency_key UNIQUE, created_at)` 与 child job（`status='queued'`，`parent_job_id=原job`，`resume_from_bridge_id=bridge_request_id`，同 endpoint/remoteSessionId，`trigger_kind='resume_from_bridge'`）和 outbox 事件；CAS 更新 bridge `resume_state='enqueued'`、`resume_job_id=child`；整个事务 COMMIT 后 Relay 才可发送 child。若 CAS/唯一冲突，返回已有 child（幂等），绝不创建第二个。
- 新 child 的 `idempotency_key = H(originalJob.idempotency_key, "resume", bridge_request_id, answer_version, answer_hash)`（与原 job 不同，且相同 answer/version 不能再次 resume）；`taskOrdinal` 由 child job 的 endpoint 事务分配，不复用旧 job 序号。child 的 prompt 包含原 job 目标/已产生 partial result/全部未决上下文摘要 + **仅该请求的 answer（标注 answer_version/validUntil）**；不是重新执行原用户指令的副本。若 answer 过期/撤权/endpoint paused/旧 job 已取消：拒绝创建或创建即 cancelled，记录审计；若 answer 已写但 child 发送结果不确定 → `indeterminate`，不得盲重发。
- 多个 pending 请求：一次 child 只消费一个 `bridge_request_id+answer_version`（可同时携带其他 *已回答且被本地明确选择* 的答案，但每个 answered 只允许出现在一个 child 的 `consumed_answer_version` 中，以关联表唯一约束保证）；原 job 终态 `needs_local` 保留 `partial_result_ref`、`unresolved_bridge_request_ids`、ContextBundle 快照 hash，保证本地恢复/用户改目标/撤权时可审计、可取消剩余请求；原 job 不转回 running。续聊前必须确认远端 session 锁已释放（§14.5），否则 `queued` 等待，不并发。

### 14.3 R4 · rc.4 宿主无“非用户来源”prompt：自动注入路线明确移出 Phase 1 验收

- DSH rc.4 `sessionController.prompt` 的公开请求只有 `requestId/sessionId/mode/content`，源码固定把来源生成为 `{kind:'user'}`；**当前没有插件可用的非用户内部事件来源**。文本 `[SUPERFISH_AVATAR_EVENT]` 或系统提示不是来源级认证/授权证明，不能靠它让模型“识别程序事件”。v0.3 **取消**“若支持则自动 queue 注入”的必选路线；**Phase 1 唯一验收路线为：持久收件箱 + 下一次真实用户交互由本地 BOT 用 `superfish_remote_avatar status` 取回并汇报**（直接 DSH 对话/推进组均如此；推进组原 thread 可把结果作为本地 BOT 在该轮回复的内容，不自动另起回合）。
- 若未来 owner 批准宿主扩展（DSH 增加受控非用户来源/内部事件 API 或 SuperFish 新增明确审批的 service），须另立 ADR/安全评审/Phase0 证据；在未批准前不实现、不测试通过、不写成 MVP 依赖。`sessionController.prompt(queue)` 只用于**真实用户消息或经人类明确触发的现有调度**，不用于伪造自动完成事件。原有 outbox 状态仍保留（eventId 投递到“待汇报收件箱”这一内部非模型目标/面板，不触发模型），事件在本地 BOT 读取并汇报后标记 consumed/handled；`steer` 永不用于此类事件。
- 直接对话中用户下一轮发消息时，本地 BOT 先查 `status`/未读 avatar 事件，再回答用户；同一 job 只汇报一次；本地 BOT 看见事件不得自动重新 dispatch；若用户没再说话，结果在既有项目/运行位置状态可见，不强行插话。产品 UX 默认值由 owner 在 §14.10 拍板。

### 14.4 R5 · Endpoint lease fencing 与 DSH 原生永久写锁

- `ttlMs/heartbeatAt` 只是**怀疑失联信号，不是抢占授权**。Worker 获取 endpoint 执行权前按顺序：原 worker 单实例锁 → endpoint lease（fencing token，整数单调递增，原子 CAS 写入 `avatars/<endpointId>/lease.json`）→ **尝试取得 DSH 原生 JSONL kernel lock**（最终仲裁）。只有**原 worker 进程与 DSH 子进程均经 PID+创建时间+命令行核验确认不存在**，且本 worker 成功拿到原生内核锁后，才允许 fencing token++、清理 expired lease、继续；否则一律 fail closed 返回 `REMOTE_SESSION_BUSY`/`indeterminate` 并提示 owner，不覆盖 session.json、不启动第二进程、不抢写。
- 所有 worker→本地 outbox/state 报文带 `fencingToken` 与 `jobId/sessionId`；本地 Relay 校验 token 等于 endpoint 当前 token，丢弃旧 worker 的迟到结果（防止旧 holder 恢复后写回）；旧 holder 若仍活，只能写 `indeterminate` 事件/等待 owner 终止该经过核验的进程树；TTL 过期且无法确认进程死亡时**绝不自动回收**。
- 必须测试（Phase0/单测）：活但卡死的 DSH holder 停 heartbeat、PID 复用、两 worker 同时 claim、旧 holder 迟到结果、DSH lock held/拒绝、lease 文件损坏/回滚、跨进程锁；任一异常不得双写。会话首次 `remoteSessionId` 绑定与 lease 同事务/原子文件写；后续用 `--session-id` 前必须验证 lease fencing token 与原生锁可得，冲突返回明确错误而非新建 session。

### 14.5 O1/O2/O3 · ACL、超时/取消、序号发号

- **ACL/O1（owner 必选）**：普通 NTFS ACL 不能防本机 Administrators；因此 Phase 1 只允许以下二选一：**(A) 专用设备/专用 Windows 账号**，且 owner **显式接受管理员/本地 SYSTEM 为可信主体**（记录精确 SID allowlist，禁止 Users/Everyone/Authenticated Users；管理员可读是已知信任面）；或 **(B) 对管理员也要保密** → 必须使用加密隔离/受控设备/不在此 host 运行，NTFS ACL 不足以宣称保密。probe 需校验 workDir/home/station/workspace 的 owner、继承、展开 ACL、显式 ACE、重解析点，异账号实测正反例（服务账号可读写、未授权普通账号拒绝、管理员按 owner 选择预期）；不合格 fail closed 禁用 v2（v1 不受影响）。owner 决策记录在既有项目推进组/既有决策槽，不新增表单。
- **超时/取消/O2**：配置契约强制 `inlineDeadlineMs + transportBudget < toolCallTimeoutMs < workerTaskTimeoutMs`；具体数值以 Phase0 在真实远端 MCP 上测得的 `toolCallTimeoutMs`/取消语义后填入。MCP/桥脚本必须在收到 `exec.signal` 或超时时把本 job 对应 `bridge_request` 原子标 `cancelled`（CAS pending→cancelled），通知 Relay 不得再写 answered；Relay 已写 answer 与取消并发以 request 状态 CAS 裁决（终态唯一）。若工具调用超时后 MCP 子进程仍存活/挂死，Worker 外层 deadline 必须终止经 R-04 身份校验的整个 DSH/桥进程树，job → `indeterminate`/failed，不把“已超时”当正常完成；`failOnStartupError` 必须实测生效但不等同运行时取消保证；Phase0 必须真实测试取消/超时/重启/断网/慢应答。
- **序号/O3**：`request_remote_seq` 采用 **job-scoped** 计数器，由 Worker 在 job 目录内单一写入者持有（`jobDir/seq.lock/counter` 与 request 文件原子落盘），从 1 连续递增（允许因失败/取消跳号的规则明示，但不重用任何已发布 seq）；同一 MCP 桥脚本并发调用通过 job 内单写锁/原子文件排号，不跨 job 共享；重启从已签名/已落盘最高 seq 与本地 ACK cursor 的 max 恢复，绝不重置。DB 唯一键使用 `(job_id, request_remote_seq)`；不再使用“服务重启从 0”的风险实现。

### 14.6 O4/O5 · 文件授权信号与 `needs_local` 上下文保留

- **授权信号/O4**：不新增表单。区分：(a) **已有明确授权**：owner 已在项目资料/知识库/项目工作区对当前 membership/project/role 授权且该资料为公开/当前范围 → 服务端可依据该既有授权（Library `allowed`/source 权限/项目根白名单）把 `contextRefs` 解析为可 stage 的输入，记录 `auth_grant_id/version/source=existing_policy` 与审计，不弹额外交互；(b) **未授权或敏感正文**（未共享资料、私人记忆、权限变更/过期、敏感文件）→ 默认拒绝，停止并走**既有**人门/审批流程（不在本设计新增新表单）；无授权则仅传 metadata/摘要，正文不传；(c) 授权绑定 job manifest（grant id/version/expiry/hash），项目暂停/归档/成员移除/撤权/来源缺失时在事务中拒绝新 job 并失效未下载/staging/未回答 bridge 请求；完成/取消清理 staging。`contextRefs` 只允许服务端解析，工具 schema 不接受任意路径/未授权正文。
- **needs_local 上下文/O5**：`sf_avatar_bridge_requests` 增加 `deferred_job_id`（request 首次进入 deferred 时的原 job）、`resume_job_id`、`answer_version`、`resume_state`、`expires_at`；原 job 终态 `needs_local` 保存 `resume_context_json`（不可变任务目标/ContextBundle 哈希/已产生 partial result/未决 request 列表/目标版本/权限版本/endpoint/sessionId）。本地回答前校验：原 job/endpoint 仍存在且未 retired/paused 禁止 resume、请求未过期、用户未改目标/撤权（目标版本 hash 不匹配则旧答案仅审计不自动续聊）、回答者授权；child 关联 `parent_job_id` 与唯一 `(bridge_request_id,answer_version)`；多 pending 一次一张回答/一个 child，原 job 状态可查询；若用户修改目标或撤权，剩余 pending 标 cancelled/denied 并通知本地 BOT。撤销后不自动恢复旧任务；旧 §3.4 中“LOCAL_OFFLINE 等待/同 job 继续”已删除，全部按 §14.2/本节。
- 其他 O1/O5 复审点：`sf_events` 唯一账本/outbox 分离保持；snapshot/partial result 由 Context Broker 只读提供，用户回答的授权范围只覆盖本次 child，不泛化成长期授权。

### 14.7 Y1–Y4 · 版本/冲突清理、兼容矩阵、Phase 0 门禁

- **Y1 membership 版本**：`sf_project_memberships` 当前无 `row_version`。v0.3 不假设它存在：endpoint 切换事务用 `BEGIN IMMEDIATE` + 条件更新 `UPDATE sf_project_memberships SET runtime_node_id=? WHERE membership_id=? AND status='active' AND runtime_node_id IS ?` 并检查 `changes()=1`（旧值 CAS）；endpoint 自身有 `row_version`；端点/任务写用各自 row_version CAS。如未来需要 membership row_version，须在迁移显式增加并全写路径递增，不在设计里假定。
- **Y2 前文冲突**：已删除/标注废弃 §3.4、§5.3 与旧 Phase 1；§6.1 状态已同步为 v0.2/v0.3 集合（旧 `sf_avatar_events` 定义删除，改为 `sf_events`+outbox；不再定义 `waiting_local/waiting_user` 执行态）。实现唯一权威 schema/状态以 §6.1（经 v0.3 修订）+ §14 为准；若旧章节再出现旧字段/旧流程一律作废。开发前须从文档生成一份“最终迁移草案”并复核。
- **Y3 兼容矩阵（明确拆列）**：
  - Schema：旧插件只认知 `control <= v16`（或它编译时版本）；**现有 migrator 对高版本/未知迁移的行为必须实测**——默认要求**旧插件遇到高于其认知的 control version 拒绝启动/只读保护，不得 assume 可忽略**；升级前备份，回滚需恢复到对应 schema 快照/备份，不能旧插件直接写新 schema。仅在新插件（认知新版本）下启用新表/flag。
  - 运行组合：`worker v1 + flag off` → 旧 v1 任务可用、v2 显式不可用；`worker v1 + flag on` → probe 失败，v2 拒绝、不静默 v1；`worker v2 idle + flag off` → 可跑 v1（v2 能力闲置）；`worker v2 busy/升级中 + flag on` → 暂停新 v2（返回 UPGRADE_PENDING）但既有 v1 任务独立；`worker v2 + flag on` → 允许 v2。旧/新任务的目录与 handler 必须真正隔离（v1 inbox/outbox/state 保留；v2 `avatars/` 独立文件/协议），outbox 未 ACK 时不得升级/清理，只在 ACK/终态后升级；retired endpoint 不接任务、其未 ACK 产物仍由原 endpoint 记录完成/清理；busy 期间 worker 旧版不接收 v2 envelope（按 protocol 版本拒绝，绝不丢字段继续执行）。每组合提供 smoke test 与升级/回滚演练才启用。
- **Y4 Phase0 分门**：Phase 0A（无 bridge）：`--session-id` resume 正负例 + worker 锁/fencing + 本地 dispatch/status/收件箱；Phase 0B（bridge）：`mcp-client` 在专用 profile-only 实际加载 + `tools/list` 合成调用 + inline/deferred/取消/超时 + 独立 bridge lane 压测；Phase 0C（本地主动事件）明确**当前 rc.4 不支持非用户 source**，列为未来宿主扩展，不阻塞 1A，Phase 1 不验收自动注入。真实模型不可用仅使“真实模型看到并调用工具”标 `unjudgeable` 阻塞 1B 的真实模型子项（合成 MCP tools/list/调用失败也阻塞 1B）；1A 不受影响。ACL 测试明确三类主体：服务账号（可读写）、未授权普通账号（拒绝）、管理员（owner A/B 决策对应预期，记录）。Phase0 通过证据+复审签字方可进入对应切片；owner 书面选择通过现有项目推进组/既有决策槽记录，不新增表单。

### 14.8 垂直切片与验收修订（替代旧 Phase 1/2 范围）

- **1A · 持久会话 + 本地工具 + 收件箱（无 bridge）**：表/endpoint/job/outbox、Worker v2 持久 session（`--session-id`）、本地 `superfish_remote_avatar dispatch/status/cancel`、直接 DSH 对话调用、上下文/文件 staging、结果 staging + 本地持久“待汇报收件箱”（下一次真实用户交互/`status` 读取；不自动注入模型）。验收：两轮同 sessionId、单写者/锁/fencing、离线/重启/取消/indeterminate、不回落本地、权限/审计；不依赖 MCP 或自动事件。退出：Phase0A 证据+复审+owner 批准。
- **1B · 只读 Broker bridge**：MCP stdio 薄工具 + profile-only R2 patch + 独立 bridge lane + Broker `project_context/role_memory/status/file.read`（metadata/已有授权正文）；inlineDeadline 快答或 deferred→`needs_local` 终结；child job 原子唯一（§14.2）。验收：真机桥并发/超时/取消/重放/撤权/无凭据、local lock 释放、长任务不饿死；不涉及本地 BOT 判断/用户交互答案。退出：Phase0B 证据、真实/合成 tools/list 失败则阻塞、复审。
- **1C · 本地 BOT 协作（非自动注入）**：待汇报收件箱/原推进组结果补充、本地 BOT 通过 `status`/下一次用户回合读取、`deferred` 请求的本地 BOT/用户回答→原子 child job resume、multiple pending/目标更改/撤权/过期规则；仅实现 rc.4 已有 API 支持的行为；主动非用户事件留待宿主扩展 ADR。验收：无重复汇报、不递归派单、用户忙/离线/重启、撤权/过期；不宣称自动完成通知。退出：Phase0C 缺口已记录、owner 选择 UX、复审。
- **Phase 2**：推进组统一入口、用户/BOT 复杂判断（现有门禁）、切换/暂停/恢复/成员移除、staging 应用/冲突、记忆提案回写、UI 状态；保留 v1 兼容矩阵；每项独立回归。
- **Phase 3**：远端专用 GUI 只读/可见方案（验证 preset 锁/GUI 续聊限制）、`sdk` 常驻/流式对照 ADR、更多远端 MCP/插件白名单（owner 审批、资产 hash）、库存/性能/容量；未验证项不进入默认启用。

### 14.9 测试增补（按 v0.3）

必须覆盖：bridge 两种认证失败/篡改/重放/过期/撤权/答案签名验签/同账号恶意进程可读残余风险（文档明示）；Bridge answered→唯一 child 原子事务/重复回答/发送失败/并发多 pending/partial result/目标变更；worker TTL 停心跳但进程活、PID 复用、双 worker fencing/旧 holder 迟到；MCP call timeout/cancel 后子进程残留/Worker 外层杀树/任务 indeterminate；文件授权已有 policy vs 人门/撤销/未授权正文拒绝/Windows no-follow 等价实测；`sessionController.prompt` 无自动非用户来源：下一次真实交互收件箱/不重复；旧 schema/旧 worker/flag 组合及备份回滚 smoke；Wave0 门禁（全量双运行时+补测+独立审计签字）独立保持。全部测试需反例变异自证，不能用 mock 替代真远端 MCP/lock/ACL 关键证据。

### 14.10 Owner 必须新增拍板的明确点（不新增表单，记录在既有项目决策槽/推进组 thread）

1. 异步结果 UX：默认=下一次真实用户交互/`status` 汇报+既有状态只读显示；是否需要主动提醒仅为未来宿主扩展，不属 Phase 1。
2. 远端共享/管理员信任：选择 §14.5 A（专用设备/账号+管理员可信）或 B（不满足则不启用）；记录精确 SID allowlist 与保留期。
3. 是否接受“rc.4 当前无非用户内部事件来源”限制，按 1A→1B→1C 的保守路径推进；如需主动通知先批准独立宿主扩展 ADR。
4. 是否接受 Phase0 的真实 MCP/ACL/lock 未通过时冻结对应切片；不接受“为了进度先上”。
5. 是否继续在 Wave0 红项及独立审计签字前仅做隔离 Spike（建议强制如此）。

---

> 最终 v0.3 声明：本版已针对第二轮复审 R2–R5/O1–O5/Y1–Y4 修订（删除共享 HMAC 声称、给出 child job 原子唯一协议、明确 rc.4 无非用户 prompt 来源并将自动注入移出 MVP、定义 lease fencing 与永久内核锁、补 ACL/超时/序号/授权/上下文/兼容/Phase0 分门）。仍**待独立异构复审通过 + owner 决策 + 审计 Wave0 红项清零**，当前不进入实现、不迁移、不发布。

---

## 15. v0.4 第三轮盲审修订（最高优先；合并为唯一最终规范）

> 回应第三轮复审（main @ 998d740，报告末节）：R1–R4、O1–O2、Y1–Y2。**本节优先于 §13/§14 及所有前文冲突**；实现前以本节 + §13/§14 未被本节覆盖的条款为准；旧 §6.1 的 `sf_avatar*` 旧定义如与本节的最终定义冲突，一律以本节为准（尤其以下 DDL 片段为唯一可复制 schema 基线）。仍待第四轮只读复审；Wave0 BLOCK 独立有效。

### 15.1 R1 · 最终 Bridge/Resume 事务与 Schema 契约

**答复分类（强制 `resolution_kind`）**：`bridge_request` 创建时记录 `request_kind`；回答时写 `resolution_kind`：
- `broker_reply`：仅 Broker inline 只读答复（不创建 child job，不入 job resume 表）；`answered` 即终态。
- `deferred_resume`：需要本地 BOT/用户答复以继续远端工作；`answered` 与唯一 child job/outbox **同一控制事务**创建；
- `deny`：本地明确拒绝/策略拒绝，`denied` 终态，不创建 child job；`expired`/`cancelled` 同样无 child。

**最终表（SQLite 风格摘要，迁移编号按 §14.7 取合流后下一个空闲 control 版本；所有 JSON 字段 CHECK json_valid）**：

```sql
CREATE TABLE sf_avatar_bridge_resumes (
  bridge_request_id TEXT NOT NULL REFERENCES sf_avatar_bridge_requests(bridge_request_id),
  answer_version    INTEGER NOT NULL CHECK (answer_version >= 1),
  child_job_id      TEXT NOT NULL UNIQUE REFERENCES sf_avatar_jobs(job_id),
  resume_idempotency_key TEXT NOT NULL UNIQUE,
  state             TEXT NOT NULL CHECK (state IN ('enqueued','dispatched','consumed','failed','indeterminate')),
  last_error        TEXT NOT NULL DEFAULT '',
  attempt           INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (bridge_request_id, answer_version)
);
-- 【已删除：§17.2/§18.1 明确 jobs 不再含 resume_from_bridge_id/consumed_answer_version】
-- parent_job_id TEXT NULL, partial_result_ref TEXT NULL, resume_context_json TEXT NULL,
-- cancel_requested_at TEXT NULL, cancelled_by TEXT NULL, lease_owner TEXT NULL,
-- lease_expires_at TEXT NULL, fencing_token INTEGER NULL, remote_execution_id TEXT NULL,
-- outbox_seq INTEGER NULL, outbox_ack_at TEXT NULL, row_version INTEGER NOT NULL DEFAULT 1.

-- sf_avatar_outbox 统一投递表（取代旧“仅 event outbox”定义）：
CREATE TABLE sf_avatar_outbox (
  delivery_id TEXT PRIMARY KEY,
  topic         TEXT NOT NULL CHECK (topic IN ('event_delivery','job_dispatch','bridge_answer')),
  ref_id        TEXT NOT NULL,              -- event_id / job_id / bridge_request_id+version
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('local_session','room_thread','owner_panel','station_inbox')),
  target_id     TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('recorded','queued','accepted','consumed','handled','failed')),
  attempt       INTEGER NOT NULL DEFAULT 0,
  lease_owner   TEXT NULL, lease_expires_at TEXT NULL,
  last_error    TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(topic, ref_id, target_kind, target_id)
);
-- sf_events 是唯一语义事件 hash-chain；outbox 不存重复语义 payload（只存 ref/投递态），
-- 事务内写 sf_events(event_id) 后再写 outbox(event_delivery/job_dispatch/bridge_answer 行)。
```

**原子事务（单一 `BEGIN IMMEDIATE`，全部写表；任一失败全部 ROLLBACK）**：
1. 校验调用者/owner 或本地 BOT 身份、answer 未过期、`bridge_request.status='pending'`、原 job 为 `needs_local`/`request.deferred_job_id=原job`、endpoint active（非 retired/paused）且无并发执行锁；CAS `UPDATE sf_avatar_bridge_requests SET status='answered', answer_json=?, answer_hash=?, answer_version=answer_version+1, resolution_kind=?, answered_at=? WHERE bridge_request_id=? AND status='pending' AND row_version=?`（`row_version` 列新增于 bridge 表；`changes()==1`）。
2. `resolution_kind='deferred_resume'`：先 `INSERT INTO sf_avatar_jobs(child...)`，其 `idempotency_key = sha256("avatar-resume-v1\0"+parent_job_id+"\0"+bridge_request_id+"\0"+answer_version+"\0"+answer_hash)`（新 key，与 parent 不同；`resume_from_bridge_id`/`consumed_answer_version` 写入，`parent_job_id=原job`，`status='queued'`），再插入 `sf_avatar_bridge_resumes` 锚（主键/`child_job_id UNIQUE`/`resume_idempotency_key UNIQUE`），更新 bridge `resume_job_id/child`、`resume_state='enqueued'`；写 `sf_events`（`avatar.job.resume_enqueued`、cause=原 job final event / bridge answered event）+ `sf_avatar_outbox(topic='job_dispatch', ref_id=child_job_id, target_kind='station_inbox', target_id=endpoint_id, state='queued')`。
3. `resolution_kind='broker_reply'`：仅更新 bridge answered 与事件/审计，不建 child/job outbox；`deny`/`expired`/`cancelled` 仅更新对应终态并写事件，不建 child。
4. 提交后 Relay 才处理 job_dispatch outbox；派送重试/网络失败只更新**同一 outbox 行/同一 child job** 的 attempt/错误并按退避重试；不得重建 child 或换 idempotency key。若 child 已发往远端但本地未收到确定结果/回执不明 → child `indeterminate`，禁止再次发送同 child；需对账远端 outbox/artifacts 后由 owner/本地 BOT 显式新建另一 job。重复回答/重复调用：先按 `(bridge_request_id, answer_version)`/`uq_avatar_job_resume`/idempotency 查找返回已有 child，若 answer_hash 不同则 `REPLAY_MISMATCH`；并发两个答案只有一个成功。
5. 过期/撤权/取消优先级：若 bridge 已进入终态 `expired/denied/cancelled`，后续 answer 拒绝；pending 可被 owner/到期先 CAS 终态；若 answered+resume child 已创建但尚未派送且随后撤权 → child CAS `cancelled`、outbox 标 cancelled（保留 resume 记录供审计），不得派送；不得删除事件/日志。
6. `sf_avatar_events` 不再作为独立语义表；旧引用全部删除（§6.1 的该段被本节作废），事件投递由 `sf_avatar_outbox(topic='event_delivery')` 记录（`ref_id=sf_events.event_id`，目标=待汇报收件箱/面板；不调用模型，按 §15.3）。

### 15.2 R2 · `needs_local` 只能由结构化桥/worker 状态判定，不以模型文本为准

- Worker 不接受模型回复文本里写的 `needs_local` 作为协议依据。判定必须来自 **本 job 持久化的 bridge 协议记录**：`avatars/<endpointId>/state/<jobId>/bridge-deferred.json`（由 MCP 桥脚本在返回 deferred 时原子写入，含 `jobId/requestId/nonce/deferred=true/at`，经与请求文件相同路径权限约束）+ worker 观测到 DSH 进程正常退出/超时/失败状态。
- 规则：仅当存在至少一条对应当前 job 的有效 `deferred` bridge 记录、DSH 子进程退出状态满足条件（正常完成退出或按取消/超时规则终止），且没有 `completed` 终态被可靠确认时，worker 才把该 job 的 outbox 结果标 `needs_local`（并附 `deferredRequestIds`、`remoteSessionId`、`partialResult` 摘要）；文本中的“needs_local”字样若没有结构化 deferred 记录，按普通 `completed`/`failed` 处理（不人为挂起/不释放错判）。
- **锁顺序**：Worker 先完成控制面 lease claim（§15.3），再启动一次性 headless；DSH 自己在恢复/写打开 JSONL 时取得原生 kernel lock。确认 DSH 进程已退出（headless `flush/exit`、PID/进程句柄终止，按 R-04 修复的身份校验）后，才可把 job CAS 为 `needs_local`/completed/failed 并释放 endpoint lease；若 `flush/exit` 前崩溃，按 `interrupted/indeterminate` 处理，不假定锁已释放；释放前 worker 不启动下一 job；若原生 lock 取得失败，记录 `REMOTE_SESSION_BUSY`/indeterminate（不回收仍可能活着的持有者）。

### 15.3 R3 · 控制面 fencing 与 DSH 原生锁分层（不再“先拿原生锁再 fencing”）

- **阶段 1 控制面**：worker 先通过原子 CAS 获取 endpoint 执行权：生成新的单调 `fencing_token = currentToken + 1`（`lease.json` 原子写：`ownerWorkerId,pid,processStartTime,leaseId,fencingToken,heartbeatAt,ttlMs,jobId`；仅当上一 owner 已明确释放或经身份核验确认原 worker/DSH 进程均不存在才可推进/覆盖；TTL 仅标 stale 供告警/探测，**永不因 TTL 自动抢占**），将 job 置 `dispatched/running`，记录 `fencing_token/lease_owner`；同 transaction/CAS `lease_owner`/row_version 写入控制面（本地 Host 保存当前 endpoint generation/token 并在收 outbox 时验证）。失败返回 `REMOTE_SESSION_BUSY/indeterminate`。
- **阶段 2 DSH 原生锁**：启动 `node dshEntry --profile ... --json [--session-id ...]`，由 DSH 自己获得 JSONL kernel lock；worker 无法也不应在启动前单独“测试”该锁。若 DSH 报写锁冲突/live/preset 等错误：不冒充取得原生锁、不静默新建 session；按上阶段规则保留/标记 endpoint lease 状态（若确认旧持有者仍活，返回 `REMOTE_SESSION_BUSY` 并等待 owner/释放或经核验 kill 旧进程后再重试），输出 `indeterminate`/failed；任何其他 worker 不能并行启动同 session。成功后所有 outbox/state 事件携 `fencing_token+jobId+sessionId`，Host 检查 token 与当前 generation 一致，旧 token 的迟到结果丢弃并审计。lease 文件损坏/未知 ACL → fail closed。
- 崩溃测试点作逐步断点：lease claim 前/后、启动 DSH 前/后、原生锁 acquire 前后、final/outbox 写入前后、终态 CAS 前后、Host/worker 同时死亡；每个状态有唯一恢复动作，不允许双写/重复子进程。

### 15.4 R4 · 回答签名与公钥信任、跨 job 绑定

- **唯一签名 payload（canonical JSON/RFC 8785，UTF-8 无 BOM）**：
```json
{ "v": "avatar-answer-v1", "endpointId": "...", "jobId": "...", "remoteSessionId": "...",
  "bridgeRequestId": "...", "nonce": "...", "requestRemoteSeq": 1, "requestHash": "sha256:...",
  "answerVersion": 1, "answerStatus": "answered|denied|expired|cancelled",
  "answerHash": "sha256:...", "grantScope": "...", "issuedAt": "...", "expiresAt": "...", "keyId": "..." }
```
Ed25519 签名（或可验证非对称算法，按 Phase0 兼容性定；私钥仅本地宿主保存/可按 owner 备份策略）覆盖整个 payload；远端 MCP 桥只带**本地公钥**，按 provision 时审计下发的 `publicKey`/`fingerprint` 安装（写入 `<station>\config.json` 的 trust store，provision/升级本身走 SSH host key 认证，不能由 job envelope/模型动态替换）；轮换/撤销：新 keyId 生效后旧 key 宽限期后拒绝，撤销立即失效所有 pending；任何 keyId 未受信/指纹不符/过期/跨 endpoint/job/session/requestId/nonce/hash/answerVersion 不匹配 → 拒绝并在桥返回 `ANSWER_SIGNATURE_INVALID`。SSH 认证传输仍是通道身份；回答签名只保护静态 answer 文件完整性/源端归属，不证明远端请求意图、不把远端请求升级为授权；请求依旧按不可信输入验证。`grantScope` 记录该回答允许影响的只读资料/上下文的授权引用 hash，不得用来放宽本轮预设范围。

### 15.5 O1/O2 · 超时预算、取消传播、MCP requestId 映射

- **超时配置公式与 Phase0 实测**：`inlineDeadlineMs + maxSshQueueWaitMs + 2*SshOpTimeoutMs + bridgeMaxPollRounds*BridgePollIntervalMs + bridgeRetryBudgetMs < toolCallTimeoutMs < workerTaskTimeoutMs`（所有量由 Phase0 在真实远端量测；配置加载时校验，不满足则禁用 inline Broker，强制走 deferred）。Phase0 必须产出：inlineDeadline、queue wait、单次 SSH op timeout、桥轮询间隔/轮次、退避、MCP `toolCallTimeoutMs`、worker wall clock（当前默认 15min）实测组与日志；建议起点 `inlineDeadlineMs=2000`、`bridgePollIntervalMs=200`、`bridgeMaxPollRounds=5`、`SshOpTimeoutMs=5000`、`workerTaskTimeout=900000`，若实测 MCP toolCallTimeout 不能 ≥ (2s+5s+10s+1s+budget≈≥30s) 则禁用 inline。
- **取消传播顺序**：① 持久化 cancel 请求（控制表 CAS，写事件）；② 通知 MCP 工具 abort/取消并让桥脚本把 request 标 `cancelled`（CAS pending→cancelled），Relay 后写 answer 被拒；③ 验证 DSH/桥进程树经 R-04 身份校验退出；④ 若超时/无法确认 → Worker 外层 kill 已验证树并 job 标 `indeterminate`，不把超时当 completed，不重新发同一 job；若 MCP 子进程在 call 超时后仍活着，必须进入 ④ 兜底。Phase0 实际测试 cancel/timeout/disconnect/进程残留。
- **requestId 持久映射（MCP 层）**：每个 bridge stdio 实例生成 `bridgeInstanceId`（启动随机 UUID，记录在受保护 job 状态中）；对每次 `tools/call` 以 `(bridgeInstanceId, mcpJsonRpcId)` 映射到持久化的 `bridge_request_id`（job 目录受保护 `callmap.json`，job 结束清理）；同一实例/同一 JSON-RPC id 重试返回相同结果/请求；stdio 进程重启或模型下一轮重新发起的语义调用 → 新 requestId/新请求（只读 Broker 操作可幂等重试，但受速率/pending 限额），**不宣称跨重启/语义重复的 exact-once**；exact-once 仅保证同一 `bridge_request_id`/`answer_version`/hash 的副作用与回答唯一。MCP 原始协议没有可靠跨进程 callId 时须明确记录此限制，不编造 DSH callId。

### 15.6 Y1/Y2 · ACL fail-closed、最终 schema 唯一性

- **ACL（Y1）**：probe 必须返回实际白名单 SID/ACE 展开结果与 `unverifiable` 列表；若无法枚举/展开域组/确认服务账号独占，或存在未知 ACE/继承重解析点 → `STATION_ACL_UNSAFE` 并禁用 v2；**不能把“未发现其他用户”当作独占**。Owner 选择 A（专用设备/账号且接受管理员/SYSTEM 为可信主体，记录精确 SID allowlist）或 B（对管理员也需保密 → 加密专用设备/不运行于此 host）；管理员信任面的选择不免除技术 ACL audit。Phase0 三类主体实测：服务账号可读写、未授权普通账号拒绝、管理员按 owner 选择预期；v2 未通过即禁用，旧 v1 不变。
- **Y2 schema 唯一**：本节 §15.1 的最终字段/唯一键/FK/状态为唯一迁移草案来源；§6.1 旧定义凡与本表不一致（例如旧 `sf_avatar_events`、`UNIQUE(job_id,request_id)`、status 旧列表、outbox 旧表、resume 缺失字段）一律作废，由本节替代；实现前生成一份只包含本节 DDL + 经 §13/14 修订认可的其余表定义的 `migrations/control/0018_avatar_*.sql` 草案并做静态/运行校验，不再复制旧 schema。`resume_idempotency_key` 与 child `idempotency_key` 使用同一 SHA-256 canonical tuple 公式（见 §15.1）；`sf_avatar_bridge_resumes` 为 child 唯一锚，jobs 的 `resume_from_bridge_id/consumed_answer_version` 由唯一索引+同事务校验强制；数据库不能使用 DEFERRABLE FK 的位置用显式事务校验/触发器防孤儿，测试覆盖。

---

> v0.4 结论：已对第三轮 R1–R4/O1–O2/Y1–Y2 提供可执行最终事务/DDL、结构化 needs_local 判定、分层 fencing/原生锁顺序、完整回答签名与公钥生命周期、超时预算与取消链、MCP callId 限制及 ACL/最终 schema 规范。仍待独立异构第四轮复审；Wave0 BLOCK 与 owner 决策（§14.10）继续生效，未复审通过前仅可做隔离 Phase0 Spike，不进入实现/迁移/发布。

---

## 16. v0.5 第四轮盲审修订（最高优先级：§16 > §15 > §14 > §13；其余章节仅历史背景或未被覆盖的细节）

> 回应第四轮复审（main @ 6e7a54c）R1–R4。仍未实现；只针对已列阻塞项收紧为唯一最终定义，未覆盖的作者/Phase0 门保持 pending。

### 16.1 R1 · Resume 关联表不承担传输/运行态：job 状态 + outbox 状态正交

`sf_avatar_bridge_resumes` 不再存 `state/attempt/last_error`（事务内要么整体回滚，要么提交成功，原本的 failed 行不可达且与 outbox/job 双写）。最终定义：

```sql
CREATE TABLE sf_avatar_bridge_resumes (
  bridge_request_id TEXT NOT NULL REFERENCES sf_avatar_bridge_requests(bridge_request_id),
  answer_version    INTEGER NOT NULL CHECK (answer_version >= 1),
  child_job_id      TEXT NOT NULL UNIQUE REFERENCES sf_avatar_jobs(job_id),
  resume_idempotency_key TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (bridge_request_id, answer_version)
);
```

- **单一事实分工**：resume 表只做“回答版本 ↔ 唯一 child job”的不可变唯一锚；执行状态唯一以 `sf_avatar_jobs.status` 为准（`queued→dispatched→running→completed|needs_local|failed|cancelled|interrupted|indeterminate`）；传输状态唯一以 `sf_avatar_outbox(topic='job_dispatch', ref_id=child_job_id, target_kind='station_inbox', target_id=endpoint_id)` 的 `state` 为准（`queued→accepted→consumed`，重试/失败标 `failed`；定义：`queued` 已入本地投递 outbox；`accepted` 远端 inbox/worker 已原子确认；`consumed` 仅由远端终态 outbox 回执对账后置；`failed` 重试耗尽或确定性拒绝）。Relay 重试只增加同一 outbox 行 `attempt`、更新 backoff/error，不改 child job id/key、不插入新 resume 行；Relay 重启从 outbox `state IN ('queued','accepted')` 恢复同一投递；若远端可能已执行但 worker 终态/结果不确定 → job `indeterminate`、outbox `failed`（保留 ref/失败原因），不得重发同 child，等待对账或用户显式新 job。`accepted` 不是“任务完成”，不得据此把 job 置 completed。
- 回答事务（§15.1）最终写集合固定为：CAS `sf_avatar_bridge_requests`（pending→answered；`answer_version` +1 仅一次）+ insert child job（同时设置唯一键字段与 `resume_from_bridge_id/consumed_answer_version`）+ insert `sf_avatar_bridge_resumes` + insert `sf_events`（语义事件）+ insert `sf_avatar_outbox(job_dispatch)`；全部同一 `BEGIN IMMEDIATE`，失败全回滚。`resolution_kind='broker_reply'` 不入 resume/child/outbox job_dispatch，仅 answered + 事件；`deny/expired/cancelled` 同样不建 resume/child，也不递增 answer_version（保留原值 0/已递增值，通过状态与终态时间区分），后续 answer 被拒。撤销/取消已提交但未 accepted 的 child：CAS job→cancelled、outbox→failed/cancelled（具体终态避免误导），已 accepted 的按 worker 取消协议处理，不删除审计。
- `bridge_request` 的 `resolution_kind` 在创建时可为空，回答时必填并 CHECK；`resume_job_id` 只作查询缓存，由 resume 表/事务维护，不能单独作为唯一性依据；所有重复回答先查 `(bridge_request_id, answer_version)`/job idempotency 返回既有结果（同 hash/version）或 REPLAY_MISMATCH。

### 16.2 R2 · 禁止 NULL 穿透的唯一消费约束

- `sf_avatar_jobs` 最终 CHECK：`CHECK ((resume_from_bridge_id IS NULL AND consumed_answer_version IS NULL) OR (resume_from_bridge_id IS NOT NULL AND consumed_answer_version IS NOT NULL AND consumed_answer_version >= 1))`；创建 child job 的 INSERT 必须同时写 `resume_from_bridge_id=bridge_request_id`、`consumed_answer_version=当前 answer_version`（NOT NULL），禁止先插入再后补；普通 job 两列均为 NULL，不参与唯一索引。保留 `CREATE UNIQUE INDEX uq_avatar_job_resume ON sf_avatar_jobs(resume_from_bridge_id, consumed_answer_version) WHERE resume_from_bridge_id IS NOT NULL` **并**由 `sf_avatar_bridge_resumes PRIMARY KEY(bridge_request_id, answer_version)` 作为唯一权威锚；任一冲突导致整事务回滚，重复回答返回已有 child。
- `sf_avatar_bridge_requests.answer_version INTEGER NOT NULL DEFAULT 0`：只有一次成功 `pending→answered` 的 CAS 递增（+1）；`deny/expired/cancelled` 永不递增/不建 child；`resume` 只读该版本。`answer_hash/answer_json` 与版本一致；重复同版本同 hash 幂等返回，异 hash 拒绝。`uq_avatar_job_resume_idempotency` 与 `resume_idempotency_key` 同一 `sha256("avatar-resume-v1\0"+parent_job_id+"\0"+bridge_request_id+"\0"+answer_version+"\0"+answer_hash)` 规则，不再“或/建议”。

### 16.3 R3 · Timeout 配置事实绑定与能力降级

- `toolCallTimeoutMs` 不是“建议值”，是**专用 profile 的 `mcp-client` 行实际配置**，由 Phase0 读取 composed config 并写入 worker/station `capabilities`（`mcpToolCallTimeoutMs`、`inlineBrokerEnabled` 或 `inlineBrokerUnsupported`）；无实测值/配置不可满足时 `inlineBrokerEnabled=false`。`workerTaskTimeoutMs` 仍为 worker job wall clock（默认 900000ms），它只须大于 MCP tool timeout/单次执行预算，不必参与与 inline transport 的 30s 假设；不等式按 §15.5 的真实总预算计算（queue wait + 2*SSH op timeout + poll rounds*interval + retry budget + inlineDeadline < toolCallTimeoutMs < workerTaskTimeoutMs）；Phase0 必须给出一组实际满足的真实测量（不能以默认 30s/60s 猜），若无法满足：**只禁用 inline Broker**，仍允许无 bridge 的 Phase1A 和 **deferred-only bridge**（`ask_local` 立即/短时返回 deferred，远端按 `needs_local` 结束；不宣称 inline 可用；UI/能力字段显示 `inlineBrokerEnabled:false`）；Phase1B 验收不能把 inline 作为必选（deferred-only 可单独验收为“桥可用、能转入本地待答”，inline 作为能力可选，Phase0 证据通过后启用）。MCP 取消必须由 host 的 MCP tool AbortSignal/transport close 传播，桥脚本 CAS request→cancelled 并通知 Relay；Worker 外层 wall-clock 仅最终兜底，杀经核验的 DSH/MCP 树后 job→indeterminate，不把超时当 completed，不重发旧 job。Phase0 日志记录 AbortSignal/transport close 是否真实关闭工具进程；未证明前不得启用 inline。

### 16.4 R4 · 授权与公钥信任绑定为本地不可变版本

- `grantScope` 不再是无结构字符串，规范为对象并纳入 canonical signed payload：

```json
{ "grantId": "...", "grantVersion": 3, "sourceRefHash": "sha256:...",
  "allowedKinds": ["project_context.read","role_memory.search","file.read"],
  "subject": { "endpointId": "...", "jobId": "...", "membershipId": "...", "projectId": "..." },
  "expiresAt": "..." }
```

- 回答签名 payload 绑定 `grantScope` 完整对象 hash；**Host 在签名/写 answer 前重新核验** grant 当前仍有效（owner/PolicyEngine 版本、scope、endpoint/job 活跃、未暂停/撤权/过期）；任何不符→拒绝回答并写 denied/expired 事件；签名只证明“本地在该版本范围内批准了此回答”，不赋予超出 grant 的权限；远端验签后仍只能用 answer 文本/已授权只读用途，不能据此获得本地新权限。撤权/目标变更/endpoint paused/旧 job 取消使 grantScope 失效，pending/answer 文件作废。
- 公钥信任：不通过未验证远端文件自举。`sf_runtime_nodes` 与/或 `sf_avatar_endpoints` 持久化 `answer_key_id`、`answer_public_key_pem`、`answer_key_fingerprint`、`answer_key_provisioned_at`、`answer_key_provision_event_id`；初始/轮换由 owner 发起的受审计 provision 流程经已认证 SSH 写入远端 `<station>\config.json` 的 trust store，Host 与远端同时记录 keyId/fingerprint 并写 `sf_events`/audit。Worker/MCP 桥只接受已 pin 的 keyId+fingerprint；未知/回退旧 key 拒绝（`ANSWER_SIGNATURE_INVALID/UNTRUSTED_KEY`）；轮换有显式 grace 窗口，撤销立即令所有 pending 失效并拒绝旧 key 签名。SSH 认证通道仍是传输身份；回答签名只保护静态 answer 完整性与源端归属，不认证远端请求意图；请求仍按不可信输入和授权规则处理。
- 顶部版本优先级按：`§16 > §15 > §14 > §13`；§6.1 旧 schema/旧状态仍仅作历史，实现不得复制。Phase0 未给出真实的 MCP abort/cancel、profile `toolCallTimeoutMs` 与 ACL 证据前，保持 `pending/unjudgeable`。

---

> v0.5 结论：已关闭第四轮 R1–R4 所列可执行缺口（resume 正交事实、NOT NULL 唯一消费、实测 timeout 能力降级与 deferred-only、结构化 grantScope + 受信公钥 provision）。仍待第五轮独立复审；Phase0A/0B 隔离 Spike 可做，业务实现/迁移/启用继续受复审通过 + owner 决策 + Wave0 BLOCK 独立门限制。

---

## 17. v0.6 第五轮盲审收敛修订（最终优先：§17 > §16 > §15 > §14 > §13）

> 回应第五轮复审（R1–R3）。本版通过**删繁/单一事实 + 缩小 MVP 承诺**消除可执行阻塞，不增加新能力；仍待独立复审；Phase0A/0B 隔离 Spike 可做，业务实现/迁移/启用继续受复审/Wave0/owner 门限制。

### 17.1 R1 · job_dispatch outbox 只表达传输，不表达执行终态；状态按 topic 分列

- `sf_avatar_outbox` 按 `topic` 定义**互不混用的状态集合**，不用一个 state 枚举覆盖所有 topic：
  - `event_delivery`：`recorded → queued → accepted → consumed → handled`（仅本地内部收件箱/面板投递；不触发模型；§14.4/§16 保持）。
  - `job_dispatch`：`queued`（本地待发）→ `sent`（Relay 已通过 SSH/scp 写入目标 station 的 inbox/已获发送确认）→ `claimed`（worker 原子认领并返回回执）→ `finalized`（worker终态结果已取回并写入对应 job/sf_events）或 `failed`（重试耗尽/确定性拒绝/cancel 后未送），以及 `cancelled`（在 `sent/claimed` 前取消；已 claimed 走 worker 取消协议，outbox 保留 `claimed` 或 `cancelling` 直至对账，不伪写 finalized）。**`accepted/consumed` 不用于 `job_dispatch`；`sent/claimed/finalized` 都不替代 `sf_avatar_jobs.status`**：job 状态只由本地 Avatar 服务根据权威 worker 终态回执/结果事件更新；outbox 仅表示传输进度，`finalized` 与 job 终态在同事务/同事件对账中一致。
  - `bridge_answer`：`queued → sent → claimed_by_bridge` / `failed` / `cancelled`（与 bridge_request 的 answered/denied 状态独立；answer 文件写入成功并以签名校验即为 answered 的本地副作用，传输失败仅重试同一 answerVersion/同一 outbox 行，不重新签名或递增版本）。
- Relay 重试规则：仅在 `job_dispatch` 为 `queued/sent` 且 worker 尚未 `claimed` 时重试**同一 outbox 行、同一 child job、同一 idempotency**；一旦 `claimed`，不得再次投递或换 job；之后仅查询/对账远端终态（`finalized`），结果丢失/不明 → outbox `failed` + job `indeterminate`（保留 child/resume 锚，不新建 child，不自动重发）。`sf_avatar_bridge_resumes` 依旧仅是不可变答复→child 唯一锚；执行事实唯一来自 job，传输事实唯一来自 outbox，三者不再互相充当对方状态。
- `sf_avatar_outbox` 增 `last_sent_at/claimed_at/finalized_at`（按 topic 允许 NULL）用于审计；CHECK 约束按 topic 限定状态字符串；`ref_id`/`target_*` 唯一规则不变。

### 17.2 R2 · 唯一消费锚只保留 `sf_avatar_bridge_resumes`，删除 job 上重复预写列

- **从 `sf_avatar_jobs` 删除** `resume_from_bridge_id`、`consumed_answer_version` 两列及相应索引（不再在 child enqueue 时预写“已消费”）。权威唯一锚为 `sf_avatar_bridge_resumes PRIMARY KEY(bridge_request_id, answer_version)` + `UNIQUE(child_job_id)` + `UNIQUE(resume_idempotency_key)`；`answer_version` 仅由 bridge_request 的 pending→answered 一次 CAS 分配（默认 0，仅 `deferred_resume` 回答递增 +1；broker_reply/deny/expired/cancelled 不建 resume 也不再递增——broker_reply 如需记录回答版本用独立 `reply_seq`，不混用 resume 版本）。因此不存在 NULL 穿透、重复锚或“预写已消费”语义。
- 回答事务（`BEGIN IMMEDIATE`）固定顺序：CAS bridge pending→answered/answer_version+1（若有）→ 插入 child job（普通 queued job，不携带 consumed 字段）→ 插入 `sf_avatar_bridge_resumes(bridge_request_id, answer_version, child_job_id, resume_idempotency_key)` → 写 `sf_events`（resume_enqueued）+ `sf_avatar_outbox(job_dispatch, ref_id=child_job_id)`；任一唯一冲突/FK失败整体回滚；重复回答通过 resume 主键/child唯一/幂等键查到既有 child 返回，不新建。查询 child 与回答关系用 join/view（`resume.child_job_id`→jobs）。Post-MVP 如需反查索引仅建非唯一普通索引，不引入第二唯一事实。

### 17.3 R3 · MVP 桥采用 deferred-only；inline MCP 取消路线从必选能力中移除

- **官方 Phase1B 契约改为 deferred-only**：`ask_local` 不为等待本地答复而阻塞 DSH 回合。MCP 工具收到请求后，桥脚本原子写入 `bridge_request`（pending）并**立即返回 `{status:"deferred", bridgeRequestId}`**（本地不需要在该工具调用内等待/AbortSignal/transport close 才能保证取消）；远端 prompt 规则收到 deferred 即结束本轮，Worker 以 §15.2 结构化 deferred latch 判定 `needs_local` 终态、进程退出释放锁；本地 BOT/用户/后续服务回答后按 §17.2 原子创建唯一 child job resume。Phase1B 验收覆盖 deferred 端到端；不再把 inline 应答/取消传播作为设计成立的前提。
- `inlineBroker`（同 DSH run 内等待 Broker 快答）降级为 **Phase 3 可选增强（默认关闭、不得出现在 Phase1 能力声明/验收）**：只有未来 Phase0 在真实远端测得 MCP host 的 AbortSignal/transport close 能终止工具执行、桥脚本 CAS cancelled、Relay answer CAS 竞态可闭合且满足完整预算不等式时，才可另立 ADR/开关启用；未证明前 `inlineBrokerEnabled=false`、`ask_local` 只走 deferred-only。超时/取消/断网在 deferred-only 下仅指：请求 pending 过期/撤权/取消（CAS 终态，不创建 child）以及 Worker 外层任务超时（仅终结当前 DSH 进程/记录 indeterminate，不声称 MCP call cancel 已验证）。§15.5/§16.3 中关于 inline 的公式、取消传播、toolCallTimeoutMs 作为 Phase1 必选的内容全部降为 Phase3 可选研究项（可保留为待验证笔记，但不得成为 Phase1B 阻塞或实现依赖）。
- `toolCallTimeoutMs` 在 deferred-only 下只需覆盖“MCP 工具写文件并返回 deferred”的短调用（由 Phase0 实测设定，不承诺 30s 数字）；如该短调用仍不稳定则 Phase1B 不可上线，退回 Phase1A；不会因此禁用 1A。
- 请求/回答身份、签名、授权按 §15.4/§16.4；由于 deferred 立即返回，MCP call 重试/多次模型调用仍按“新实例/callId→新请求；只读幂等；同 requestId+hash 幂等”§15.5 限制，不宣称语义 exact-once。

---

> v0.6 结论：通过删除重复消费字段/索引、按 topic 正交传输状态、把 inline Broker 完全移出 MVP 并改为 deferred-only 桥，关闭第五轮 R1–R3 的可执行阻塞。当前可进入隔离 Phase0A/0B Spike 计划；业务实现/迁移/启用仍需独立复审、owner 决策（§14.10）及 Wave0 BLOCK 解除。最终文档优先级：§17 > §16 > §15 > §14 > §13；旧 schema/旧 inline 必选描述不得复制。

---

## 18. v0.7 第六轮盲审收敛修订（最终优先：§18 > §17 > §16 > §15 > §14 > §13）

> 回应第六轮复审两项橙：旧 schema 仍含 jobs 重复 resume 字段；deferred 双域无法跨主机原子。本版直接删除旧重复字段描述，并把跨主机语义改为**幂等摄入/双域 ACK/孤儿恢复**（不再声称 control 与远端文件原子）。仍待独立复审；Phase0 Spike 可做，业务实现/迁移/启用受复审 + Wave0 + owner 门限制。

### 18.1 R1 · 旧 schema 的 `consumed_answer_version`/`resume_from_bridge_id` 在 jobs 中不存在

- **最终事实（覆盖 §15.1/§16.2/所有旧文）**：`sf_avatar_jobs` 不包含 `resume_from_bridge_id`、`consumed_answer_version` 两列，也不建立 `uq_avatar_job_resume`；`§15.1` 旧 DDL 注释/索引/`§16.2` 的 CHECK+索引方案全部作废删除。唯一权威关系是 `sf_avatar_bridge_resumes(bridge_request_id, answer_version) PK` + `UNIQUE(child_job_id)`；child job 没写任何“已消费版本”字段——**resume 行创建 = 回答被接纳并预留唯一 child job**，不是“已消费”；实际执行/结果只读 `jobs.status`，取消/失败是 job 状态变化，不撤销 resume 行（保留审计/幂等，不把已取消 child 复用；重新续聊必须新 job/新 answer_version）。任何实现如从旧章节复制这两列/索引一律视为错误；Phase0 前从文档生成的最终迁移 DDL 必须仅按 §17.2/本节。
- 重复/取消语义：同 `(bridge_request_id, answer_version)` 永远最多一个 child；回答被接纳后 child queued 即“已预留”，若 child cancelled/failed，原回答不可再生成第二个 child；需要重试由 owner/账号显式创建新 job（新 idempotency，必要时新 answer_version/bridge_request），resume 表保留旧记录供审计。`answer_version` 仅 `deferred_resume` 回答成功 CAS 递增一次；普通 broker_reply/deny/expired/cancelled 不递增也不写 resume 行。

### 18.2 R2 · Deferred 桥双域协议：不承诺跨主机原子，改用幂等摄入 + ACK + 孤儿/对账

- **两个域**：远端文件域（MCP 桥脚本在 `<station>\avatars\<endpointId>\state\<jobId>\bridge\*.req.json` 原子写入并 fsync/rename；写入成功后才向 DSH 返回 `{status:"deferred", bridgeRequestId, bridgeManifestHash}`）；本地 Control 域（`sf_avatar_bridge_requests` 等）。不声称二者同一数据库事务；用协议保证最终一致/无孤儿永久悬挂/无重复副作用：
  1. **请求稳定身份**：`bridge_request_id = UUID` 由桥脚本生成并持久写入请求文件；`bridge_instance_id + seq` 同 job 内单调（§14.5 job-scoped 计数器）；`request_hash` 对 canonical payload（endpointId/jobId/remoteSessionId/requestId/nonce/seq/kind/question/refs/expiresAt）sha256；请求文件包含 `manifestHash/deferredJobId`。文件写成功后才返回 deferred；若写失败，ask_local 返回错误（不得伪造 deferred）。
  2. **本地幂等摄入**：Relay 独立 bridge lane 读取请求文件，调用 `POST ingest`；本地在一个 control 事务中按 `UNIQUE(endpoint_id, request_nonce)`/`UNIQUE(job_id, request_remote_seq)` + `request_hash` 执行：不存在则插入 `sf_avatar_bridge_requests(status='pending', deferred_job_id=jobId, ...)`；同 key 同 hash 返回既有记录并回 ACK（不重复创建/不重复通知）；同 key 不同 hash → `REPLAY_MISMATCH`、不摄入、审计。摄入 ACK 为 `{bridgeRequestId, requestHash, ingestedAt, ackVersion}` 原子写入 answer/ack 文件回远端（请求已持久化即可 ACK=ingested，不代表已回答/批准）；本地 ACK 丢失可重试，幂等返回同一 ACK。摄入事实事件 `bridge.request.ingested` 写 sf_events/outbox。
  3. **Worker needs_local 与本地 job 汇合**：Worker 仅依据本 job 的结构化 deferred latch（请求文件清单/哈希）将 job 终态置 `needs_local`，outbox 结果携带 `deferredRequestIds[] + bridgeManifestHash + remoteSessionId`；本地 Relay 取回 job final 后必须 **摄取该清单的全部 bridge 请求**（或已有本地记录且 hash 一致）才能把本地 job CAS 为 `needs_local`；若 final 先到请求未到，本地 job 暂记 `finalizing`（非终态可重查，不占 DSH 执行锁，不通知用户/不建 child），继续 bridge lane 拉取；若请求文件确认丢失/过期/清单 hash 不匹配 → job `failed` 并审计，不把部分请求当完整；若请求先到（孤儿）本地先持久 pending（关联 deferred_job_id 可能尚无 final），不触发本地 BOT 通知/child（必须等 job needs_local 终态且清单确认）；孤儿超过 `expires_at`/对账超时→`expired`（或 failed），ACK 后可清理远端文件。
  4. **不阻塞/不依赖马上回答**：远端 MCP `ask_local` 在返回 deferred 后不再等待本地(answer/ACK)；远端 DSH 结束退出；本地 ACK=ingested 只是文件摄入确认，后续回答仍按 §17.2 原子创建唯一 child job resume（new job）。本地可在 ACK 中携带 `pending` 语义（仅摄入），不会把 pending 误当 answered。本地 crash 在摄入后未 ACK：重启重试同 request 返回既有 ACK；远端文件保留至 ACK/过期清理；本地 crash 在 ACK 后未记录 outbox：job final 对账时按 `deferredRequestIds` 重查既有 bridge_request（幂等），不丢需求；若本地崩溃在 responder answer 前，pending 保留，用户/BOT 下次可回答或过期。
  5. **孤儿清理/幂等**：`bridge_request` 过期时间由请求 expiresAt 与本地上限取 min，未关联 needs_local job final 的 pending 不向用户提示（仅审计），到期 expired；后续 final 到达不再复活 expired，job 标记 failed/needs_local-with-expired 结果可审计，不自动重试同一 prompt；重复摄入/重复 ACK/重复回答均幂等且不重复 child；`bridge_request` 的可查询状态与 `sf_events` 因果链（request.ingested / job.needs_local / bridge.answered / resume_enqueued）保持，outbox 分别负责 bridge 摄取/事件/派送（§17.1）。
  6. **Phase0/实现验证**：断网在写文件后/ACK 前、Relay 崩溃、本地 DB 事务失败、重复摄入、请求先到/final 先到/两者都丢失、孤儿过期、清单 hash 不一致、双域 ACK 丢失重试；必须验证不出现永久悬挂或重复 child；如 Bridge 文件/摄入协议无法通过，禁用 Phase1B，仅保留 Phase1A（无 bridge）。

---

> v0.7 结论：删除旧 schema 的 jobs resume 字段/索引（唯一事实只在 `sf_avatar_bridge_resumes`）；把 deferred 双域改为稳定 requestId + 幂等摄入 + ingested ACK + manifest 汇合 + 孤儿过期/对账，不再声称跨主机原子。仍待独立复审；Phase0A/0B 隔离 Spike 可做，业务实现/迁移/启用继续受复审 + Wave0 BLOCK + owner 决策门限制。

---

## 19. v0.8 第七轮盲审收口（最终优先：§19 > §18 > §17 > §16 > §15 > §14 > §13）

> 仅收口第七轮 3 项橙。仍待独立复审；Phase0A/0B 隔离 Spike 可做，业务实现/迁移/启用受复审+Wave0+owner 门限制。

### 19.1 取消/失败后的重续规则（reservation 不复用）

- `sf_avatar_bridge_resumes` 的 `(bridge_request_id, answer_version)` 是**一次性预留锚**：child job 处于 `cancelled/failed/interrupted/indeterminate/completed/needs_local` 任一终态后，该锚不可复用、不可再建第二个 child，也不能通过再次 answer 同 request/version 续聊；原 answer 与 child 永久保留审计。
- 明确重续协议：只有 owner（或本地 BOT 经 owner 已确认的本地交互）可显式 `retry_from_bridge(bridgeRequestId, reason)`；本地在单事务中创建**新的** `bridge_request` 行 `new_request_id`（`parent_bridge_request_id=旧id`, `retry_seq=旧.retry_seq+1`, 新 nonce、新 request_remote_seq/job 序号、新 request_hash），新 bridge_request 状态直接 `answered` 且 `answer_version=1`、`resolution_kind='deferred_resume'`（answer 为新输入或经用户确认的原 answer 快照），新 child job（新 idempotency key、parent_job_id=旧 child、same endpoint/session）、新 resume 锚 `(new_request_id,1)`；旧行只读。自动化不得重试/重续；用户再次发新消息是新任务（新 request/job）；`indeterminate` 必须先对账远端结果，不允许自动重续。测试：终态后重复 answer/重复 retry 返回既有/拒绝、不新建第二 child；取消后显式 retry 生成新 request 锚且旧锚保持唯一。

### 19.2 `finalizing` 桥收件公平性、游标与期限

- `finalizing` 不是终态/不占 endpoint 执行锁；本地 job 进入 `finalizing` 时保存 `bridge_manifest_hash/deferred_request_ids/expected_count`、`finalizing_deadline_at`（默认 `min(120s, 请求 expiresAt)`，可配）、`bridge_cursor`（每 endpoint 单调、持久化于 control/relay state）。
- 独立 bridge lane 必须按 **round-robin 每 endpoint 公平轮询**（每轮最多 N 项/≤1s 周期；bridge 请求优先于普通 status/outbox 轮询；不与长 job 串行队列共用连接池队列），每项摄入后游标 ACK 递增；finalizing 任务不阻塞新的完整 job 或本地回答；过期/断网按退避但保留 deadline 计时。若在 deadline 前收齐清单 → 按 §18 汇合/转 `needs_local` 并通知；到期仍缺请求/ACK → job `failed`（`BRIDGE_INGEST_TIMEOUT`，记录缺失清单/游标，审计；不自动新建/重发 child）；稍后迟到请求按孤儿规则到期/被拒，不再把它们接到已 failed job（可 owner 显式新 job）。每 endpoint 游标/ACK 幂等；重复摄入不推进重复状态。测试：final 先到/慢请求/多 endpoint 公平/大清单限流/断网后恢复不超 deadline 误判/迟到请求不复活 failed job；确保不存在无限 finalizing。

### 19.3 摄入 ACK 文件与业务 answer 文件/schema 完全分离

- 远端请求文件：`<job>/bridge/<bridge_request_id>.req.json`（含 canonical request+hash+nonce+seq+expiresAt+manifestHash）。
- 本地→远端只在**摄入后**写 `<job>/bridge/<bridge_request_id>.ack.json`，schema：`{v:"avatar-ingest-ack-v1", bridgeRequestId, nonce, requestHash, manifestHash, ingestedAt, ackVersion, endpointId, jobId}` + 本地签名/指纹；**禁止含 answer/answerHash/answerVersion/业务文本**；远端桥脚本/Worker 验签后仅作为请求已可靠被本地摄入的清理凭据（可更新 state/允许 retention 清理），不向模型返回 answer。ACK 丢失重试幂等；
- 业务回答只通过**新 child job** 的 prompt/ContextBundle（`answer_json/answer_hash/answer_version`、resolution_kind=deferred_resume）传递，写在 `sf_avatar_bridge_requests`（resume 锚）/job/事件中；不写 `.ack.json`、不通过 bridge 轮询回传、不接受 bridge 的 answer 文件（删除 §14.1/§15.4 中“写 answer.json 回远端桥并验签”的路线；Ed25519 answer 签名仅保留给本地→本地/审计答案快照或未来独立通道，不再作为 MCP 回程必需）。远端模型只能从新 child job resume 的 DSH 用户消息得到 answer；本 job 在 deferred 后已结束。远端 `.req.json` 在收到 ACK 后可标记 ingested 并保留至 retention；未收到 ACK 的请求过期后本地写入拒绝/清理事件并由 owner/Policy 处理，不自动回答。
- Phase0B/1B 验证：摄入 ACK 无业务字段；篡改/跨 job ACK 拒绝；answer 只能经 child job 出现；旧方案 MCP 内联等待/answer 写入不再实现。

---

> v0.8 结论：一次性预留锚不可复用+显式 retry 新请求、finalizing 独立 lane 公平游标/硬期限/不复活、摄入 ACK 与 answer 文件/schema 彻底分离。请独立复审确认是否可进入隔离 Phase0A/0B Spike；业务实现/迁移/启用仍须复审通过+Wave0 BLOCK 解除+owner 决策。

---

## 20. v0.9 第八轮盲审收口（最高优先：§20 > §19 > §18 > §17 > §16 > §15 > §14 > §13）

> 只收口第八轮 2 项橙；仍待独立复审；本版仅为设计文档更新，不实施代码；Phase0A/0B 隔离 Spike 可做，业务实现/迁移/启用仍受复审+Wave0/owner 门限制。

### 20.1 显式 retry 复用 answer 快照的授权与版本重验

- `retry_from_bridge(旧 bridge_request_id, reason)` 是**显式人工动作**（owner；本地 BOT 只能作为发起者，不得自我批准）：它创建新的 `bridge_request` 行（§19.1：新 requestId/nonce/seq/hash、新 answer_version=1、新 child job、新 resume 锚；旧锚不可复用），但**绝不复用旧 answer 作为新的授权依据**：旧 answer 只是待重送的文本快照，不是动作许可。
- 提交 `retry_from_bridge` 前，Host 在**同一控制事务**内按当前状态重新解析并比较：
  - `currentGrant`（当前 PolicyEngine/成员/项目授权版本、scope 与有效期）与旧请求绑定的 `grantId/grantVersion`：若 grant 已撤销、过期、权限或目标范围收窄、成员/端点暂停 → `RETRY_GRANT_STALE`，不创建新请求/child；必须由 owner 重新确认新 grant。
  - `currentTarget`（项目 KR 当前版本/目标 hash、原 job/任务目标版本、endpoint/session 归属、项目/工作区根快照）：若与旧请求 `targetVersion/targetHash` 不同 → `RETRY_TARGET_CHANGED`，不得把旧 answer 自动套到新目标上；owner 必须重新查看差异并确认。
  - 仅当两版本均一致**且** owner 通过现有交互确认（`confirm_retry`，包含 `oldRequestId/oldAnswerVersion/answerHash/targetVersion/grantVersion` 摘要）时，服务才记录 `retry_confirmation { confirmedBy: "human:<ownerId>", confirmedAt, confirmationHash, targetVersion, grantVersion, action: "retry_from_bridge" }` 并创建新请求。**仅点击“重试”而不核验版本/授权视为无效**；若目标或 grant 变化，需重新收集 answer/重新确认，不做静默重送。
  - `confirmationHash = sha256(canonicalJson({action, oldRequestId, oldAnswerVersion, answerHash, targetId, targetVersion, grantId, grantVersion, confirmedBy}))`，写入新 request/child 事务与审计；重放同 confirmation 不新建第二个 child（同 key/version 幂等）；新 request 的 `resolution_kind='deferred_resume'`、answer 为新输入或 owner 确认的旧快照，`confirmation_ref` 必填；`retry_of_request_id` 记录旧 request，旧行保持只读。
- 任何自动化（Coordinator/重试循环/模型）不得发起 `retry_from_bridge`；`indeterminate` 仍须先对账远端结果，不能自动重送。

### 20.2 `finalizing` 的唯一终态优先级、清单/迟到证据与 bridge lane 公平调度

- **收件范围**：job 进入 finalizing 时的 `bridge_manifest_hash` + `deferred_request_ids` 是不可变清单；只有清单内且 `request_hash` 匹配的记录参与本次 needs_local 汇合；清单外/后到的请求不参与、不复活终态，统一按孤儿规则处理。
- **确定性终态优先级（每个 job 仅一次 CAS，先到先得）**：
  1. `cancelled`（用户/owner 在终态前明确取消且 worker 确认）> 后续 final；取消后迟到证据只记录不改变终态。
  2. 有效的 `completed`/`failed` worker final（经任务/outbox 严格身份/哈希校验）直接成为终态；不得被 bridge 摄入状态覆盖。
  3. 对 `needs_local` final：唯有在 `finalizing_deadline_at` 前**收齐清单全部请求**（含每项 hash 校验通过、或确认 item 标记为 `missing`/`expired` 的合法终态）才 CAS 为 `needs_local`；**到期仍缺任何清单项 → `failed`（`BRIDGE_INGEST_DEADLINE`）**，此后到达的请求不再关联该 job（孤儿规则过期），绝不把一个已 failed 的 job 复活为 needs_local。
  4. 清单 hash 不匹配/请求内容 hash 冲突 → `failed`（`BRIDGE_MANIFEST_MISMATCH`），不重试/不自动合并；记录冲突证据。
  5. 若对同一 job 收到两个互斥的有效 final（例如不同终态/不同清单 hash）：第一个合法 CAS 生效；后续作为 `late_conflict_evidence` 记事件并标记审计告警；若无法判定哪个 final 是权威（如均为合法签名但冲突）→ job `indeterminate`（需 owner 对账），**不得自动创建 child/resume**。
  6. 迟到 final：在 job 已进入任何终态后到达 → 只追加 `late_final_evidence` 事件，不参与状态机；若系统尚未收到合法 final 但 deadline 已过 → job failed，迟到 final 不复活。`late_final` 与 `late_request` 永不触发通知/child。
- **孤儿 pending**：任何未被某个 `needs_local` final 清单确认的 request，保留到 `expires_at`；到期或关联 job 已终态（completed/failed/cancelled/interrupted/indeterminate）且未在清单中 → CAS `expired`（审计记录 orphan reason），不向模型/用户提示、不建 child、不可后补复活；若请求先于 final 到达，允许以 `deferred_job_id` 暂存 pending，等待 final 清单确认，超过 finalizing/orphan 期限仍按过期处理。迟到 answer 对 expired/终态请求返回 `ANSWER_EXPIRED/ANSWER_NOT_REQUESTED`。
- **Bridge lane 公平调度与持久游标/ACK**：
  - 每个 endpoint 维护持久 `bridge_cursor`（最后已提交摄入项的单调序号）；Relay 每 tick 做 **weighted round-robin**：有 finalizing deadline 的 endpoint 权重最高、普通 pending endpoint 次之、仅 ACK 清理最低；保证每个活跃 endpoint 在 `laneQuantumMs`（建议 ≤1s）内至少获得一次 poll 槽，单 tick 每 endpoint 有界读取（上限条数/字节），慢/故障 endpoint 用独立退避不阻塞其他 endpoint；所有 tick 的调度公平性对 `finalizing` 同样成立（不因普通轮询饥饿）。
  - 摄入顺序：读请求文件 → 幂等事务摄入 → 提交后推进 `bridge_cursor` 并写 ACK 文件；ACK 丢失重试同 request/hash 返回同一 ACK，不重复推进/不重复通知；cursor 只前移，重启从持久 cursor 恢复，不重放已 ACK 项为新建。cursor 与 finalizing deadline 互不阻塞；即使某 endpoint 断网，其 finalizing deadline 仍按墙钟触发 failed，不延长等待。
  - `finalizing_deadline_at` 默认 `min(120s, 清单请求最小 expiresAt)`，在 job 进入 finalizing 的事务中持久化；重启/时钟变化不无限顺延；超时由确定性守护任务（非客户端连接生命周期）执行 CAS failed；在 deadline 到前完成最后一项摄入仍有效（以控制事务 CAS 时间为准）。每 endpoint/每 job 的 poll 次数/字节计入审计，便于验证公平性。
- **测试（Phase0/实现必需）**：并发/重复 final、清单缺失/哈希冲突、deadline 先于/晚于最后一项、迟到 final/迟到 request 不复活、orphan 过期、双 final 冲突 indeterminate、重启游标恢复、ACK 丢失重复、多个 endpoint 中一慢一快仍有公平槽位、finalizing 不饿死普通请求、长清单分页不丢项；任何状态边只能由 CAS 触发，不允许时间排序/模型文本直接改终态。

---

> v0.9 结论：已明确重试的快照需要当前 grant/目标重验与 owner 显式确认；`finalizing` 的清单范围、终态优先级、迟到/孤儿处理和 bridge lane 公平游标/ACK 可验证。当前仍仅可进行隔离 Phase0A/0B Spike；业务实现/迁移/启用需第五轮复审通过、Wave 0 独立签字与 owner 决策。优先级：§20 > §19 > §18 > §17 > §16 > §15 > §14 > §13；前文冲突以本节为准。

## 21. Phase1B 实现口径追加（as-of 2026-12-21；不修改 §1–§20 规范）

- **范围**：在本分支 `feat/avatar-phase1b` 落地 deferred-only MCP 薄桥、真实 profile-only R2 + DSH/mcp-client canary、Worker v2.1 动态清单/结构化 needs_local、Host/Relay 幂等摄入/签名 ACK/`finalizing` 截止/孤儿/公平 lane、只读 post-ingest Broker、`respond_bridge`/owner answer/签名/唯一 child、owner 显式 `retry_from_bridge` 重验、最小 overview/UI、迁移 0024。`avatarEnabled` 仍默认 false；生产 profile/库/驻点未启用。
- **动态清单的实现解释**：§18.2 的“请求文件包含 manifestHash”与“模型动态产生 ≥3 请求后 worker 汇总清单”不能在同一时刻同时要求 final hash；实现让薄桥写/返回 **provisional**（当下已落盘请求集合）`bridgeManifestHash`，worker 在 DSH 正常结束后重算 **authoritative** 完整清单哈希并放 outbox/`bridge/manifest.json`；host 以 outbox 清单项 requestHash/expiresAt 为唯一终态依据，绝不拿 provisional hash 决定 needs_local。请求 `requestHash` 仍不含 manifestHash，动态性不破坏 §18.2 的不可变最终绑定。
- **Broker 口径**：§17.3 的 deferred-only 优先于旧 inline 描述；本实现的只读 Broker 在摄入/最终化后自动短答 `project_context.read/role_memory.search/status.read` 与已授权 `file.read`，写 `resolution_kind=broker_reply`、不建 child/resume、不通过 ACK 回传；`clarify` 留待本地回答；`local_action` 拒绝。需要远端续聊时仍由本地回答生成唯一 child。详见 `docs/AVATAR-PHASE1A-CONTRACT.md` §11。
- **验证边界**：Phase1B 的隔离真实 E2E 使用真实 OpenSSH、保护根、最终 built worker/bridge、真实 mcp-client/DSH canary 与真实 deepseek-flash；测试 owner 主体为显式测试注入的权威 human gate 服务调用（不是真人 UI 点击）。真实证据必须绑定最终 HEAD 的 build-stamp；生产启用/异构复核/完整 UI 仍为残余。
