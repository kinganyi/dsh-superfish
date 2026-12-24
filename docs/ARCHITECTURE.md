# 技术架构

> 适用版本：`dsh-superfish@2.11.1`（2026-12-24 DSH 0.4.0-alpha.1 兼容性更新）。
> 本文给出整体架构、数据层、每个能力对应的模块与机制、权限模型与验证体系。

## 1. 形态与约束

| 项 | 取值 |
|---|---|
| 宿主 | DeepSeek Harness（DSH）`>=0.3.0-rc.2 <0.5.0-0`（`0.3.0-rc.4` 稳定基线；`0.4.0-alpha.1` 已做兼容验证） |
| 运行时 | DSH 宿主 Node 进程；Node `>=24.22.3`（内置 `node:sqlite` + FTS5） |
| 打包入口 | `lib/index.js`（宿主 ESM）· `lib/client.js`（浏览器 CJS）· `lib/corpus-worker.js`（语料写线程 ESM） |
| 运行时依赖 | 无第三方 npm 依赖；`@deepseek-ai/*` 由宿主提供 |
| 进程模型 | 单进程插件（Cordis bundle，`cordis.patch.yml` 插入插件行 + 客户端注入 6 个官方 UI 插件） |
| 数据 | 本地 SQLite 三库，默认在 DSH 数据目录旁的 `.dsh-data/superfish/` |

SuperFish 不运行任何外部守护进程；所有能力随 DSH 启停。

## 2. 五层单进程结构

依赖方向严格单向：`client → host → app → domain → storage`。

| 层 | 目录 | 职责 |
|---|---|---|
| **客户端** | `src/client/**` | React 渲染进程：L1 对话现场轻触点、L2 五页控制台、Soundings 主页、双脑图谱、两跳溯源抽屉 |
| **宿主能力缝** | `src/host/**` | Cordis 插件入口 `apply()`、26 个 `superfish_*` 原生工具、`/superfish/api/*` 路由、上下文注入（开场注入包）、会话事件订阅、写面守卫、Action Cards、技能暴露 |
| **应用编排** | `src/app/**` | 推进小组调度器、会话运行时、分析运行器与自动循环、AI 任务队列、效果 Outbox、语料采集/回填/分层调度器、5 个宿主适配器、Companion 服务 |
| **领域内核** | `src/domain/**` | `SuperfishEngine` 聚合根（纯逻辑、零宿主依赖、零数据库构造）：BOT × 职能、项目治理、KR、巡检、记忆、语料、演化决策、两跳溯源、认知图谱 |
| **存储** | `src/storage/**` | 唯一 `node:sqlite` 入口、三库迁移、目录锁、版本化文件原语、存储迁移、单写语料 Worker |

领域层小 TCB：`src/domain/governance-kernel.ts`（≤400 行）集中 fail-closed 人门判定 `assertHumanGate`、四格归属校验/解析、策略输入归一化 `normalizePolicyInput`/`normalizePolicySubject`、受审控制事务 `runAuditedControlTx`（支持同一事务内多条有序事件与附加四格审计共享 `traceId`，审计 `eventId` 指向首条事件），以及 `hasPathTraversal`/`redactSecrets` 安全原语；`assertHumanGate` 另提供仅供既有兼容门显式使用的 `legacyAttributionSlots` / `legacyKindOnly` / `skipDenyAudit` 开关，默认路径仍要求显式验证、非 tool 来源、非人类身份前缀与四格齐全。`executors-policy.ts`、`path-utils.ts`、`events-hashchain.ts` 保留原路径 re-export，对外 API 不变。

### 2.1 五条硬边界（`scripts/boundary-check.mjs` 静态守卫）

1. **领域层零宿主依赖**：`src/domain/**` 不 import `@deepseek-ai/*`，不碰 `node:http`，不构造 `DatabaseSync`（只依赖 `storage-port.ts` 抽象端口）。任何领域状态机都可以在纯 Node 里毫秒级测试。
2. **编译期 `Pick` + 运行期 Proxy 的双重特权隔离**：`SuperfishEngine` 分别导出 `EngineForTools` / `EngineForPanel` / `EngineForRuntime` / `EngineForWorker` 窄化视图；AI 工具拿到的实例还要经过 `createToolsEngineProxy`——ES Proxy 只放行白名单方法，**物理屏蔽所有人类门与方法**（批准/发布/回滚/采纳/冻结等）；越权调用立刻抛 `ENGINE_SCOPE_VIOLATION`。
3. **唯一 SQLite 入口**：全仓只有 `src/storage/sqlite-engine.ts` 允许 `import node:sqlite`。打开数据目录前必须持有 `.superfish.lock`（含 `.reap-claim.lock` 防 TOCTOU 竞态）。状态变更走每次 `< 5ms` 的同步事务，**事务内零 `await`**；读 64 位纳秒列统一 `prepareBigIntSafe()`。
4. **客户端与宿主物理绝缘**：`src/client/**` 不 import `src/host|app|domain` 或 `node:*`；所有 `/superfish/api/*` 返回单层 `ApiEnvelope { ok, data, error, meta: { ts, durationMs } }`，带 `cache-control: no-store`。
5. **单进程三库**：`control.sqlite` / `memory.sqlite` / `corpus.sqlite` 各用独立连接，**严禁跨库 `ATTACH DATABASE`**。

### 2.2 事务与副作用

`SuperfishEngine` 把一次操作的全部状态变迁收口在一个同步 SQLite 事务里，提交后返回纯数据 `Effect[]`（例如 `dispatch_steering_message`、`notify_ticket_escalated`、`schedule_ai_task`），由 `src/app/effects-outbox.ts` 异步投递。这样既保证原子性，又不会让 LLM/网络 I/O 卡住数据库事务。

## 3. 数据层

**37 份 SQL 迁移**：`control` 24 份、`memory` 9 份、`corpus` 4 份。全部由 `src/storage/migrator.ts` 启动时按版本前向迁移；`schema_edition` 仍为 `v3.2-unified`，增量迁移以 `user_version` 递增。`control/0023_v38_avatar_phase1.sql`（control v22→v23）新增 Phase1A 核心 6 表；最新 `control/0024_v39_avatar_phase1b.sql`（control v23→v24）追加 Phase1B ACK/签名/清单项/final evidence/grant/answer key/lane state（默认关闭；详见 `docs/AVATAR-PHASE1A-CONTRACT.md` §10–§11）。

### 3.1 `control.sqlite`（治理与运行控制）

承载：项目与工作线、项目岗位（花名册）、关键成果（KR）提案/交付/验收、巡检催办、BOT 与职能（`sffunction@1`）及其修订、案例与实测 outcome、审批与注意力队列、决策演进、审计与事件链、会话登记、持久广播房间与消息（含附件）、分析批次、AI 任务、语料治理登记、托管存储登记等。

要点：
- `sf_events` 只追加的哈希链事件账本；
- `sf_bots` / 职能的 `avoid` 红线由触发器保护不可逆；
- 单写者：`sf_bot_writers` 上的部分唯一索引保证同一 BOT 同时只有一个活跃写会话；
- 审计：六层裁决与受控写留四格（`actor` / `on_behalf_of` / `recorded_by` / `delegation_ref`）。

### 3.2 `memory.sqlite`（记忆、知识库、认知图谱）

- 记忆条目（含可见范围、来源引用）、记忆准入与修订、通知/推送状态；
- 知识库文档（`vault_doc` / `vault_version` / 导入批次 `vault_import_batches` / 双链 `vault_link` / 删除墓碑与回收站）；
- 认知图谱：`mem_links` 九种关系枚举；
- 中文 bigram FTS5 索引（防单句致命依赖 unicode61 分词）。

### 3.3 `corpus.sqlite`（语料）

- 热库 `corpus.sqlite` + 只读冷分卷 + 外置大对象指针（分层存储），支持会话片段、事件、产物；
- 写入由独立 `corpus-worker.ts` 线程单写（WAL 读写分离），检索经 FTS5；
- 访问日志 `sf_corpus_access_log` 逐笔记录「哪条语料供给了哪只 BOT」。

### 3.4 一致性原语

- `VersionedFileStore`：原子写（临时文件 + rename）、LF 原始字节 SHA-256 乐观锁、路径防穿越、版本历史；
- `StorageLocationManager` 与 `storage-relocation`：托管目录六阶段流式迁移、崩溃回滚、删文件自愈；
- 备份/完整性：`integrity_check`、在线 SQLite backup。

## 4. 能力架构

### 4.1 项目与岗位治理

- **领域**：`projects.ts`、`project-governance.ts`、`role-provisioning.ts`、`role-retirement.ts`、`kr-governance.ts`、`patrol-followups.ts`
- **存储**：`m1-projects-store.ts`、`m1-kr-store.ts`、`m1-patrol-store.ts`、`m1-governance-store.ts`
- **宿主**：`governance-routes.ts`、`projects-routes.ts`、`projects-kr-routes.ts`、`projects-patrol-routes.ts`、`governance-tools.ts`
- **前端**：`pages/ProjectsPage.tsx`、`pages/projects/*`（项目跟进、花名册、推进小组、KR 治理、巡检面板、成果区、目标文档、项目设置）

机制：
- 组织：项目总目标文档 → 工作线（Workstream）→ 关键成果（KR）。
- 花名册三列（Bot 名 → 会话名 → 角色）；岗位 provisioning 为单入口，三要素（Bot、会话名、角色）全入口强校验，失败补偿回滚。
- 身份判定内核：`src/domain/session-membership.ts` 的 `matchActiveSessionMembership` 只按「精确 `sessionUid`（或无 `sessionUid` 时精确 `hostSessionId`）+ `active` + 项目 + BOT」唯一命中，0 条或多条均返回 `null`，绝不按同 BOT 单选回退。`LibraryService.forSession` 与 `superfish_post_steering` 共用该规则；`sf_sessions.project_id/stream_id` 只表示会话归属/工作线，不等于成员席位。`resolveCallerProjectRole` 的离线/旧数据兼容回退保留，但新严格成员门不使用。聊天消息展示按同一内核解析发言人：`deliveryDetail.senderOrigin === "system"` 不套成员徽标；携带 `sessionUid` 但无精确 active 席位（同 BOT 分支/普通会话、停用或改绑后的旧消息）显示中性「未匹配当前成员岗位」并保留 `actor` 原文为显示名与次级 BOT 名；只有无 `sessionUid` 的历史行在同 BOT 恰有一个 active 席位时才沿用其徽标。头像只由 `botId` 选，角色徽标只来自解析出的席位。同名会话在花名册、会话归属、会话日志、运行位置用 `#短码` 与绑定状态区分；`roleDraft` 不默认选 PM，占用同槽位显示替换警告并列出旧会话 `#短码`，改绑需二次确认并说明旧会话退役归档、席位运行位置保留（远程驻点由新会话继承）。
- Bot 改名联动活跃会话标题；退休走宿主归档 + 墓碑。
- KR 生命周期与版本：提案（四要素：交付物、可见成果、验收标准、成果位置）→ owner 认可/编辑 → 交付证据（链接或文件路径，验收前重验 SHA-256）→ owner 验收或驳回。
- 巡检：条件派生 → 催办项状态机 `pending → urged → goal_formed | explained | closed`；负责人以新 KR 或说明回应；owner 唯一可关闭；限频防打扰。

### 4.2 项目推进小组（Steering）

- **领域**：`project-governance.ts`（接收者解析、升级链、角色校验、`MAX_STEERING_HOPS = 2`）
- **应用**：`steering-dispatcher.ts`（路由投递、跳数熔断、送达回执、放行、改名联动）
- **宿主**：`steering-tools.ts`（`superfish_post_steering`、`superfish_read_steering` 等）、`question-waterfall.ts`、`l1-action-cards.ts`
- **前端**：`pages/projects/SteeringConsole.tsx` 等

消息流：
1. 人在推进小组发言（默认 `broadcast`）或 BOT 经工具回帖；BOT 的 `superfish_post_steering` 先做敏感身份解析（保留人类/已登记 BOT 冒充检查），再在取得目标项目后、计算 hop/落库/派单前校验：真实宿主会话须为 `host=dsh` 根会话、未归档、`active/idle`，目标项目为 `active`，且存在唯一绑定该精确会话、项目与 BOT 的 `active` 成员席位；否则返回 `MEMBERSHIP_REQUIRED`，不写房间消息、不递增 hop、不产生 outbox/dispatch/station task（`mentions:["none"]` 纯留痕同样拒绝），且不写 `actor_spoof` 审计（只有真正冒充身份才写）；
2. 引擎确定接收者（角色/`@` 提及/定向）→ 生成 `dispatch_steering_message` 效果；
3. **本地成员**（`runtime_node_id` 为空）：调度器经宿主 `ctx.sessionController.prompt` 把消息投递给对应**真实根会话**并唤醒；
4. **远端驻点成员**（`runtime_node_id` 非空）：调度器**不唤醒本地成员会话**（`hostSessionId` 仅作为回执字段），而是经 `enqueueRemoteTarget` 直接创建/复用 `sf_station_tasks`（唯一键 `room_message_id + membership_id`）→ station relay → 远端 worker 为每条任务新起一个 DSH headless 会话（不传 `--session-id`）在专用工作区执行 → `completeStationTaskWithReply` 以 `sessionUid=null`、`dispatch:false`、`deliveryStatus:"recorded"`、`remoteReply=true` 把答复写回原线程，不再触发二轮派发。这是**旧驻点一次性远程执行**：不保留远端持久会话、跨任务上下文或协作桥，**不是** `superfish_remote_avatar`；
5. 送达回执如实落库：`queued` / `delivered` / `unavailable` / `skipped`；
6. 自动往来链到达 2 跳即熔断（`blockedByHopLimit`），等待人或新事件；所有者可对特定消息一键放行（`ownerResumed`）。单条放行仅一次且不重置 hop 计数（下一条 BOT 消息仍会被拦），新讨论串也不重置全房计数；只有所有者在推进组新发一条人类消息才把自动流转计数归零，不提供 BOT 可调的重置接口。前端在推进组顶部（含专注模式）显示 `aria-live` 待处理提示条，消息内常显完整原因与「仅放行本条一次」，放行成功提示明确不重置后续跳数上限；远端回执带 `artifactsWarning` 时按「远端已回执 · 产物未回传」警告展示，并在展开回执列出该原因；
7. 消息可携带附件/图片；每条消息记录 `sessionLinks` 供「前往对话」跳回原会话（本地成员）；
8. 口径声明（as-of 2026-12-21）：`docs/ARCHITECTURE-REMOTE-AVATAR.md` v0.9 的 **Phase1A 核心 + runtime 与 Phase1B deferred-only 桥（薄 MCP 脚本 / R2 preflight+真实 canary / Worker v2.1 动态清单 / Host-Relay bridge lane+签名 ACK+finalizing / 只读 Broker / respond_bridge+owner answer+Ed25519+唯一 child / owner retry 重验 / 最小设置页状态与 Human Gate 入口）**已在本分支落地：`control/0023`+`0024`、`src/domain/avatar.ts`、`avatar-bridge.ts`、`src/app/avatar-context.ts`、`avatar-service.ts`、`avatar-bridge-keys.ts`、`avatar-provisioner.ts`、`avatar-relay.ts`、`avatar-runtime-runner.ts`、`src/host/avatar-tool.ts`、本地工具 `superfish_remote_avatar`、独立资产 `src/host/station/avatar-worker-v2.mjs`/`avatar-bridge-mcp.mjs`/`avatar-canary-adapter.mjs`/`avatar-acl-probe.ps1`、`src/host/avatar-ssh.ts`、owner 路由 `avatars-routes.ts`、`src/client/pages/settings/AvatarSection.tsx`；feature flag `avatarEnabled` **默认关闭**（off 时无 relay/timer/网络，旧本地/v1 路径不变），契约见 `docs/AVATAR-PHASE1A-CONTRACT.md` §10–§11。**生产启用产品化（ACL 探针资产、当前构建资产解析、SID 发现、owner 一键准备驻点并绑定端点、最小设置页入口）已在本分支实现，但生产配置 `avatarEnabled` 仍默认 false、未在生产真实执行；完整 UI 控制台、Broker inline/自动通知仍未实施**；生产/live 仍保持旧驻点一次性远程执行，不得把隔离真机证据写成生产启用。`sf_delegations` 只唤醒本机 `host='dsh'` 且 `runtime_node_id` 为空的成员，不向远端驻点投递（见 `docs/DELEGATIONS.md`）。

**远程驻点（v3.2，`station-*`）**：

- 登记 `sf_runtime_nodes`（owner-only，SSH 目标 + workDir）；成员的 `runtime_node_id` 决定推进组消息是否交给远端。调度器创建 `sf_station_tasks` 并立即写 queued 回执，`StationRelay` 经 `status / fetch_outbox / ack` 推进状态机，终态由 `completeStationTaskWithReply` 原子落一条 BOT 回复；同一任务只回一次，离线恢复不重跑。
- **工作区与产物上限**：worker 任务前后对 workspace 普通文件做 SHA-256 快照（不跟随 symlink/junction；默认忽略 `node_modules`/`.git`/`.venv`/`venv`/`dist`/`build`/`__pycache__`，可选 `config.snapshotIgnoredDirs` 追加，不替换默认集），`MAX_SNAPSHOT_FILES = 2000`。超限/失败只跳过产物并写 `artifactsWarning`，任务照常执行并完整回传答复，不改状态/答复。`workspace` 只放任务文件，**不要放大仓库克隆或依赖目录**。
- **摘要与提示（非阻断）**：worker v1.1.0 在 `worker.json` 额外输出只读 dirent 的 `workspace` 摘要（`count/limit/overLimit/truncated/ignoredDirs/checkedAt`，到上限+1 即停，不哈希）；Probe/Initialize 将白名单字段透传到 `worker_state_json` 并在 checks 里给非阻断 `workspace` 项。`StationsSection` 显示"接近/超过 2000 将跳过产物回传"告警；旧 worker 无摘要时照常可用。
- **缓存与新鲜度**：`recordRuntimeNodeProbe` 仍是 probe/initialize 的全量写；relay 仅在已有 `Invoke-Status` 响应带 `worker` 时调用窄写 `cacheRuntimeNodeWorkerState`（只改 `worker_state_json`/`updated_at`，同 `heartbeatAt` 30s 节流，不写事件/审计、不改 `lastProbe*`）。改址 `resetProbe` 清空 `workerState`；UI 用 `heartbeatAt`（120s）与 `checkedAt`（5min）TTL 标 stale，`lastProbeAt` 仍只表示最近探测，不混作心跳。
- **回执契约**：`StationTaskView.resultJson.artifactsWarning` 经 `toUiTask.artifactsWarning` 进入任务 DTO；房间消息 `deliveryDetail.targets[i].artifactsWarning` 按 `taskId` 对应写入（`SteeringTargetReceiptDto` 可选字段），回复消息 `deliveryDetail.artifactsWarning` 同步附加；旧回执/无告警任务保持原样，正文 warning 前缀只出现一次。

**远端持久分身（v3.8/3.9 Phase1A+1B，默认关闭，`avatar-*`）**：

- **领域/应用/存储**：`src/domain/avatar.ts` + `avatar-bridge.ts`（最终枚举、状态机、canonical JSON/哈希、ContextBundle/Envelope、桥 request/ACK/answer 签名/retry confirmation）、`src/app/avatar-context.ts`、`avatar-service.ts`（owner Human Gate、精确 membership、dispatch 幂等、CAS/fencing、bridge ingest/finalizing/Broker/answer/retry、B1–B3 修复）、`avatar-bridge-keys.ts`（Ed25519 私钥隔离在 `avatarRoot/keys` 0700/0600，DB 只存公钥/指纹/指针）、`avatar-provisioner.ts`（受控 SSH 安装资产/profile-only R2/config trust，备份与 busy 拒绝）、`avatar-relay.ts`（真实 SSH bridge lane/公平退避/ACK）、`avatar-runtime-runner.ts`、`src/storage/avatar-store.ts`（control 0023+0024）。
- **表**：`sf_avatar_endpoints`、`sf_avatar_jobs`（无 waiting_*；无重复 resume 列）、`sf_avatar_bridge_requests`（+ACK/签名/孤儿列）、`sf_avatar_bridge_resumes`（不可变唯一 child 锚）、`sf_avatar_outbox`（topic 专属状态）、`sf_avatar_artifacts`、`sf_avatar_bridge_manifest_items`、`sf_avatar_bridge_final_evidence`、`sf_avatar_bridge_grants`、`sf_avatar_answer_keys`、`sf_avatar_bridge_lane_state`。语义事件仅写 `sf_events` + 四格 `sf_audit`；**无 `sf_avatar_events` 表**。
- **工具**：`superfish_remote_avatar` 支持 `dispatch/status/cancel/report/accept` + `respond_bridge`（精确 own membership/session；拒绝跨成员/凭据；唯一 child）；`retry_from_bridge` 在工具面只返回 `HUMAN_GATE_REQUIRED`，仅 owner 设置页/owner 路由可 preview+confirm 重验。`status` 返回 `bridgeRequests/pendingBridgeRequests/awaitingLocalBridgeRequests` 与收件箱；仍不自动已读/不自动注入模型。`avatarEnabled` 默认 false。
- **Policy/审计**：所有工具动作先过六层策略 `avatar.use`（project scope，default-deny）；owner 管理动作走 `assertHumanGate`。结果不会自动注入模型（rc.4 无非用户来源），只在下一轮真实用户交互由本地 BOT `status` 取回并 `report`/`accept`。
- **Worker v2.1 / Relay / ACL / 最小 UI**：Worker 能力/版本升级为 2.1.0 + `mcpBridge/deferredOnly/bridgeProfileR2/answerSignatureVerify`；`runPreflight` 验 ACL、R2 profile-only patch、精确 mcp-client/资产 SHA、answer trust，并执行真实 DSH+mcp-client canary（`--patch` 合成 adapter，要求实际工具可见+实际 deferred+durable 请求文件 hash 一致；仅 exit0 不判绿）；不通过不 claim。Worker 正常结束扫描合法桥请求→`needs_local` outbox（`deferredRequestIds/expectedCount/bridgeManifestHash/bridgeManifest`），仅 completed/needs_local 采纳会话；`killRefused` 持 active lease（B2）；recovery 同 token 收敛（B1）。Relay `pollBridgeOnce` 独立 lane 经真实 SSH `list_dir/get/put` 实现幂等摄入/签名 ACK/finalizing wall deadline/孤儿/持久退避公平调度；`AvatarRuntimeRunner` tick 末尾运行 lane，off 零网络。Owner 路由新增 `/avatars/overview`、`/avatars/bridges...`、`/answer-key`、`/endpoints/:id/provision-answer-trust`；设置「执行器与外发」页追加 `AvatarSection` 显示状态/待协作/待汇报并提供启用/暂停/退役/回答/显式确认重试。`AvatarStationProvisioner` 安装最终 built assets/profile-only R2/config trust。真实隔离 E2E 证据见 `.tmp/remote-station/avatar-phase1b/PHASE1B-REPORT.md`。
- **边界（剩余）**：生产驻点 ACL 硬化/默认启用、完整 UI 控制台、Broker inline 自动唤醒/非用户事件注入、公钥自动轮换宽限 UI、role memory 语义推理不在本修订；动态清单 provisional→worker authoritative 口径与 Broker post-ingest 语义见契约 §11。真实隔离端到端证据不改变默认关闭与生产未启用口径。

### 4.3 记忆、知识库与认知图谱

- **领域**：`memory-scope.ts`、`admission-gates.ts`、`vault-edit.ts`、`vault-push.ts`、`cognitive-graph.ts`、`search-provenance.ts`、`frontmatter.ts`、`redact.ts`
- **存储**：`m3-memory-vault-store.ts`（facade；仍承载 MemoryCrud / VaultFs / CognitiveGraph 与 2-hop 溯源）、`m3-context-injection-store.ts`（`ContextInjectionStore`：KV-Cache 安全注入包、跨 bot/session/project 公平配额、FTS/LIKE 回退检索、`mem_access`/`access_count`/`mem_utility` 原子留痕）、`m3-federated-search-store.ts`（`FederatedSearchStore`：`searchFederated`、`queryMemoryFtsUnion`、KB-10 隔离的 Memory/Vault/Corpus 三路联邦检索、桶配额与冷语料级联、`mem_access`/`sf_corpus_access_log` 搜索审计）、`m3-push-engine-store.ts`（`PushEngineStore`：`evaluatePushCandidates` 多类推送评分、24h 去重、注意力衰减与 `mem_push_log` 投递事务）
- **宿主**：`memory-tools.ts`（`superfish_remember` 等）、`memory-vault-routes.ts`
- **前端**：`pages/MemoryVaultPage.tsx`、`pages/memory/*`（知识库、回收站、双脑图谱）

机制：
- **记忆**：条目带 `visibility` / `scope` / 来源引用；写共享或正式生效须准入门与人类签字（`role` 共享域强制提案）；改后采纳保留 `before → after` 差异与不可篡改修订计数；修订/删除留审计。
- **知识库**：真实 Markdown 文件（File-over-App）；导入/编辑/删除均入版本与回收站；外部编辑器改动经哈希对账纳管，双链断裂告警。
- **认知图谱**：`mem_links` 九类关系；双脑图谱可视化。
- **两跳溯源**：`search-provenance.ts` 统一解析 `admission` / `memory` / `function` / `vault_doc` / `corpus_segment` / `event` 出处；中文 bigram FTS5 防表达式栈溢出。
- **上下文注入（Wave-3 ADR-1 切片）**：`M3MemoryVaultStore.assembleInjectContext` 保留原方法签名/返回/错误与事务边界，委托 `ContextInjectionStore`；新模块通过构造注入的 `queryMemoryFtsUnion` / `bumpMemoryUtilityInTx` 回调复用 facade 私有原语，不反向 import facade（无循环依赖）。切出后 `m3-memory-vault-store.ts` 5017 → 4688 行（-329，-6.6%），`m3-context-injection-store.ts` 418 行。**残余未切**：`MemoryCrudStore`（write/forget/list/map 等）、`VaultFsStore`（create/update/trash/purge/ingest/rollback/tags）、`CognitiveGraphStore`（link/build/dual-brain）；`allocateInjectQuota` 已随注入迁出，`PushEngine` 已随第三刀迁出。
- **联邦检索（Wave-3 ADR-1 切片）**：`M3MemoryVaultStore.searchFederated` 保留原导出/签名/返回/错误/事务边界，委托 `FederatedSearchStore`；`queryMemoryFtsUnion` 随职责整体迁入新模块（facade 将其作为 `ContextInjectionStore` 的注入回调转交，`assembleInjectContext` 签名与行为不变）；scope 名缓存/显示（`buildScopeNameCache` / `resolveScopeDisplayName`）仍属 facade 并被 `listMemories` 等列表路径复用，与 `bumpMemoryUtilityInTx` 一并通过构造回调注入，不反向 import facade（无循环依赖）。切出后 `m3-memory-vault-store.ts` 4688 → 4244 行（-444，-9.5%），`m3-federated-search-store.ts` 523 行。**残余未切**：`MemoryCrudStore`（write/forget/list/map 等）、`VaultFsStore`（create/update/trash/purge/ingest/rollback/tags）、`CognitiveGraphStore`（link/build/dual-brain）、2-hop 溯源（`resolveProvenance2Hop` / `getDirectEdges` / `loadProvenanceNode` / `resolveSourceRefNode`，依赖 `getMemoryDetail`/`getVaultDocDetail` 等 facade 原语，本轮按单内聚职责留在 facade）；`PushEngine` 已随第三刀迁出。
- **推送引擎（Wave-3 ADR-1 第三刀）**：`M3MemoryVaultStore.evaluatePushCandidates` 保留原导出/签名/返回/错误与事务边界，委托 `PushEngineStore`；`searchFederated`（仍以 `caller:"ai"`、`includeCorpus:false`、`limit:3` 原参数调用）由 facade 以构造回调注入，新模块不反向 import facade（无循环依赖）。三类候选评分（写域重叠 / 熔断职能 / 相关记忆）、`sf_attention_states` 本地与 `scope:<scopeId>` 衰减取最小值、`mem_push_log` 24h 去重与 top-5 投递日志事务、host 可见性过滤（subagent / archived / blank）原样迁入。切出后 `m3-memory-vault-store.ts` 4244 → 4094 行（-150，-3.5%），`m3-push-engine-store.ts` 206 行。**残余未切**：`MemoryCrudStore`（write/forget/list/map 等）、`VaultFsStore`（create/update/trash/purge/ingest/rollback/tags）、`CognitiveGraphStore`（link/build/dual-brain）、2-hop 溯源（`resolveProvenance2Hop` / `getDirectEdges` / `loadProvenanceNode` / `resolveSourceRefNode`，依赖 `getMemoryDetail`/`getVaultDocDetail` 等 facade 原语，留在 facade）。

### 4.4 语料中枢

- **领域**：`corpus-v3.ts`
- **存储**：`corpus-v3-store.ts`、`corpus-worker.ts`（独立单写线程）
- **应用**：`corpus-ingest-client.ts`、`corpus-backfill-scheduler.ts`、`corpus-tiering-scheduler.ts`、`adapters/*`（DSH、WorkBuddy、Antigravity、ZCode、Codex·Claude）
- **宿主**：`corpus-tools.ts`（`superfish_search_corpus`、`superfish_ingest_corpus_turn`）、`corpus-ingest-routes.ts`、`corpus-storage-routes.ts`
- **前端**：`pages/settings/corpus-storage/*`

机制：多宿主采集与回填 → 分层（热库 / 冷分卷 / 外置大对象）→ FTS5 检索 → 逐笔访问留痕；存储位置可整体迁移。

### 4.5 职能与演化

- **领域**：`bots-functions.ts`、`function-admission.ts`、`function-scorecard.ts`、`decision-evolution.ts`、`admission-gates.ts`
- **存储**：`m2-bots-functions-store.ts`、`m4-decision-evolution-store.ts`、`m5-attention-store.ts`
- **应用**：`analysis-runner.ts`、`analysis-auto-runner.ts`、`ai-task-worker.ts`
- **宿主**：`function-tools.ts`（`superfish_record_function_outcome`）、`analysis-tools.ts`（`superfish_pull_analysis_batch`、`superfish_report_analysis_batch`）、`evolution-analysis-routes.ts`
- **前端**：`pages/BotsFunctionsPage.tsx`、`pages/EvolutionPage.tsx` 及子组件

机制：
- 职能版本生命周期 `draft → review → published`（可 `deprecated` / 熔断）；**发布与核定只归 owner**。
- 四门（服务端实算）：`structure`、`size`、`replay`（确定性合同回放）、`no_regression`（以 live 为基线，各 ≥3 条真实 outcome 比较成功率）。另有独立 `utility = successRate × confidence`，不并入总分。
- 反例/连败触发熔断；修订支持回滚；变更前后留快照。
- 后台 AI 任务（`taste_distill`、`function_draft` 等）经 `AiTaskWorker` 异步执行；配额不足/超时 → `parked` + 确定性降级。
- 三个分析组：知识库分析 / 全域语料（粗筛 + 深炼）/ 记忆整理；`analysis-auto-runner.ts` 以进程级单飞循环自动运行，只产候选。

### 4.6 会话运行时、上下文注入与写面守卫

- **应用**：`session-runtime.ts`、`host-session-identity.ts`
- **领域**：`presence-scope.ts`、`timeline.ts`
- **宿主**：`project-role-context.ts`、`shared-memory-context.ts`、`skills-provider.ts`、`agent-scope-guard.ts`、`l1-action-cards.ts`、`tool-presence.ts`

机制：
- 订阅宿主 `session/created|event|disposed|flush`、`agent/status` 等事件，登记真实会话；新会话默认归属旗舰主脑 BOT；
- 开场上下文注入（固定前缀注入包 + 项目角色上下文 + 共享记忆上下文）；
- 写面守卫挂载在 `agent.ctx.tools.guard`，按已声明写面拦截 `write` / `edit` / `apply_patch` 越界写，fail-closed；
- 会话工具 `superfish_session_list / spawn / status / wake`、`superfish_spawn_project_session` 支撑多根会话编排。

### 4.7 Companion（Soundings 主页）

- **应用**：`home-service.ts`、`companion-inquiry.ts`、`companion-local.ts`、`companion-evidence.ts`
- **领域**：`companion.ts`、`home.ts`
- **存储**：`companion-store.ts`（`sf_companion_profile/threads/messages/records` + FTS5 `sf_companion_recall`）
- **宿主**：`home-routes.ts`；**前端**：`client/companion/*`

机制：owner-only 路由、no-store、请求体上限 256 KiB、`requestId + previousId` 幂等与 409 陈旧写入保护；本机查询（不调模型、不发资料）走整句锚定的本地检索；带上下文需显式开关并显示来源；记录修订保留版本，删除即清索引。

Phase II P3 起，enabled 的 Companion V2 会幂等注册一条宿主只读能力「SuperFish 运行状态（只读）」并提供宿主内部 `CompanionCapabilityGateway`（control v33 调用审计、显式 owner 自动放行策略、owner 明确确认的单次只读执行通道、滑动窗口预算、0 外发）。该单次只读通道仅由 owner 鉴权 route 在界面二次确认后调用，**对话工具循环默认未接入（Phase II P3 接续：仅当 `companion-v2.json` 的 `toolLoop.enabled:true` 时宿主才构造可选 `companionToolLoop` 句柄，不注册工具或钩子、不调用模型），模型仍不可调用，未创建真实载体或 grant token**（control v42 另有默认未接线的宿主内部单次 owner grant 账本与 `executeWithOwnerGrant` 入口；control v58 起另有 owner 审批 grant request 账本 + 5 条 owner 鉴权路由；工具能力页在 pendingCount>0 时显示「待你确认的一次性工具授权（N）」区：本地确认后允许一次 / 拒绝 / 取消，本地倒计时到期隐藏，无自动批准；工具能力页顶部新增「SuperFish 运行配置」区：显示并编辑 `companion-v2.json` 全量运行配置（`enabled` / `attempt` / `context` 四数值 / `stream` / `windowSource`），仅 owner 可编辑，保存须二次确认，写前由同一严格解析器校验（`counterId` 固定只读、`toolLoop.enabled` 由「对话工具循环（实验）」区单独配置、本区只读展示；invalid 文档绝不覆盖；保存后重载宿主生效），owner-only `GET/POST /superfish/api/companion/tool-capabilities/runtime-config`（POST 严格白名单，`enabled:true` 需 `confirm:true`，校验失败不写盘），详见[Companion V2 运行配置](./COMPANION-RUNTIME-CONFIG.md)；工具能力页顶部另有「对话工具循环（实验）」区：显示默认关闭的 `toolLoop.enabled` 状态，仅 owner 可切换，开启须二次确认，保存写 `companion-v2.json` 并需重载宿主生效）；详见[首条只读能力与宿主 Gateway](./COMPANION-CAPABILITY-GATEWAY.md)、[Companion 能力 owner 授权凭据](./COMPANION-CAPABILITY-GRANTS.md)与[Companion 能力 owner 审批](./COMPANION-CAPABILITY-APPROVALS.md)。

**P5-A-0 Companion 自主推进影子提案（control v60 / 0045，默认关闭）**：`companion-v2.json` 新增可选 `autonomy.enabled`（缺省 false）。只有 `companionV2.enabled===true` 且 `autonomy.enabled===true` 才构造 `CompanionAutonomyStore` / `CompanionAutonomyPulseScheduler`（60s unref 定时器）/ `CompanionAutonomyProposalInboxService`：五张新表 `sf_autonomy_contracts` / `sf_autonomy_state` / `sf_autonomy_candidates` / `sf_autonomy_proposals` / `sf_autonomy_audit`（无 run 表、无 budget ledger；不改旧表）。`PulseScheduler.tick(now?)` 纯 DI 单飞：`disabled/no_contract/quiet/no_new_fact/budget_empty/busy/stopped/candidate_created`；只从持久 `sf_autonomy_state.last_event_seq` 之后的真实 `sf_events` 产一个 candidate（candidate_key 去重，游标同事务），经注入的确定性 fake planner（宿主默认 no-op no_action，**无真模型/provider**）严格 `p5a.plan.v1` 校验后落 `pending_owner`/`auto_authorized`（host classifyOriginal 只认 owner-authored 同 revision 证据；默认全白名单），owner-only `GET /superfish/api/companion/autonomy/proposals` 与 `POST .../proposals/:id/{accept,reject,defer}` 只记 decision + 审计（**accept 不是 grant，不签 grant、不建 run、无执行**）。`sf_autonomy_audit` append-only hash 链。详见 [Companion 自主推进影子提案](./COMPANION-AUTONOMY.md)。

### 项目资料与凭据

- `src/domain/library.ts` 定义条目、来源、权限和操作。应用层 `LibraryService` 处理来源解析、查重、版本校验、项目共享和会话授权。权限层复用 `policyVeto` 处理身份和显式拒绝，另行要求花名册和条目授权。
- `LibraryStore` 在控制库内幂等初始化四张扩展表。密文只放当前记录，修订和访问记录不含密钥。引用通过源 ID 解析，查询知识库及项目记忆时只读元数据。项目删除联动由 `M1ProjectsStore` 在同一事务执行。
- `library-capture.ts` 从实时用户消息识别候选，工具 `superfish_project_resource` 的调用身份取自宿主。面板走独立 owner 路由，禁止前端共享缓存。加解密由 `src/host/project-secret.ts` 提供，应用层不依赖具体平台。
- 见[权限边界、数据生命周期、部署和回退](./PROJECT-LIBRARY.md)。

### 4.8 能力缝：工具、路由、通知与外部执行器

**26 个 `superfish_*` 原生工具**：

- 项目资料与凭据使用 `superfish_project_resource`，启动时依赖资料服务成功初始化。
- 记忆与语料：`superfish_remember`、`superfish_search_corpus`、`superfish_ingest_corpus_turn`
- 职能与分析：`superfish_record_function_outcome`、`superfish_pull_analysis_batch`、`superfish_report_analysis_batch`
- 项目与 KR：`superfish_get_project_roster`、`superfish_assign_project_role`、`superfish_bind_project_root`、`superfish_manage_project`、`superfish_propose_goal_change`、`superfish_propose_key_result`、`superfish_submit_kr_delivery`、`superfish_patrol_project`、`superfish_respond_patrol_followup`
- 推进小组与提问：`superfish_post_steering`、`superfish_read_steering`、`superfish_answer_question`、`superfish_escalate_question`、`superfish_notify`
- 会话编排：`superfish_session_list`、`superfish_session_spawn`、`superfish_session_status`、`superfish_session_wake`、`superfish_spawn_project_session`

**14 个路由模块**（`src/host/routes/*`）：`projects-routes`、`projects-kr-routes`、`projects-patrol-routes`、`bots-functions-routes`、`memory-vault-routes`、`corpus-ingest-routes`、`corpus-storage-routes`、`evolution-analysis-routes`、`sessions-rooms-routes`、`attention-routes`、`home-routes`、`library-routes`、`settings-executors-routes`、`stations-routes`；写操作与敏感读一律 owner 强鉴权，四格留痕。

另有 `channel-notifier.ts`（渠道通知，受外发策略约束）、`external-executor-runner.ts`（外部执行器，受控写）、`llm-runtime-helper.ts`（走宿主 `ctx.llm`，不内置密钥）。

### 4.9 前端

- **L1**：`conversation.session.panel.section` 上的会话面板、`actionCards` 轻触点、`assistant-actions` 消息旁标例、`sidebar.panellist.trailing` 安静角标；
- **L2**：五页 + `ProvenanceDrawer` 两跳溯源 + 命令搜索 + 双脑图谱；
- 颜色/布局/文案遵循 DSH 官方 UI 设计语言；深浅色主题与窄屏适配。

### 4.10 首次启动出厂预置（factory preset）

全新空数据目录第一次启动时，`bootRuntime()`（`src/host/index.ts`）在构造引擎后调用 `engine.applyFactoryPresetOnFirstRun()`，把一套开箱即可用的班底一次性写入：

- **9 个 BOT**：旗舰主脑「超级肥鱼」（`flagship-preset.ts` 的 prompt + when/expected/avoid）+ 8 个软件团队岗位 BOT（提示词与边界文案来自出厂数据模块 `src/domain/factory-preset.ts`）；
- **9 份职能**：`super-agent-pm`（走统一四门首次发布）+ 5 份已发布岗位职能（`prd-writing`、`architecture-design`、`code-implementation`、`test-and-route`、`independent-review`）；`security-audit`（review）、`release-canary`（draft）、`delivery-retro`（draft）按原状态预置但不发布；每份职能挂载到对应 BOT；
- **4 个执行器种子**：Codex CLI / Claude Code CLI / Kimi CLI（enabled）+ 飞书/Webhook 通道（disabled，等用户配置）；默认执行器清单见 `flagship-preset.ts` 的 `DEFAULT_EXECUTOR_SEEDS`；
- **8 个模型决策器**：`distill / extract / review / assign / function_candidate / taste_distill / function_draft / memory_consolidate` 全部指向 `model:dsh-default`；
- **全局后台任务预算**：`global = 20`；并显式写入 `default_bot`、`theme_mode=auto`、`evolution_rate_limit`（每域 3 条）等偏好。

安全与边界：

- 只在**空库**执行：如果已有任何 BOT 或职能，直接跳过、不写任何行（已有数据的用户升级不受影响）；
- 写入 `factory_preset_v1` 标记，之后不再执行（即使用户后来删光 BOT 也不会重新灌入）；
- 发布职能不经人手点击，但**不伪造人类**：事件 `factory.preset.applied` 与 `sf_audit` 以非人类 `plugin / factory-preset` 身份留痕（`recordedBy=boot:factory-preset`、`delegationRef=factory:preset-v1`）；
- 不预置任何 allow 策略（保持 default-deny + owner 隐式放行）；不推送、不启动分析组自动运行、不写演示数据。

`applyForTest()` 默认关闭该开关（`factoryPresetOnBoot: false`），验证套件 `scripts/verify-v31-factory-preset.mjs` 用 `factoryPresetOnBoot: true` 显式打开后逐项断言；该套件已注册进 `verify-all`。

## 5. 权限与治理模型

- **default-deny** 六层：能力授权、审批门、职能发布、记忆准入、内容外发、受控写。
- **四格留痕**：任何有效放行裁决写齐 `actor` / `on_behalf_of` / `recorded_by` / `delegation_ref`，缺一即拒并写 `sf_audit`。
- **小 TCB**：人门统一走 `governance-kernel.ts` 的 fail-closed `assertHumanGate`（缺失显式 `humanApprovalVerified`、非人类 provenance 或 `tool:` 通道一律拒并留 deny 审计）；受审控制写经 `runAuditedControlTx` 在一个 control 事务内落业务写入、哈希链事件与四格 allow 审计，任一步异常整体回滚。已迁入：KR 提案/定义审批/编辑/旧 KR 补审/交付提交·撤回·退回·验收·复验/退役·重开；职能发布·合并·回滚人门与 create/import/status/draft-edit/outcome 写口；记忆准入采纳/拒绝/snooze/AI 代理裁决、破坏性意向、项目根与工单结单、写作租约、设置与项目治理等控制事务；本轮又迁入 `setFunctionStatus` 熔断解冻身份门与无修复修订拒绝审计、`submitKeyResultDelivery`/`withdrawKeyResultDelivery` 的 owner/原提交者分类与拒绝审计、`adoptEvolutionProposal`/`delegateEvolutionProposalToAi` 的默认 human 信任与专用拒绝码、`decideDestructiveIntent` 身份门与裁决+事件+审计事务、`forgetMemory` 的最终人类身份门、`unparkAiTask` 四格校验后的业务写入+事件+四格审计单事务；既有隐式 human/缺省格兼容语义由 kernel 的显式兼容开关承载，新门默认仍走严格四格与 provenance 校验。残余（语义不等价，保持原样）：`createFunction`/`importFunctionPackage` 及 `setFunctionStatus` 已发布分支的六层 policy 判定本体仍走 `evaluatePolicy`（显式 DENY 优先、Layer 5 文案与错误码 `POLICY_DENIED`、以及历史“显式 allow 策略 + `humanApprovalVerified:true` 的非人类放行”不因加人门而改变）；`forgetMemory`/`adoptEvolutionProposal` 的跨库业务提交仍在 control 审计事务之外（沿用既有 memory/control 分库边界）；其余未列入本轮的非治理普通写口保持原样。
- **物理隔离**：工具层的引擎实例经 Proxy 白名单；`EngineForTools` 中不得出现含 `approve`/`reject` 的方法名（静态检查）；程序独占区（事件链、迁移、签字位）不暴露给 AI。
- **成员发言门（身份内核整改）**：`superfish_post_steering` 的真实宿主调用只允许精确绑定本项目 active 席位的根会话发言；自动按 cwd 挂上项目或手动归入工作线但未绑定花名册席位的普通会话，会被 `MEMBERSHIP_REQUIRED` 拒绝。绑定新席位（如为同一 BOT 在同一工作线新增 worker 席）不动原 PM/leader 席；本次不自动清理普通会话、不自动生成成员席位、不改 `claimSessionToProject`/`syncExistingHostSessions`/角色退役语义，也不新增 migration。`submit_kr_delivery` 的 `derivedActiveMember`、`respond_patrol_followup` 的空 `sessionUid` 兼容分支，以及 `remember` 的项目 scope、`notify` 的 web/project 通知等同源缺口未在本次扩面，仍按原行为/另行整改。
- **OK 边界诚实**：六层权限是协议内治理边界，不宣称操作系统级隔离。

## 6. 构建、测试与验证

```sh
node scripts/typecheck.mjs          # tsc 6 严格类型检查
node scripts/build.mjs              # tsdown 四入口打包（运行时 3 + 非发布 test-exports）+ 写入 lib/build-stamp.json
node scripts/build-artifact-check.mjs  # 产物指纹与源码对齐
node scripts/boundary-check.mjs     # 五条硬边界静态守卫
node scripts/verify-all.mjs         # 全量门禁（49 组验证脚本 × 2 + Vitest 套件 × 2 + 10 项共享门禁 = 110 项，双运行时）
```

- `verify-all.mjs` 在**系统 Node** 与 **DSH Electron 自带 Node** 两个运行时上分别跑，缺第二运行时默认 fail-closed。
- `verify-all.mjs` 的默认行为保持全量串行 fail-fast；局部回归用 `--only <id[,id]>`（套件名匹配双运行时，`@system`/`@electron` 精确限定）、`--from <id>`（在本次选择中续跑，含该门）、`--keep-going`（跑完并汇总全部失败，非零退出）、`--list`、`--out-dir`。每次运行写 `run-*.json|log` 与 `latest.*`，记录每门 `durationMs`、退出码、失败列表；子集通过明确标记 subset，`fullRun` 只在全选且双运行时实际跑完时为真。
- 共享门禁含 `verify-all-selftest.mjs`，以假门注入证明参数解析、选择/续跑、fail-fast 与 keep-going 汇总、spawn 错误、每门计时和诚实标签；新增/删除套件须同步更新它的计数断言与本文件计数。
- 验证脚本覆盖：存储与迁移、记忆与知识库、认知图谱、语料 v3、职能准入与记分卡、推进小组与路由、分析自动运行、Companion 存储与问答、巡检催办、KR 治理、花名册治理、知识库编辑等（`scripts/verify-*.mjs`）。
- `tests/w3-governance-kernel.test.ts`（Vitest）直接覆盖小 TCB：归属信封、人门拒绝/审计、策略归一化等价矩阵、`runAuditedControlTx` 成功/空操作/异常回滚（含多事件、附加审计与后置审计失败整体回滚）、路径与脱敏原语，以及引擎 `createPolicy`/`revokePolicy`/`approveOutboundRequest` 与 KR/职能/记忆准入/破坏性意向等迁移入口的成功、拒绝（缺显式校验、非人类、`tool:`、四格缺格）和审计/事件字段等价；另含引擎级迁移事务的故障注入回滚用例。`tests/w3-kernel-finish.test.ts` 覆盖 kernel 三个兼容开关，以及 `setFunctionStatus` 解冻/修复发布、KR owner/提交者分类、evolution 采纳与 AI 授权、破坏性裁决与遗忘、`unparkAiTask` 四格门与原子回滚，并锁定仍保留的 `createFunction`/`importFunctionPackage` 策略优先级与隐式 human 默认。`tests/w3-m3-slice.test.ts` 锁定 ADR-1 的 ContextInjection 抽取：facade 委托与原 API/空 BOT 边界、project/session/bot 配额保底与溢出、`ai_visible` 与跨 bot/scope 隔离、FTS 查询与 ≤256 字节 LIKE 回退（`%` 转义）、`recordAccess:false` 纯预览与 `mem_access`/`access_count`/`mem_utility` 原子写入（触发器注入中途失败整体回滚）、persona/职能/project goal/scope 标签与静态前缀稳定。`tests/w3-m3-federated.test.ts` 锁定 ADR-1 的 FederatedSearch 抽取：facade 委托与 `sharedPreview`/`QUERY_TOO_LONG`/空查询边界、双 FTS 联合去重/`filterRow`/覆盖度过滤/`mem_chunk_fts` 退化告警、Memory/Vault/Corpus 三路 fan-out 与 KB-10 `authoritative=false`、`ai_visible`/隐私分级/项目/子代理/分析会话过滤、桶配额保底与溢出及 `limit` 钳制、`extraCorpusHits` 冷卷级联与去重/截断、`mem_access`/`mem_utility`/`sf_corpus_access_log` 搜索审计与触发器注入回滚/恢复，以及 facade 2-hop 溯源（显式链 + 项目边 + 去重/回环保守）。`tests/w3-m3-slice3.test.ts` 锁定 ADR-1 的 PushEngine 抽取：facade 委托与 `searchFederated` 回调接线、无候选与空白 query 边界、写域重叠 95 分/排序 dedupKey/host 可见性过滤（subagent、archived、blank）/24h 去重、熔断职能 provenance 与 `blocked_reason` 回退、本地 `consecutive_dismissals`（0.25 保底）与 `downgrade_level`/`scope:<slug>` 衰减取最小及 `decayReason` 仅在 scope 更低时出现、静默抑制与解除、相关记忆的 `ai_visible` 过滤/按 sessionUid 与 global 去重/`scope:<scopeId>` 与 `mem:<id>` 衰减、`mem_access`/`mem_utility` 审计保留与 corpus 零访问、搜索失败的容错、top-5 截断且只记录已投递项、`mem_push_log` 后置插入失败整笔回滚与恢复。
- 确定性属性/失败注入门禁 `verify-property-matrix.mjs`：零外部依赖的固定种子伪随机 + 穷举矩阵，覆盖六层策略（归一化/拒绝优先/人门四格）、路径安全（绝对/UNC/`..`/Windows 边界）、委托与唤醒状态机（幂等/重放/非法迁移）、KR 多交付/退回/验收、记忆作用域隔离、`dsh-adapter` 自指/敏感过滤；6 组性质各自带正常对照，并在隔离副本中逐组注入单点变异要求必红（10 个变异体，不污染真实 worktree/DB）。
- 验证走 Artifact Truth：主机符号从构建产物 `lib/index.js` 导入，纯客户端视图辅助与 worker/子进程存储原语从不发布的 `lib/test-exports.js`（非 `package.json#files`）导入；`verify-v26-perf` 的查询计划取生产 API 实际 prepare 的 SQL，不再手抄。
- 测试在临时目录的隔离副本上运行，不读写生产数据。
- 构建产物带 `lib/build-stamp.json`（源码与产物 SHA-256），防止「跑旧码假绿」；除 `version: 2`（戳格式版本）外还记录 `packageVersion`（来自 `package.json`）、`gitCommit`（`git rev-parse HEAD`，失败写 `unknown`）、`gitDirty`（布尔或 `null`）、确定性 `buildId`（`${packageVersion}+${shortCommit}`，脏树追加 `+dirty`）与 `builtAt`。`build-artifact-check` 校验这些字段与 `package.json`、当前 git 检出及 `buildId` 推导规则一致；`--require-clean-git` 可拒绝脏工作树构建（默认允许本地开发构建并如实标注）。`/health` 下发 `pluginVersion` 与 `build:{packageVersion,gitCommit,gitDirty,buildId,builtAt}`，与数据结构版本 `edition`/`user_version` 分开；设置页「关于」「健康检查与备份」分别显示插件构建与数据结构版本。

## 7. 范围之外

SuperFish 不做：宿主/聊天框、模型网关、通用 Bot 框架、操作系统沙箱。它站在宿主之下，承接会话留下的上下文、记忆与治理；智能来自宿主与大模型，秩序来自 SuperFish。
