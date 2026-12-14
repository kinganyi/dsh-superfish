# DSH-SuperFish 前端重构自包含交接文档（Codex 专用）

> **读者对象**：外部 AI 编码代理 **Codex**。假定你对本机、本仓库、SuperFish 产品**零背景**，只读这份文档 + 仓库源码。
> **你的任务**：对 `I:\app\dsh-superfish` 的**前端设计**做整体重构。范围严格限定在 `src/client/**`（客户端半边），外加你自建的样式/组件文件。
> **唯一交付物**：可构建、可通过全部 37 项门禁、并且人眼看起来确实更好的前端代码。
>
> **数据口径（as-of）**：`2026-12-14T18:38:00+08:00`
> **仓库状态**：`I:\app\dsh-superfish`，`HEAD = 401ff6e`（`feat(v2.7.0): close L1 ready cards…`），**工作树有未提交改动**，且该仓此刻可能正被另一个并行会话修改并重建。
> **本文明细数据来源**：全部来自实际读盘（`fs.readFileSync` 字节数 / 按 `\n` 切行的行数）。凡是本文没有给出的数字，一律标注为「需 Codex 自行确认」并附确认命令；**本文不猜**。

### ⚠️ 漂移警告（先读这一段，否则你会被自己的数字坑死）

本文所有**字节数、行数、CSS 类数量、产物体积**都是上面那个时刻的快照，**它们每天都在变**，因为该仓正在被并行重构。**结构性契约**（插槽名、面板 id、API 前缀、工具名、层级边界、构建链）不会漂移，可以当铁律用；**度量数字**会漂移，只当量级参考。

开工前请先跑这一条，一次性拿到当前真实清单（只读，不写任何文件）：

```bash
cd /d I:\app\dsh-superfish
node -e "const fs=require('fs'),p=require('path');const b=p.join('src','client');let n=0,t=0,l=0;(function w(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);if(e.isDirectory())w(f);else{const s=fs.readFileSync(f);n++;t+=s.length;const x=s.toString('utf8');l+=x.split('\n').length-(x.endsWith('\n')?1:0);}}}) (b);console.log({files:n,bytes:t,lines:l})"
```

如果你拿到的 `files` 不等于本文第 12 章附录 A 的 54，说明前端已经又被人改过了——**以你盘上的为准，并重跑附录 A 的生成命令刷新表格**。

---

## 第 1 章 · 给 Codex 的一页速览

### 1.1 这个产品是什么

**SuperFish 是「会话之外的那颗脑子」**——一个跑在 **DSH（DeepSeek Harness，宿主工作台）** 里的插件，给人和所有 AI 会话提供一个独立于任何单次对话的持久大脑。

它要解决的痛点很具体：任何一个 AI 编码客户端，单轮对话里执行力都很强，但**一关窗口、一开新会话，全部归零**。上周被明确否掉的技术路线、前天纠正过的编码忌讳、某个模块不能碰的历史原因，在新会话里统统不存在，人只能重新口述一遍入职培训，漏一句 AI 就再犯一遍。

SuperFish 的唯一产品承诺是一句话：**让 AI 在第二个会话里，比在第一个会话里做得好。**

工程上它表现为：一个 **Cordis 插件**（Cordis 是 DSH 底层的轻量依赖注入与生命周期框架），同时拥有两个物理半边（Two Halves）：

| 半边 | 运行位置 | 产物 | 职责 |
|---|---|---|---|
| **宿主半边（Host Half）** | Electron 主进程 / Node 宿主进程 | `lib/index.js` | 三套 SQLite 库、同步引擎、21 个 `superfish_*` 原生工具、`/superfish/api/*` HTTP 路由、后台 Worker |
| **客户端半边（Client Half）** | Chromium 渲染器进程 | `lib/client.js` | 只做 UI：向 DSH 的插槽（slot，宿主预留给插件挂载 UI 的命名位置）注册 React 组件，通过同源 `/superfish/api/*` 与宿主通信 |

**你只改客户端半边。** 宿主半边（`src/host/`、`src/domain/`、`src/storage/`、`src/app/`）**一行都不要动**——第 8 章说明为什么以及如何被门禁拦住。

### 1.2 你的任务

把 `src/client/**` 这 54 个文件、26,387 行、约 1.23 MB 源码的**前端设计整体重做一遍**，同时**不破坏任何一条已签字的契约**。

「前端设计」包含：信息架构、导航、页面布局、组件抽象、设计令牌（design token，设计系统里的原子变量）、排版、色彩、明暗主题、玻璃拟态（Liquid Glass，半透明磨砂玻璃质感）、动效、空态/错误态、可访问性、键盘可达性、窄屏响应。

**不包含**：新增业务功能、改后端接口、改数据库、改工具注册、改权限模型。

### 1.3 第一小时该按什么顺序读

不要一上来就打开最大的文件。按这个顺序，每步都给你**为什么读它**：

| 顺序 | 文件 | 为什么先读它 |
|---:|---|---|
| 1 | `src/client/index.tsx`（213 行） | 前端唯一入口。5 个插槽注册、`PANEL_ID`、错误边界、惰性服务探测全在这 213 行里。20 分钟读完，你就知道前端的**边界**在哪。 |
| 2 | `src/client/App.tsx`（662 行） | 主面板外壳。页签定义、Keep-Alive（保活，切页不卸载）、导航、主题解析、顶层数据加载。这是你要重构的**骨架**。 |
| 3 | `src/client/theme.ts`（1,759 行，其中约 1,395 行是内嵌 CSS 字符串） | 设计系统全文。令牌、CSS 变量、`.sf-*` 类库、媒体查询、弱动效分支。这是你要重构的**视觉底座**。 |
| 4 | `src/client/cache.ts`（330 行） | 模块级 SWR（stale-while-revalidate，先给旧值再后台刷新）缓存 + 请求去重 + 超时策略 + 写后失效。数据层的**唯一真相**。 |
| 5 | `src/client/api.ts`（2,199 行，146 个导出） | 全部 DTO（数据传输对象）类型与 35 个 API 方法。**这是不可改的契约面**，你要照着它重构，而不是改它。 |
| 6 | `src/client/l1-slots.tsx`（719 行） | L1 四个「随手批」触点。它们是嵌进别人（DSH 官方对话界面）里的，受限最严，动之前必须懂。 |
| 7 | `scripts/preview-server.mjs`（212 行） | **本地预览服务器**。不用重启 DSH 就能看到你的改动。这个文件会救你无数次。 |
| 8 | `src/client/components/Primitives.tsx`（575 行） | 原子组件库（按钮、徽标、状态点、弹窗、抽屉、进度条）。你要重做设计系统，这里是最好的起点与最好的反面教材。 |

**第一小时不要读**：`components/whale/breachAtlasData.ts`（253 KB 的 base64 鲸鱼点阵数据，14 行，读了纯浪费上下文）、`pages/BotsFunctionsPage.tsx`（2,425 行，等你要改它时再读）。

### 1.4 什么叫「成功」

重构完成后，以下六条**必须同时成立**，缺一条就是失败：

1. **构建绿**：`npm run build` 退出码 0，`lib/index.js` + `lib/client.js` + `lib/corpus-worker.js` 全部产出，`lib/build-stamp.json` 源码指纹与当前 `src/` 一致。
2. **类型绿**：`npm run typecheck` 报 `{"status":"PASS","errors":0}`。严格模式，**0 error 才叫过**，不是「基本没问题」。
3. **门禁绿**：`npm run verify:all` 报 `✓ verify-all PASSED (37/37 gates green)`，且**双运行时**（系统 Node + DSH Electron 内置 Node）都是绿的。
4. **契约不破**：5 个插槽仍注册成功、`PANEL_ID` 仍是 `superfish`、`/superfish/api` 前缀与全部端点仍是原样、21 个工具名一个不少（第 8 章逐条列出）。
5. **性能不回退**：切页仍保持挂载（`display` 切换，0 ms 重绘）；首帧仍从模块缓存同步水合（无闪烁）；`/doctor?fast=1` 仍不阻塞首屏。
6. **人眼可验**：宿主重启后，左侧栏有 SuperFish 图标、点开是五页控制台、暗色/亮色都对、键盘可达、窄屏不横向溢出。**这一条必须由人在真机上确认，不接受 AI 自评。**

### 1.5 三条一开始就要记住的纪律

1. **不许 `pnpm install`。** 这个仓库**故意没有任何 `node_modules`**。工具链（tsdown / tsc / @types）全部从 DSH 源码树动态发现。你在 `profiles` 目录下跑 `pnpm install` 会毁掉宿主的 300+ 条包锚点，重演一次历史灾难。
2. **不许改这 4 个目录**：`src/host/`、`src/domain/`、`src/storage/`、`src/app/`。`npm run verify:boundary` 会当场抓你。
3. **不许相信「看起来跑通了」。** 本项目的历史教训是：`tsdown` 只打包不校验类型，所以「构建成功」不等于「代码没毛病」；探针被假环境喂饱会假绿。第 11 章列了 12 条真实的翻车现场，都是这么发生的。

---

## 第 2 章 · 产品定位与不可动摇的红线

这一章不是产品宣传，是**约束**。这些红线每一条都能在代码或门禁里找到落点，违反即架构违例。

### 2.1 单一本体：它是「会话之外的那颗脑子」

**一句话本质**：SuperFish 是一切上下文的持久归属地，是「会话之外的那颗脑子」。

它给人和各个会话里的 AI 提供一个独立于任何单次对话的外部大脑，唯一目标是消灭每次开新会话时的重复口头入职培训。

**它明确不做的四件事**（这四条同样重要，因为它们决定了前端不该长什么样）：

| 它不做 | 含义 | 对前端的影响 |
|---|---|---|
| **不做 Harness** | 不重造聊天框。对话、上下文窗口、工具沙箱是 DSH 的职责 | 前端**不许**出现「一个通用聊天输入框」。任何需要多轮自然语言澄清的场景，引导人去 DSH 会话里说 |
| **不做对话式 Agent** | 内部智能是批处理式、无人值守、可暂停可续跑 | 前端**不许**伪装成「一个会聊天的助手」。待决项是结构化卡片，不是对话气泡 |
| **不做模型网关** | 它是用户自己的「数字内脏」，默认全量记录，隐私防线朝外不朝内 | 前端**不许**用「节省 token」当理由砍掉信息展示 |
| **不做封闭 Bot 框架** | BOT 借宿在 DSH 原生会话里干活 | 前端**不许**自建「在页面里内嵌运行一个 BOT」的窗口；BOT 干活的地方是 DSH 会话 |

### 2.2 唯一承诺与三条可证伪判据

承诺只有一句：**让 AI 在第二个会话里，比在第一个会话里做得好。**

拆成三条可证伪（能设计出失败实验）的判据：

1. **开场就知道该知道的**：派一只完全不知情的新会话 BOT 做上周同类任务，零人工提醒前提下，它**不会重新提出上周已被否决过的方案**（重复错误提案次数 = 0）。
2. **做过的事不会白做**：问 BOT「以前这类问题是怎么处理的」，它必须给出**附带精确两跳出处指针**（指向具体记忆编码/归档文档行号/事件记录，而非一段无源概括）的回答；抽查出处时两跳内必达原始记录。
3. **变强是可对账的**：职能或规程从旧版演进到新版，四门记分卡（结构合法门 / 回放契约门 `replay` / 无退化门 `no_regression` / 效用收益门 `utility`）读数逐项对比，**至少一项严格变好，且没有任何一项变差**。

**三条判据对前端的直接约束**：

- 判据 1、2 要求**每一处结论都能被点到出处**。所以全站贯穿「两跳溯源抽屉」（`src/client/components/ProvenanceDrawer.tsx`，423 行）。**你重构时绝不能把这个能力弄丢**，也不能把它藏进需要三次点击才能到达的地方。
- 判据 3 要求**记分卡逐项可比、不许合成一个总分**。所以 `pages/projects/ProgressBars.tsx` 里的 `HonestProgressBar` 是「诚实进度条」——它宁可显示 `not_run`（未运行），也不冒充 100%。**不许为了视觉好看把它改成一根饱满的进度条。**

同时明确「**四不承诺**」，前端文案不许越界：不承诺 AI 变聪明了、不承诺全量吞下每个媒体字节、不承诺操作系统级恶意隔离、不承诺第一次会话就答对。

### 2.3 P3 让位铁律：官方能力优先，SuperFish 只做增量

本机桌面端已挂载官方 **Agent Team**（任务板）、**Timeline**（会话内任务树）、`dsh-goal`（单会话目标驱动）、`dsh-persona`。SuperFish 严格遵守 **P3 官方共存与让位协议**：

1. **绝不注册同名任务板工具**：`team_task_create / list / get / update` 归官方独占，SuperFish 注册 0 个此类工具，只注册自有 21 个 `superfish_*`。
2. **绝不抢占官方客户端槽位**：前端只注册 1 个左栏图标 + 1 个主面板 + 4 个非冲突 L1 增量触点，**绝不魔改对话气泡 DOM**。
3. **只读聚合官方 Timeline**：通过监听 `'session/event'` 与 `ctx.get('timeline')?.stateOf(session)` 做跨会话只读聚合，严格对齐官方 `measureAll()` 分层树语义。
4. **与 `ctx.goals` 分工**：官方管「单会话内回合制目标」，SuperFish 管「跨月/跨会话的项目北极星」。两者零工具重名。

**对前端的意义**：项目页上你看到的「工作线 / 任务进度」是**只读投影**，不是任务板本体。**不许**在 SuperFish 前端里做「新建官方任务」的按钮——那是越界。

### 2.4 六层裁决与四格留痕：「BOT 是提案人，不是签字人」

系统有六层统一裁决，**一律 default-deny（默认拒绝）**：

| 层 | 能力 | 谁来签 |
|---:|---|---|
| 1 | 能力授权 | 人 |
| 2 | 审批门 | 人 |
| 3 | 职能发布 | 人 |
| 4 | 记忆准入 | 人 |
| 5 | 内容外发 | 人 |
| 6 | 受控写 | 人 |

任何**有效放行**裁决必须写齐四格，缺任一格即拒并记审计：

| 字段 | 含义 |
|---|---|
| `actor` | 执行者（谁做的这个动作） |
| `on_behalf_of` | 代哪位真人签字（`human:<id>`） |
| `recorded_by` | 留痕通道（哪条链路记录的） |
| `delegation_ref` | 授权凭据引用 |

**对前端的直接约束**：凡是「批准 / 放行 / 发布 / 采纳」类按钮，**它的可点击性必须来自后端返回的 `owner` 校验结果**，前端不许自己判断「我是 owner 所以能点」。前端能做的是**解释**这四格，不是**产生**这四格。

### 2.5 八处不可代人门（严禁模型自批）

这八处是**人必须亲自签字**的地方。被标准检验的 AI 不能自己定检验标准——否则 AI 只要把验收标准改低，就能在记分卡上拿到全绿，整个进化体系瞬间变成自欺欺人的数字游戏。

| # | 人门 | 后端落点 | 前端表现要求 |
|---:|---|---|---|
| 1 | 通用高危审批门放行（`ops` / `send` / `executor_outbound` / `merge` / `publish`） | `sf_approvals` 的 `approve` | 必须展示「这是不可逆人门」的显式提示，且必须是人点击 |
| 2 | 跨会话共享记忆准入（含「采纳」与「改后采纳」） | `mem_admissions` 的 `admit` | L1 Action Card 与控制台**共用同一条写路径**，前端不许自建旁路 |
| 3 | 职能修订版本生效与回滚 | `sf_functions` / `sf_function_revisions` 的 `publish` / `rollback` | 发布按钮旁必须显示版本号与上一次的记分卡 |
| 4 | 退化护栏解冻（连续失败 `failure_streak >= 3` 熔断后解封） | `unblockFunction` | 必须要求「更高版本修订」，拿不到就显示 `UNBLOCK_REVISION_REQUIRED` 与当前在线修订号 |
| 5 | 项目级与共享域记忆的永久遗忘/抹除 | `memory.forget` | 二次确认 + 不可撤销措辞，不许用「删除」这种轻描淡写的词 |
| 6 | BOT 禁忌红线（`avoid`）的不可逆冻结与新版本继承 | `freezeAvoid`（数据库触发器永久锁死） | 冻结后 UI 必须显示「不可逆」，且移除撤销入口 |
| 7 | 破坏性系统意向执行 | `sf_destructive_intents` | 建行即 `pending`，UI 必须显示「等待人批准」而非「执行中」 |
| 8 | 职能验收标准（`acceptance`/`criteria`）、能力等级（`L1/L2/L3`）核定与正式发布 | `sf_functions` | **最核心**。标准编辑区与发布按钮必须强绑定人门，且显示「标准一经发布，AI 不得自改」 |

### 2.6 程序独占区：AI 连发起修改请求都被拒

以下属于**程序独占区**，AI 工具调用面连「发起修改请求」都会直接被拒：

- 事件哈希链（`sf_events`）
- 迁移表（`schema_migrations` / `PRAGMA user_version`）
- 人门签字状态位

**对前端的约束**：这些数据可以**只读展示**（比如设置页的健康检查里显示哈希链校验结果），但**不许**提供任何「编辑 / 重算 / 修复」按钮。如果用户看着某个红点不舒服，你要做的是把「为什么不能点」解释清楚，不是给他一个能点的按钮。

### 2.7 三层注意力形态与五个页签的对应

SuperFish 是**三层注意力产品形态**，前端只在后两层：

| 层 | 面向 | 是否在本次重构范围 |
|---|---|---|
| **L0 隐形后台层** | AI 与多会话运行，平时零界面打扰（注入包、主动推送、写面物理锁、窄工具集） | 否（无 UI） |
| **L1 对话现场高频随手批** | 人，零切屏心流（Action Card、右侧会话面板、消息旁标正反例、左栏安静角标） | **是**，`src/client/l1-slots.tsx` |
| **L2 按需打开的极简五页主工作台** | 人，两跳溯源 + `Cmd/Ctrl+K` 瞬搜 | **是**，`src/client/App.tsx` + `src/client/pages/**` |

五个页签是**产品已拍板的名字**，不是随便起的分区：

| 页签 id | 界面标签 | zone | 对应产品承诺 |
|---|---|---|---|
| `projects` | 项目跟进 | `warroom` | 跨会话项目北极星、工作线推进、活的推进小组 |
| `memory` | 知识记忆 | `brain` | 人机共有的知识库、两跳溯源、双脑图谱 |
| `bots` | BOT角色 | `beings` | BOT × 职能二元本体、职能版本与记分卡 |
| `evolution` | 进化 | `evolution` | 熟件呈批、HumanSignalBus 闭环、品味剖析 |
| `settings` | 设置 | `system` | 执行器、模型预算、策略、存储语料、健康备份 |

### 2.8 红线速查表（贴在你的工位前）

| # | 红线 | 违反了会怎样 |
|---:|---|---|
| R1 | `src/client/**` 不得 import `node:*`、`../storage/*`、`../host/*`、`@deepseek-ai/dsh-client-ui-primitives` | `verify:boundary` 直接 FAIL |
| R2 | 不得使用 CSS `color-mix()` | `verify:boundary` 直接 FAIL（必须用 TS 确定性算色） |
| R3 | `src/**` 不得出现 `I:\` / `C:\` 硬编码路径 | `verify:boundary` 直接 FAIL |
| R4 | 5 个插槽名与 id 不得改 | 面板/角标/卡片从 DSH 里消失 |
| R5 | `/superfish/api` 前缀与端点契约不得改 | 前端全部白屏 |
| R6 | 不得注册官方同名工具、不得抢官方槽位 | 违反 P3 让位，插件可能被摘除 |
| R7 | 不得把「人门」做成前端可绕过的按钮 | 架构违例，六层裁决失效 |
| R8 | 不得删掉两跳溯源抽屉 | 违反唯一承诺判据 2 |
| R9 | 不得让 `apply()` 返回非空对象 | Cordis 报 `Invalid effect`，fiber 判死 |
| R10 | 不得在 `profiles` 下跑 `pnpm install` | 摧毁宿主导航锚点，全机插件瘫痪 |

---

## 第 3 章 · 仓库坐标与构建链

### 3.1 目录职责表

仓库根：`I:\app\dsh-superfish`（独立 Git 仓，**不在**工作区里，与 `I:\app\DSH-Home\workspace\superfish-工作区` 物理分离）。

| 路径 | 文件数（as-of） | 体积（as-of） | 职责 | 你能改吗 |
|---|---:|---:|---|---|
| `src/client/` | 54 | 1,289,794 B | **客户端半边（本次重构对象）** | ✅ 随便改 |
| `src/host/` | 32 | 约 502 KB | 宿主半边装配根、21 工具、HTTP 路由 | ❌ 禁止 |
| `src/domain/` | 26 | 约 612 KB | 领域层：同步引擎（`engine.ts` 单文件 300 KB）、治理、评分、图谱 | ❌ 禁止 |
| `src/storage/` | 19 + 17 SQL | 约 904 KB | SQLite 引擎、三库 Store、17 份迁移 | ❌ 禁止 |
| `src/app/` | 18 | 约 488 KB | 运行时：AI Worker、会话运行时、执行器、外部适配器 | ❌ 禁止 |
| `scripts/` | 29 | — | 构建、类型检查、9 个门禁、预览服务器 | ❌ 禁止（但你**要跑**） |
| `lib/` | 12 | — | 构建产物（**生成物，不要手改**） | ❌ 生成 |
| `cordis.patch.yml` | 1 | 408 B | 插件挂载补丁（`- insert:` + `id` + `name`） | ❌ 禁止 |
| `package.json` | 1 | 1,635 B | 包契约（双半边入口、`dsh.client.inject`） | ❌ 禁止 |
| `tsdown.config.ts` | 1 | 2,454 B | 三个 bundle 的打包配置 | ❌ 禁止 |
| `tsconfig.json` | 1 | 650 B | 严格模式 TS 配置 | ⚠️ 不改严格度 |

**一个可自证的身份式**：`32 + 54 + 26 + 19 + 18 = 149` 个 TS/TSX + `17` 份 SQL 迁移 = **166** 个文件，正好等于 `lib/build-stamp.json` 里记录的 `src.files`。任何时候这个等式不成立，说明有人加了文件或改了目录结构。

**注意**：`src/` 里还有个 `src/shared/` 吗？**没有。** 文档 `docs/06` 错题 #27 曾建议建 `src/shared/api-contracts.ts`，但实际仓库把所有 DTO 放在 `src/client/api.ts`（`api.ts` 是客户端唯一 DTO 真相源，146 个导出里有 120+ 是 interface/type）。**你重构时不要另起一个 shared 目录**，那会同时违反分层门禁与「不增殖」纪律。

### 3.2 全套命令（照抄，别自己发明）

```bash
cd /d I:\app\dsh-superfish

# 1) 类型检查（严格模式，0 error）
npm run typecheck            # → node scripts/typecheck.mjs

# 2) 构建（含产物校验，失败即非 0 退出）
npm run build                # → node scripts/build.mjs

# 3) 分层与安全边界门禁（9 条规则）
npm run verify:boundary      # → node scripts/boundary-check.mjs

# 4) 产物指纹校验（单独跑，确认 lib 与 src 一致）
npm run verify:artifacts     # → node scripts/build-artifact-check.mjs

# 5) 宿主升级契约门禁（43 条 DSH 0.3.0-alpha.1 源码锚点）
npm run verify:contract      # → node scripts/host-upgrade-check.mjs
npm run verify:contract:self-test   # 变异自证：故意改坏必须变红

# 6) 全套 37 项门禁（双运行时）
npm run verify:all           # → node scripts/verify-all.mjs

# 7) 本地预览（不用重启 DSH！见 3.6）
node scripts/preview-server.mjs --port 41973 --data-dir <隔离目录>
```

`npm run` 里没有 `preview` 快捷方式，请直接 `node scripts/preview-server.mjs`。

### 3.3 双运行时到底是什么意思

`verify:all` 会把**同一批门禁脚本**跑两遍：

1. **系统 Node**（本机 `node`，快照时 `v26.14.0`）；
2. **DSH 内置 Electron Node `v24.22.3`**（`I:\app\DSH-Home\app\DeepSeek Harness.exe`，以 `ELECTRON_RUN_AS_NODE=1` 方式当纯 Node 用）。

**为什么必须两遍**：插件真正运行的宿主是 Electron 内置 Node `v24.22.3`，它的 `node:sqlite`（SQLite 3.54.1 + FTS5）与系统 Node 的版本、行为、可用 API 都可能不同。只跑系统 Node 等于**在错的运行时上验证**——历史事故就是这么来的（系统 Node 全绿，真机启动炸）。

**37 项怎么算出来的**（`scripts/verify-all.mjs` 实测）：

| 阶段 | 项数 | 内容 |
|---|---:|---|
| 系统 Node 独有前置 | 5 | `typecheck`、`boundary-check`、`host-upgrade-check`、`host-upgrade-check --self-test`、`build`（含 `build-artifact-check`） |
| 系统 Node 功能门禁 | 16 | `verify-m0..m6`（7）+ `verify-v23-hardening`、`verify-bot-shared-memory`、`verify-v24-steering`、`verify-hive-retire`、`verify-corpus-v3`、`verify-phase-c-cognition`、`verify-v26-perf`、`verify-v27-scorecard`、`verify-v27-graph-memory`（9） |
| DSH Electron Node 重跑 | 16 | 上面那 16 项功能门禁，用 `ELECTRON_RUN_AS_NODE=1` 全部重跑一遍 |
| **合计** | **37** | 只有当 `resolveDshElectronNode()` 找到了 `DeepSeek Harness.exe` 才会追加后 16 项；找不到就只有 21 项 |

脚本最后一行会打印 `✓ verify-all PASSED (37/37 gates green)`。**看到 21/21 而不是 37/37，说明 Electron Node 没找到，你的验证不完整**——去查 `scripts/toolchain.mjs` 的 `resolveDshElectronNode()`。

### 3.4 `build-stamp.json`：防「跑旧码假绿」的机制

这是本项目最重要的一个工程发明，你必须理解它，否则你会浪费大量时间。

**问题**：`tsdown` 只打包不校验类型；门禁脚本跑的是 `lib/*.js` 产物。如果忘了重新构建，门禁验证的是**上一次的旧产物**，你会看到「全绿」而实际上你的新代码有语法错误。历史上这个坑让一个插件在 `apply()` 第一行炸出 `ReferenceError`，把 1,204 个会话打崩。

**机制**（`scripts/build.mjs` + `scripts/fingerprint.mjs`）：

```
build.mjs 执行顺序
 1. 生成 lib/tsconfig.build.json（动态发现 @types、React 19 类型路径）
 2. 调 tsdown --config tsdown.config.ts（3 个 bundle：host / client / corpus-worker）
 3. 复制 src/storage/migrations/** → lib/migrations/**（0 字节文件当场抛错）
 4. 写 lib/build-stamp.json
 5. 立即 import('./build-artifact-check.mjs') 自校验，失败即非 0 退出
```

`build-stamp.json` 长这样（快照）：

```json
{
  "version": 2,
  "src": { "sha256": "4b9c7e6583d7ef89…", "files": 166, "bytes": 3891652 },
  "artifacts": {
    "index.js": "9dbf79ac…",
    "client.js": "acc68702…",
    "index.d.ts": "a271b3d9…",
    "corpus-worker.js": "1308ca1b…",
    "migrations/control/0001_v21_control.sql": "b51123fc…",
    "…": "（每个迁移文件一条）"
  },
  "builtAt": "2026-12-14T10:34:35.243Z",
  "tool": { "node": "v26.14.0", "tsdown": "0.22.2" }
}
```

**源码指纹算法**（`scripts/fingerprint.mjs`，必须知道，因为它决定「什么算改过源码」）：

1. 递归遍历 `src/`，**只收 `.ts` / `.tsx` / `.sql`** 三种扩展名；
2. **跳过** `node_modules`、`lib`、`dist`、`.git`、`.selftest-tmp`、`.tmp`；
3. 按相对路径**字典序排序**；
4. 对每个文件依次 update：`相对路径(正斜杠) + "\n" + 文件原始字节 + "\n"`；
5. 全量 SHA-256。

所以：**改一个 `.md` 不会让指纹变**；改一个 `.ts` 一定会。改完 `.ts` 不重新构建，`verify:artifacts` 会红。

**开工前自检指纹是否一致**（只读，安全）：

```bash
cd /d I:\app\dsh-superfish
node --input-type=module -e "import('./scripts/fingerprint.mjs').then(async m=>{const fs=await import('node:fs');const s=JSON.parse(fs.readFileSync('lib/build-stamp.json','utf8'));const n=m.sourceTreeFingerprint(process.cwd());console.log('stamp',s.src.files,s.src.bytes,s.src.sha256.slice(0,16));console.log('now  ',n.files,n.bytes,n.sha256.slice(0,16));console.log('MATCH='+(n.sha256===s.src.sha256))})"
```

快照时刻这条命令输出 `MATCH=true`。**你每改完一批前端文件，都要先 `npm run build`，再跑门禁。** 顺序错了就是自欺欺人。

### 3.5 Node 版本与「零 node_modules」工具链

| 项 | 要求 | 说明 |
|---|---|---|
| `engines.node` | `>=24.22.3` | 因为要用原生 `node:sqlite`（`DatabaseSync`），这个 API 在低版本不存在 |
| `engines.dsh` | `^0.3.0-alpha.1` | 宿主契约版本 |
| 本地 `node_modules` | **故意为空** | 见下 |

`scripts/toolchain.mjs` 是「零依赖工具链发现器」。它在下列顺序里找 tsdown / tsc / @types：

1. `process.env.DSH_SOURCE`（显式指定 DSH 源码根）
2. `$DSH_HOME/profiles/node_modules/@deepseek-ai/dsh` 的 junction 真实路径
3. **同级目录** `I:\app\dsh-build\src-*`（按名字降序，所以 `0.3.0-alpha.1` 优先于旧版）
4. 同级 `I:\app\DSH-Home\checkout`
5. 兜底 `~/.dsh`

**这意味着**：如果你的机器上这些路径都不存在，`npm run build` 会报 `toolchain: tsdown not found in any DSH source tree. Set DSH_SOURCE to a DSH checkout with node_modules installed.` —— 这不是权限问题，是**环境问题**。解决方式是设 `DSH_SOURCE` 指向一个装了 `node_modules` 的 DSH 检出，**不是** `pnpm install`。

`resolveTypeRoots()` 有个细节值得记住：它**优先只用 `@types/react@19.x`**，一旦注册过 React 19 类型，就不会再混入 React 18（防止两套类型互相污染，产生莫名其妙的 JSX 报错）。

### 3.6 本地预览：不用重启 DSH 就能看效果（救命工具）

`scripts/preview-server.mjs` 是这个仓库对前端开发者最友好的东西，你必须会用。它做三件事：

1. 用 `applyForTest({}, { dataDir, aiWorkerEnabled: false, allowUnauthenticatedLocalOwner: true })` 在**进程内**启动真实宿主半边 → 所以 `/superfish/api/*` 是**真接口真数据**，不是 mock；
2. 用 DSH 的 `window.__ModuleLoader__.load({ id, factory })` 信封原样加载 `lib/client.js`，并用 DSH pnpm store 里的**本地 React 19**（100% 离线，零 CDN）；
3. 注入一个最小 `ctx`（`slots.inject` 直接回调、`slots.register` 收集、`get()` 返回 `undefined`），找出 `name === "main" && key === "superfish"` 那条注册，把它渲染到 `#root`。

```bash
# 必须给隔离目录！否则会写进生产数据目录
mkdir -p I:\app\dsh-superfish\.tmp\preview-data
node scripts/preview-server.mjs --port 41973 --data-dir I:\app\dsh-superfish\.tmp\preview-data

# 打开 http://127.0.0.1:41973/
# 暗色主题：http://127.0.0.1:41973/?theme=dark
```

**安全护栏**：脚本内置了「生产数据目录探测」（`collectProductionDataDirKeys`），如果 `--data-dir` 指向 `I:\app\DSH-Home\.dsh-data\superfish` 等生产路径，它要求你显式加 `--allow-live-write` 才放行。**别加。**

**工作流建议**（这是给 Codex 的具体流程，不是唠叨）：

```
改 src/client/** 
  → npm run build（只构建，快）
  → 刷新 http://127.0.0.1:41973/（预览服务器会读新的 lib/client.js）
  → 看一眼，改，再来
  → 满意了才跑 npm run typecheck && npm run verify:boundary
  → 最后 npm run verify:all
```

**预览的已知盲区（必须知道）**：预览注入的 `ctx.get()` 永远返回 `undefined`，所以任何依赖 `uiWorkspace` / `actionCards` 的**可选服务**在预览里都是「不存在」的分支。`l1-slots.tsx` 的四个组件在预览里**根本不会渲染**（预览只渲染 `main`）。要验 L1，只能真机。

### 3.7 四个构建产物

`tsdown.config.ts` 定义 **3 个 bundle**，但 `lib/` 里有 4 个可执行/类型产物：

| 产物 | 格式 | 平台 | 入口 | 用途 |
|---|---|---|---|---|
| `lib/index.js` | ESM | node | `src/host/index.ts` | 宿主半边 |
| `lib/index.d.ts` | — | — | — | 宿主半边的类型声明（359 KB） |
| `lib/client.js` | CJS + `__ModuleLoader__` 信封 | browser | `src/client/index.tsx` | 客户端半边（快照约 1.2 MB，**单文件、无代码分割**） |
| `lib/corpus-worker.js` | ESM | node | `src/storage/corpus-worker.ts` | 语料库独立 Worker（单写 WAL） |
| `lib/migrations/**` | SQL | — | 复制自 `src/storage/migrations/` | 17 份迁移 |

**外置（external）红线**（改 `tsdown.config.ts` 前必须懂）：

- 宿主半边：`neverBundle: [/^@deepseek-ai\//, /^node:/]`。**一旦把 `@deepseek-ai/cordis` 打进产物，插件拿到的 Symbol 与宿主不再是同一个单例，依赖注入全部失效。**
- 客户端半边：只外置 `CLIENT_MODULE_TABLE`（`react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`、`react/jsx-dev-runtime`），其余**全部内联**。把没在浏览器模块表里暴露的包外置 = 运行时 `require` 失败 = 白屏。

**对你重构的实际影响**：`client.js` 是一个约 1.2 MB 的**单文件**。你没有路由级代码分割可用（DSH 的 `__ModuleLoader__` 是一次性 factory 调用）。如果你想做懒加载，只能用 `React.lazy` + 动态 `import()` —— 但**那会产生第二个 chunk，需要 `__ModuleLoader__` 支持多模块，目前没有验证过**。所以：**Phase 0/1 不要碰代码分割**，把它列为「需人拍板的灰区」（见 8.3）。

---

## 第 4 章 · 宿主契约（DSH 0.3.0-alpha.1）

这一章是**给前端定边界**的。你不需要写宿主代码，但你必须知道宿主怎么加载你、怎么和你说话、哪些东西你以为有其实没有。

### 4.1 双半边的物理边界（致命误区）

```
┌──────────────────────────────────────────────────────────────────┐
│ Electron 主进程 / Node 宿主进程                                    │
│   Cordis 容器 A                                                    │
│   ├── ctx.sessions  ctx.agents  ctx.tools  ctx.userQuestions      │
│   ├── ctx.webServer  ctx.llm  ctx.skills  ctx.settings            │
│   ├── node:sqlite（仅 src/storage/sqlite-engine.ts 可 import）      │
│   └── lib/index.js  ← 宿主半边（src/host/**）                       │
│                          │                                         │
│                          │  ctx.webServer.register({               │
│                          │    kind: "prefix",                      │
│                          │    path: "/superfish/api", handler })   │
│                          ▼                                         │
└────────────────────── 同源 HTTP ───────────────────────────────────┘
                           ▲
                           │ fetch("/superfish/api" + path)
                           │
┌──────────────────────────┴───────────────────────────────────────┐
│ Chromium 渲染器进程                                                │
│   Cordis 容器 B                                                    │
│   ├── ctx.slots  ← 只有这里有！宿主进程里没有 slots！               │
│   ├── window.__ModuleLoader__.load({ id, factory })               │
│   └── lib/client.js  ← 客户端半边（src/client/**）                 │
└──────────────────────────────────────────────────────────────────┘
```

**两个致命误区，历史上都真炸过**：

| 误区 | 真相 |
|---|---|
| 「宿主里也能用 `ctx.slots`」 | **不能。** `slots` 由浏览器端 `@deepseek-ai/dsh-client-ui-renderer` 注册。在已激活的 Cordis fiber 上裸读未 `inject` 的属性，`ReflectService` Proxy 会直接 `throw Error('cannot get property "slots" without inject')`，把 `apply()` 后半段（工具注册、路由挂载）全部短路——**而界面照样装上了**，造成「前端活着、后端全死」的致命假象（历史事故 #05） |
| 「客户端里也能用 `node:sqlite` / `ctx.sessions`」 | **不能。** 那里是浏览器。唯一的合法桥梁是 `/superfish/api` 同源路由 |

**对前端**：你写 `src/client/**` 时，**唯一**的数据通道是 `fetch('/superfish/api' + path)`。没有第二个。

### 4.2 `package.json` 字段契约

```json
{
  "name": "dsh-superfish",
  "version": "2.7.0",
  "type": "module",
  "main": "./lib/index.js",
  "types": "./lib/index.d.ts",
  "exports": {
    ".": { "types": "./lib/index.d.ts", "default": "./lib/index.js" },
    "./client": "./lib/client.js",
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-client-ui-layout",
        "@deepseek-ai/dsh-client-ui-sidebar",
        "@deepseek-ai/dsh-client-ui-conversation",
        "@deepseek-ai/dsh-client-ui-session-panel",
        "@deepseek-ai/dsh-client-ui-action-cards",
        "@deepseek-ai/dsh-client-ui-workspace"
      ]
    }
  },
  "engines": { "node": ">=24.22.3", "dsh": "^0.3.0-alpha.1" }
}
```

三条硬规则：

1. **`dsh.client.inject` 的 6 个官方包顺序不可乱删**。它们必须先于本插件装载，你才能往 `main` / `sidebar.panellist` / `sidebar.panellist.trailing` / `conversation.session.panel.section` / `conversation.chat.assistant-actions` 以及 `actionCards` 注册组件。少一个 → 对应插槽 `register` 时抛 `slot "xxx" is not declared`。
2. **多文件补丁必须写字符串数组**（`["./cordis.patch.yml", "./preset/xxx.patch.yml"]`），**严禁**在 YAML 里用 `cordis:include`——宿主准入器遇到它会直接把插件打成 `disabled: true`。
3. **双半边外置红线**见 3.7。

### 4.3 客户端 `apply(ctx)` 与插槽注册契约

你的入口是 `src/client/index.tsx`，导出的 `apply(ctx)` 会被 DSH 客户端容器调用。契约要点：

```ts
// 每个 register 都必须包在 inject 回调里！
ctx.slots.inject("main", () =>
  ctx.slots.register({ name: "main", key: "superfish" }, Component)
);
```

**为什么必须包**：`slots.register` 要求目标插槽**已经声明存在**，否则在 ui-slots 内部抛 `slot "main" is not declared`。`inject(slotName, cb)` 的语义是「等这个插槽可用后执行 cb，返回卸载函数」。

**5 个插槽的全部注册参数**（这是**不可改清单**的核心，逐字抄自 `src/client/index.tsx`）：

| # | 插槽名 | 注册 options | 组件 | 说明 |
|---:|---|---|---|---|
| 1 | `main` | `{ name: "main", key: PANEL_ID }` | 主面板（`SuperfishMainPanel`） | `key` 必须 = `"superfish"` |
| 2 | `sidebar.panellist` | `{ name: "sidebar.panellist", id: PANEL_ID, order: PANEL_RAIL_ORDER, label: PANEL_LABEL }` | 左栏图标 | `id` 必须 = `"superfish"`，`order: 30` |
| 3 | `sidebar.panellist.trailing` | `{ name: "sidebar.panellist.trailing", id: PANEL_ID }` | 就绪决策角标 | 只有 `readyDecisions > 0` 才渲染 |
| 4 | `conversation.session.panel.section` | `{ name: "conversation.session.panel.section", id: "superfish-context", order: 40, label: () => "SuperFish 上下文" }` | 右侧会话上下文卡 | `label` 是**函数**，不是字符串 |
| 5 | `conversation.chat.assistant-actions` | `{ name: "conversation.chat.assistant-actions", id: "superfish-case-tag", order: 30 }` | 消息旁「好案例/反例」 | 无 label |

第 6 个注册面不是插槽，是 **ActionCard**：

```ts
ctx.get("actionCards")?.register({
  action: "superfish.decision",
  locale: "actionCards",
  Body: WrappedBody,
});
```

且通过 `ctx.inject(["actionCards"], (inner) => …)` 渐进挂载——**`actionCards` 是可选的**，缺失时绝不能让前端激活失败。

**常量的确切值**（`src/client/index.tsx` 第 22-24 行）：

```ts
export const PANEL_ID = "superfish";
export const PANEL_RAIL_ORDER = 30;
export const PANEL_LABEL = "SuperFish";
```

### 4.4 `ctx.webServer` 路由契约（你不能改，但必须遵守）

宿主半边用 `installPanelRoutes()` 挂一个**前缀路由**：

```ts
webServer.register({
  kind: "prefix",
  path: "/superfish/api",     // 绝不能带末尾斜杠
  handler,                     // (req, res, peer) => Promise<void>
});
```

`panel-routes.ts` 的执行顺序（这个顺序决定了安全语义，你调接口时必须知道）：

```
1. onPanelActivity()           ← 告诉后台「人正在用 UI」，让出 CPU
2. parseSafeSubpath(url, prefix)  ← 拒绝 . / .. / %2e / %2f / %5c / \ / \0
3. GET /health                  ← 唯一豁免 peer 门禁的路由
4. tryHandleCorpusIngestRoutes  ← Bearer / HMAC 认证，挂在 owner gate 之前
5. peer 存在且非 owner → 全部 403
6. 非 GET 且非 owner 且不在 READONLY_POST_PATHS → 403 OWNER_REQUIRED
7. GET /overview  GET /doctor  GET /bots/brief（内联）
8. DOMAIN_ROUTES 顺序派发（10 个 handler）
9. 都没命中 → 404 { code: "NOT_FOUND" }
```

**四个你必须知道的细节**：

| 细节 | 影响 |
|---|---|
| 请求体上限 **1 MiB**（`MAX_JSON_BODY_BYTES`），超限 413 | 前端**不要**一次性 POST 巨大的 AST / 全量文档正文 |
| 所有响应 `cache-control: no-store` | 浏览器 HTTP 缓存**不会**帮你缓存；缓存全靠前端 `cache.ts` |
| `/doctor?fast=1` 有 **15 秒** TTL 缓存 + 在飞合并 | 前端可以放心轮询，但**别**自己再加一层去重 |
| `READONLY_POST_PATHS` 只有 `/delegation/plan` 一个 | 其余所有 POST 都需要 owner。`/policies/evaluate`、`/inject/preview`、`/push/evaluate` **故意不在白名单**（它们会写 `sf_audit` 或 `mem_push_log`） |

### 4.5 `ctx.tools` 的正确用法（宿主侧，但你的门禁会检查）

虽然这是宿主代码，但**分层门禁会扫描整个 `src/`**，而且如果你「顺手」在 `src/client` 里 import 了任何宿主东西就会红。记住三条：

1. **查询工具只能** `ctx.tools.get(name, scope?)` / `ctx.tools.getAll(scope?)`。`schemas()` 与 `definitions()` 在 0.3.0 **已被删除**。
2. **严禁解构**：`const fn = tools.getAll; fn()` 会丢失 `this`，炸出 `TypeError: Cannot read properties of undefined (reading 'callRoot')`。必须 `tools.getAll(scope)` 或 `fn.call(tools, …)`。
3. **注册必须带 `output: { schema, render }`**，且 `execute` 返回纯 `JsonValue`（不是 `{ content: […] }`）；同一作用域重名**当场抛错**。

### 4.6 可选服务的惰性查找（前端也要用同样的思路）

宿主侧用两种模式拿可选服务：

```ts
// 模式 A：渐进挂载（服务出现时回调，返回 disposer）
mountOptionalService(ctx, "webServer", (subCtx) => installPanelRoutes({ …ctx: subCtx… }));

// 模式 B：安全探测（读快照，拿不到返回 null，绝不抛）
const ws = safeService<WebServerLike>(deps.ctx, "webServer");
```

**前端用的是同一思路**（`src/client/index.tsx:122-133`）：

```ts
const openSession = (sessionId: string): void => {
  try {
    const ws = typeof ctx.get === "function"
      ? (ctx.get("uiWorkspace") as UiWorkspacePort | undefined)
      : undefined;
    if (ws && typeof ws.openSession === "function") ws.openSession(sessionId);
  } catch { /* 宿主工作区导航不可用时静默降级 */ }
};
```

**你必须保留这个模式**：`uiWorkspace` 缺失时，「点会话跳到 DSH 会话」这个动作要**安静地什么都不做**，而不是抛错、也不是让整个面板挂掉。

### 4.7 `node:sqlite` 短事务纪律

（宿主侧纪律，但决定了你接口的响应时间）

- 全仓**只有** `src/storage/sqlite-engine.ts` 可以 `import "node:sqlite"`（门禁规则 3）。
- 单次写事务必须 **< 10 ms**。
- **严禁在 SQLite 事务内 `await ctx.llm.stream`**（一次模型调用几百毫秒到几十秒，会把库锁死）。
- 语料库走**独立 Worker 单写 WAL**（`corpus-worker.ts`），不与主库争锁。

**对前端的意义**：如果一个接口慢，大概率不是前端问题。设计上你该做的是**让慢接口不阻塞首屏**（见 5.5 的 `refreshCore` 快速三件套 + 独立 doctor），而不是加 spinner 掩盖。

### 4.8 卸载清理：`ctx.effect`，**不是** `ctx.on('dispose')`

**Cordis 4.x 事件总线上根本不存在 `'dispose'` 事件。** 写 `ctx.on('dispose', …)` 等于卸载钩子永远不执行。唯一合法方式是：

```ts
ctx.effect(() => () => { /* 清理 */ });
```

**前端**：如果你在重构里引入了任何需要清理的资源（`IntersectionObserver`、`ResizeObserver`、`requestAnimationFrame` 循环、`window` 监听器），统一用 `useEffect` 的返回函数清理。参考 `App.tsx` 里 `rafRef` + `cancelAnimationFrame` 的写法（`App.tsx:165-169`）。

### 4.9 `apply()` 必须返回 `void`

**致命细节**：Cordis 内核 `_execute` 对 `apply()` 的返回值调 `safeCollect`，**只接受 `function`（作 dispose 注册器）或 `null`/`undefined`**。返回任何普通对象 → 抛 `TypeError: Invalid effect` → **fiber 判死，插件被摘除**。

历史事故 #03 就是这么来的：旧 `apply()` 是 `async` 且末尾 `return applyResult`（一个诊断对象）。

**你的 `apply()`（`src/client/index.tsx:120`）现在是 `export function apply(ctx: ClientContext): void`，返回 `void`，末尾没有 `return`。保持这样。**

---

## 第 5 章 · 前端现状全景

### 5.1 结构总览（从上到下）

```
DSH 客户端容器
 └── lib/client.js  ← 由 window.__ModuleLoader__.load({id:"dsh-superfish", factory}) 加载
      └── apply(ctx)                               src/client/index.tsx
           ├── PanelErrorBoundary（每个插槽各包一层）
           ├── slots.register("main", {key:"superfish"})
           │    └── SuperfishMainPanel               src/client/App.tsx（662 行）
           │         ├── <style>{SCOPED_PANEL_CSS}</style>   ← theme.ts 的 1,395 行内嵌 CSS
           │         ├── .sf-bg-telemetry        背景层：网格 + 代码坐标 + AmbientWhale
           │         ├── .sf-nav-hotzone         左缘悬停热区（唯一导航入口）
           │         ├── <main class="sf-main">
           │         │    ├── ProjectsPage    (visited ? block : none)
           │         │    ├── MemoryVaultPage (visited ? block : none)
           │         │    ├── BotsFunctionsPage (visited ? block : none)
           │         │    ├── EvolutionPage   (visited ? block : none)
           │         │    └── SettingsPage    (visited ? block : none)
           │         ├── <footer class="sf-statusbar">  24px 底部遥测条
           │         ├── CommandPalette        Cmd/Ctrl+K
           │         ├── ProvenanceDrawer       两跳溯源
           │         └── NavPopover             浮层导航
           ├── slots.register("sidebar.panellist", {id:"superfish", order:30})
           ├── slots.register("sidebar.panellist.trailing", {id:"superfish"})
           ├── slots.register("conversation.session.panel.section", {id:"superfish-context", order:40})
           ├── slots.register("conversation.chat.assistant-actions", {id:"superfish-case-tag", order:30})
           └── actionCards.register({action:"superfish.decision"})
```

**注意**：`SuperfishBrandMark` 从 `App.tsx` 再导出（`export { SuperfishBrandMark }`），实际定义在 `components/Icons.tsx`（133 行）。重构时别把它弄丢——左栏图标靠它。

### 5.2 五个页签的确切定义

`src/client/App.tsx:68-74`：

```ts
export const CONSOLE_TABS = [
  { id: "projects",  label: "项目跟进", zone: "warroom"   as ZoneId, primary: true  },
  { id: "memory",    label: "知识记忆", zone: "brain"     as ZoneId, primary: true  },
  { id: "bots",      label: "BOT角色",  zone: "beings"    as ZoneId, primary: false },
  { id: "evolution", label: "进化",     zone: "evolution" as ZoneId, primary: false },
  { id: "settings",  label: "设置",     zone: "system"    as ZoneId, primary: false },
] as const;

export type ConsoleTabId = (typeof CONSOLE_TABS)[number]["id"];
```

四个**必须保留**的性质：

1. `as const` + 派生类型 `ConsoleTabId`。全仓有一堆地方 `id as ConsoleTabId`，你若把数组改成运行时构造，类型会塌成 `string`，typecheck 立刻红一片。
2. `zone` 字段驱动**整个页面的强调色**（见 6.3）。删了它，五页视觉全变灰。
3. `primary` 字段是**给未来的权重提示**，目前只用于数据而导航分组是硬编码的（见 5.4 的不一致）。
4. `label` 是中文，直接上屏。**它没有走 i18n**（见 5.7）。

### 5.3 Keep-Alive 机制（最重要的性能特性，必须原样保留）

这是本前端**唯一被写进代码注释的硬性能契约**（`App.tsx:10-23` 与 `App.tsx:500-502`）：

```ts
// visitedTabs 记录「访问过的页签」
const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<ConsoleTabId>>(
  () => new Set<ConsoleTabId>([uiMemory.lastActiveTab]),
);

// 激活页签时把它加入集合（幂等）
const activateTab = useCallback((id: ConsoleTabId): void => {
  uiMemory.lastActiveTab = id;
  setActiveTab(id);
  setVisitedTabs((prev) => (prev.has(id) ? prev : new Set<ConsoleTabId>([...prev, id])));
}, []);

// 渲染：访问过就一直挂着，只用 display 切换
{visitedTabs.has("projects") && (
  <div style={{ display: activeTab === "projects" ? "block" : "none" }}>
    <ProjectsPage isActive={activeTab === "projects"} … />
  </div>
)}
```

**它到底带来什么（可验证的行为，不是形容词）**：

| 行为 | 没有 Keep-Alive | 有 Keep-Alive（现状） |
|---|---|---|
| 切回已访问页签 | 重新挂载 → 重新 fetch → 白屏/骨架闪一下 | **0 ms 重绘**：DOM 一直在，只改 `display` |
| 滚动位置 | 归零 | 保留 |
| 已选中的行/筛选条件 | 清空 | 保留 |
| 未提交的草稿（如目标编辑） | 丢失 | 保留 |
| 隐藏页签的轮询 | 无（没挂载） | **必须靠 `isActive` 关掉**，否则后台一直打接口 |

**关键耦合**：`isActive` 不是可选装饰，它是 Keep-Alive 的**配套刹车**。全仓 `isActive` 出现 49 次，五个页面都接了：

```ts
<ProjectsPage isActive={activeTab === "projects"} … />
```

**重构时你必须同时保住三件事**，缺一件就是性能或行为回退：

1. `visitedTabs` 语义（**首次激活才挂载**，不是一开始五个全挂）；
2. `display` 切换（不是 `hidden` 属性、不是条件卸载、不是 `visibility`）；
3. 每个页面收到准确的 `isActive`，并用它 gate 轮询与隐藏请求。

**`SettingsPage` 内部还套了一层同样的 Keep-Alive**（`visitedGroups`，`SettingsPage.tsx:145-146`），7 个设置分组共用同一模式。重构 `SettingsPage` 时别只保住外层。

**`uiMemory.lastActiveTab`** 是模块级变量（`cache.ts:56-64`），离开面板去对话再回来，落回上次的页签。它和 Keep-Alive 是两个独立机制，都要保留。

### 5.4 导航结构（一个刻意反常规的设计）

**主界面没有顶栏。** 唯一导航入口是**左缘一个悬停热区**（`App.tsx:443-465`）：

```tsx
<div className="sf-nav-hotzone" role="button" tabIndex={0} aria-label="展开主导航"
     aria-haspopup="menu"
     onMouseEnter={scheduleNavOpen} onMouseLeave={scheduleNavClose}
     onFocus={scheduleNavOpen} onBlur={scheduleNavClose}>
  <span className="sf-nav-hotzone-mark" />
</div>
```

两个时间常数（**是刻意的，改了就是体验退步**）：

| 动作 | 延迟 | 代码里的原话 |
|---|---:|---|
| 悬停 → 展开 | **40 ms** | 「只压 40ms 就展开——延迟过长会让人先看到短线动、面板却还在等」 |
| 移开 → 收起 | **220 ms** | 「留 220ms 容错，够从热区挪进面板」 |
| 鼠标进到面板里 | `clearNavTimers()` | 取消收起倒计时 |

**键盘可达**：热区是 `role="button"` + `tabIndex={0}`，`Enter` / `Space` 切换（`App.tsx:455-462`），且先用 `isImeComposing(e)` 挡掉中文输入法组词状态（否则打「设置」时按空格会误触）。

导航项分两组（`App.tsx:425-427`）：

```ts
const MAIN_NAV_IDS: readonly ConsoleTabId[] = ["projects", "memory", "bots"];
const TOOL_NAV_IDS: readonly ConsoleTabId[] = ["settings", "evolution"];
```

注意这里的**顺序不一致**（这是一个真实的小缺陷，你在重构时可以修）：

- `CONSOLE_TABS` 里顺序是 `projects → memory → bots → evolution → settings`
- `TOOL_NAV_IDS` 里顺序是 `settings → evolution`

代码注释解释了这个选择（「设置在前、进化在后（进化带待办计数）」），但 `CONSOLE_TABS` 的声明顺序仍是 `evolution` 在前。**只有 `evolution` 会带角标**（`readyCount > 0` 时显示 `overview.counts.readyDecisions`）。

**底部遥测条（24px）** 是视觉语言的一部分（`App.tsx:567-593`）：

```
ZONE::PRJ.TRACK    ● CTL   ● MEM   ● CRP    PRJ:12 · MEM:340 · DOC:88 · BOT:6        ⌘K 联合检索 · ESC 关闭弹窗
```

`CTL/MEM/CRP` 是三个数据库的健康二极管（`health.databases.{control,memory,corpus}.ok`）。`ZONE::xxx` 来自 `palette.zones[zone].code`。

### 5.5 状态与数据流（这里是重构的主战场）

**四层结构**：

```
① api.ts（2,199 行 / 146 导出）
   ├── 120+ 个 DTO interface/type（Host 返回值的唯一类型真相）
   ├── fetchSuperfish<T>(path, init?) → FetchResult<T>（单层信封解包 + 超时 + 去重 + 写缓存）
   ├── jsonRequestInit(body, method?) → RequestInit
   └── superfishApi（35 个方法的门面对象，含 createSuperfishApi(fetcher) 便于测试注入）
                │
② cache.ts（330 行）
   ├── Map 缓存（LRU 上限 200）+ 在飞去重（inFlight Map）
   ├── 超时策略：默认 12 s，长任务 45 s（按路径前缀判定）
   ├── 新鲜度策略：每端点 staleTime（10 s ~ 120 s，21 条规则）
   └── 写后失效：7 个资源域「写 A 就丢 B、C」
                │
③ hooks/
   ├── useSwrSuperfish.ts（212 行）—— 声明式取数 + 缓存水合 + 订阅刷新
   ├── usePolling.ts（93 行）—— 定时轮询，带 enabled gate
   ├── useRequestGuard.ts（70 行）—— 请求序号守卫（防竞态覆盖）
   └── useFloatingPopover.ts（189 行）—— 浮层定位 + 视口翻转
                │
④ 页面（40 个 .tsx）
   └── 每页自己 useState 管本地 UI 态，用 ③ 或直接调 ①
```

**DTO 与信封**（`api.ts` 实测）：

```ts
export interface ApiEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export type FetchResult<T> =
  | { readonly ok: true;  readonly data: T; readonly durationMs: number; readonly ts: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly detailData?: unknown };
```

**「单层信封」纪律**：后端只包**一层** `{ok,data,error,meta}`，`fetchSuperfish` 负责解包成 `FetchResult`。历史事故 #27 就是因为代理层**二次包裹**导致解包错位。

**错误码是字符串，前端必须按码分支**：`TIMEOUT`、`ABORTED`、`NETWORK_UNREACHABLE`、`HTTP_<status>`、`OWNER_REQUIRED`、`NOT_FOUND`、`DECIDER_IN_USE`、`UNBLOCK_REVISION_REQUIRED` 等。

**⚠️ 现状的三个真实病灶（这是你的重构依据，不是抱怨）**：

| 病灶 | 实测数字 | 说明 |
|---|---:|---|
| **内联样式压倒类名** | `style={{…}}` **1,340 处** / `className=` **821 处** | 设计系统有 104 个 `.sf-*` 类，但页面基本绕开它直接写内联对象 |
| **`fontSize: 16` 机械重复** | **576 处** | 全仓只有 8 种字号：`16`×576、`18`×24、`20`/`22`/`28`×1、`24`×1、`26`×2。**这不像排版层级，像被全局替换过** |
| **状态爆炸** | `useState` **357 处** / `useEffect` **96 处** / `useCallback` **73** / `useMemo` **70** / `useRef` **54** | 最大的两个文件：`BotsFunctionsPage` 47 个 `useState`、`MemoryVaultPage` 32 个、`EvolutionPage` 21 个、`App.tsx` 17 个 |

**取数方式也不统一**（40 个 tsx 里）：

| 方式 | 引用数 | 用在 |
|---|---:|---|
| `fetchSuperfish<T>(path)` 直接调 | 117 | 绝大多数页面与子组件 |
| `superfishApi.xxx()` | 51 | 设置页 4 张卡、`FunctionDraftEditor`、`DualBrainGraphTab`、managed-storage 组件 |
| `useSwrSuperfish` | 21 | 只有 `EvolutionPage`(6)、`MemoryVaultPage`(8)、`SettingsPage`(4) 三页用了 |
| `usePolling` | 19 | 徽标、`ProjectsPage`、`EvolutionPage`、`CorpusBackfillBanner`、`StorageCorpusSection` |
| `useRequestGuard` | 15 | 少数需要防竞态的地方 |
| `useFloatingPopover` | 8 | `NavPopover`、`SfSelect`、`ModelPicker` |

**这意味着**：仓库里**同时存在两套半取数范式**。你重构时要做的不是「再引入第三种」，而是**统一到一种**并说清楚为什么。建议统一到 `useSwrSuperfish` + 直接 `fetchSuperfish`（写操作），因为前者的缓存水合与订阅刷新是首屏 0 ms 的关键。

**顶层加载策略**（`App.tsx:246-310`，这是**必须保留**的性能设计）：

```
refreshCore(silent):
  ① 并行发起 3 个快接口：/health、/overview、/settings/overview（仅首帧需要）
  ② 同时独立发射 /doctor?verifyChain=0&fast=1（慢诊断，不 await）
  ③ 三个快的回来后立刻 setLoading(false) —— 首屏出内容
  ④ doctor 结果异步落地，失败只追加一条「部分指标读取失败」警告，绝不阻塞
```

配套的 `refreshOverviewOnly()`（`App.tsx:238-244`）：子页面写操作成功后只静默刷 `/overview`，**顶栏不灰、health/doctor 不重跑**。这个「轻量回刷」路径必须保留，否则每次改一条数据全屏抖一下。

### 5.6 L1 四个「随手批」触点（最容易踩雷的部分）

`src/client/l1-slots.tsx`（719 行）实现 4 个组件。它们**嵌在 DSH 官方界面里**，所以受限最严：不能假设父容器尺寸、不能全局改样式、主题必须跟随宿主、卸载重建必须能恢复状态。

| # | 组件 | 挂在哪 | 打什么接口 | 关键约束 |
|---:|---|---|---|---|
| 1 | `SuperfishSidebarBadge` | `sidebar.panellist.trailing` | `GET /overview`（**每 30 s**，`usePolling`） | `readyDecisions <= 0` 时返回 `null`。折叠栏（`wide === false`）渲染 7px 圆点，不是数字（不能遮住图标）。带 `aria-label="SuperFish 有 N 条已就绪待拍板决策"` |
| 2 | `SuperfishSessionPanelSection` | `conversation.session.panel.section` | `GET /overview` + `GET /sessions` | 会话切换必须干净重置，不许残留上一个会话的状态 |
| 3 | `SuperfishAssistantCaseTagger` | `conversation.chat.assistant-actions` | `POST /evolution/signals/case-tag` | **状态在虚拟列表里会被卸载**，所以用「模块级 `Map` + `sessionStorage`」双写持久化（key = `sf:case-tag:<sessionId>:<messageId>`），重挂载后恢复 |
| 4 | `SuperfishDecisionCardBody` | `actionCards` 的 `superfish.decision` | `GET` 就绪/酝酿中的决策列表 | 必须严格校验 `ActionCardResult` 形状；终端态（完成/拒绝/超时）都要有明确视觉；`locale: "actionCards"` |

**组件 3 的持久化代码值得单独看一眼**（`l1-slots.tsx:16-51`），因为这是「在别人的虚拟列表里保持状态」的唯一正确做法：

```ts
const taggedCaseMemory = new Map<string, "golden" | "negative">();
// 读：先查内存 Map，再查 sessionStorage，命中后回填 Map
// 写：同时写 Map 与 sessionStorage，写入失败静默（配额/沙箱限制）
```

**你必须遵守的三条**：

1. **不许改这 4 个组件的插槽名、id、order、label**（第 8 章列了确切值）。
2. **不许在 L1 里用 `.sf-*` 里那些假设「面板全屏」的布局类**——它们在侧栏/对话流里会炸。
3. **L1 组件自己内联样式是对的**，不要强行套设计系统类。它们的主题安全靠的是「只用 CSS 变量 + `color: inherit`」，不是靠类名。

### 5.7 i18n 现状：不是 i18n，是「中文标签常量表」

`src/client/i18n-labels.ts` 有 **68 个导出**，命名全部是 `XXX_ZH` 形式：

```ts
PROJECT_TYPE_ZH, PROJECT_STATUS_ZH, MEMORY_KIND_ZH, MEMORY_KIND_LONG_ZH,
SUBJECT_KIND_ZH, SUBJECT_ID_ZH, EFFECT_ZH, DECISION_ZH,
FUNCTION_STATUS_META, FUNCTION_STATUS_ZH, FUNCTION_REVISION_STATUS_META,
FUNCTION_PROPOSAL_KIND_ZH, MEMORY_LINK_REL_ZH, BRAIN_DEPTH_OPTIONS, …
```

**实测结论：全仓没有任何 locale 切换机制。** 搜 `useLocale` / `useTranslation` / `i18next` / `lang=` 全部 0 命中；唯一的 `locale` 字样是 ActionCard 注册里的 `locale: "actionCards"`（那是 DSH 的卡片本地化域，与本仓 i18n 无关）。

**所以**：

- 它是一张**中文语义映射表**：把后端的 `rule` / `lesson` / `golden` / `negative` 这类英文枚举翻译成人话。
- **这是产品要求的一部分**（「100% 自然人话」铁律），不是可选的 i18n 装饰。
- 重构时：**所有 `*_ZH` 的键名与文案都是契约**（用户拍板过的措辞）。你可以重组模块结构，但**不许改文案内容**，也不许把它们塞进组件内部。
- 如果你想要真正的多语言，那是**新需求**，属于 8.3 的灰区，需要人拍板。

### 5.8 错误边界：绝不让前端炸穿宿主

`src/client/index.tsx:59-118`：

```tsx
class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { errorMessage: error instanceof Error ? error.message : String(error) };
  }
  render() {
    if (this.state.errorMessage !== null) {
      return (
        <div role="alert" …>
          <strong>{this.props.label} 渲染失败</strong>
          <div>{this.state.errorMessage}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

function wrap<P extends object>(label: string, Inner: (props: P) => ReactNode) {
  return function Wrapped(props: P) {
    return (
      <PanelErrorBoundary label={`${label}（${PANEL_ID}）`}>
        <Inner {...props} />
      </PanelErrorBoundary>
    );
  };
}
```

**每一个** `slots.register` 的组件都套了 `wrap(...)`（5 个全部）。**这是硬要求**：SuperFish 的渲染错误绝不能把 DSH 外壳打成白屏。

**重构要求**：新的根组件、新的页面壳、新的 Modal/Drawer 容器，都必须能落在某个 `PanelErrorBoundary` 里。你可以把边界做得更细（每页一个、每个危险区块一个），但**不许减少覆盖**。

### 5.9 主题与暗色检测链路（三层信号，按优先级）

`theme.ts:271-285` 的 `detectDshDarkMode()` 判定顺序：

```
① document.body 有 data-ds-dark-theme 属性        → dark
② document.documentElement 的 data-ds-theme-source → "light" / "dark"
③ document.documentElement.style.colorScheme       → "light" / "dark"
④ window.matchMedia("(prefers-color-scheme: dark)") → 系统偏好
⑤ 兜底 → light
```

`App.tsx:190-231` 挂了**三个监听器**保持实时同步：

1. `MutationObserver` 观察 `body[data-ds-dark-theme]`
2. `MutationObserver` 观察 `documentElement[data-ds-theme-source, style]`
3. `matchMedia` 的 `change` 事件（兼容 `addListener` / `addEventListener` 两种 API）

**再加一层用户偏好**：`themeMode` 是 `"auto" | "light" | "dark"`，存在后端 `prefs.themeMode`，首帧从缓存读（`peekSuperfishCache("/settings/overview")?.data.prefs?.themeMode`），最终：

```ts
const palette = resolvePalette(themeMode, hostDark);   // auto 时跟宿主
```

**重构要求**：这条链路已经打磨过（三种宿主信号 + 用户偏好 + 首帧缓存），**不要重写成「只用 prefers-color-scheme」**。DSH 宿主的暗色不是靠系统偏好表达的，是靠 `data-ds-dark-theme` 属性。

---

## 第 6 章 · 设计系统现状

设计系统的**全部权威**在 `src/client/theme.ts`（1,759 行，其中 **1,395 行是一个巨型 CSS 模板字符串** `SCOPED_PANEL_CSS`，从第 365 行到文件末尾）。

一句话概括现有视觉语言：**Mica（云母）+ Liquid Glass（液态玻璃）+ Electronic Precision（电子精密感）**。

### 6.1 `ThemeTokens` 的 41 个字段

`theme.ts:31-79`，`readonly` 接口，两套冻结实现 `LIGHT_TOKENS` / `DARK_TOKENS`（`Object.freeze`）：

| 分组 | 字段 | 数量 |
|---|---|---:|
| 明暗标志 | `dark` | 1 |
| 背景 | `bg` `bgGlowA` `bgGlowB` `bgGlowC` `gridLine` `gridCross` `hatchLine` | 7 |
| 玻璃 | `glassTop` `glassBottom` `glassRim` `glassOuterRing` `glassShadow` `glassSolid` | 6 |
| 表面与描边 | `surface` `surfaceSubtle` `surfaceHover` `surfaceWell` `codeWell` `border` `borderStrong` `hairline` | 8 |
| 文字层级 | `ink` `ink2` `ink3` `inkInv` | 4 |
| 语义色 | `ok` `okSoft` `okBorder` `warn` `warnSoft` `warnBorder` `danger` `dangerSoft` `dangerBorder` | 9 |
| 强调与阴影 | `accent` `accentSoft` `accentBorder` `shadowSm` `shadowMd` | 5 |
| 分区 | `zones: Readonly<Record<ZoneId, ZoneAccent>>` | 1 |
| **合计** | | **41** |

`ZoneAccent`（`theme.ts:22-29`）六个字段：`accent` `accent2` `soft` `line` `rgb`（"R, G, B" 字符串，供 `rgba(var(--sf-zone-rgb), α)` 用）`code`（如 `PRJ.TRACK`）。

### 6.2 CSS 变量族（57 个，精确分类）

`tokensToCssVars(tokens, zone)` 运行时生成 **55 个**，另有 **2 个**由指针处理器动态写入（`--sf-mx` / `--sf-my`）。合计 **57**。

| 族 | 变量 | 数量 | 消费方 |
|---|---|---:|---|
| 背景与网格 | `--sf-bg` `--sf-bg-glow-a/b/c` `--sf-grid-line` `--sf-grid-cross` `--sf-hatch-line` | 7 | `.sf-root` 的多层 `background-image` |
| 指针折射 | `--sf-mx` `--sf-my` | 2 | `.sf-root` 的 `radial-gradient(... at var(--sf-mx) var(--sf-my) ...)` |
| 玻璃拟态 | `--sf-glass-top` `--sf-glass-bottom` `--sf-glass-rim` `--sf-glass-outer` `--sf-glass-shadow` `--sf-glass-solid` | 6 | `.sf-glass` `backdrop-filter` |
| 表面 | `--sf-surface` `--sf-surface-subtle` `--sf-surface-hover` `--sf-surface-well` `--sf-code-well` | 5 | 卡片、货架、代码井 |
| 描边 | `--sf-border` `--sf-border-strong` `--sf-hairline` | 3 | 边框、分隔线、细线 |
| 文字 | `--sf-ink` `--sf-ink-2` `--sf-ink-3` `--sf-ink-inv` | 4 | 三级文字 + 反色 |
| 语义 | `--sf-ok` `--sf-ok-soft` `--sf-ok-border` `--sf-warn(-soft/-border)` `--sf-danger(-soft/-border)` | 9 | 状态二极管、徽标、横幅 |
| 强调（分区） | `--sf-accent` `--sf-accent-2` `--sf-accent-soft` `--sf-accent-border` `--sf-zone-accent` `--sf-zone-accent-2` `--sf-zone-soft` `--sf-zone-line` `--sf-zone-rgb` | 9 | 按钮、进度、焦点环、热区 |
| 阴影 | `--sf-shadow-sm` `--sf-shadow-md` | 2 | 卡片与浮层 |
| 圆角 | `--sf-r-panel`(4px) `--sf-r-ctrl`(3px) `--sf-r-micro`(2px) | 3 | **「微小倒角」纪律** |
| 字体 | `--sf-font-sans` `--sf-font-mono` | 2 | 继承 DSH 的 `--dsh-font-family-text/code` |
| 时长与缓动 | `--sf-dur-fast`(110ms) `--sf-dur`(185ms) `--sf-dur-slow`(280ms) `--sf-ease` `--sf-spring` | 5 | 全局动效 |
| **合计** | | **55 + 2** | |

**注意 `--sf-accent*` 与 `--sf-zone-*` 是同一份值的两个别名**（`theme.ts:334-342`）：`--sf-accent = active.accent`，`--sf-zone-accent = active.accent`。这是历史演进留下的冗余，**重构时可以合并**（属于 8.2 可改）。

**字体走继承**，这是对的做法：

```ts
"--sf-font-sans": "var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, 'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif)",
"--sf-font-mono": "var(--dsh-font-family-code, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",
```

即：**优先跟随宿主字体设置**，取不到才 fallback。**重构时不要写死字体名**，否则用户在 DSH 里换了字体会发现 SuperFish 不跟。

### 6.3 分区强调色机制（这是全站视觉的骨架）

`data-zone` 属性挂在 `.sf-root` 上，随着页签切换变化；每个 zone 一套六元组。亮/暗两套值：

| zone | 页签 | 亮色 `accent` | 暗色 `accent` | `code` |
|---|---|---|---|---|
| `warroom` | 项目跟进 | `#1D5BFF` | `#60A5FA` | `PRJ.TRACK` |
| `brain` | 知识记忆 | `#4F46E5` | `#818CF8` | `MEM.CORTEX` |
| `beings` | BOT角色 | `#0891B2` | `#22D3EE` | `BOT.ENTITY` |
| `evolution` | 进化 | `#059669` | `#34D399` | `EVO.KERNEL` |
| `system` | 设置 | `#334155` | `#94A3B8` | `SYS.CONFIG` |

**机制**：`tokensToCssVars(palette, zone)` 把「当前 zone 的强调色」写进 `--sf-accent*` 与 `--sf-zone-*`，同时 `--sf-zone-rgb` 以 `"29, 91, 255"` 形式供 `rgba()` 组合透明色。所以**换页签 = 换整套强调色 = 连背景光晕都换**，而中性表面与语义色**不变**。

**这是个好设计，必须保留**：它让五个页面「一眼能分清」，又不破坏一致性。你若改成「每页自己定义一个主题对象」，就丢了单点控制。

`ZONE_LABELS`（`theme.ts:263-269`）是 zone → 中文标签，与 `CONSOLE_TABS[].label` **重复定义**（一处 `warroom: "项目跟进"`，另一处 `label: "项目跟进"`）。这是重复真相源，重构时应合并（8.2 可改）。

### 6.4 明暗双套：两套完整冻结令牌

- `LIGHT_TOKENS`：`bg #F0F5FC`（冷白）、`surface #FFFFFF`、`ink #0A1222`、`accent #1D5BFF`
- `DARK_TOKENS`：`bg #060B16`（近黑蓝）、`surface #10192D`、`ink #F2F6FF`、`accent #60A5FA`

**两套都是 `Object.freeze` 的完整对象**（不是增量覆盖）。这意味着**新增一个令牌必须在两套里都加**，否则 TypeScript 立刻报缺字段——这是个好约束，保留它。

### 6.5 玻璃拟态与背景层：三层叠加

`.sf-root` 的 `background-image` 是**六层渐变叠加**（`theme.ts:382-390`）：

```css
background-image:
  radial-gradient(520px circle at var(--sf-mx,22%) var(--sf-my,12%), rgba(var(--sf-zone-rgb),0.14), transparent 64%),  /* ① 指针光晕 */
  radial-gradient(640px 420px at 4% -8%,   rgba(var(--sf-zone-rgb),0.15), transparent 60%),                        /* ② 左上角光 */
  radial-gradient(540px 380px at 96% 6%,   var(--sf-bg-glow-b),           transparent 58%),                        /* ③ 右上光 */
  radial-gradient(600px 420px at 56% 108%, var(--sf-bg-glow-c),           transparent 60%),                        /* ④ 底部光 */
  linear-gradient(var(--sf-grid-line) 1px, transparent 1px),                                                       /* ⑤ 24px 横向网格 */
  linear-gradient(90deg, var(--sf-grid-line) 1px, transparent 1px);                                                /* ⑥ 24px 纵向网格 */
background-size: 100% 100%, 100% 100%, 100% 100%, 100% 100%, 24px 24px, 24px 24px;
```

再叠三个独立图层：

| 图层 | 类名 | 内容 |
|---|---|---|
| 遥测容器 | `.sf-bg-telemetry` | `inset: 56px 0 30px 0`，`pointer-events: none`，`z-index: 0` |
| 十字网格 | `.sf-bg-crossgrid` | `120px × 120px` 的 `radial-gradient` 圆点，`opacity: 0.9` |
| 代码余量 | `.sf-bg-code-margin` | 10px 等宽字体，`opacity: 0.16`，左上/右下两处假代码坐标 |
| 环境鲸鱼 | `AmbientWhale` | 半调点阵鲸鱼，一次性入场动画 |

左上角的假代码是硬编码在 JSX 里的（`App.tsx:434-439`）：

```
0x00  SF.OS//KERNEL
0x18  MEM.GRAPH.DUAL
0x30  SYNC::ACTIVE
```

右下角：

```
ZONE::PRJ.TRACK
HASH.CHAIN::OK
```

**这是刻意的「电子精密感」装饰**，不是真实数据。**但有个真实风险**：`HASH.CHAIN::OK` 是写死的，即使哈希链校验失败也显示 OK。这在「不能欺骗用户」的产品纪律下是个缺陷。**重构时应把它接到真实的 `doctor` 结果上，或改成明显是装饰的中性文案。**（这一条我列进 8.2 可改并标注理由。）

**指针折射的实现**（`App.tsx:150-163`，值得学习的性能技巧）：

```ts
const handlePointerMove = useCallback((e) => {
  const el = rootRef.current;
  if (!el || rafRef.current !== null) return;        // 已有 rAF 在排队 → 直接丢事件
  const rect = el.getBoundingClientRect();
  const x = Math.round(e.clientX - rect.left);
  const y = Math.round(e.clientY - rect.top);
  rafRef.current = window.requestAnimationFrame(() => {
    rafRef.current = null;
    rootRef.current?.style.setProperty("--sf-mx", `${x}px`);
    rootRef.current?.style.setProperty("--sf-my", `${y}px`);
  });
}, []);
```

**React 完全不重渲染**，只改两个 CSS 变量。这个模式必须保留——如果你改成 `useState` 存坐标，每次鼠标动都会重渲染整个面板，性能直接毁掉。

### 6.6 动效现状

| 项 | 值 | 出处 |
|---|---|---|
| 快 | `110ms` | `--sf-dur-fast` |
| 常规 | `185ms` | `--sf-dur` |
| 慢 | `280ms` | `--sf-dur-slow` |
| 标准缓动 | `cubic-bezier(0.22, 1, 0.36, 1)` | `--sf-ease`（快出慢入） |
| 弹性缓动 | `cubic-bezier(0.34, 1.35, 0.64, 1)` | `--sf-spring`（过冲） |
| 导航展开 | `40ms` 悬停延迟 / `220ms` 收起容错 | `App.tsx:378,384`（JS 定时器，非 CSS） |
| 弱动效分支 | 存在，但**只有 3 个文件** | `theme.ts`（2 处，1 处是 `@media (prefers-reduced-motion: reduce)`）、`AmbientWhale.tsx`、`whale/renderer.ts` |

**弱动效覆盖薄**是真实缺陷：全站 `transition` / `animation` 声明远多于那 3 处覆盖。**重构时必须把 `prefers-reduced-motion` 提到与暗色主题同等的完成度**（每一条位移/缩放/模糊都要有降级）。

### 6.7 响应式现状：6 个断点，全是「塌成单列」

`theme.ts` 里只有 6 条宽度媒体查询 + 1 条弱动效媒体查询：

| 行号 | 规则 |
|---:|---|
| 866 | `@media (max-width: 720px)` |
| 1010 | `@media (max-width: 820px) { .sf-brain-grid { grid-template-columns: minmax(0, 1fr); } }` |
| 1012 | `@media (max-width: 860px) { .sf-split { grid-template-columns: minmax(0, 1fr); } }` |
| 1153 | `@media (max-width: 840px)` |
| 1283 | `@media (max-width: 820px)` |
| 1304 | `@media (max-width: 820px)` |
| 1752 | `@media (prefers-reduced-motion: reduce)` |

**问题**：断点值不统一（720/820/820/840/820/860），语义混乱；且策略都是「双列 → 单列」，**没有真正的窄屏信息架构降级**（比如把表格变卡片、把工具栏收进溢出菜单）。

**历史教训**（`docs/06` 错题 #17）：旧仓验证窄屏时，预览壳自己写死了 `#frame { width: 1440px }`，工程师连改四轮 CSS 都看不到变化，三次截图字节数分毫不差都是 `57,788 B`。**你验窄屏时，必须先测 `window.innerWidth` / 容器 `clientWidth` / `scrollWidth` 三个数值，证明视口真的变窄了，再看视觉。**

### 6.8 类库现状（104 个 `.sf-*` 类，4 个疑似未引用）

分类（按 `theme.ts` 里的分节注释）：

| 分节 | 起始行 | 内容 |
|---|---:|---|
| Root Mica Canvas + 指针折射 + 双尺度网格 | 366 | `.sf-root` `.sf-bg-*` |
| 顶部 Mica 导航栏 | 423 | `.sf-topbar` `.sf-brand` `.sf-nav*`（**注：主界面已无顶栏，见下**） |
| 底部电子遥测条（24px） | 590 | `.sf-statusbar` `.sf-db-pill` `.sf-db-pill` |
| 液态玻璃面板 | 623 | `.sf-glass` `.sf-card` `.sf-well` |
| 排版与电子坐标 | 735 | `.sf-mono` `.sf-num` `.sf-coord` `.sf-tech-head` |
| 状态二极管与四段电量条 | 759 | `.sf-led` `.sf-track-4` `.sf-track-seg` |
| 按钮（3px 微小倒角） | 822 | `.sf-btn` `.sf-btn-primary/-ghost/-danger/-sm/-soft` |
| 输入框与玻璃下拉 | 929 | `.sf-input` `.sf-textarea` `.sf-select-*` |
| 交互语法（InlineEdit / Confirm / Modal） | 1014 | `.sf-inline-edit-btn` `.sf-confirm-*` `.sf-modal-*` |
| 共享布局与双脑网格 | 1140 | `.sf-grid-2/3/4` `.sf-brain-grid` `.sf-split` `.sf-kpi-*` |
| 项目指挥台布局（1040×780 原生） | 1237 | `.sf-proj-*` `.sf-deck-*` |
| 全幅仪表盘（零盒中盒） | 1392 | `.sf-deck-shell` `.sf-rack-slot` `.sf-lane-*` |
| 浮层导航（portal 到 body） | 1616 | `.sf-navpop*` |
| 环境鲸鱼 | 1840 | `.sf-ambient-whale*` |

**实测可疑未引用**（`theme.ts` 定义了但 40 个 tsx 里搜不到类名字符串）：快照时 104 个类中 **4 个**：

```
.sf-btn-ink  .sf-container  .sf-grid-4  .sf-split
```

（快照早期版本是 19 个，包含 `.sf-topbar` / `.sf-nav-item` / `.sf-brand*` —— 说明**前面的重构已经把顶栏类清掉了**，`App.tsx` 里也确实没有顶栏。）

**这是给你的一条明确指令**：`theme.ts` 的 1,395 行 CSS 里有**已经废弃的整节**（顶栏导航已被「左缘热区 + 浮层」取代）。**先把死 CSS 清干净，再谈重设计**——否则你会在一堆幽灵类名上做设计决策。

复核命令（只读）：

```bash
cd /d I:\app\dsh-superfish
node -e "const fs=require('fs'),p=require('path');const b='src/client';const w=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?w(p.join(d,e.name)):[p.join(d,e.name)]);const f=w(b);const th=fs.readFileSync(p.join(b,'theme.ts'),'utf8');const def=[...new Set(th.match(/\.sf-[a-z0-9-]+/g)||[])];const o=f.filter(x=>!x.endsWith('theme.ts')).map(x=>fs.readFileSync(x,'utf8'));console.log('defined',def.length,'unused',def.filter(c=>!o.some(t=>t.includes(c.slice(1)))).join(' '))"
```

---

## 第 7 章 · 后端数据面速览（你只读，别改）

你不需要懂后端实现，但你必须知道**数据从哪来、有多少、慢在哪**，否则你设计不出正确的加载态。

### 7.1 三库 + 17 份迁移

| 库 | 文件 | schema 版本 | 迁移数 | 存什么 |
|---|---|---:|---:|---|
| `control` | `control.sqlite` | **v8** | 8 | 项目、工作线、目标、BOT、职能、审批、审计、事件哈希链、注意力、执行器、策略、设置 |
| `memory` | `memory.sqlite` | **v6** | 6 | 记忆条目、准入、共享、认知图谱、知识库文档与版本、FTS5 全文检索 |
| `corpus` | `corpus.sqlite` | **v4** | 3 | 实时语料分段、摄入令牌、访问日志、冷热分层分卷 |

迁移文件实际清单（`src/storage/migrations/**`，构建时复制到 `lib/migrations/`）：

```
control/0001_v21_control.sql                     34,514 B
control/0002_v22_project_governance.sql           6,022 B
control/0003_v23_hardening.sql                    1,123 B
control/0004_v24_project_roles_and_steering.sql   6,044 B
control/0005_v25_corpus_governance.sql            4,764 B
control/0006_v25_memory_consolidate.sql           2,049 B
control/0007_v26_perf_indexes.sql                 2,497 B
control/0008_v27_scorecard_governance.sql         3,446 B
memory/0001_v21_memory.sql                       18,176 B
memory/0002_v23_memory_hardening.sql              1,163 B
memory/0003_v24_memory_sharing.sql                  410 B
memory/0004_v25_memory_provenance_vault_loc.sql   1,276 B
memory/0005_v25_cognitive_graph.sql               2,290 B
memory/0006_v26_perf_indexes.sql                  1,534 B
corpus/0001_v21_corpus.sql                        3,144 B
corpus/0003_v3_corpus_realtime_tiered.sql         5,853 B
corpus/0004_v26_perf_indexes.sql                  2,223 B
```

注意 `corpus` **没有 0002**（历史空缺，不要「修复」它——迁移是按 `user_version` 递增执行的，补一个 0002 会打乱所有已部署实例）。

数据目录解析顺序（`src/host/index.ts:481-495`）：`config.dataDir` → `SUPERFISH_DATA_DIR` → `$DSH_HOME/../.dsh-data/superfish` → `~/.dsh/../.dsh-data/superfish` → `~/.dsh-data/superfish`。

### 7.2 领域层 26 个文件（你只需要知道谁大）

| 文件 | 体积 | 职责 | 与前端的关系 |
|---|---:|---|---|
| `domain/engine.ts` | **300 KB** | 同步引擎总装。`SuperfishEngine` 一个类承载几乎所有领域方法 | 所有接口的最终执行者；它慢=接口慢 |
| `domain/storage-port.ts` | 48 KB | 编译期 `Pick` 窄化端口（`EngineForPanel` / `EngineForTools`） | 决定哪些方法**能**被 HTTP 调到 |
| `domain/project-governance.ts` | 33 KB | 项目治理、岗位、工作线、推进小组 | 项目页的全部数据 |
| `domain/bots-functions.ts` | 25 KB | BOT × 职能二元本体 | BOT 页 |
| `domain/projects.ts` | 22 KB | 项目聚合、`computeHonestProgress`（诚实进度） | 项目进度条 |
| `domain/corpus-v3.ts` | 20 KB | 语料 V3 分层 | 设置→存储语料 |
| `domain/executors-policy.ts` | 19 KB | 六层策略 + 执行器命令白名单 + `HUMAN_GATED_CAPABILITIES` | 人门判定 |
| `domain/admission-gates.ts` | 13 KB | 四门记分卡：`structure` / `size` / `replay` / `no_regression` | 进化页的 `not_run` 状态来源 |
| `domain/decision-evolution.ts` | 27 KB | 熟件呈批、人话故事卡、品味剖析 | 进化页卡片 |
| `domain/timeline.ts` | 5.7 KB | 官方 Timeline 只读聚合 | 项目页任务进度 |
| `domain/function-scorecard.ts` | 8 KB | 效用评分、无退化对比（`MIN_SAMPLES_FOR_SCORE = 3`） | 记分卡读数 |
| 其余 15 个 | — | 哈希链、哈希标定、ID、脱敏、路径、frontmatter、图谱、在场、检索、存储位置、类型、vault 推送 | 按需 |

**关键洞察**：`engine.ts` 单文件 300 KB 是**接口延迟的主要来源**。所以前端必须有真加载态，不能假设「本地面板所以快」。

### 7.3 存储层 19 个文件（谁在写库）

| 文件 | 体积 | 职责 |
|---|---:|---|
| `m3-memory-vault-store.ts` | 157 KB | 记忆 + 知识库（最大） |
| `m4-decision-evolution-store.ts` | 115 KB | 决策与进化 |
| `corpus-v3-store.ts` | 104 KB | 语料 V3 |
| `m1-projects-store.ts` | 95 KB | 项目 |
| `storage-location-manager.ts` | 89 KB | 存储迁移与对账 |
| `m2-bots-functions-store.ts` | 83 KB | BOT 与职能 |
| `sqlite-storage.ts` | 63 KB | 存储门面 |
| `etl-from-frozen.ts` | 45 KB | 从冻结旧仓只读导入 |
| `m1-governance-store.ts` 等 | — | 治理、注意力、执行器策略 |
| `sqlite-engine.ts` | 16 KB | **全仓唯一** `import "node:sqlite"` 处 |
| `versioned-file-store.ts` | 11 KB | 唯一文件版本化原语（乐观锁） |
| `migrator.ts` | 12 KB | 迁移执行器（按 `user_version` 递增） |
| `dir-lock.ts` 等 | — | 目录锁、共享助手 |

### 7.4 路由：11 个模块，10 个 domain handler

`panel-routes.ts`（285 行）是**瘦调度器**，它自己只内联 3 条路由（`/health`、`/overview`、`/doctor`、`/bots/brief`），其余按顺序委托：

```ts
const DOMAIN_ROUTES = [
  tryHandleGovernanceRoute,          // governance-routes.ts（21 KB，岗位/目标提案/推进小组）
  tryHandleProjectsRoutes,           // routes/projects-routes.ts（16.8 KB）
  tryHandleSessionsRoomsRoutes,      // routes/sessions-rooms-routes.ts（5.6 KB）
  tryHandleBotsFunctionsRoutes,      // routes/bots-functions-routes.ts（20.7 KB）
  tryHandleMemoryVaultRoutes,        // routes/memory-vault-routes.ts（16.4 KB）
  tryHandleEvolutionAnalysisRoutes,  // routes/evolution-analysis-routes.ts（13.9 KB）
  tryHandleSettingsExecutorsRoutes,  // routes/settings-executors-routes.ts（15.3 KB）
  tryHandleAttentionRoutes,          // routes/attention-routes.ts（4.2 KB）
  tryHandleCorpusStorageRoutes,      // routes/corpus-storage-routes.ts（17.8 KB）
];
// 另有 corpus-ingest-routes.ts（11.4 KB）在 owner gate 之前单独挂载（Bearer/HMAC 认证）
```

**端点族实测清单见附录 B**（57 个静态路径 + 若干模板路径）。

### 7.5 DTO 约定：单层信封 + 稳定字段名

**成功**：

```json
{ "ok": true, "data": { … }, "error": null, "meta": { "ts": "2026-12-14T…Z", "durationMs": 3 } }
```

**失败**：

```json
{ "ok": false, "data": null, "error": { "code": "OWNER_REQUIRED", "message": "…" }, "meta": { … } }
```

三条前端要知道的：

1. **HTTP 状态码也会非 200**（400 / 403 / 404 / 413 / 500），`fetchSuperfish` 已统一处理：非 `res.ok` 或 `parsed.ok !== true` 或 `data === undefined` 都算失败。
2. **`data` 可能是 `null`**（成功但空）。`fetchSuperfish` 把 `data === undefined` 判失败，但 `null` 会让你拿到 `ok:true, data:null` —— **类型上 T 通常不允许 null，所以不要写 `data!`，要写显式判空。**
3. **`meta.durationMs` 是宿主侧真实耗时**，前端把它显示在卡片角上（这是「电子精密感」的正当用法，也是排障利器）。

### 7.6 权限门（前端必须理解，不能替代）

```ts
// route-helpers.ts
export const DEFAULT_PANEL_API_PREFIX = "/superfish/api";
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function isVerifiedHumanOwner(peer, allowLocalOwner) {
  return peer?.principal?.kind === "owner";
}
```

- **`safeService` / `isVerifiedHumanOwner` 全仓唯一收口**，严禁任何地方通过 `actorId.startsWith("human:")` 猜人类身份。
- 非 owner 访问写端点 → `403 OWNER_REQUIRED`。
- `POST /corpus/ingest`、`POST /corpus/im-webhook/:ch` 走 Bearer / HMAC，**在 owner gate 之前**（外部 AI 上报语料用）。
- `POST /delegation/plan` 是**唯一**免 owner 的只读 POST。

### 7.7 21 个原生工具（宿主侧，前端不调用它们，但要会在 UI 里解释它们）

前端**不通过工具调用数据**（那是 AI 的面），但设置页/进化页要**向人解释「哪只 BOT 有哪些能力」**，所以你必须认得这 21 个名字。7 个工具域：

| 域 | 工具 |
|---|---|
| 项目治理 | `superfish_manage_project` `superfish_get_project_roster` `superfish_assign_project_role` `superfish_bind_project_root` `superfish_propose_goal_change` `superfish_patrol_project` |
| 岗位与工作线 | `superfish_post_steering` `superfish_read_steering` |
| 会话编排 | `superfish_session_list` `superfish_session_status` `superfish_session_spawn` `superfish_session_wake` `superfish_spawn_project_session` |
| 分级提问裁决 | `superfish_answer_question` `superfish_escalate_question` |
| 统一通知 | `superfish_notify` |
| 语料检索与上报 | `superfish_search_corpus` `superfish_ingest_corpus_turn` `superfish_pull_analysis_batch` `superfish_report_analysis_batch` |
| 记忆写入 | `superfish_remember` |

**零注册 `team_*`**（那是官方 Agent Team 的）。这条在 `verify:boundary` 与 `host-upgrade-check` 双重保护下。

**核对命令**（只读，确认 21 个一个不少）：

```bash
cd /d I:\app\dsh-superfish
node -e "const fs=require('fs'),p=require('path');const w=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?w(p.join(d,e.name)):[p.join(d,e.name)]);const s=new Set();for(const f of w('src')){const t=fs.readFileSync(f,'utf8');for(const m of t.matchAll(/\"(superfish_[a-z0-9_]+)\"/g))s.add(m[1]);}console.log('count='+s.size);console.log([...s].sort().join('\n'))"
```

---

## 第 8 章 · 重构任务边界（可改 / 不可改）

这一章是**合同**。8.1 里的每一条，改一个字就是违约。

### 8.1 不可改清单（18 条，逐条带验证方式）

| # | 不可改项 | 确切值 | 为什么 | 怎么验 |
|---:|---|---|---|---|
| 1 | 5 个插槽名 | `main`、`sidebar.panellist`、`sidebar.panellist.trailing`、`conversation.session.panel.section`、`conversation.chat.assistant-actions` | DSH 只提供这些名字。写错 → `slot "x" is not declared` | grep `slots.inject(` 仍是 5 处 |
| 2 | 插槽 id/key | `key: "superfish"`；`id: "superfish"`；`id: "superfish"`；`id: "superfish-context"`；`id: "superfish-case-tag"` | 宿主按 id 去重与排序 | 同上 |
| 3 | `PANEL_ID` / `PANEL_RAIL_ORDER` / `PANEL_LABEL` | `"superfish"` / `30` / `"SuperFish"` | 图标位置与面板标识；改 order 会与别的插件抢位 | grep 三个常量 |
| 4 | 两个插槽的 `order` | `sidebar.panellist` = 30；`conversation.session.panel.section` = 40；`conversation.chat.assistant-actions` = 30 | 官方排序契约 | 同上 |
| 5 | `conversation.session.panel.section` 的 `label` 形态 | **函数** `() => "SuperFish 上下文"` | 官方该插槽要 lazy label；传字符串会类型错 | 同上 |
| 6 | `/superfish/api` 前缀 | `DEFAULT_PANEL_API_PREFIX = "/superfish/api"` | 前端所有 fetch 的基址；改了全站白屏 | grep `DEFAULT_PANEL_API_PREFIX` |
| 7 | 全部端点路径与方法 | 见附录 B | 后端契约，前端只是消费者 | 附录 B 逐条 |
| 8 | 21 个工具名 | 见附录 C | 同作用域重名会抛错；改名等于废掉已发布能力 | 第 7.7 节命令 |
| 9 | `cordis.patch.yml` 的 `id` + `name` 规则 | `- insert:` 下必须有 `id: superfish` **且** `name: dsh-superfish` | 只有 `id` 的行会被当无名重定义，插件 132 ms 后被 dispose | `verify:boundary` 规则 8 |
| 10 | `ctx.tools` 用法 | 只能 `ctx.tools.get/getAll`，不许解构 | 丢 `this` 会炸 `callRoot` | `verify:boundary` 规则 5 |
| 11 | ErrorBoundary 包裹 | 每个 `register` 的组件都在 `wrap()` 里 | 渲染错误不许炸穿 DSH 外壳 | grep `wrap(` 仍是 5 处 |
| 12 | Keep-Alive 性能特性 | `visitedTabs` + `display` 切换 + 每页 `isActive` | 切页 0 ms 重绘是已交付的性能承诺 | 附录 A 清单第 3 节 |
| 13 | 首帧缓存水合 | `peekSuperfishCache` 同步初始化 state | 从对话返回时零闪烁 | grep `peekSuperfishCache` |
| 14 | `refreshCore` 的「快三件套 + 独立 doctor」 | `/health` `/overview` `/settings/overview` 并行 + doctor 不 await | 慢诊断不许阻塞首屏 | 读 `App.tsx` 的 `refreshCore` |
| 15 | i18n 文案键与文案内容 | 68 个 `*_ZH` 与 `*_META` | 用户拍板过的「人话」措辞 | grep `i18n-labels` |
| 16 | 无障碍与键盘可达性 | `role` / `aria-*` / `tabIndex` / `onKeyDown` / `isImeComposing` 守卫 / `:focus-visible` 焦点环 | 已交付的可达性；且热区是唯一导航入口，键盘不能丢 | 5.4 节清单 |
| 17 | 暗色与弱动效分支 | `detectDshDarkMode()` 三层信号 + `prefers-reduced-motion` | 宿主暗色不靠系统偏好表达 | 5.9 / 6.6 节 |
| 18 | 两跳溯源抽屉 | `ProvenanceDrawer`（423 行）必须存在且可从检索/图谱/记忆/职能到达 | 唯一承诺判据 2 的 UI 载体 | grep `ProvenanceDrawer` |

**关于第 6、7 条的一个补充**：`api.ts` 里的 **DTO 字段名**也属于契约（`projects` / `memories` / `vaultDocs` / `readyDecisions` / `bots` 等）。历史事故 #27 就是因为「`outcomes` 拿 `project.key` 滤 `outcome.project_id`」这种字段名漂移，静默产生空列表。**如果你觉得某个字段名烂，那是后端的事，不是你的。**

### 8.2 可改清单（这才是你的工作面）

| # | 可改项 | 现状 | 建议方向 |
|---:|---|---|---|
| 1 | **`SCOPED_PANEL_CSS` 的 1,395 行内嵌 CSS** | 一个模板字符串塞在 `theme.ts` 里 | 拆成独立 `.css` 文件并用构建期内联，或拆成多个语义化模板常量；**必须先删死类** |
| 2 | **1,340 处内联 `style={{}}`** | 页面绕开设计系统 | 提炼成组件属性 / 语义化类 / 布局原语 |
| 3 | **576 处 `fontSize: 16`** | 形同未分级的排版 | 建立真实字号阶梯（如 11/12/13/14/16/20/28），并把 `16` 降为正文基准 |
| 4 | **两套半取数范式** | `fetchSuperfish` 直调 117 / `superfishApi` 51 / `useSwrSuperfish` 21 | 统一到「读用 `useSwrSuperfish`，写用 `fetchSuperfish`/`superfishApi`」 |
| 5 | **357 个 `useState` 散落** | `BotsFunctionsPage` 一页 47 个 | 按「域状态 / 请求态 / 表单态 / 交互态」四类收敛；大页面拆文件 |
| 6 | **巨型页面文件** | `BotsFunctionsPage` 2,425 行、`EvolutionPage` 2,017 行、`MemoryVaultPage` 1,855 行 | 拆成 `<Page>Shell` + 若干 `<Section>`，每节 ≤ 400 行 |
| 7 | **`--sf-accent*` 与 `--sf-zone-*` 冗余别名** | 9 个变量里 6 个是别名 | 合并为一套，保留 `--sf-zone-*`（语义更准） |
| 8 | **`ZONE_LABELS` 与 `CONSOLE_TABS[].label` 重复** | 两处都是中文页签名 | 单一真相源（建议 `CONSOLE_TABS` 为源，`ZONE_LABELS` 从它派生） |
| 9 | **`--sf-topbar` 等死 CSS 整节** | 主界面已无顶栏 | 整节删除，减少认知负担 |
| 10 | **断点值不统一** | 720/820/820/840/820/860 | 收敛为 3–4 个语义断点，并加真正的窄屏降级 |
| 11 | **弱动效覆盖薄** | 只 3 个文件 | 每条位移/模糊/缩放都给 `prefers-reduced-motion` 降级 |
| 12 | **`HASH.CHAIN::OK` 硬编码装饰** | 假数据，会误导 | 接真实 doctor 结果，或改成明显中性的装饰文案 |
| 13 | **组件库 `Primitives.tsx` 的 16 个导出** | `Badge` `StatusDot` `CoordTag` `ElectronicTrack4` `SfInlineEdit` `SfConfirmAction` `SfGlassModal` `SfGlassDrawer` `MetricCard` `SectionHeader` `ErrorBanner` `NoticeBanner` `LinearProgressBar` … | 重新梳理职责，补空态/骨架/错误态原语 |
| 14 | **导航分组顺序不一致** | `CONSOLE_TABS` 与 `TOOL_NAV_IDS` 顺序不同 | 统一，或保留但从数据结构派生 |
| 15 | 文件组织 | `pages/` `components/` 按层混放 | 按 feature 收拢（如 `features/projects/…`），但**必须同步更新 boundary 检查的路径假设**（它按 `src/client` 这一层判，子目录随便） |

### 8.3 灰区：动手前必须问人（不要自己拍）

这些不是「技术上做不到」，而是**产品/授权决策**。遇到就停下来，把问题写清楚交给负责人，**不要自行决定**：

| 灰区 | 为什么必须问 |
|---|---|
| **要不要做代码分割 / 多 chunk** | 涉及 `__ModuleLoader__` 是否支持多模块，**未验证**；贸然上会白屏 |
| **要不要引入真正的 i18n（多语言）** | 是新增产品能力，不是重构；涉及文案审校与「100% 人话」纪律 |
| **要不要改五页签的名字或增删页签** | 五页是用户拍板的结构，改名属于产品变更 |
| **要不要改 L1 的四个触点形态** | 它们是「随手批」产品承诺的载体，改形态可能破坏「零切屏心流」 |
| **Font / 字号基准要不要整体下调** | `fontSize: 16` 是有人刻意全局替换的，可能是**可读性决策**（尤其对中老年用户）；下调前必须确认 |
| **配色是否允许偏离现有 zone 语义** | zone 强调色与页签语义绑定，大改会影响「一眼分清」 |
| **是否允许引入第三方 UI 库 / CSS-in-JS** | 涉及体积（单 bundle 已 1.2 MB）、离线可用性、宿主 CSP；且 `verify:boundary` 会拦 `@deepseek-ai/dsh-client-ui-primitives`，其他库要单独评估 |
| **是否允许把 Mica/玻璃拟态换成别的视觉语言** | 这是产品审美决策，不是技术决策 |

### 8.4 边界门禁会抓你什么（9 条规则，写代码前先读）

`scripts/boundary-check.mjs` 扫描 `src/**` 全部 `.ts/.tsx`，命中任一即 FAIL：

| # | 规则 | 触发条件 | 对你的实际约束 |
|---:|---|---|---|
| 1 | `domain-purity` | `src/domain/**` import `@deepseek-ai/*`、`node:sqlite`、`node:http(s)`、`react`、`../host/…` | 与你无关（别碰） |
| 2 | `storage-purity` | `src/storage/**` import `@deepseek-ai/*`、`react`、`../host|client/…` | 与你无关（别碰） |
| 3 | `single-sqlite-entry` | 除 `src/storage/sqlite-engine.ts` 外任何文件 import `node:sqlite` | 你在 client 里写 `import "node:sqlite"` 会同时违反 #3 和 #4 |
| 4 | **`client-purity`** | `src/client/**` import `node:*`、`dsh-client-ui-primitives`、`../storage/…`、`../host/…` | **主要约束**：只能用浏览器 API + 相对路径 import 自己人 |
| 5 | **`client-no-color-mix`** | `src/client/**` 出现过 `color-mix(`（注释已剥离） | **不许用 CSS `color-mix()`**，必须在 TS 里算色 |
| 6 | `no-detached-tools-this` | `src/host|app/**` 里 `{…getAll|get…} = ctx.tools` | 与你无关 |
| 7 | `weight-not-in-scheduler` | worker/scheduler 文件出现 `progress_weight` | 与你无关 |
| 8 | `engine-for-tools-privilege` | `EngineForTools` 出现 `approve`/`reject`/`updatePolicy`/`runBackup` 等 | 与你无关 |
| 9 | **`patch-explicit-name`** | `cordis.patch.yml` 有 `id: superfish` 但无 `name: dsh-superfish` | 别碰那个文件 |
| — | **`no-hardcoded-drive-path`** | `src/**` 出现 `X:\app\` 或 `X:\Users\` | **不许在任何源文件里写死盘符**（包括注释里的示例） |

**特别提醒 `client-purity` 的隐坑**：它用的正则是 `/(^|\/)(storage|host)\//`。所以 `import { x } from "../storage/foo.ts"` 会命中，而 `import { x } from "./mystorage/foo.ts"` **不会**（因为 `mystorage` 后面不是 `/` 紧跟）。**不要依赖这个漏洞**，它的存在只是为了让检查简单，不是许可。

---

## 第 9 章 · 验收标准与自检命令

### 9.1 四道门（按顺序，不许跳）

```bash
cd /d I:\app\dsh-superfish

# 门 1 · 类型（0 error 才叫过）
npm run typecheck
#   期望：{"status":"PASS","tscVersion":"…","errors":0}
#   失败：{"status":"FAIL","errors":N,"diagnostics":[…30 条]}  ← 看 diagnostics

# 门 2 · 边界（9 条规则）
npm run verify:boundary
#   期望：{"status":"PASS","filesChecked":N,"violations":0}
#   失败：{"status":"FAIL","count":N,"violations":[{"file","rule","detail"}]}

# 门 3 · 构建 + 产物指纹
npm run build
#   期望最后几行：✓ copied 17 SQL migrations… / ✓ build-stamp.json written: src N files / … B → abcd… / 产物检查 PASS
#   注意：build 内部会自动跑 build-artifact-check.mjs

# 门 4 · 全套 37 项（双运行时）
npm run verify:all
#   期望最后一行：✓ verify-all PASSED (37/37 gates green)
#   若显示 21/21 → Electron Node 没找到，验证不完整（见 3.3）
```

**顺序的道理**：类型门最便宜（秒级），边界门次之，构建门中等，全套门最贵。**先便宜的后贵的**，否则你会在一个 `tsc` 错上等 10 分钟的全套门禁。

### 9.2 重构完成后必须复核的清单

**A. 必须由脚本/肉眼确认「没破」的（这些破了就是事故）**

| # | 复核项 | 怎么查 | 通过标准 |
|---:|---|---|---|
| 1 | 5 个插槽仍注册 | 读 `index.tsx` 或跑预览看 `window.__sfRegisteredSlots` | 至少含 `main`、`sidebar.panellist`、`sidebar.panellist.trailing`、`conversation.session.panel.section`、`conversation.chat.assistant-actions` |
| 2 | `PANEL_ID`/`order`/`label` 未变 | `grep -n "PANEL_" src/client/index.tsx` | 三行原样 |
| 3 | ErrorBoundary 仍包 5 个组件 | `grep -c "wrap(" src/client/index.tsx` | ≥ 5 |
| 4 | Keep-Alive 三件套 | 读 `App.tsx`：`visitedTabs` + `display` + 每页 `isActive` | 5 个页签全部满足 |
| 5 | 首帧缓存水合 | `grep -n "peekSuperfishCache" src/client/App.tsx` | 出现在 `useState` 初始化器里 |
| 6 | `refreshCore` 仍是「快三件套 + 独立 doctor」 | 读 `refreshCore` 函数体 | `doctorPromise` 不在 `Promise.all` 里被 await |
| 7 | 21 个工具名 | 第 7.7 节命令 | `count=21` |
| 8 | 端点路径未变 | 附录 B 逐条对照 | 全部存在 |
| 9 | 溯源抽屉可达 | 点搜索结果 / 图谱节点 / 记忆条目 / 职能版本 | 都打开 `ProvenanceDrawer` |
| 10 | i18n 文案未改 | `git diff src/client/i18n-labels.ts` | 若只改结构不改文案，值部分零 diff |
| 11 | 无硬编码盘符 | `grep -rn "I:\\\\\|C:\\\\" src/client` | 0 命中 |
| 12 | 无 `color-mix` | `grep -rn "color-mix" src/client` | 0 命中 |
| 13 | 构建指纹一致 | 3.4 节命令 | `MATCH=true` |

**B. 必须由人在真机上确认的（脚本验不了）**

| # | 复核项 | 通过标准 |
|---:|---|---|
| 1 | 宿主重启后插件没被摘除 | 插件管理页 `dsh-superfish` 无红色「异常」角标；启动日志 132 ms 后无 dispose |
| 2 | 左栏图标可见可点 | 有 SuperFish 图标，点开是五页控制台 |
| 3 | 五页都能打开 | 每页有内容、无 ErrorBoundary 红框 |
| 4 | 切页无闪烁 | 在已访问页签间来回切，无白屏/骨架闪 |
| 5 | 暗色/亮色都对 | DSH 切主题，SuperFish 跟随；文字不糊、对比度够 |
| 6 | 键盘可达 | Tab 能到左缘热区，`Enter`/`Space` 展开导航，方向键/回车能选页签 |
| 7 | 中文输入法不误触 | 在输入框里打中文，按空格组词不会触发导航/提交 |
| 8 | 窄屏不横向溢出 | 窗口拉到约 820px，无横向滚动条、无文字被裁 |
| 9 | 弱动效生效 | 系统开启「减少动态效果」后，无大幅位移/模糊动画 |
| 10 | L1 四触点 | 侧栏角标（有待决项时）、右侧会话上下文卡、消息旁标例、ActionCard 都能出现并响应 |

### 9.3 最容易回归的 6 个点（历史高频）

1. **切页闪烁**：把 Keep-Alive 改成条件渲染，或让 `isActive` 失效 → 切页重新 fetch。
2. **首屏灰屏**：把 `refreshCore` 改成 await doctor → 首屏等慢诊断。
3. **暗色错乱**：把 `detectDshDarkMode` 简化成只用 `prefers-color-scheme` → 宿主切主题不跟随。
4. **L1 消失**：改了插槽 id / 把 `label` 从函数改成字符串 → 组件的注册被拒或排序错。
5. **输入法误触**：删掉 `isImeComposing` 守卫 → 中文组词按空格触发快捷键。
6. **类型塌陷**：把 `CONSOLE_TABS` 的 `as const` 去掉 → 一堆 `id as ConsoleTabId` 编译失败。

---

## 第 10 章 · 编码与环境纪律

### 10.1 文件编码与行尾

| 文件类型 | 编码 | 行尾 | 额外要求 |
|---|---|---|---|
| `.ts` `.tsx` `.json` `.md` `.sql` `.yml` | **UTF-8 无 BOM** | **LF** | 本仓库基准 |
| `.ps1` | **UTF-8 with BOM**（`EF BB BF`） | CRLF | 含中文的 `.ps1` 无 BOM 会被 PS 5.1 按 GBK 解码，中文字符串串位吃掉右括号 |
| `.cmd` `.bat` | ANSI 或 UTF-8 | **必须 CRLF** | 纯 LF 会让 `%~dp0` 静默展开为空 |

**你交付的是 `.ts`/`.tsx`，所以：UTF-8 无 BOM + LF。** 别让编辑器自动加 BOM 或转 CRLF。

**校验命令**（读前 3 字节）：

```bash
node -e "const b=require('fs').readFileSync('src/client/theme.ts');console.log('bom='+(b[0]===0xEF&&b[1]===0xBB&&b[2]===0xBF),'crlf='+b.includes(Buffer.from('\r\n')))"
# 期望：bom=false crlf=false
```

### 10.2 绝对禁令

| 禁令 | 后果 | 为什么 |
|---|---|---|
| **`pnpm install` / `npm install` / `yarn`**（任何位置，尤其 `profiles`） | 清空宿主 300+ 条 `@deepseek-ai/*` junction 锚点 | 本机 DSH 用收敛的单目录 junction 架构，`profiles/node_modules` **不是**可重装的缓存目录。2026-09-30 真实事故 |
| **`git add -A` / `git add .`** | 把 `lib/`、`.tmp/`、临时预览数据一起提交 | 仓库有 `.gitignore`，但 `-A` 会绕过你的判断；逐个 `git add <path>` |
| **在冻结仓 `I:\app\superfish` 上跑任何写命令** | 破坏「冻结仓 0 字节改动」铁律 | 该仓永久只读。只读 Git 命令也必须带 `GIT_OPTIONAL_LOCKS=0` 与 `--no-optional-locks` |
| **明文凭证**（API Key、Bearer Token、私钥）写进代码/注释/测试夹具/文档 | 触发工作区 `workspace_doctor.py` 的 `P6.credential_redline` 红线 | 示例一律写 `sk-<REDACTED>`、`Bearer <REDACTED_TOKEN>` |
| **手改 `lib/**`** | 下次构建被覆盖，且指纹对不上 | `lib/` 是生成物 |
| **改 `tsconfig.json` 的 `strict`** | 掩盖类型问题，且不在你的授权范围内 | 严格模式是质量底线 |
| **改 `package.json` / `cordis.patch.yml` / `tsdown.config.ts`** | 契约违约 | 见第 8 章 |

### 10.3 Git 纪律

```bash
cd /d I:\app\dsh-superfish
git branch --show-current        # 提交前先确认在预期分支，不要提交到别人的工作分支
git status --porcelain           # 逐条看过再 add
git add src/client/theme.ts      # 逐个文件，或按目录 src/client/
git diff --cached --stat         # 确认没有意外文件
```

**提交前核**：

1. 当前分支是你该在的分支（并行重构时尤其重要——这个仓此刻就有别的会话在改）。
2. `git status` 里没有 `lib/`（除非你就是要提交产物，那要问人）。
3. 没有 `node_modules`、没有预览数据目录。
4. `CODEX-FRONTEND-BRIEF.md` 本身**不要**提交（它是给你看的交接文档，不是仓库资产；除非负责人明确要求）。

### 10.4 构建指纹一致性（再强调一次）

```
改 src  → 必须 npm run build → build-stamp 更新 → 才允许跑门禁
不改 src 但改了文档/配置 → 指纹不变 → 无需重建
```

**如果 `verify:artifacts` 报指纹不一致**，只有三种可能：① 你改了 `src` 没重建；② 别人改了 `src`；③ `lib/` 被手改过。**不要**用「重新写一个 stamp」的方式绕过——那是伪造证据。

### 10.5 上下文与效率纪律（给 AI 代理的话）

- **不要读 `components/whale/breachAtlasData.ts`**：253 KB base64，14 行，纯点阵数据。打开它等于烧掉你的上下文窗口。
- **不要整文件读 `api.ts`（2,199 行）**：它 90% 是 DTO interface。要看某个接口，用 `grep -n "接口名" src/client/api.ts` 定位行号再局部读。
- **不要整文件读 `pages/BotsFunctionsPage.tsx`（2,425 行）**：先 `grep -n "function \|const .* = useCallback"` 拿骨架，再按需读段。
- **改前先 `grep`，不要靠猜**。这个仓库的注释密度很高，很多「为什么要这样」已经写在注释里了（尤其 `App.tsx` 顶部 23 行、`cache.ts` 顶部 15 行、`index.tsx` 顶部 8 行——**先读注释块再读代码**）。

---

## 第 11 章 · 已知坑与反模式

以下全部来自 `I:\app\DSH-Home\workspace\superfish-工作区\docs\06-工程验收纪律与血泪错题本.md`（37 条真实事故，分 8 个故障域）。我筛出**与前端/构建/宿主相关**的，每条给出「事故 → 根因 → 你必须怎么做」。

### 11.1 前端类（直接会踩）

#### 坑 F1 · React 缺 `key` 串项目草稿（错题 #27）

**事故**：`<GoalBlock>` 未传 `key={projectKey}`。切换项目时 `useState` 保留**前一个项目**的草稿和旧 `base_sha256`，保存时误覆盖别的项目，或莫名 409。

**根因**：编辑态挂在组件实例上，而组件实例由 React 按位置复用。

**你必须怎么做**：

- 任何「带编辑草稿 / 带乐观锁 `base_sha256` / 带局部选中态」的组件，**只要它的身份随外部 id 变化，就必须 `key={id}`**。
- 现存代码里 `pages/projects/GoalBlock.tsx` 由 `ProjectsPage` 渲染——**重构时检查它的 key**，并检查你新写的所有「按 id 切换的编辑面板」。
- 配套：保存成功后必须**刷新两个来源**（列表 + 详情），否则 UI 显示旧值。历史缺陷正是「保存成功但只刷了一处」。

#### 坑 F2 · `formatProgress` 封顶口径不一致（错题 #27）

**事故**：`formatProgress(0.996)` 算成 `100%`，而 `ringPercent` 封顶 `99%`。同一份数据在文案和圆环上显示两个数字。

**根因**：两个函数各自实现封顶，没共用。

**你必须怎么做**：**一个数字只能有一个格式化函数**。如果要显示「接近完成但未完成」，用 `99%` 且加「≈」或「进行中」，不要一处 100% 一处 99%。`pages/projects/ProgressBars.tsx` 里的 `HonestProgressBar` 是参考实现。

#### 坑 F3 · 假环境锁死宽度，白查四轮（错题 #17）

**事故**：预览壳 `#frame { width: 1440px }`，无论浏览器窗口缩到多窄，面板永远看到 1440px。工程师连改四轮 CSS，三次截图字节数分毫不差（都是 `57,788 B`）。

**你必须怎么做**：验窄屏时**先打印三个数**：

```js
console.log({
  viewport: window.innerWidth,
  container: document.querySelector('#root').clientWidth,
  scroll: document.documentElement.scrollWidth,
});
```

三个数没变窄，你改的 CSS 根本没生效——别再改第五轮。**如果连续两次截图字节数完全相同，先怀疑夹具，不要怀疑 CSS。**

#### 坑 F4 · `includes("@media")` 被注释喂饱（错题 #18）

**事故**：一条判据 `PANEL_CSS.includes("@media")` 恒 PASS，而 CSS 里**一个 `@media` 块都没有**——因为文件顶部的中文注释里恰好写了「为什么用 @media 而不是容器查询」。

**你必须怎么做**：任何对源码/`CSS` 做静态特征断言，**第一步剥注释**，符号匹配加词边界 `\b`，并校验结构（如 `@media (...) { ... }` 块内真有声明）。而且**为「注释里有目标词、正文没有 → 必须判 false」写一条自证用例**。

同类事故：`host-upgrade-check` 的 `includes("register")` 被同文件里的 `registerUpgrade` 前缀假匹配喂饱——所以现在契约检查全部加了 `\b`。

#### 坑 F5 · 中文输入法组词触发快捷键（隐性高频）

**事故**：用户在输入框里打中文，用空格确认候选词，结果触发了「展开导航」或「提交表单」。

**你现在必须保留的防线**：`src/client/utils/keyboard.ts` 的 `isImeComposing(e)`：

```ts
export function isImeComposing(e: KeyboardEventLike): boolean {
  // 检测 e.isComposing / e.keyCode === 229 等信号
}
```

`App.tsx` 用了 2 处（Cmd+K 与热区键盘）；全仓 12 个文件有 `onKeyDown`。**任何新的键盘处理都必须先调它。**

### 11.2 构建/工具链类

#### 坑 B1 · `tsdown` 不校验类型，构建成功 ≠ 代码正确（错题 #04）

**事故**：往承重插件 `apply()` 第一行手插一句 `joinPath(tmpdir(), ...)`，但顶部只 import 了 `dirname`。`tsdown` 只打包不校验，构建 `EXIT 0`。重启 DSH 后首行抛 `ReferenceError`，1,228 个会话中 **1,204 个开场即报错瘫痪**。

**你必须怎么做**：

- **`npm run build` 绿 ≠ 代码对**。任何构建后都要跑 `npm run typecheck`。
- 别往正在服役的代码里「顺手塞一行试试」。

#### 坑 B2 · 在错的运行时上验证（错题 #24 的延伸）

**事故**：系统 Node 全绿，真机（Electron Node `v24.22.3`）启动炸。

**你必须怎么做**：`npm run verify:all` 必须看到 **37/37**，不是 21/21。看到 21 就说明 Electron Node 没找到。

#### 坑 B3 · `cordis:include` 与裸 `id` 双杀（错题 #01 / #02 / #07）

**事故 A**：`cordis.patch.yml` 写只有 `- id: superfish` 没有 `name:` 的行 → 被当无名重定义 → **装上 132 ms 后 dispose 永久摘除，界面毫无报错**。
**事故 B**：在顶层直接写 `- id/name` 而没包进 `- insert:` → 顶层语义是「覆盖已有节点」，新插件被静默忽略。
**事故 C**：`cordis:include` 嵌套预设 → 准入器直接 `disabled: true`。

**你必须怎么做**：**别碰 `cordis.patch.yml`**。如果你真的需要改（比如加新配置项），规则是：必须在 `- insert:` 数组下、必须同时写 `id` 与 `name`、多文件补丁走 `package.json` 的数组形式。

#### 坑 B4 · PowerShell 5.1 的两个编码陷阱（错题 #19 / #20）

**事故 A**：`Get-ChildItem -Path $dir -Include "*.ts"`（无 `-Recurse`、`-Path` 不以 `\*` 结尾）**静默返回 0 个对象**。后面跟 `foreach` 断言「所有文件无违规」，0 次循环 = 「全部通过」= 致命假绿。
**事故 B**：`(Get-Content file.md).Count` 对 2,986 行的 UTF-8 文档数出 2,287 行（少算 700 行！），因为某些三字节汉字的末字节 + `0x0A` 在 GBK 解码器眼里拼成了一个双字节字符，LF 被吞。而 `>` 重定向默认输出 **UTF-16LE**。

**你在做统计时会踩到这个**（我自己写本文时就用 `Measure-Object -Line` 数错过一轮：它不数空行，`App.tsx` 少数 22 行）。

**你必须怎么做**：

- 数文件、数行、搜内容，用 **Node**（`fs.readdirSync` / `readFileSync('utf8')` / `split('\n')`），**不要**用 `Get-ChildItem -Include` 和 `Get-Content`。
- 如果非要在 `.ps1` 里筛文件，用 `-Filter "*.ts"`，并且**任何遍历型判据先断言 `scannedCount > 0`**。
- 写业务文件不要用 PowerShell `>`，在 Node/Python 内部写盘。

### 11.3 宿主/分层类（会撞门禁的）

#### 坑 H1 · 宿主半边读 `ctx.slots` 把后半段全短路（错题 #05）

**事故**：左栏能看到图标、能进面板壳子，但 4 个工具全没注册、`/superfish/api/*` 全 404，启动日志一片空白。

**根因**：`slots` 只存在于浏览器端。在已激活的 Cordis fiber 上裸读未 `inject` 的属性，Proxy 直接 `throw`，`apply()` 后半段（工具注册、路由挂载）全部不执行——**而客户端 `lib/client.js` 独立加载，所以界面照样装上了**，造成致命假象。

**你必须怎么做**：牢记物理边界。**你在 `src/client/**` 里写代码，只许用浏览器 API 与 `fetch`。** 任何「要不要在客户端里读点什么」的念头，答案都是「通过 `/superfish/api` 拿」。

#### 坑 H2 · 解构宿主服务方法丢 `this`（错题 #24）

**事故**：`const fn = tools.getAll; fn(scope)` → `TypeError: Cannot read properties of undefined (reading 'callRoot')`。

**根因**：`ToolsService.get/getAll` 内部第一行 `this.callRoot(...)`。

**你必须怎么做**：你大概率不会碰到（你不写宿主代码）。但如果你的重构引入了任何「把对象方法提出来单独传」的写法，**注意 `this` 绑定**。前端最常见的同类错误是把 `superfishApi` 的方法解构出来传：

```ts
// ❌ 如果 superfishApi 的方法内部用了 this
const { getCorpusOverview } = superfishApi;
// ✅ 现状是安全的（工厂返回的对象字面量方法不依赖 this），但别赌
superfishApi.getCorpusOverview();
```

#### 坑 H3 · `GraphQL` 式的双重信封（错题 #27）

**事故**：代理层二次包裹响应信封，前端解包错位，所有列表变空但无报错。

**你必须怎么做**：**只有一个信封层**。如果你在重构里引入了「适配层」把 `FetchResult` 再包一层，那就是踩坑。要加行为（重试、埋点、日志），用**不改形状**的方式（透传 `FetchResult`）。

### 11.4 验收纪律类（判断「是否真的做完了」）

#### 坑 V1 · 四态必须诚实分开（铁律 3）

`ok` / `warn` / `skip` / `unjudgeable` **绝不许混同**。特别是：

- 「宿主没重启，所以 live 状态未知」→ 必须标 **`unjudgeable`** + 给取证命令。
- 绝不拿「进程外单测全绿」冒充「桌面端真机已生效」。

#### 坑 V2 · 不锁易过期的绝对计数（铁律 6）

**事故**：判据里写死「必须有 21 个工具」「必须有 37 项门禁」，正常演进加了一个工具就红一片，然后有人为了消红去改判据，最后判据失去意义。

**你必须怎么做**：写自检时锚定「`EXIT 0` + `FAIL 0` + 核心基线不退化」，而不是硬编码会增长的计数。本文给的数字是**快照参考**，不是判据阈值。

#### 坑 V3 · 读数必须带时空锚点（铁律 6）

任何验收报告必须写：**as-of 时间戳 + cwd + git commit + 运行时版本**。缺一个，这份报告三个月后就没法用了。

---

## 第 12 章 · 附录

### 附录 A · 前端 54 文件职责表

> **数据口径**：`2026-12-14T18:38+08:00` 实测（Node `fs.readFileSync().length` 字节 / 按 `\n` 切行）。
> **优先级说明**：**P0** = 重构主战场（体量大或承载核心契约）；**P1** = 需要重做视觉但逻辑简单；**P2** = 小幅调整；**P3** = 基本不动。
> **表格会漂移**：若你盘上文件数不是 54，请用第 1 章那条命令重取，并重新评估优先级。

| 文件 | 字节 | 行 | 职责 | 优先级 |
|---|---:|---:|---|:--:|
| `App.tsx` | 25,783 | 662 | 主面板外壳：五页签、Keep-Alive、导航热区、主题解析、顶层取数 | **P0** |
| `api.ts` | 72,310 | 2,199 | 浏览器侧 API 客户端：120+ DTO + `fetchSuperfish` + 35 方法门面 | **P0（只读，不改契约）** |
| `cache.ts` | 14,664 | 330 | 模块级 SWR 缓存、在飞去重、超时/新鲜度策略、写后失效、`uiMemory` | **P0** |
| `theme.ts` | 52,367 | 1,759 | 设计系统：41 字段令牌 ×2 套、57 CSS 变量、104 类库（1,395 行内嵌 CSS） | **P0** |
| `index.tsx` | 6,549 | 213 | 客户端入口：5 插槽 + 1 ActionCard 注册、ErrorBoundary、`apply(ctx)` | **P0（契约面）** |
| `l1-slots.tsx` | 23,521 | 719 | L1 四触点：侧栏角标 / 会话上下文 / 案例标注 / 决策卡 | **P0（契约面）** |
| `i18n-labels.ts` | 29,307 | 750 | 68 个中文标签常量表（不是 i18n 框架） | **P1（结构可动，文案不许改）** |
| `components/Primitives.tsx` | 17,535 | 575 | 原子组件 16 个：`Badge` `StatusDot` `CoordTag` `ElectronicTrack4` `SfInlineEdit` `SfConfirmAction` `SfGlassModal` `SfGlassDrawer` `MetricCard` `SectionHeader` `ErrorBanner` `NoticeBanner` `LinearProgressBar` … | **P0** |
| `components/ProvenanceDrawer.tsx` | 18,368 | 423 | 两跳溯源抽屉（唯一承诺判据 2 的载体） | **P1（视觉可改，能力不许丢）** |
| `components/CommandPalette.tsx` | 8,019 | 190 | `Cmd/Ctrl+K` 联合检索面板 | **P1** |
| `components/NavPopover.tsx` | 8,122 | 245 | 浮层导航 + 5 个图标导出（`IconProjects` 等） | **P1** |
| `components/SfSelect.tsx` | 5,969 | 179 | 自定义玻璃下拉（含 `useFloatingPopover`） | **P1** |
| `components/ModelPicker.tsx` | 16,932 | 467 | 模型选择器 + `resolveModelDisplayInfo` | **P1** |
| `components/Icons.tsx` | 3,376 | 133 | `SuperfishBrandMark` + 4 个图标 | **P2（品牌标志慎动）** |
| `components/AmbientWhale.tsx` | 5,674 | 139 | 环境鲸鱼绑定（含 `WHALE_CONTROL_SELECTOR`、`useDualPixelWhale`） | **P2** |
| `components/managed-storage/CorpusBackfillBanner.tsx` | 7,104 | 206 | 语料回填进度横幅（`usePolling`） | **P2** |
| `components/managed-storage/MissingVaultDocsPanel.tsx` | 5,938 | 151 | 缺失知识库文档的恢复/确认删除面板 | **P1（涉及人门措辞）** |
| `components/whale/artwork.ts` | 2,287 | 62 | 鲸鱼 SVG 路径数据 + `WHALE_ATLAS` | **P3** |
| `components/whale/breachAtlasData.ts` | 253,063 | 14 | 253 KB base64 点阵数据（**别读**） | **P3** |
| `components/whale/codeFill.ts` | 5,036 | 120 | 点阵填充算法 | **P3** |
| `components/whale/renderer.ts` | 19,495 | 581 | Canvas 双鲸鱼渲染器（540 行，含 reduced-motion 分支） | **P2** |
| `hooks/useSwrSuperfish.ts` | 7,888 | 212 | 声明式取数：缓存水合 + 订阅刷新 + 竞态检查 | **P0（数据层核心）** |
| `hooks/usePolling.ts` | 2,646 | 93 | 定时轮询（`enabled` gate） | **P1** |
| `hooks/useRequestGuard.ts` | 2,063 | 70 | 请求序号守卫，防旧响应覆盖新响应 | **P1** |
| `hooks/useFloatingPopover.ts` | 5,486 | 189 | 浮层定位 + 视口翻转 | **P1** |
| `utils/format.ts` | 1,557 | 47 | `formatIso` / `formatBytes` | **P2** |
| `utils/keyboard.ts` | 1,625 | 56 | `isImeComposing` + `createEnterHandler` | **P0（能力不许丢）** |
| `pages/ProjectsPage.tsx` | 41,130 | 844 | 项目跟进主页：列表 + 详情 + 工作线 + 推进小组 + 4 个 `*SeqRef` 防竞态 | **P0** |
| `pages/projects/SteeringConsole.tsx` | 31,044 | 754 | 推进小组发言控制台 | **P0** |
| `pages/projects/ProjectManageDrawer.tsx` | 34,099 | 781 | 项目管理抽屉（17 处 fetch，7 个 tab） | **P0** |
| `pages/projects/ProjectRosterBar.tsx` | 15,452 | 411 | 岗位花名册条 | **P1** |
| `pages/projects/GoalBlock.tsx` | 8,617 | 221 | 项目目标块（**注意 `key={projectKey}`**，见坑 F1） | **P0（有历史缺陷）** |
| `pages/projects/GoalProposalBanner.tsx` | 9,622 | 224 | 目标变更提案横幅 | **P1** |
| `pages/projects/QuestionTicketCard.tsx` | 7,617 | 179 | 执行提问单卡片（答/升级） | **P1** |
| `pages/projects/ProgressBars.tsx` | 3,739 | 81 | `HonestProgressBar` + `TimelineBar` | **P0（诚实进度不许改语义）** |
| `pages/MemoryVaultPage.tsx` | 76,270 | 1,855 | 知识记忆主页：知识库树 + 记忆列表 + 双脑图谱 + 摄入 | **P0** |
| `pages/memory/graph/BrainGraphPane.tsx` | 33,024 | 904 | 单侧大脑图谱（力导向） | **P1** |
| `pages/memory/graph/DualBrainGraphTab.tsx` | 6,869 | 175 | 双脑对照 tab 壳 | **P1** |
| `pages/BotsFunctionsPage.tsx` | 112,006 | 2,425 | BOT 与职能主页（**最大文件，47 个 `useState`**） | **P0（首要拆分对象）** |
| `pages/bots/FunctionDraftEditor.tsx` | 42,092 | 997 | 职能修订草案编辑器（`superfishApi` 9 处） | **P0** |
| `pages/EvolutionPage.tsx` | 85,504 | 2,017 | 进化主页：熟件呈批 + 待决项 + 信号 + 记分卡 | **P0** |
| `pages/SettingsPage.tsx` | 25,428 | 648 | 设置主页：7 分组 + 内层 Keep-Alive | **P0** |
| `pages/settings/ExecutorsSection.tsx` | 13,277 | 306 | 执行器配置 | **P1** |
| `pages/settings/ModelsBudgetSection.tsx` | 14,254 | 343 | 模型与预算 | **P1** |
| `pages/settings/PoliciesSection.tsx` | 11,773 | 306 | 策略与授权 | **P1（涉及人门解释）** |
| `pages/settings/HealthBackupSection.tsx` | 14,486 | 301 | 健康检查与备份 | **P1** |
| `pages/settings/StorageCorpusSection.tsx` | 5,835 | 153 | 存储与语料容器（`usePolling` 4 处） | **P2** |
| `pages/settings/PrefsSection.tsx` | 4,181 | 96 | 偏好设置（主题模式） | **P2** |
| `pages/settings/AuditsSection.tsx` | 3,037 | 73 | 审计流水 | **P2** |
| `pages/settings/AboutSection.tsx` | 5,274 | 129 | 关于 | **P2** |
| `pages/settings/corpus-storage/StorageRelocationCard.tsx` | 26,248 | 566 | 存储迁移卡（preflight → start → 轮询 job） | **P1** |
| `pages/settings/corpus-storage/CorpusTokensAuditCard.tsx` | 14,032 | 328 | 语料摄入令牌与访问审计 | **P1** |
| `pages/settings/corpus-storage/CorpusAdaptersCard.tsx` | 10,353 | 230 | 语料适配器配置 | **P1** |
| `pages/settings/corpus-storage/StorageTieringCard.tsx` | 11,847 | 256 | 冷热分层配置 | **P1** |
| **合计 54 个文件** | **1,289,794** | **26,387** | | |

**按体积分布的观察**（帮你决定先动谁）：

| 档 | 文件数 | 占比 | 判断 |
|---|---:|---:|---|
| > 100 KB | 1（`breachAtlasData` 253 KB 纯数据） | 20% | 数据，不动 |
| 40–115 KB | 5（`Bots` `Evolution` `Memory` `api` `theme`） | — | **主战场** |
| 20–40 KB | 8 | — | 次战场 |
| < 10 KB | 24 | — | 快速通刷 |

**真正的代码量（排除 253 KB 数据）** ≈ 1.04 MB。其中 `api.ts`（72 KB）与 `i18n-labels.ts`（29 KB）是**契约/文案**，不该大改；所以**实际可重写的设计代码 ≈ 940 KB / 约 23,000 行**。

### 附录 B · 接口端点族清单

> 来源：`src/client/api.ts`（35 个 `superfishApi` 方法）+ 全客户端 `fetchSuperfish` 调用点 + 宿主侧 `panel-routes.ts` / `governance-routes.ts` / `routes/*.ts` 实测。全部挂在 **`/superfish/api`** 之下。
> 标 **★** 的是前端高频使用；标 **⚑** 的是写端点（需要 owner）。

| 族 | 端点 | 方法 | 说明 |
|---|---|---|---|
| **核心诊断** | `/health` ★ | GET | 三库健康 + 宿主服务快照 + 工具探针（**唯一豁免 owner 门禁**，30 s TTL） |
| | `/overview` ★ | GET | 全站计数：`projects`/`memories`/`vaultDocs`/`bots`/`readyDecisions` |
| | `/doctor` ★ | GET | 系统体检。`?fast=1` 快速（15 s 缓存）/ `?verifyChain=1` 全量校验哈希链 |
| **项目** | `/projects` ★ | GET / POST ⚑ | 列表 / 新建 |
| | `/projects/:id` ★ | GET / PATCH ⚑ / DELETE ⚑ | 详情 / 改 / 删 |
| | `/projects/:id/root` | PATCH ⚑ | 绑根目录 |
| | `/projects/:id/roots` | POST ⚑ / DELETE ⚑ | 加/删根目录 |
| | `/projects/:id/streams` | POST ⚑ / PATCH ⚑ / DELETE ⚑ | 工作线增删改 |
| | `/projects/:id/governance` | PATCH ⚑ | 治理配置 |
| | `/projects/:id/key-results` | POST ⚑ | 关键成果 |
| | `/key-results/:id` | DELETE ⚑ | 删关键成果 |
| | `/projects/:id/patrol` | GET | 巡视报告 |
| | `/projects/:id/goal` | POST ⚑ | 目标提案 |
| | `/projects/:id/roster` ★ | GET | 岗位花名册 |
| | `/projects/:id/memberships` | POST ⚑ / DELETE ⚑ / PATCH ⚑ | 岗位成员 |
| | `/projects/:id/goal-proposals` | GET / POST ⚑ / PATCH ⚑ | 目标变更提案 |
| | `/projects/:id/steering` + `/steering/post` ⚑ | GET / POST | 推进小组消息 |
| **提问** | `/questions` | GET | 待答提问单 |
| | `/questions/:id/answer` ⚑ | POST | 作答 |
| | `/questions/:id/escalate` ⚑ | POST | 升级 |
| | `/docs/:id/content` | GET | 文档正文（含 `base_sha256`） |
| **会话/房间** | `/sessions` ★ | GET | 会话列表（`?unassigned=1` 过滤） |
| | `/sessions/sync` ⚑ | POST | 同步宿主会话 |
| | `/sessions/:id/claim` ⚑ / `unclaim` ⚑ / `bot` ⚑ | POST | 认领/释放/绑 BOT |
| | `/presence` | GET | 在场看板 |
| | `/rooms` ★ | GET / POST ⚑ | 广播房间 |
| | `/rooms/:id/messages` ★ | GET / POST ⚑ | 房间消息 |
| **BOT/职能** | `/bots` ★ | GET / POST ⚑ | 列表 / 新建 |
| | `/bots/brief` ★ | GET | BOT 简表（60 s stale，项目页用） |
| | `/bots/:id` | GET | 详情 |
| | `/bots/:id/sessions` / `/memories` | GET | 该 BOT 的会话 / 记忆 |
| | `/bots/:id/version` | PATCH ⚑ | 版本 |
| | `/bots/:id/flagship` ⚑ / `writer` ⚑ | POST | 设旗舰 / 绑写者 |
| | `/bots/:id/avoid` | POST ⚑ / DELETE ⚑ | 禁忌红线（**不可逆人门**） |
| | `/functions` ★ | GET / POST ⚑ | 职能列表 / 新建 |
| | `/functions/:id` | GET / PATCH ⚑ / POST ⚑ | 详情 / 改 / 动作 |
| | `/functions/:id/export` | GET | 导出职能包 |
| | `/functions/:id/revisions` ★ | GET / POST ⚑ | 修订版本 |
| | `/functions/revisions/:id` ★ | GET / PATCH ⚑ | 修订详情 / 改 |
| | `/functions/revisions/:id/submit` ⚑ | POST | 提交审 |
| | `/functions/revisions/:id/publish` ⚑ | POST | **发布（人门 #3）** |
| | `/functions/:id/cases` | POST ⚑ | 案例 |
| | `/functions/import` ⚑ / `/functions/merge` ⚑ | POST | 导入 / 合并 |
| | `/functions/:id/draft-ai` ⚑ | POST | AI 起草（入队异步任务） |
| | `/delegation/plan` | POST | **唯一免 owner 的只读 POST** |
| **记忆/知识** | `/search` ★ | GET | 三路联合检索（`?q=&limit=`） |
| | `/provenance/:kind/:id` ★ | GET | 两跳溯源图 |
| | `/memories` ★ | GET / POST ⚑ | 记忆列表 / 写入 |
| | `/memories/links` ⚑ | POST | 记忆关联 |
| | `/memories/:id/visibility` | PATCH ⚑ | 可见性 |
| | `/memories/:id/forget` ⚑ | POST | **永久遗忘（人门 #5）** |
| | `/vault/docs` ★ | GET | 知识库文档列表 |
| | `/vault/docs/:id` ★ | GET / PATCH ⚑ | 文档详情 / 改 |
| | `/vault/broken-links` | GET | 断链 |
| | `/vault/batches` | GET | 导入批次 |
| | `/vault/ingest` ⚑ | POST | 批量摄入 |
| | `/vault/tags` | GET | 标签统计 |
| | `/inject/preview` ⚑ | POST | 注入包预览 |
| | `/push/evaluate` ⚑ | POST | 推送评估 |
| **图谱** | `/graph/dual-brain` ★ | GET | 双脑图谱（60 s stale） |
| | `/graph/backfill-tags` ⚑ / `/graph/build-links` ⚑ | POST | 标签回填 / 语义连边 |
| **进化/分析** | `/evolution/inbox` ★ | GET | 进化收件箱（10 s stale） |
| | `/evolution/proposals` ⚑ | POST | 提案 |
| | `/evolution/proposals/:id/decide` ⚑ | POST | 裁决 |
| | `/evolution/signals/case-tag` ⚑ | POST | 案例标注（L1 用） |
| | `/evolution/tasks` | GET | AI 任务队列 |
| | `/evolution/tasks/enqueue` ⚑ / `tick` ⚑ | POST | 入队 / 手动 tick |
| | `/approvals/:id/decide` ⚑ | POST | **通用审批人门 #1** |
| | `/analysis/overview` ★ | GET | 分析总览 |
| | `/analysis/batches/pull` ★ / `run` ⚑ | POST | 拉批 / 跑批 |
| | `/analysis/batches/:id/...` | POST | 批次操作 |
| **设置** | `/llm/models` ★ | GET | 模型目录（120 s stale，最长） |
| | `/settings/overview` ★ | GET | 设置总览（含 `prefs.themeMode`） |
| | `/settings/prefs` ⚑ | POST | 偏好 |
| | `/settings/budget` ⚑ | POST | 预算 |
| | `/settings/deciders` ⚑ | POST / GET | 决策器 |
| | `/settings/deciders/:id` ⚑ | DELETE | 删决策器（在用时 409 `DECIDER_IN_USE`） |
| | `/executors` ★ | GET / POST ⚑ | 执行器 |
| | `/executors/:id` ⚑ | DELETE | 删 |
| | `/executors/:id/probe` ⚑ / `dispatch` ⚑ | POST | 探活 / 派活（长任务 45 s） |
| | `/policies` ★ | GET / POST ⚑ | 策略 |
| | `/policies/:id` ⚑ | DELETE / POST `revoke` | 删 / 撤销 |
| | `/policies/evaluate` ⚑ | POST | 策略评估（**故意不在只读白名单**，会写审计） |
| | `/backup/run` ⚑ | POST | 备份（长任务） |
| | `/flagship/apply-preset` ⚑ | POST | 应用旗舰预设 |
| **通知/注意力** | `/attention` ★ | GET | 注意力队列 |
| | `/attention/:id/ack` ⚑ / `dismiss` ⚑ | POST | 确认 / 忽略 |
| | `/notify` ⚑ | POST | 统一通知（外发走人门） |
| **语料** | `/corpus/overview` ★ | GET | 语料总览 |
| | `/corpus/backfill/trigger` ⚑ | POST | 触发回填 |
| | `/corpus/adapters/:id` ⚑ | POST | 适配器配置 |
| | `/corpus/tiering` ⚑ | POST | 分层配置（`action: fold_tools` / `roll_volume`） |
| | `/corpus/tokens` ★ | GET / POST ⚑ | 摄入令牌 |
| | `/corpus/tokens/:id` ⚑ | DELETE | 吊销 |
| | `/corpus/access-logs` | GET | 访问审计 |
| | `/corpus/sessions/:host/:sessionId` ⚑ | DELETE | 删会话语料 |
| | `/corpus/ingest` | POST | **外部 AI 上报（Bearer/HMAC，在 owner 门禁之前）** |
| | `/corpus/im-webhook/:ch` | POST | 即时通讯 webhook |
| **存储** | `/storage/locations` ★ | GET | 存储位置总览 |
| | `/storage/relocate/preflight` ⚑ | POST | 迁移预检 |
| | `/storage/relocate/start` ⚑ | POST | 启动迁移（长任务） |
| | `/storage/relocate/jobs/:id` ★ | GET | 迁移进度轮询 |
| | `/storage/reconcile` ⚑ | GET（写！） | 磁盘对账（`?force=1` 跳过缓存；**声明 GET 但会写**） |
| | `/storage/vault/missing/:docId/restore` ⚑ | POST | 恢复缺失文档 |
| | `/storage/vault/missing/:docId/confirm-delete` ⚑ | POST | 确认删除 |
| | `/storage/vault/rebind-root` ⚑ | POST | 重绑根目录 |
| **破坏性意向** | `/destructive-intents` | GET / POST ⚑ | **建行即 pending，只有人能推进（人门 #7）** |
| | `/destructive-intents/:id/decide` ⚑ | POST | 人裁决 |

**三个必须注意的接口怪癖**：

1. **`GET /storage/reconcile` 会写盘**（它刷新对账报告缓存）。所以它虽然声明为 GET，但被 `cache.ts` 归为「长任务」（45 s 超时），且**不应该被自动轮询**。
2. **`/doctor?verifyChain=1` 要遍历全事件哈希链**，可能几十秒。**只允许人手动点「校验」时调用**，绝不许首屏或定时调用。
3. **`/backup/run`、`/storage/relocate/start`、`/analysis/batches/run`、`/executors/:id/dispatch`** 都是 45 s 长任务（`isSuperfishLongRunningPath` 已内置）。

### 附录 C · 21 个 `superfish_*` 工具名

```
superfish_answer_question
superfish_assign_project_role
superfish_bind_project_root
superfish_escalate_question
superfish_get_project_roster
superfish_ingest_corpus_turn
superfish_manage_project
superfish_notify
superfish_patrol_project
superfish_post_steering
superfish_propose_goal_change
superfish_pull_analysis_batch
superfish_read_steering
superfish_remember
superfish_report_analysis_batch
superfish_search_corpus
superfish_session_list
superfish_session_spawn
superfish_session_status
superfish_session_wake
superfish_spawn_project_session
```

**数量校验**：`count=21`。少一个/多一个都要在 PR 里解释——这是宿主同作用域禁重名契约，也是 `host-upgrade-check` 的观察面。

### 附录 D · 术语表（英文缩写 + 中文解释）

| 术语 | 全称 / 含义 | 中文解释 |
|---|---|---|
| **DSH** | DeepSeek Harness | 宿主工作台。本项目运行在 `DSH 0.3.0-alpha.1` 上 |
| **Harness** | — | 驱动模型多轮推理、工具调用与终端交互的运行容器 |
| **Cordis** | — | DSH 底层的轻量依赖注入与纤程（fiber）生命周期框架 |
| **plugin / 插件** | — | 向 Cordis 容器注册能力与 UI 的包；本仓就是一个插件 |
| **Two Halves / 双半边** | Host Half + Client Half | 同一个 npm 包导出的两个物理半边：宿主（Node）与客户端（浏览器） |
| **slot / 插槽** | — | 宿主预留给插件挂载 UI 的命名位置（如 `main`、`sidebar.panellist`） |
| **fiber** | — | Cordis 的插件运行实例。`apply()` 抛错 → fiber 判死 → 插件被摘除 |
| **`ctx`** | Context | Cordis 注入的服务容器。`ctx.tools`、`ctx.slots`、`ctx.webServer` … |
| **`ctx.inject`** | — | 渐进挂载：等服务可用后执行回调，返回卸载函数 |
| **`ctx.effect`** | — | 注册清理回调（**Cordis 4.x 没有 `'dispose'` 事件**） |
| **DTO** | Data Transfer Object | 数据传输对象。本仓 120+ 个 interface，全在 `api.ts` |
| **envelope / 信封** | — | 统一响应外壳 `{ ok, data, error, meta }`，本仓严格**单层** |
| **SWR** | stale-while-revalidate | 先给旧值再后台刷新。本仓 `cache.ts` + `useSwrSuperfish` |
| **LRU** | Least Recently Used | 最近最少使用淘汰。缓存上限 200 条 |
| **Keep-Alive** | — | 保活：已访问的页签保持挂载，只用 `display` 切换，切回 0 ms |
| **hydration / 水合** | — | 首帧从模块缓存同步填入 state，避免闪烁 |
| **i18n** | internationalization | 国际化。**本仓没有真正的 i18n**，只有中文标签常量表 |
| **a11y** | accessibility | 可访问性（`role` / `aria-*` / 键盘可达 / 焦点环） |
| **IME** | Input Method Editor | 输入法。组词状态下按空格/回车不应触发快捷键 |
| **Mica** | Windows 11 材质名 | 云母：半透明底 + 微弱噪点 + 壁纸透出 |
| **Liquid Glass** | — | 液态玻璃：高透明 + 强 `backdrop-filter` + 锐利高光边缘 |
| **backdrop-filter** | CSS 属性 | 对元素背后内容做模糊/饱和度处理，玻璃拟态的核心 |
| **token / 设计令牌** | design token | 设计系统的原子变量（颜色、圆角、时长） |
| **zone** | — | 五个页面各自的分区，决定强调色与背景光（`warroom`/`brain`/`beings`/`evolution`/`system`） |
| **BOT** | — | 持久的代理实体（有身份、职能、案例、六层授权），**不是**无状态的一次性 agent |
| **sffunction@1** | — | 职能的二元本体版本标记（BOT × 职能） |
| **L0 / L1 / L2** | 三层注意力 | L0 隐形后台（无 UI）/ L1 对话现场随手批 / L2 五页控制台 |
| **ActionCard** | `ctx.actionCards` | DSH 0.3.0 原生能力：在对话线程里就地呈现结构化卡片 |
| **熟件呈批** | — | 只把「后台已跑完前置验证、只差人拍板或改一句」的成品呈给人 |
| **HumanSignalBus** | — | 人的每次「改后采纳 / 带理由拒绝 / 搁置」都驱动品味剖析与降权 |
| **four gates / 四门** | `structure` `size` `replay` `no_regression` | 记分卡四门；`replay` / `no_regression` 无证据只能判 `not_run` |
| **FTS5** | SQLite Full-Text Search 5 | SQLite 全文检索扩展；中文需 bigram 切词 |
| **WAL** | Write-Ahead Logging | SQLite 预写日志模式；语料库用独立 Worker 单写 |
| **optimistic lock / 乐观锁** | — | 用 `base_sha256` 校验「我读到的是不是别人已改过的版本」，冲突返回 409 |
| **owner** | — | 真人所有者（安逸）。`peer.principal.kind === "owner"` 是唯一有效人身份 |
| **四格留痕** | `actor` / `on_behalf_of` / `recorded_by` / `delegation_ref` | 任何有效放行裁决必须写齐，缺一格即拒 |
| **默认拒绝** | default-deny | 六层裁决的默认姿态：没显式放行就是拒绝 |
| **P3 让位** | — | 官方能力优先，SuperFish 只做增量、不抢槽位、不抢工具名 |
| **门禁 / gate** | — | `npm run verify:*` 系列判据；必须能变红才有意义 |
| **双运行时** | dual runtime | 同一批门禁同时跑系统 Node 与 DSH Electron Node `v24.22.3` |
| **假绿** | false green | 判据因环境/子串/常量喂饱而恒 PASS 的失效状态 |
| **变异自证** | mutation self-test | 先证明判据在坏输入下会红，才承认它的绿灯 |

### 附录 E · 推荐重构顺序（Phase 0 / 1 / 2）

> **总原则**：先建安全网，再动视觉，最后动结构。**绝不要**三个阶段混着做——否则你无法回答「是哪个改动让它坏的」。

#### Phase 0 · 安全网与清理（不改任何视觉效果）

**目标**：让后续每一步都可回滚、可验证；顺手删掉死代码降低认知负担。

| 步骤 | 动作 | 验收 |
|---:|---|---|
| 0.1 | 通读第 1 章列表 + 本文；跑一次 `npm run typecheck` / `verify:boundary` / `build`，记录**基线数字**（文件数、行数、构建字节） | 三绿 + 基线存档 |
| 0.2 | 跑一次 `npm run verify:all` 记录 37/37 或 21/21 | 知道基线 |
| 0.3 | 用 `preview-server.mjs` 起预览，五个页签每页截图存档（亮/暗各一张） | 10 张基线图 |
| 0.4 | **删除死 CSS**：`.sf-topbar*` `.sf-brand*` `.sf-nav-item*` `.sf-nav-sep` `.sf-nav-led` `.sf-nav-count` 等已无引用的整节 | `verify:boundary` 绿 + 视觉零变化（对比 0.3 的图） |
| 0.5 | **合并冗余令牌**：`--sf-accent*` → 只留 `--sf-zone-*`；`ZONE_LABELS` 从 `CONSOLE_TABS` 派生 | 全站视觉零变化 |
| 0.6 | **建立组件清单**：把 `Primitives.tsx` 的 16 个导出逐个打开，标出「在用 / 半死 / 死」 | 一张表 |
| 0.7 | 写一份 `docs/FRONTEND-CONTRACT.md`（可选但强烈建议）：把第 8 章的 18 条不可改项抄成清单，之后每次改动前对表 | 清单存在 |

**Phase 0 的退出标准**：`npm run verify:all` 仍全绿、截图与 0.3 基线**像素级无变化**（除了死 CSS 删除导致的字节减少）。

#### Phase 1 · 设计系统重做（视觉变，结构不动）

**目标**：把设计系统做实，让页面**愿意**用类名而不是内联样式。

| 步骤 | 动作 | 验收 |
|---:|---|---|
| 1.1 | **排版阶梯**：定义 6–7 级字号（建议 11/12/13/14/16/20/28）与配套行高、字重、字距，写进 `theme.ts` 作为 `--sf-text-*` 变量 | 变量存在，`Primitives` 全部改用 |
| 1.2 | **间距与圆角体系**：`--sf-space-1..8`（4 的倍数）+ 现有 4/3/2px 圆角保留 | 变量存在 |
| 1.3 | **消灭 `fontSize: 16`**：576 处逐个归入阶梯；正文 = `--sf-text-body`（16px），辅助 = 13px，标题 = 20/28px | `grep -c "fontSize: 16"` 趋 0 |
| 1.4 | **组件库重建**：`Primitives.tsx` 拆成 `components/ui/` 下每组件一文件；补齐**空态 / 骨架 / 错误态 / 加载态**四类原语 | 每页都能用原语拼出四态 |
| 1.5 | **玻璃拟态校准**：统一 `backdrop-filter` 强度、边缘高光、阴影层次；**确保暗色下对比度 ≥ 4.5:1** | 用对比度工具实测 |
| 1.6 | **弱动效全覆盖**：每条 `transition`/`transform`/`filter` 都配 `@media (prefers-reduced-motion: reduce)` 降级 | 系统开减弱动效后无位移动画 |
| 1.7 | **响应式断点收敛**：720/820/840/860 → 3–4 个语义断点；补真正的窄屏降级（表格→卡片、工具栏→溢出菜单） | 820px 下无横向滚动 |
| 1.8 | **指针折射保留**（`--sf-mx/--sf-my` + rAF）**但加开关**：弱动效时关闭 | 行为可切 |

**Phase 1 的退出标准**：五页视觉焕新、`style={{}}` 从 1,340 降到 < 300、暗色对比度全达标、弱动效全覆盖、`verify:all` 全绿。

#### Phase 2 · 结构与数据流重构（结构变，契约不动）

**目标**：拆巨型文件、统一取数范式、收敛状态。

| 步骤 | 动作 | 验收 |
|---:|---|---|
| 2.1 | **统一取数范式**：读 → `useSwrSuperfish`；写 → `superfishApi.*`；不再直接 `fetchSuperfish`（除 `App.tsx` 的 3 个核心读） | 引用计数迁移完毕 |
| 2.2 | **拆三类状态**：把 357 个 `useState` 归入「请求态（交给 hook）/ 域状态（交给 reducer）/ 交互态（留在组件）」 | 每页 `useState` < 10 |
| 2.3 | **`BotsFunctionsPage` 拆分**（2,425 行 → `Shell` + 5–6 个 `Section`，每节 ≤ 400 行） | 行数达标 |
| 2.4 | **`EvolutionPage` 拆分**（2,017 → 同上） | 行数达标 |
| 2.5 | **`MemoryVaultPage` 拆分**（1,855 → 同上；图谱与树分别成模块） | 行数达标 |
| 2.6 | **`SettingsPage` 的 7 组**收进 `features/settings/<group>/`，保留内层 Keep-Alive | 行为不变 |
| 2.7 | **`theme.ts` 瘦身**：1,395 行 CSS 拆到 `styles/*.css`（构建期内联）或按语义拆常量 | `theme.ts` < 400 行 |
| 2.8 | **修掉已知缺陷**：`GoalBlock` 的 `key`、`formatProgress`/`ringPercent` 共用封顶、`HASH.CHAIN::OK` 硬编码、`CONSOLE_TABS` 与 `TOOL_NAV_IDS` 顺序 | 逐条 diff 可查 |

**Phase 2 的退出标准**：无文件 > 800 行、无页面 > 12 个 `useState`、`verify:all` 37/37、人眼真机复核 10 条全过。

#### 阶段之间不许做的事

- **不要在 Phase 0 动任何颜色/字号**（否则基线截图无法对比）。
- **不要在 Phase 1 动文件结构**（否则 1,340 处内联样式的 diff 会淹没在重命名里）。
- **不要在 Phase 2 动视觉**（否则你无法判断回归是结构问题还是视觉问题）。
- **任何一个 Phase 结束时都必须 `npm run verify:all` 全绿并留一次真机截图**。

#### 如果你只有时间做一件事

**做 Phase 1.3（消灭 576 处 `fontSize: 16`）+ Phase 1.4（组件库四态）**。

理由：`fontSize: 16` 这个机械重复是当前 UI 最大的「不像设计过」的信号（全站只有 8 种字号，16px 占了 576 次）；而组件库缺四态是「看起来像原型而非产品」的根本原因。这两件做完，观感的提升幅度远大于重画配色。

---

## 收尾：交给你的三句话

1. **任何改动前，先问「这条在不在第 8 章的 18 条不可改清单里」。** 在，就停手；不在，就放心改。
2. **任何改动后，先 `npm run build` 再 `npm run verify:boundary`。** 顺序反了就是自欺欺人。
3. **任何「看起来对了」都要再问一句「如果条件反过来，这条判据会红吗」。** 不会红，就说明你还没验到东西。

> 本文档由 `codex-frontend-brief-author` 于 `2026-12-14T18:38+08:00` 依据 `I:\app\dsh-superfish` 实读源码与 `superfish-工作区/docs/00-06` 权威文档编写。
> 所有数字均有命令可复现；所有契约均有源码行号可回溯。**如与盘上代码冲突，以盘上代码为准，并回报文档需要修正。**

