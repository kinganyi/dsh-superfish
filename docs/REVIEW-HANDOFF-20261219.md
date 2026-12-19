# SuperFish 2.11.0 全量独立送审文件

> 送审日期：2026-12-19（Asia/Shanghai）｜送审人：Super Agent PM / 超级肥鱼｜审查性质：独立只读代码审查 + 可复现验证。本文件是送审说明，不替代源码与实跑证据；所有结论以当前仓库盘面和可复现命令为准。

## 0. 给审查 Agent 的独立审查约定

1. **不要相信实现方自述或本文件的结论**：先独立阅读源码、迁移与测试，再对照本文件；本文件用于定位范围，不作为通过依据。
2. **先只读、后验证**：不要修改主仓文件、生产数据库、`I:\app\DSH-Home\home\profiles`、远端主机，也不要 push、发布 npm、切正式。需要跑构建/测试时使用仓库脚本（测试自建临时库）；不要在 `profiles/desktop` 或 `home/profiles` 下执行 `pnpm install`。
3. **不碰明文秘密**：不要读取、复制、输出或写入任何密码、API Key、Token、私钥；不要调用凭据解密或让秘密进入审查报告。涉及凭据请用代码与测试夹具审查。
4. **报告格式**：每条发现给出严重级别、文件:行号、触发条件/复现步骤、实测或可确定的证据、影响范围、建议修法；无法验证的写 `unjudgeable` 并附所需取证命令，不得写成已通过。
   - **红（阻塞）**：安全越权/明文泄露/数据丢失或不可恢复、核心链路确定性错误、迁移破坏。
   - **橙（高）**：高概率功能错误、权限/幂等/状态机漏洞、关键交互退化、跨项目隔离失效。
   - **黄（中）**：边界条件、测试缺口、可维护性/文档失配、未覆盖但影响有限。
   - **建议**：非阻塞改进。
5. **审查边界**：允许指出既有未改模块的真实缺陷；请标注是本次改造引入还是历史遗留，便于安排修复。不得把本文件的“已通过/未发现”当作你的结论。

## 1. 送审对象与基线

| 项目 | 事实（送审时点） |
| --- | --- |
| 插件源码仓 | `I:\app\dsh-superfish`（唯一插件源码仓；独立 Git 仓） |
| 分支 / 源码基线 | `main`；源码基线 `4408ac4`（完整 `4408ac4be3c7d7bf9c692dfd8df79ca11f44760f`；`feat(host): wire DSH session alerts into authenticated presence feed`）。本送审文件随后以 docs-only 提交合入；审查时以 `git rev-parse HEAD` 为准（源码应与该基线一致，除非审查期间有新提交）。 |
| 版本 | `dsh-superfish@2.11.0`（本地集成版本；**未发布 npm、未 push、未切正式**；npm 最新已发布版本 2.10.0） |
| 环境 | Windows；DSH 0.3.0-rc.4；宿主代码基线 `I:\app\dsh-build\src-0.3.0-rc.4`；系统 Node v26.14.0；DSH Electron Node v24.22.3 |
| 桌面安装 | `I:\app\DSH-Home\home\profiles\desktop` 通过 link 指向 `I:\app\dsh-superfish`；已安装 `2.11.0` |
| 当前构建指纹 | `lib/build-stamp.json`: `builtAt 2026-12-19T04:32:43.403Z`，`src` sha256 `ecbdcb517c0d7cfd10e256883e38f5e26a1adc497c68b07ba9be244401c1f897`，`295 files`；`node scripts/build-artifact-check.mjs` 在送审前通过 |
| 生产运行数据 | `I:\app\DSH-Home\.dsh-data\superfish\`（`control.sqlite` / `memory.sqlite` / `corpus.sqlite`，只读查证；禁止审查写入） |
| 研发认知工作区 | `I:\app\DSH-Home\workspace\superfish-工作区`（`docs/00`–`07`、`SESSION_STATE.md`、`AGENTS.md`、治理工具；不是业务源码） |

### 1.1 关键时间线与基线局限

- 最近一次**完整双运行时全量门禁**是在 **`ee098b3`** 上实跑：`node scripts/verify-all.mjs` → `verify-all PASSED (74/74 gates green)`，EXIT 0；日志 `I:\app\DSH-Home\workspace\superfish-工作区\.tmp\remote-station\logs\rt-main-verify-all.log`（250,674 B，sha256 `a8c6ce5cbf152a8a9fc838793a4c91573cdcc3f0bf125c73329e163735df2253`，2026-12-19 12:11–12:12 CST）。
- 当前 HEAD `4408ac4` 在 `ee098b3` 之上还有两个由另一工作线加入的提交：
  - `9b7199d feat(host): normalize DSH session lifecycle and pending-input alerts`
  - `4408ac4 feat(host): wire DSH session alerts into authenticated presence feed`
  - 变更 `src/host/desktop-presence.ts`、`src/host/dsh-session-alerts.ts`（+1262 行）、`src/host/index.ts`、`tests/desktop-presence-session-alerts.test.ts`、`tests/dsh-session-alerts-host.test.ts`、`tests/dsh-session-alerts.test.ts`、`tests/host-session-alerts-wiring.test.ts`（共 7 文件 +2766/−1）；这 4 个 `tests/*.test.ts` 不在 `verify-all` 的 34 套脚本内，送审基线未用完整 74 门重跑覆盖它们。
  - 因此：**请审查 Agent 在当前 `4408ac4` 上重跑全量门禁并独立验证新增的会话提醒/桌宠在线馈送代码**；本文件不声称当前 HEAD 已经 74/74。
- 另行说明：`fab2fe1`、`f33d97e`、`8a901c2` 等为其他工作的只读验证记录/文档提交；`6ca865f`、`2922e2a` 为本轮界面修复提交；`e6bf693`/`ee098b3` 为成员会话级运行位置后端/界面合并提交。

## 2. 产品与架构速览（审查所需上下文）

SuperFish 是挂载在 DeepSeek Harness（DSH）里的单进程插件，目标是把项目治理、BOT×职能、知识/记忆/语料、关健成果人审、推进组协作和远程执行收进一个“会话之外的第二大脑”。核心不变量：

- **单一插件、单进程、无第二套 SuperFish**：不新增外部守护进程；所有同步状态在 DSH 的 Node 进程内通过 `ctx` 服务与三库闭环；远程驻点仅是第一版“Windows + 推进组房间”的远端执行器，不是第二大脑。
- **五层边界**：`src/domain`（纯领域，无 Node 内置/存储依赖）→ `src/storage`（SQLite/迁移/文件存储）→ `src/app`（服务、调度、Relay、Provisioner）→ `src/host`（Cordis/HTTP 路由/工具/注入）→ `src/client`（面板 UI）。`scripts/boundary-check.mjs` 校验分层/安全/API 边界。
- **三库**：`control.sqlite`（项目/BOT/成员会话/治理/资料元数据/驻点与任务）、`memory.sqlite`（记忆/知识/图谱）、`corpus.sqlite`（语料/FTS）。当前迁移：**control 16、memory 8、corpus 4**，共 27 份 SQL（control 目录 16 份）。`schema_edition` 保持 `v3.2-unified`（兼容旧消费者）。
- **权限基础**：面板 owner 边界；BOT/成员会话归属校验；项目资料“普通资料默认项目内全员可读，凭据默认受限/可指定会话或项目共享”；写到生产表的操作必须有真实归属/审计；AI 工具不能自批权限、不能直接写凭据、不能设运行位置。
- **不得破坏的产品红线**：BOT 是提案人不是签字人；KR 只能提议不能自验；密钥明文不入普通字段/日志/工具参数；生成/读取记录可追溯；单写者租约与六层外发门禁等（详见仓库文档与工作区 `docs/00`–`06`）。

### 2.1 目录与入口索引

| 区域 | 关键路径 | 审查用途 |
| --- | --- | --- |
| 构建/门禁 | `scripts/build.mjs`、`typecheck.mjs`、`verify-all.mjs`、`copy-lint.mjs`、`boundary-check.mjs`、`build-artifact-check.mjs` | 构建、74 门、文案、边界与指纹 |
| 领域 | `src/domain/runtime-stations.ts`、`library.ts`、`project-governance.ts`、`bots-functions.ts`、`engine.ts` | 状态机、类型、校验、业务事件/审计 |
| 存储 | `src/storage/migrations/control/0001…0016*.sql`、`m1-projects-store.ts`、`m1-governance-store.ts`、`m1-shared.ts`、`m5-runtime-station-store.ts`、`sqlite-storage.ts`、`library-store.ts` | 迁移、唯一约束、成员会话/任务幂等、资料存储 |
| 应用 | `src/app/steering-dispatcher.ts`、`steering-receipts.ts`、`station-relay.ts`、`station-provisioner.ts`、`station-transport.ts`、`library-service.ts`、`library-capture.ts` | 调度/回执、SSH/离线任务、资料授权与解密 |
| 宿主 | `src/host/index.ts`、`src/host/routes/{governance,stations,bots-functions,library}-routes.ts`、`src/host/library-tool.ts`、`src/host/dsh-session-alerts.ts`、`src/host/desktop-presence.ts` | 路由权限、工具面、会话生命周期提醒 |
| 客户端 | `src/client/pages/projects/ProjectRuntimePanel.tsx`、`ProjectManageDrawer.tsx`、`ProjectLibrary.tsx`、`LibraryDetails.tsx`、`ProjectRosterBar.tsx`、`src/client/pages/BotsFunctionsPage.tsx`、`SettingsSection`/`StationsSection.tsx`、`src/client/pages/bots/CrewUI.tsx` | 成员运行位置页签、项目资料/凭据 UI、BOT 页去全局运行位置、站点/徽标 |
| Worker | `src/host/station/worker.mjs`（远程资产源）与 `scripts/verify-v32-remote-station.mjs` T6/T9/T10/T11 | 远端不存明文、离线任务/分块/ACK/幂等 |
| 文档 | `README.md`、`docs/PROJECT-LIBRARY.md`、`docs/ARCHITECTURE.md`、`docs/DSH-HANDOFF-2.11.0.md`、`docs/DESKTOP-PRESENCE.md` | 功能契约、交接与回退；与源码冲突时以源码+实测为准并报告文档缺陷 |

## 3. 审查重点与具体检查清单

### A. 成员会话级运行位置（本轮最重要改动，优先审查）

**设计结论（owner 已确认方案 A）**：远程驻点运行位置属于**项目成员会话（`sf_project_memberships`）**，不是 BOT 全局属性。同一 BOT 可同时在多个项目/多个岗位席位中，有的在本机、有的在远程。

- 迁移：`src/storage/migrations/control/0016_v33_membership_runtime.sql`
  - `sf_project_memberships.runtime_node_id` nullable FK → `sf_runtime_nodes(node_id) ON DELETE RESTRICT`，部分索引 `idx_sf_project_memberships_runtime_node`。
  - 旧 `sf_bots.runtime_node_id` 的兼容处理：先回填到该 BOT 全部 active memberships，再清空 `sf_bots.runtime_node_id`；旧列保留但后端不再读写（请核对是否还有漏读/漏写/反射绕过）。
  - `sf_station_tasks`：删除 `uq_sf_station_tasks_room_bot`，新建 `uq_sf_station_tasks_room_membership (room_message_id, membership_id) WHERE membership_id IS NOT NULL` 与仅覆盖 `membership_id IS NULL` 的 `uq_sf_station_tasks_room_bot_legacy`。检查迁移幂等/回滚/部分索引条件/历史 NULL 行兼容。
- 数据与 API：
  - `ProjectMembershipView` 增 `runtimeNodeId/runtimeNodeName`；`BotDetailView` 仍保留 deprecated 字面 `null` 的 `runtimeNodeId/runtimeNodeName` 仅为旧 UI 编译（请确认不会泄漏真实值；合并后可清理）。
  - owner-only `PATCH /projects/:key/memberships/:membershipId/runtime-node`，body `{nodeId: string|null}`；校验 URL 项目归属、membership 存在且 active、node 存在且 enabled；同值 `changed:false` 不写事件/审计；成功写 `membership.runtime_node_changed` + 四格审计，effects 刷新 projects/stations/bots。旧 `PATCH /bots/:id/runtime-node` 已移除（应为 404）。
  - Node 删除：检查 active membership 绑定阻止（`RUNTIME_NODE_IN_USE`，文案指向项目管理→运行位置）；inactive membership 必须清理 `runtime_node_id`，否则 FK/陈旧绑定要防；请核对所有“置 inactive/移出/项目删除/会话改绑”路径。
- 调度/Relay/回执：
  - `steering-dispatcher.ts` 远端分支按 `target.membershipId` 查 `getMembershipRuntimeNode`（仅 active 返回）；已有任务查 `findStationTaskByRoomMembership(msg.messageId, target.membershipId)`；`enqueueRemoteTarget` 写 membershipId；读取失败不回落本机；disabled/缺失节点不得静默本地执行。
  - 本地目标、无绑定 `NO_BOUND_SESSION`、混合 local+remote 目标语义保持；`steering-receipts` 仍 strict taskId，并核对 membershipId；Relay `completeStationTaskWithReply` 是否真正实现同消息同 BOT 多席位的独立任务、唯一回复与重放幂等。
  - 重点反例：同一 BOT 在项目 A 远程、项目 B 本地；同一项目同一 BOT 两个 leader 席位，一个远程一个本地；`@all`/多目标同消息同时命中同一 BOT 两个远程席位；同一消息重放；`@bot:<id>` 目标解析只取最高治理席位的既有规则是否与多席位配置一致；任务唯一索引/回执匹配是否还有按 botId 的隐患。
  - `station-relay.ts`、worker 协议、分块 outbox、ACK、产物 no-clobber/哈希幂等、`StationView.boundMembershipCount` 与 `GET /stations` 各路径返回是否一致。
- 前端：
  - `ProjectRuntimePanel.tsx` + `ProjectManageDrawer.tsx`：「运行位置」第 8 页签；只列 active memberships；按 membershipId 管理 draft；只保存当前行；选禁用驻点报错、离线/待初始化提示；保存后刷新项目详情、清缓存、`boundMembershipCount` 不陈旧；项目切换/快速刷新时旧响应不能覆盖新项目。
  - `BotsFunctionsPage.tsx` 是否彻底移除 BOT 级 selector/保存 API/localStorage；`CrewUI.tsx` 是否还有全局远程徽标；`ProjectRosterBar.tsx` 远程徽标只在成员级；`StationsSection.tsx` 文案/冲突提示/使用会话数。
  - 检查 API 类型 `src/client/api.ts`、`cache` 失效、无权限时 owner 路由边界（UI 仅 owner 可见不等于后端安全，后端必须独立校验）。

### B. 项目资料与密码凭证（项目资料库）

- 数据/权限：每条资料 `links` 关联项目；非凭据默认 `shared:true`（项目内全部活跃成员会话/BOT 可查），凭据默认 `shared:false`，owner 可关联多项目并分别设“仅本人 / 指定会话 / 项目共享 / 停止共享”；核对 `allowed()`、`search`、`revealForSession`、`revealOwner` 的权限矩阵与项目边界；确认其他项目 AI 不能读普通资料，`search` 不绕道返回其他项目条目。
- 凭据保护：Windows DPAPI 当前用户加密、单条 reveal、版本/授权二次校验、读取记录（不做本机查重/换绑也算主动查阅）、拒绝优先策略（`library.read`/`library.write`/`credential.read`/`credential.write` 通配符与项目规则）、撤销/归档/暂停恢复/会话替换后的重授权语义。
- 写入与采集：`superfish_project_resource` 只支持 `search/propose/reveal`；propose 仅非敏感位置、去重、pending 最多 40；新凭据/新值替换需 owner 确认，不静默覆盖；检查自动采集是否会把临时/示例/多条混合密钥误收，以及 `companion-local` 等旧入口。
- 前端：`ProjectLibrary.tsx` 的 `accept` 分支是否无论 query/kind/详情状态都保持「待确认」并顺延下一条；`LibraryDetails.tsx` 普通资料不再显示「指定会话/停止共享」，只对凭据保留授权控件；历史受限普通资料能否通过“全员可查阅”恢复；凭据详情/关联项目/共享明文确认/读取记录与 15 秒隐藏；`ProjectRuntimePanel` 与资料面板共用 `SfGlassModal` 时高度/页签是否互相影响。
- 边界提醒：owner 已确认**在项目共享/指定会话授权范围内的会话直接读取（不需申请）；跨项目或不在授权范围内的会话，后续拟走“申请-审批”流程**。该申请审批流**尚未实现**，当前范围外应被拒绝；不要把“已授权直读”当作越权漏洞，也不要把“未实现申请流”误报为已实现。

### C. 远程驻点产品化（Worker/SSH/离线闭环）

- `station-provisioner.ts` 与 `station-transport.ts`：SSH 参数/命令注入、Windows 路径引号/转义、SFTP/暂存目录、`GetFullPath`/junction/reparse 防护、workDir 限制、profile 隔离、凭据不随命令行/JSON 泄漏；worker 升级（assetSha256、空闲 stop+scheduled task、busy 不杀、PID 身份核验）与失败清理/资源释放。
- `station-relay.ts`：任务状态机、离线/重试/幂等、分块 fetch_outbox（>1.5MB 多字节、多 outbox、缺块重试不误 ACK）、ACK 失败仅重试 ACK、failed 不伪造 BOT 回复、产物下载/哈希/冲突保留/no-clobber、历史终态恢复 strict taskId。
- `src/host/station/worker.mjs`：不存明文/token、输入路径、无网络/只读控制库、输出原子性、错误码协议；对照 `scripts/verify-v32-remote-station.mjs` T6/T9/T10/T11。历史真机证据在 `.tmp/remote-station/smoke-upgrade/`，属于旧验证阶段的 fixture；当前送审不得当作新 HEAD 真机复跑结果。

### D. 界面与文案

- `6ca865f`：`ProjectLibrary` accept 分支；`SfGlassModal` 新增 `panelStyle`；`ProjectManageDrawer` 固定高度 `min(820px, 88vh)` + sticky subtabs。关注不同视口、窄屏/换行、滚动容器、移动端点击区、键盘/Esc/焦点、加载/错误态与切 tab 时是否仍稳定。
- `2922e2a`：普通资料只读显示全员可查阅；历史未共享普通资料显示恢复按钮；`ReaderPicker` 只对凭据开放；检查“凭据文本被复制到普通资料”类误用提示仍合理。
- `copy-lint`：`scripts/copy-lint.mjs` 扫描 `src/client/**` 与 `BACKEND_FILES` 后端直吐字符串；硬禁词/幽灵入口/「您」/UI Owner 为 0；告警 106 条（排版/长句，不阻断）——请确认是否有漏扫 UI 文案或误伤代码标识；保留三处双语标题（项目目标 / Objective、工作线 / Workstream、关键成果 / KeyResult）、保留 `超级肥鱼`/`super-agent-pm` 的约束。

### E. 最新会话提醒/桌宠在线馈送（`9b7199d`、`4408ac4`）

- 重点审查 `src/host/dsh-session-alerts.ts`（DSH 会话生命周期/待输入归一化、访问边界、数据是否进入认证后的存在感 feed）、`src/host/desktop-presence.ts` 接线、`src/host/index.ts` 挂载与关闭清理、4 个 `tests/*.test.ts` 断言质量与覆盖；确认是否受既有权限/owner 边界/脱敏约束、是否泄露会话内容、是否会在 upgrade/无认证/旧 session 事件下误报或崩溃。
- 注意：这 4 个测试文件不在 `verify-all` 中，请独立运行或说明其运行方式；不要因为 `ee098b3` 的 74/74 就默认它们已过。

### F. 核心基线与跨模块回归

- `scripts/verify-all.mjs` 当前构成：6 项共享门（typecheck、boundary、host-upgrade-check + self-test、build + artifact、copy-lint） + 34 组验证脚本 × 2 运行时（系统 Node v26.14.0 与 DSH Electron Node v24.22.3）= 74 门；检查断言是否可失败、是否过度 mock、是否真实覆盖迁移/权限/幂等/安全边界；`tests/` 下 TS 测试是否遗漏。
- 审查是否任何改动引入“越权工具”“双写/绕过审计”“把用户项目/凭据暴露给其他项目”“把内部 pending 直接当 active”“破坏旧本地调度/无驻点默认本地”的回归。

## 4. 已实跑证据（供你复核，不是你的审查结论）

### 4.1 基线 `ee098b3` 的完整门禁与专项

| 项目 | 证据/读数 | 日志/产物 |
| --- | --- | --- |
| 全量 verify-all | `✓ verify-all PASSED (74/74 gates green)`，EXIT 0；250,674 B；sha256 `a8c6ce5cbf152a8a9fc838793a4c91573cdcc3f0bf125c73329e163735df2253` | `.tmp/remote-station/logs/rt-main-verify-all.log` |
| typecheck | PASS，tsc 6.0.3，errors 0 | `.tmp/remote-station/logs/rt-main-typecheck.log` |
| build + artifact | build PASS；build-artifact-check PASS | `.tmp/remote-station/logs/rt-main-build.log` |
| boundary | PASS，267 files / 0 violations | `.tmp/remote-station/logs/rt-main-boundary.log` |
| copy-lint | PASS，156 文件，硬违规 0/幽灵入口 0/「您」0/UI Owner 0；告警 106（不阻断） | `.tmp/remote-station/logs/rt-main-copy-lint.log` |
| 远程驻点套件 | 28/28 tests PASS，2167 assertions；含 T5d 成员级混合调度 | `rt-main-verify-all.log` 内 |
| 远程数据套件 | 7/7 PASS，903 assertions | `rt-main-verify-all.log` 内 |
| Edge 隔离 QA | PASS：8 页签固定高度 633.59px / y 稳定；3 成员中仅 1 个设 QA 远程驻点、其余本机；刷新持久；API 回读一致、`boundMembershipCount=1`；花名册远程徽标；BOT 页无旧入口；普通资料全员可见文案正确；0 console error | `.tmp/remote-station/rt-ui-qa/qa-report.json`、同目录截图 |
| 后端独立提交测试 | `feat/runtime-scope-backend @ d286809`：remote 28/28、data 7/7、m4/v24/roster/m2/v26/v28/v29/v31/phase-c 等旧受影响套件 PASS | worker 回执；PM 合并后 74 门复验以上表为准 |

> 工作区目录：`I:\app\DSH-Home\workspace\superfish-工作区\.tmp\remote-station\`。`.tmp` 是本地运行证据目录，不属于 git 跟踪交付；若审查环境没有这些文件，请直接在当前 HEAD 重跑命令获取新证据。

### 4.2 如何复现

PowerShell 环境准备（仓库脚本按需读取 `DSH_SOURCE` 等；不要改 profile）：

```powershell
$env:DSH_SOURCE = 'I:\app\dsh-build\src-0.3.0-rc.4'
$env:DSH_HOME   = 'I:\app\DSH-Home\home'
$env:DSH_ELECTRON = 'I:\app\DSH-Home\app\DeepSeek Harness.exe'
Set-Location 'I:\app\dsh-superfish'
```

只读/低副作用检查：

```powershell
node scripts/typecheck.mjs
node scripts/build.mjs
node scripts/build-artifact-check.mjs
node scripts/boundary-check.mjs
node scripts/copy-lint.mjs
node scripts/verify-v32-remote-station.mjs
node scripts/verify-v32-remote-station-data.mjs
node scripts/verify-v24-steering.mjs
node scripts/verify-m4.mjs
```

完整双运行时（耗时约 20+ 分钟；会重建 `lib/`，但不写生产库）：

```powershell
node scripts/verify-all.mjs
```

浏览器 QA：仓库脚本 `scripts/verify-library-browser.mjs` 可跑项目资料/凭据 Edge 流程（需 `SF_PLAYWRIGHT` 指向本机 Playwright；用新种子与临时预览，勿指向生产 dataDir）；运行位置页签的隔离 QA 脚本在 `.tmp/remote-station/rt-ui-qa/qa.mjs`（42001 端口/`.tmp/project-library-hK3hWE` 隔离数据；仅本地证据，不随仓提交）。审查时如使用预览，务必确认 `preview-server.mjs` 拒绝生产 dataDir，且不录真实凭据。

只读查看生产库（不要写入）：Node 26 `node:sqlite` `new DatabaseSync(path, { readOnly: true })`；当前只读核对结果：control v16（`0016` 已于 `2026-12-19T04:04:16.798Z` 应用）、memory v8、corpus v4；22 条成员会话（20 active）、0 绑定、0 驻点、0 任务；6 项目、13 BOT；项目资料 27 条（7 active，其中 5 普通资料全部 `shared=true` + 2 条凭据 active；20 pending）。读取生产数据仅用于核对，不要把其中任何敏感元数据/凭据内容写进审查产物。

## 5. 已知局限、未完成项与不宣称

1. **凭据越权访问申请流未实现**：owner 已明确口径——在项目共享/指定会话授权范围内的会话直接读取；跨项目或不在授权范围的会话需要申请审批。当前后者仍被拒绝（尚未有申请单/审批 UI）。不要将这项列为“已实现”；可作为设计建议/待办。
2. **当前 HEAD 未跑全量 74 门**：`4408ac4` 包含 4 个 TS 测试与 `dsh-session-alerts` 等新代码；`verify-all` 的 34 套 JS 脚本未覆盖这四个 `tests/*.test.ts`。送审文件要求你在当前 HEAD 实跑/补测。
3. **复审遗留黄项**：项目资料独立复审（GLM）历史黄项（如受限语言模式人工验收、读取事件保留等）未清零；远程驻点复审历史黄项（如最近 200 条统计/恢复窗口等）按报告保留；这些见 `.tmp/project-library-review-glm.md`、`.tmp/remote-station/blind-review*.md`（本地证据，若缺失请以源码为准）。
4. **真实外部环境**：本次运行位置改造的验证为隔离预览 + 自动测试 + 注入式测试；真实远端 SSH 连续执行、真实模型、DPAPI 真机端到端未在最新 HEAD 重新逐项手验；旧真机证据来自先前远程驻点阶段（Windows 主机），不能代表当前所有组合。
5. **兼容遗留**：`sf_bots.runtime_node_id` 旧列仍保留但已清空且不再读写；`BotDetailView` 仍有 deprecated 字面 null 字段（旧 UI 编译兼容），待后续清理；普通资料标题仍是通用名，但权限只按项目关联隔离，标题不自证归属。
6. **未发布/未切换**：npm 最新仍 2.10.0；本地 2.11.0 未 push、未打 tag、未切正式。任何发布/回退不在本次只读审查授权内。
7. **验证基线的时序**：`rt-main-verify-all.log` 是 `ee098b3` 的完整 74 门；当前主仓继续前进，审查报告必须注明所审查的 commit 与实跑时间。

## 6. 建议审查路线（可按优先级调整）

1. **先读**：`git log --oneline -12`、`package.json`、`docs/ARCHITECTURE.md`、`docs/PROJECT-LIBRARY.md`、`docs/DSH-HANDOFF-2.11.0.md`；再读本文件第 3 节 A–F。
2. **迁移与成员会话隔离**：读 `0016` + `m5-runtime-station-store.ts` + `m1-governance-store.ts`/SQL mapper + `engine.ts`（membership set/get/delete node/task）+ `governance-routes`/`stations-routes`；对照 `sf_project_memberships`/`sf_station_tasks` 唯一索引与 FK，检查失败回滚和 inactive 清理。
3. **调度/Relay**：读 `steering-dispatcher.ts` 远端/混合分支、`steering-receipts`、`station-relay.ts`；跑 `verify-v32-remote-station` 并设计反例（同 BOT 多席位、跨项目、重放、节点禁用、任务恢复、回执 strict taskId）。
4. **资料/凭据**：读 `library-service.ts`、`library-tool.ts`、`library-routes.ts`、DPAPI 保护服务/捕获逻辑与 `ProjectLibrary/LibraryDetails`；检查普通资料项目级全员可见、凭据项目共享/指定会话/撤销/归档/轮换、过度脱敏与拒绝优先；跑 `verify-project-library`、`verify-library-browser` 或独立构造两项目两会话测试夹具。
5. **新增最新提交**：读 `dsh-session-alerts.ts`/`desktop-presence.ts`/`host/index.ts` 及四个 `tests/*.test.ts`，验证认证 feed 边界、泄漏、副作用、清理；确认是否应加入 verify-all。
6. **UI/UX**：在隔离预览（或自建）跑 Edge，测 8 页签高度/焦点/窄屏、待确认连续收录、普通资料权限文案、运行位置保存/失败/陈旧刷新；核对无控制台错误。
7. **文案/边界/残留**：`copy-lint --self-test`、`boundary-check`、全局 grep `runtime_node_id`/`getBotRuntimeNode`/旧路由/旧文案，确认 deprecated 字段是否可清理、无旧入口。
8. **输出**：按第 0 节格式输出报告；区分“已确认缺陷”“未验证项”“非阻塞建议”。

## 7. 审查结论回执模板（建议直接使用）

```text
审查代表：<agent/模型>
审查对象：I:\app\dsh-superfish @ <git rev-parse HEAD>
审查时间：<ISO/CST>
实跑命令与结果：<command → exit code / 关键读数 / 日志路径>

一、阻塞（红）
- [编号] [文件:行号] 标题
  触发条件/复现：
  证据/影响：
  建议修法：

二、高优先级（橙）
...

三、中优先级（黄）
...

四、非阻塞建议
...

五、未验证/需 owner 实机验收（unjudgeable）
...

六、已确认正常的关键不变量（简短列出实际测到的）
...
```

---

送审文件维护：本文件由 PM 于 2026-12-19 生成，保存于主仓 `docs/REVIEW-HANDOFF-20261219.md`。若审查期间 HEAD 前进，以 `git rev-parse HEAD` 为准并在回执中注明；不要修改本送审基线以外的生产数据。
