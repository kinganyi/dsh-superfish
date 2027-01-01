# SuperFish

**人类专注目标，AI 军团负责抵达。**

SuperFish 是运行在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）里的「人与 AI 的第二大脑」插件：把你和 AI 的一切上下文——对话、产出、决定、案例——沉淀为可继承的**语料、记忆、知识库与职能**；再让一支有岗位、有目标、有纪律的 **AI 军团**持续推进项目。你的注意力，只花在拍板和抽检上。

[![npm](https://img.shields.io/npm/v/dsh-superfish?color=cb3837)](https://www.npmjs.com/package/dsh-superfish)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.2-6d28d9)](https://github.com/deepseek-ai/deepseek-harness)

**当前内测版本：3.0 Beta · 潮汐来信**（npm `3.0.0-beta.6`，`beta` 标签）

---

## 介绍视频

https://github.com/user-attachments/assets/7b5e9ea9-2eb8-4d1a-aee0-082eff760c7c

> 94 秒实机演示。

---

## 为什么需要 SuperFish

今天的 AI 客户端在单次会话里已经很强：能写代码、能调工具、能拉起子代理团队。可一旦关掉窗口、新开一个会话，一切归零——上周否掉的方案被重新端上来，刚对齐的口径要从头再讲。

问题不在模型不够聪明，而在**没有会话之外的那颗脑子**。

更根本的瓶颈在人：AI 能同时开十个会话，人只有一份注意力。如果每件事都要人逐条盯、逐条催、逐条验，AI 再强也只能按人的注意力上限交付。

SuperFish 把这两件事一起解决：

- 给每个会话、每个 AI 一颗**共享的、可溯源的、会进化的长期大脑**；
- 把「项目怎么推进」交给一支被治理约束的 AI 军团；人只保留两件事——**拍板**与**抽检**。

> **让下一个会话，不再从零开始。**
>
> 你与 AI 一起做过的决定、踩过的坑、攒下的知识，不该随关窗口消失。SuperFish 把它们留下来、用起来，让每一次新对话都从积累出发。
>
> - **记得住** —— 新会话不用重新交代。你纠正过的口径、否决过的方案，它开场就知道。
> - **找得到** —— 每个结论都带着可点开的出处，能一路回到原话、原文或原始记录。
> - **越用越准** —— 同类的事再做一遍，更快更稳；每次变强都有前后对比，不靠口头升级。

## 三层定位

- **一切上下文的真相**——人的产出、人与 AI 的互动，都被语料、记忆、知识库系统性记录并内化为可再使用的上下文；每条结论都查得到出处。
- **人与 AI 的第二大脑**——人的知识库与 AI 的记忆安放在同一处；后台的 AI 决策小组持续把原话与案例沉淀成可复用的记忆与职能。
- **人类铁驭的 AI 战甲**——AI 的能力随基座模型水涨船高，SuperFish 把这股能力组织成军团、装进可治理的流程，让人从执行者变成驭手。

## 理念

**人类的注意力是最稀缺的资源。** 收集、整理、起草、催办、验证这些活，交给 AI 军团去做；只有真正需要做判断的事，才来到你面前，而且来的时候已经是「只差你一句话」的完整提案。

**方向由你定，执行交给 AI。** 它可以把事情做了、把方案提了、把复盘写了，但做什么、做到什么程度算好、最后收不收，由你拍板。

**你的东西归你。** 数据存在你自己的电脑里，知识库是你能用任何编辑器打开的 Markdown 文件，随时可改、可带走。它用版本记录和提醒帮你看住改动，不会拦着不让改。

**越用越顺手。** 你每一次修改、否决或搁置，都会成为反馈——下一轮的提案更合你的口味，也更少打扰你。

---

## 核心能力

### 项目推进小组：让 AI 军团开工、对话、互相追进度

**项目推进小组（Steering Console）** 是一个项目里所有真实 DSH 会话的群聊式指挥台：

- 你在这里下达方向、@ 某只 BOT、派活；BOT 之间可以透明讨论、跨工作线同步。本地成员每句话背后是一个**真实运行的 DSH 根会话**——消息由调度器投递给对应会话并唤醒它们，不是无状态聊天框。运行位置被设为远端驻点的成员不走这条本地唤醒路径，而是由下文所述的**旧驻点一次性远程执行**处理，不会唤醒本地成员会话。
- 内部设有 **跳数熔断**（防 BOT 互聊风暴）：同一条消息在两跳内不到回复就截断；你可以对因跳数上限被截断的消息一键放行，只放行这一条，不放松整体防风暴。送达回执如实区分 `queued` / `delivered` / `unavailable`。
- 每条消息可一键「前往对话」跳回对应的真实会话；支持讨论串、附件、图片、专注弹出层。
- **有岗位的花名册**：项目经理（PM）/ 工作线负责人（Leader）/ 执行成员。每个岗位绑定「Bot 名 → 会话名 → 角色」三要素；改名时自动同步活跃会话标题。
- **带关键成果（KR）的目标治理**：项目目标文档 → 工作线 → 关键成果。KR 由人提议/认可、可编辑、可验收；每次演进带版本、可追溯；交付证据可以是 http(s) 链接或真实文件路径（验收前重新校验 SHA-256）；成果默认落在项目成员各自的工作区。
- **巡检催办**：项目停滞、风险条件出现时生成催办项并催醒对应负责人；负责人只能用**新的**本线 KR 或明确说明来回应；关闭只能由 owner 执行。

### 第二大脑：语料、记忆、知识库各管一段

| 层 | 它是什么 | 解决什么问题 |
|---|---|---|
| **语料 Corpus** | 一切互动的原始记录：对话片段、事件、产物 | 「到底发生了什么」的真相底账；可检索、可溯源 |
| **记忆 Memory** | 从语料与案例里提炼出的可复用结论、偏好、教训 | 让下一个会话开场就知道该知道的 |
| **知识库 Vault** | 你自己写的 Markdown 文档（File-over-App） | 人的知识资产留在你自己手里，也能被 AI 按需查阅 |

- **语料**默认全量收录：内置 5 类宿主/客户端适配器（DSH、WorkBuddy、Antigravity、ZCode、Codex·Claude），按热库 + 冷分卷分层存储，中文 bigram FTS5 全文检索；每次把语料喂给某只 BOT 都逐笔写入访问日志。
- **记忆**有可见级别与归属域，跨会话共享走准入审批；每条记忆可以带来源引用，两跳追回原话。
- **知识库**自动保存为真实 Markdown 文件；有版本账本、导入批次回滚、手动回收站；你外部改过的文件靠扫描对账纳管。

### 职能与进化：从「做过」到「会做」

- **BOT × 职能** 的二元本体：**BOT** 管「谁来做」（人设、不可篡改的 `avoid` 红线、记忆写权、权限）；**职能（`sffunction@1`）** 管「怎么干」（步骤、判据、案例、修订版本、熔断）。
- 一份职能从 `draft` 出发，后台自动跑 **四门校验**——`structure`（结构）、`size`（体量）、`replay`（历史案例合同回放）、`no_regression`（相对当前版本的实测不退化）——再由**人**发布。另有独立的 `utility` 实测效用分（成功率 × 置信度），不并入四门、不合成单一总分。
- 有真实反例、连败触发熔断；支持回滚到旧版本。
- **三个分析组自动循环**：知识库分析（拉取文档批量提炼）、全域语料（粗筛 + 二阶深炼）、记忆整理（归并巩固）。它们只产出候选，交你拍板。
- 发布理论上永不自动：AI 负责攒证据与申请，签字永远是人。

### 工作台：L1 随手批 + L2 五页控制台

- **L1 对话现场**：在 DSH 会话里直接弹出 Action Card 完成采纳/改后采纳/拒绝；消息旁一键标正例反例；左侧栏安静角标提示待办。
- **L2 五页**：**项目**（项目跟进、花名册、推进小组、KR、巡检）、**BOT 与职能**（职能与修订、记分卡）、**记忆与知识**（记忆、知识库、语料、双脑图谱、两跳溯源）、**进化**（待拍板、分析组、活动）、**设置**（模型路由与预算、策略、执行器、存储、审计、备份）。
- 任何页面一条结论都能通过「两跳溯源抽屉」一步跳回原始出处。

### Soundings：Owner 的主页与连续性

- 一个只属于你的 L2 主页：问候语、到期约定、受阻项目、待拍板事项、最近对话与共同记录；「一份身份、许多段经历」。
- 本机查询（项目进展、系统状态、进化回顾、未完约定、我的共同记忆）走本地检索，**不调用模型、不发送资料**；需要带上下文时才显式勾选；记录可修订并保留版本，删除即清除索引。

---

## 整体架构

SuperFish 是**单进程**插件：所有能力都在 DSH 宿主进程内运行，没有外部守护进程、没有额外常驻服务。

```mermaid
flowchart TB
  subgraph DSH["DeepSeek Harness 宿主进程"]
    direction TB
    Loop["对话与执行层<br/>多轮循环 · 工具沙箱 · 子会话 · Timeline"]
    subgraph SF["dsh-superfish（同一进程内）"]
      direction TB
      L1["L1 对话现场<br/>Action Cards · 会话面板 · 侧栏角标"]
      L2["L2 五页控制台 · Soundings 主页<br/>React 客户端"]
      Host["宿主能力缝<br/>26 个 superfish_* 工具 · /superfish/api 路由 · 上下文注入 · 会话事件 · 写面守卫"]
      App["应用编排<br/>推进小组调度 · 会话运行时 · 分析循环 · AI 任务队列 · 效果 Outbox · 宿主适配器"]
      Dom["领域内核 SuperfishEngine<br/>BOT × 职能 · 项目治理 · 记忆 · 语料 · 演化决策 · 两跳溯源"]
      DB[("control.sqlite<br/>memory.sqlite<br/>corpus.sqlite + Corpus Worker")]
      L1 --> Host
      L2 --> Host
      Host --> App --> Dom --> DB
    end
    Loop <--> Host
  end
  Human((你)) <--> L1
  Human <--> L2
```

**五条架构硬边界**（由静态门禁 `scripts/boundary-check.mjs` 守卫）：

1. **领域层零宿主依赖**：`src/domain/**` 不 import 任何 `@deepseek-ai/*`、不碰 `node:http`、不直接构造数据库——可在纯 Node 里毫秒级测试。
2. **双重特权隔离**：`SuperfishEngine` 对工具、面板、运行时、后台工作分别导出编译期窄化视图（`Pick`）；交给 AI 工具层的实例还要经过运行期 Proxy 白名单，物理屏蔽一切人门方法，越权调用立刻抛 `ENGINE_SCOPE_VIOLATION`。
3. **唯一 SQLite 入口**：全仓只有 `src/storage/sqlite-engine.ts` 能碰 `node:sqlite`；打开数据目录必持目录锁；所有状态变更走 `< 5ms` 同步事务，事务内零 `await`，副作用以 `Effect[]` 交给 Outbox 异步投递。
4. **客户端与宿主物理绝缘**：`src/client/**` 不 import 任何宿主或服务端模块；所有 `/superfish/api/*` 返回统一的单层 `ApiEnvelope`。
5. **单进程三库**：`control.sqlite`（治理、项目、职能、审计）、`memory.sqlite`（记忆、知识库、认知图谱）、`corpus.sqlite`（语料，独立 Worker 单写）——三库分离、严禁跨库 `ATTACH`。

**数据与一致性**：99 份 SQL 迁移（control 83 / memory 11 / corpus 5，三库 schema 版本 `83/11/6`）；`sf_events` 事件哈希链；SQLite 约束与触发器兜底；中文 bigram FTS5；乐观锁以原始字节 SHA-256 判定；所有写操作可回溯、可备份。

更细的分层、每层职责、各能力的模块与数据表对照、权限模型见 `docs/ARCHITECTURE.md`。

---

## 3.0 Beta · 潮汐来信（3.0.0-beta.6，2027-01-02）

> 本内测修正版说明：公开安装包的 `src/` 源码与 m7 封版逐字节同源一致（清理了此前公开旧基线残留的 55 个已退役旧源码文件），`engines.dsh` 收窄为 `>=0.4.1-alpha.1 <0.5.0-0`（真机已验证基线为 `0.4.1-alpha.1`）。数据库结构与上一内测版相同（`83/11/6`），GitHub Releases 提供离线安装包与校验清单。

- **全新体验骨架**：现场、作品、记忆、伙伴与超级肥鱼五大主区重构；弹窗统一底座、字号与双域明暗契约、加载动画与全局搜索升级。
- **现场与项目协作**：项目一级页签收敛为「正在推进 / 全部作品 / 项目资料 / 会话归属 / 项目设置」；项目设置弹窗化；会话归属独立管理与添加会话。
- **作品多格式原生预览与审片**：支持水彩海报图片、图表 PNG、PDF、Markdown 多版本、HTML、WAV、XLSX、CSV/JSON/TXT/ZIP 等格式原生预览与多版本切换。
- **首装预装内容**：全新安装自动预置「空项目」与演示项目「潮汐来信」（含 16 件多格式作品、3 个岗位与首装预置提示词便签；已有数据的老库不自动补种）。
- **伙伴职能与系统进化**：伙伴页与职能工作台重构；记忆双库与暗色关系图谱焕新；超级肥鱼内置对话支持经验学习、系统进化与日常总控。
- **跨端设置首版收敛**：首版暂不开放跨端设置入口（界面入口已移除，底层数据不动）。
- **安装内测版**：使用官方插件命令安装 beta 版本：

  `dsh plugin --profile <profile> add dsh-superfish@beta`

  从 npm `beta` 通道安装的插件，可在官方插件管理页「版本信息 → 重新检查」检查后续版本更新。npm 正式稳定通道 `latest` 与 `beta` 内测通道分开，版本以 [npm 包页](https://www.npmjs.com/package/dsh-superfish) 为准。

---

## 2.11.2 发布对齐（2026-12-24）

- 与 2.11.1 产品功能完全相同，作为对齐 Git 提交、tag 与 npm 包的发布版；README 与架构文档中的 npm 版本表述改为指向 npm 包页的固定链接，避免随发布时间过时。

## 2.11.1 兼容性更新（DSH 0.4.0-alpha.1，2026-12-24）

- 适配 DSH `0.4.0-alpha.1`：实机验证加载、健康端点、已有会话/工具、三库、`workspace.json` v3 零丢失迁移与语料实时摄取；新事件 `environment/change` 与压缩检查点 `<compacted-summary>`/`<recent-messages>` 不会被误当人类对话写入语料/记忆。
- 修复远端驻点/分身节点探测只接受 DSH `0.3.0-rc.4` 的问题：现在同时接受 `0.3.0-rc.4` 与 `0.4.0-alpha.1`，0.4 节点不再被误判为 `DSH_VERSION_MISMATCH`。
- `engines.dsh` 收窄为 `>=0.4.1-alpha.1 <0.5.0-0`；SuperFish 配置键无需改名或增删。
- 本版与 `2.11.2` 产品功能相同；npm 安装与可用版本以 [npm 包页](https://www.npmjs.com/package/dsh-superfish) 为准。已知未实跑项：DSH 0.4 下的新建根会话实际拉起、`/compact` 实际触发与远端分身全链路；`0.3.0-rc.4` 仍是稳定基线。

## 2.11.0 新增功能（本地集成，尚未发布 npm）

- 在「项目跟进 → 项目资料」找设备、工作区、依赖、文档、服务和产出。可以直接引用知识库、项目记忆、目标文档和交付物，在来源变更时核对更新。
- 在「知识记忆 → 密码与凭证」保存单份凭据。按项目关联，指定允许访问的成员会话，或选择整个项目共享。密码和密钥由 Windows 当前用户加密保护，账号和说明属于可检索元数据。
- 绑定项目的会话可收录明确且可复用的位置与凭据，AI 提交的建议和有歧义的内容进入待确认。获授权会话能读取单条明文，内容可能进入模型及 DSH 历史。
- 远程驻点（**旧驻点 · 一次性远程执行，不是远端持久分身**）：在「设置 → 执行器与外发」新增 Windows 远端驻点，到对应项目的「项目管理 → 运行位置」把某个项目成员会话（membership）的运行位置切到远端后，定向给该成员会话的推进组房间消息由本地调度器直接派成远端任务（`sf_station_tasks`），交给远端 DSH 在专用工作区执行，答复与文件产物回到原线程；同一 BOT 在其他项目或席位的运行位置互不影响。**这条链路不唤醒本地成员会话、不迁移它**：远端 worker 对每条任务新起一个 DSH headless 会话（不传 `--session-id`），不保留远端持久会话、跨任务上下文或回调桥。离线期间任务照常完成、本机恢复后只回传一次。远端使用自己设备的模型凭据，不安装第二套 SuperFish；首批仅支持 Windows 远端与推进组房间消息，不做桌面 GUI。**workspace 只放任务文件，不要放大仓库克隆或依赖目录**：产物快照最多计入 2000 个普通文件，超限时任务仍执行、答复仍回传，但会跳过产物清单并在任务/回执/正文明确告警（可选 `snapshotIgnoredDirs` 追加忽略目录，默认集不变）；worker v1.1.0 在设置页提供工作区摘要与超限提示，并显示 worker 版本、心跳与状态快照时间，快照过期会明确标记，旧 worker 无摘要时照常可用。
- **远端持久分身（Phase1A+1B，本地集成；`avatarEnabled` 默认关闭，生产未启用）**：`superfish_remote_avatar` 支持同远端会话派发/续聊、只读上下文桥、待本地协作回答→唯一续聊任务、收件箱汇报/验收；设置「执行器与外发」页只读显示空闲/运行中/等待本地/离线/错误与待汇报，并提供所有者暂停/恢复/退役、回答与显式重试入口。薄 MCP 工具 `ask_local` 只记录请求后立即返回 deferred；Worker v2.1 据结构化请求文件结束为 `needs_local`，Relay 独立 lane 幂等摄入/签名 ACK/清单截止收敛；每次 DSH 子进程确认退出后 worker 以真实 ACL probe 校验四个受保护根，发现临时沙箱 ACE 即按精确 allowlist 修复并复测（结果记 `workspaceAclRepair`，修复失败则 job `failed/STATION_ACL_UNSAFE` 且 daemon 丢弃 preflight 缓存）；worker 在后续 `runWorkerJob`（或 `verify-acks` CLI）真实读取并校验 pinned trust 的 ACK 后才清理配对请求文件（thin bridge 保持 deferred-only、不读 ACK）；回答由所有者确认后以 Ed25519 签名并续跑同一远端会话，不自动重试或伪造人类授权。**当前限制（N5）**：尚无已绑定远端 session 的首轮新会话中 `bridge-context.json.remoteSessionId=null`，模型调用 `ask_local` 会得到 `BRIDGE_SESSION_UNAVAILABLE`，需先有 seed/已建立 session 的 job；finalizing 期间取消仅在控制面确认 final 已收且无 active lease/执行后收敛 `cancelled`，否则保持 cancelling。详见 `docs/AVATAR-PHASE1A-CONTRACT.md` §10–§11；架构的完整控制台、Broker inline、自动通知与生产驻点启用仍是后续范围。旧驻点一次性远程任务 v1 不受影响。
- 全站界面与后端提示文案完成去工程话整改，统一使用直白产品用语；新增静态文案门禁防止回潮。

详见项目资料与密码凭证使用、合入和回退说明。

## 安装与上手

**前置**：DeepSeek Harness（DSH）在 `engines.dsh` 范围内（`>=0.4.1-alpha.1 <0.5.0-0`，当前验证基线为 `0.4.1-alpha.1`）；Node `>=24.22.3`。本插件**只支持安装预构建的 `.tgz` 安装包**：安装时不需要编译器、构建步骤或安装期脚本。

### 从 npm 安装

用官方插件 CLI 把已发布的精确版本装进指定 profile（版本号以 [npm 包页](https://www.npmjs.com/package/dsh-superfish) 为准）：

```sh
dsh plugin --profile <profile> add dsh-superfish@<version>
```

### 从 GitHub Release 安装

GitHub Releases 的每个版本只提供一个预构建附件 `dsh-superfish-<version>.tgz` 及对应 `.sha256` 校验文件。把附件下载到本地后，同样用官方插件 CLI 安装这个本地 tarball：

```sh
dsh plugin --profile <profile> add <本地tgz路径>
```

npm 上的包与 GitHub Release 附件是**同一次打包产出的同一个 `.tgz`**，SHA-256 完全一致；下载后可用 `sha256sum <本地tgz路径>`（Windows 可用 `certutil -hashfile <本地tgz路径> SHA256`）核对。

**明确不支持的安装方式**：

- 裸 Git 仓库地址（例如 `dsh plugin ... add git+https://...`），或克隆仓库后直接安装目录；
- GitHub Release 页面自动生成的 `Source code (zip)` / `Source code (tar.gz)`（不含 `lib/` 构建产物）；
- 依赖安装期 `prepare` 脚本或 `allowBuilds` 放行的构建。

也**不要**在 profile 目录里运行 `pnpm install`：安装、升级、卸载一律走官方 `dsh plugin --profile <profile> ...` CLI（桌面端也可以在「插件 → 添加插件」操作）。把 `<profile>` 换成你正在用的 profile；装完后**正常关闭并重启 DSH**。

**首次启动自动预置** 在全新空库首次启动时创建「超级肥鱼」和 9 位专业伙伴，分别为产品经理、体验设计师、系统架构师、软件工程师、质量工程师、独立评审员、安全工程师、发布工程师和复盘分析师。10 份职能已挂载，其中 7 份已发布，安全与隐私审查待审，发布验证与恢复、交付复盘与经验提炼为草稿。另有 4 个执行器入口、8 个跟随 DSH 默认模型的决策器和 20 个单位的后台任务预算。已有伙伴或职能的库不会被自动重置。

根会话默认收到简短的协作原则。设置插件配置 `mainBrainGuidance: false` 可单独关闭。此项不会为会话分配项目岗位、改动 BOT 身份或开启共享记忆。

**第一次用**：

1. 在「项目」里新建项目，写下目标文档。
2. 给 BOT 分配岗位（PM、某条工作线的 Leader，或执行成员）；三要素一次填齐。
3. 在「项目推进小组」里对 BOT 说话、派活、@ 它；消息会路由到真实会话。
4. 在「关键成果」里立 KR——由你认可，由你验收。
5. 当 AI 攒出了值得留下的东西，它会作为「熟件」出现在「进化 → 待我拍板」。采纳（或改一句再采纳）后，下一个会话开场就知道。

---

## 数据、隐私与安全边界

- **数据在你自己机器上**：默认位于 DSH 数据目录旁的 `.dsh-data/superfish/`（`control.sqlite` / `memory.sqlite` / `corpus.sqlite`）；可在「设置 → 存储」查看并整体迁移。插件不向云端上传你的数据。
- **采集默认全开，供给按级过滤**：语料与记忆默认记录；注入上下文、响应检索、把语料供出时按可见范围过滤，并逐笔写入访问日志。
- **诚实的安全边界**：六层权限是协议内的治理边界，用于防止遵守工具约定的 AI 越界；它不替代操作系统账户隔离或全盘加密。
- **受控自进化（ADR-4 Wave-3）**：KR 验收/退回与委托结算后由系统静默写入 `sf_function_outcome_samples`（固定枚举 note + 幂等 execution_id + 项目名册隔离 + `outcome_sampling` 上限设置）；普通项目/成员绑定会话不能拉取分析批次或被标 `is_analyst`，`dsh-adapter` 过滤 `SuperFish`/`sf-*`/`msg_sf_*` 自指消息；`AnalysisRunner` 遵守 `sf_ai_budget`。详见 [`docs/RSI-SILENT-SAMPLING.md`。

---

## 工程与质量

- **49 组验证脚本 + 1 组 Vitest 套件（`tests/*.test.ts`）+ 10 项共享门禁**（共 110 项）由 `verify-all` 调度，在系统 Node 与 DSH Electron 内置 Node 两套运行时上各跑一遍。共享门禁含调度器自测 `verify-all-selftest.mjs`（参数、断点续跑、keep-going 汇总、计时与子集标签）。
- **确定性属性/失败注入门禁** `verify-property-matrix.mjs`：零外部依赖（内置固定种子伪随机 + 穷举矩阵），覆盖六层策略与四格归属（归一化/拒绝优先/人门）、路径安全（绝对/UNC/`..`/Windows 边界）、委托与唤醒状态机（幂等/重放/非法迁移）、KR 多交付/退回/验收、记忆作用域隔离、`dsh-adapter` 自指与敏感过滤；每轮在隔离副本中对每组性质注入单点变异，要求对照组全绿且变异体必红。
- 验证套件只读构建产物：主机能力从 `lib/index.js` 导入，纯客户端视图辅助及 worker/子进程用的存储原语从**不发布**的 `lib/test-exports.js` 导入（不在 `package.json#files`）；构建后产物由 `build-artifact-check` 校验指纹。
- 静态文案门禁 `copy-lint.mjs`：扫描 `src/client` 与后端直吐文案源，硬禁词、幽灵入口、`您` / `Owner` 违规即失败，长括号与超长句只打印告警；`node scripts/copy-lint.mjs --self-test` 可自证词法提取与变异会失败。
- 公共仓隐私与可发布性门禁 `privacy-check.mjs`：拦截文档/发布源码里的机器绝对路径、生产形态记录 ID、迁移脚本硬编码会话 UUID，以及发布包混入生成的 `tsconfig.build.json` / `.map`；`--self-test` 以变异夹具自证会失败。
- 发布打包：在干净提交上执行 `node scripts/build.mjs`，再执行 `node scripts/onboarding-release/release.mjs pack`。工具会调用 `npm pack --ignore-scripts`，解包核对 host / client / `.d.ts`、全部 worker 与 host 资产、全部 `portrait-assets`（含 WebP 与 MP4）、全部 SQL 迁移、`host/assets`、locale、icon、`build-stamp.json`、`package.json` 等发布面，输出供 npm 与 GitHub Release 共用的 tarball 与 SHA-256；任何缺失或不一致都会退出 1，且工具本身不上传、不发布。
- 隔离安装验收：`node scripts/onboarding-release/verify-install.mjs --tarball <tgz>` 只在本机临时目录新建隔离的 `DSH_HOME` 与 profile，调用官方 `dsh plugin --profile <profile> add <tgz>`，核对依赖声明、`pnpm-lock.yaml` 的 specifier / version / integrity、`node_modules/dsh-superfish` 真实路径、安装后的 `lib/build-stamp.json` 四一致；随后启动隔离宿主探测 `/superfish/api/health` 与全部 `portrait-assets` 路由，结束时按自己记录的 PID 停掉宿主并清理临时目录（`desktop` profile 会被拒绝）。
- 静态架构边界检查 `boundary-check.mjs`；`typecheck`（tsc 6，0 错误）；`build` + 产物指纹对齐 `build-artifact-check`（防「跑旧码假绿」）。
- 测试要求「可失败」：先注入坏输入证明判据会变红，再看未变异时全绿；所有测试在临时目录隔离运行，不碰生产库。

```sh
node scripts/typecheck.mjs
node scripts/build.mjs
node scripts/verify-all.mjs
```

`verify-all` 默认仍是双运行时全量串行、遇首个失败即停。需要局部回归时可选择子集（子集结果只标记 subset，不会冒充全量通过）；每次运行都会写出每门耗时、失败汇总与 JSON：

```sh
node scripts/verify-all.mjs --only typecheck,copy-lint
node scripts/verify-all.mjs --only verify-m0@system
node scripts/verify-all.mjs --only typecheck,boundary-check,copy-lint --from boundary-check
node scripts/verify-all.mjs --only verify-v26-perf@system,verify-vitest@system --keep-going
node scripts/verify-all.mjs --list
```

`--only` 接受共享门 id、套件名（默认匹配两个运行时）或 `@system` / `@electron` 限定 id；`--from` 在本次选择中定位并续跑（含该门）；`--keep-going` 跑完所有所选门、列出全部失败并以首个失败的非零码退出；`--out-dir` 可改保存 `.tmp/verify-all/run-*.json|log` 与 `latest.*` 的目录。

---

## 项目状态与路线

- 当前版本 **3.0 Beta · 潮汐来信**（`3.0.0-beta.6`，npm `beta` 内测通道，已同步 GitHub `main` 与 [npm](https://www.npmjs.com/package/dsh-superfish)，MIT）；`latest` 正式稳定版与 `beta` 内测版以包页显示为准。
- 2.10.0 新增：全新空库首次启动自动出厂预置——9 个 BOT（超级肥鱼 + 8 个岗位）、9 份职能、4 个执行器入口、8 个模型决策器与后台任务预算 20，开箱即可使用。
- 活跃开发中，功能集沿用 v3.1。
- 规划中：开箱即用的演示数据与新手上手指引。

## 参与贡献与反馈

欢迎提交 issue（[GitHub Issues](https://github.com/kinganyi/dsh-superfish/issues)）。贡献前请读 `CONTRIBUTING.md`；安全问题请按 `SECURITY.md` 私下报告。

## 许可

[MIT](./LICENSE) © 2026 anyi
