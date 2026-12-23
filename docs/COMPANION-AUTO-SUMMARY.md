# Companion 自动摘要策略（Phase II P2 · opt-in）

## 结论

对话自动摘要**默认关闭**。只有宿主认证的主人在“对话摘要”面板的折叠区「自动摘要（实验）」里显式开启并完成二次确认，才会写入 owner 策略；只有已保存策略为 `enabled=true` 时宿主才会启动轮询计时器。首次迁移不 seed 任何行，无行 = 禁用默认值。

## 迁移与存储

- 控制库迁移：`control v34 → v35`，文件 `src/storage/migrations/control/0035_v50_companion_summary_auto_policy.sql`。
- 新表 `sf_companion_summary_auto_policy`（`owner_id` 主键，一行一个宿主主人）：
  - `enabled` integer 0/1，默认 0；`min_new_messages` 1..50（默认 8）；`cooldown_seconds` 30..86400（默认 300）。
  - `version` ≥ 1 乐观锁版本；`updated_at` 规范 UTC ISO；`updated_by` 固定 `'owner'`。
  - 触发器：禁止 DELETE；UPDATE 必须保持 owner、`updated_by='owner'`、`version=旧版本+1` 且时间不倒退。
  - 不存任何会话正文、摘要正文、模型参数、密钥或自由文本。
- `CompanionSummaryAutoPolicyStore`（`src/storage/companion-summary-auto-policy-store.ts`）：
  - 构造时若已有 `sf_companion_identity` / `sf_companion_thread_summary_binding` 记录则校验 owner 一致，不新建 binding、不写行；不 seed。
  - `get()` 纯读：无行返回 `{enabled:false,minNewMessages:8,cooldownSeconds:300,version:0}`（无 `updatedAt`）。
  - `configure({enabled,minNewMessages?,cooldownSeconds?,expectedVersion?})`：严格白名单/整数范围校验；不存在行时 `expectedVersion` 为 0 或省略则创建 version 1；存在行时必须携带匹配的 `expectedVersion`，否则 `POLICY_CONFLICT`(409)；每次成功写入 version+1、更新时间。关闭只需更新 `enabled=0`，不删除行。返回固定安全错误文案，不回显原始输入/SQL。

## 调度器（`src/app/companion-summary-auto-scheduler.ts`）

- 纯依赖注入：`policyStore`、`threadSummaryStore.readThreadState`、`summaryService`（或测试 `generate`）、`listThreads`、`now`、可选 `logger`。
- 每个 `tick(now?)` 或 `tick({now?, signal?, timeoutMs?})`：
  1. disabled（默认）→ 立即返回 `{modelCalls:0, skipped:"disabled"}`，不列线程、不调用摘要服务/模型。
  2. 非并发安全：正在执行时再次 tick 立即返回 `{modelCalls:0, skipped:"busy"}`（无队列）。
  3. 读取线程最新 `seq` 与 active 覆盖边界（`readThreadState` 只返回数字/版本，不读正文）；只看最新 seq > 0 的线程。
  4. 已有可用且覆盖最新 seq 的 active 摘要 → 跳过；未摘要或过期时以 raw active 的 `coveredEndSeq` 为基线（否则 0），增量 `latestSeq - baseline >= minNewMessages` 才候选。
  5. 每线程冷却由内存 `Map<threadId, lastAttemptMs>` 记录（不持久化，重启后清零）；失败/抛错同样记录冷却防风暴。
  6. 候选按最久未尝试、再按 `updatedAt`、`id` 排序，**每 tick 最多处理一个线程**；调用 `summaryService.summarizeThread(threadId,{force:false,signal})`（`signal` 是本次 tick 的 AbortController.signal，见下）。
  7. 结果只含 `modelCalls:0|1`、`skipped`、`generated?:{threadId,version}`、安全 `errors` 计数、可选固定 `errorCode`；绝不返回消息、摘要正文或异常原文。生成成功不自动重试/不循环补全其他线程。
- **F1-3 计数**：`modelCalls` 只按实际 `generate` 调用计。`CompanionThreadSummaryRunResult.didCallModel?: boolean` 在调用 generate 前保守置 true（成功为 true、up_to_date 为 false）；错误结果用 `detail.didCallModel`。没有该字段的旧伪结果回退：已知预模型失败码（`SUMMARY_ROLLUP_REQUIRED` / `SUMMARY_SOURCE_INCOMPLETE` / `SUMMARY_SOURCE_FORGOTTEN` / `SUMMARY_SOURCE_LIMIT_EXCEEDED` / `SUMMARY_INPUT_TOO_LARGE` / `SUMMARY_THREAD_NOT_FOUND` / `SUMMARY_EMPTY_THREAD` / `SUMMARY_INVALID`）计 0，其余保守计 1。`SUMMARY_INPUT_TOO_LARGE`/`SUMMARY_ROLLUP_REQUIRED` 等预模型失败不再 `modelCalls:1`。
- **F1-3 确定性退避**：内存 `blockedUntil: Map<threadId,{until,seq}>`（不持久化）；上述确定性预模型失败后封到 `now + cooldownSeconds * 6`，期间 tick 返回 `{modelCalls:0, skipped:"blocked"}` 且不再调用摘要服务。`latestSeq` 变化（新消息）立即清除 block（同时清该线程的普通冷却）可再试；block 到期清除；成功/up_to_date 也清 block。普通错误仍只走普通 cooldown，不设长 block。
- **F1-5 取消/超时**：`tick({signal?, timeoutMs?})` 可选（也兼容 `tick(now)` 的旧调用）。`timeoutMs` 默认 `COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS = 120_000`；内部 AbortController 的 signal 经 `summarizeThread(threadId,{force:false,signal})` → service → generator → stream 传递；同时 `Promise.race` 兜底：即使 runner 不理会 signal，也返回 `skipped:"timeout"`（外部 signal 中止为 `skipped:"aborted"`）并释放 `running` 单飞标志。超时/中止按普通 cooldown 计（`modelCalls:1, errors:1`）；迟到 settle 被吸收，不会 unhandled rejection。host 的 60s 定时器每 tick 新建 AbortController，disable/dispose 会 abort 在途调用。
- **F1-4 最小审计**：无新表、无迁移、不持久化。`scheduler.stats()` 返回 `{ticks, modelCalls, successes, errors, lastOutcomeCode, recent}`（`lastOutcomeCode` 为最近 `skipped` 令牌，成功为 `generated`）；`recent` 是容量 50 的环形内存审计元组 `{at, threadId, outcome, modelCalls, errorCode}`，无正文/摘要/异常原文。可选 `logger` 回调收到同一元组；其抛错不影响调度。
- `readThreadState` 仅新增纯读方法，不改摘要生命周期；摘要存储仍是唯一写入方。

## 宿主接线（`src/host/index.ts`）

- 仅当 `companion-v2.json` 显式启用 Companion V2 时，在控制库/固定 owner 上构造 `CompanionSummaryAutoPolicyStore` + `CompanionSummaryAutoScheduler`，并作为可选字段暴露于运行时句柄：
  - `handle.companionSummaryAutoPolicy`
  - `handle.companionSummaryAutoScheduler`
- 默认配置/生产不写 `companion-v2.json`、不创建这些对象、不写数据库、不调用模型。
- 计时器：启动/owner POST 成功后读取策略，只有 `enabled=true` 才创建 `setInterval`（60s，`unref()`）；默认无行不创建计时器。每个 interval 调一次 `scheduler.tick({signal, timeoutMs: COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS})`，每次新建 AbortController；disable/`dispose` 同步 `clearInterval` 并 abort 在途 tick。若读到 disabled 则清掉计时器。启动/启用时不立即 tick；配置保存本身绝不触发模型调用。
- `COMPANION_SUMMARY_AUTO_POLL_INTERVAL_MS = 60_000` 从宿主入口导出用于测试/文档。

## Owner API（`/superfish/api/companion/thread-summary/auto-policy`）

- 全部在现有 `requireOwner()` 之后；仅宿主认证 owner / 本地测试 owner；pet、配对 Bearer、无 cookie 均 403 零写。运行时没有策略 store 时固定 404。
- `GET`：无 query 参数，返回 `{enabled,minNewMessages,cooldownSeconds,version,updatedAt?}`；无行返回关闭默认值 version 0。
- `POST`：严格 JSON `{enabled:boolean,minNewMessages?:int,cooldownSeconds?:int,expectedVersion?:int}`；未知字段（含 `actor`/`ownerId`/`approvedBy` 等）400 `POLICY_INVALID`；范围/类型错误 400；CAS 失败 409 `POLICY_CONFLICT`；所有响应 `cache-control: no-store` 与 `x-content-type-options: nosniff`，固定安全文案。
- POST 只写策略（成功后调用宿主刷新计时器），不调用摘要生成。没有自动启用接口。

## 主人 UI（`ThreadSummarySheet`）

- 打开面板只多一次只读 `GET .../auto-policy`；网络/403/404 显示“自动摘要不可用。”，不破坏原有手动摘要/历史/错误重试。
- 折叠区「自动摘要（实验）」默认收起；显示已保存状态（默认已关闭，version 0）。
- 表单：是否允许、`minNewMessages`（1–50）、`cooldownSeconds`（30–86400）；点击保存先做客户端整数范围校验。
- 开启必须二次确认：保存开启 → 出现确认区和明确文案“开启后，当对话新增消息达到阈值并冷却结束后，后台会自动调用当前对话模型生成/更新摘要，可能产生模型调用；只有你能开启/关闭。”；取消 0 POST；确认后才 POST。关闭保存无需二次确认。请求中禁用按钮并防重复；失败保留草稿并显示固定安全错误；成功后显示新策略/启用状态。
- 面板没有自动轮询/自动重试/自动开启/自动生成；仅现有手动“生成摘要/更新摘要”按钮语义不变（仍只发送 `{threadId,force:false}`）。开启策略只影响宿主后台调度，面板打开本身不生成摘要。

## 成本、限额与明确未做

- 开启后每次调度 tick 最多一个线程、每次一个摘要生成请求，使用现有对话模型路由，可能产生模型调用/费用，持续到主人关闭或运行环境停止；60s 轮询 + 冷却 + 阈值限制频率。UI 明确提示可能持续产生调用。
- 不自动压缩/删除历史，不创建消息/记录/记忆/自我修订；只写 `sf_companion_thread_summaries`（通过既有 store）。
- **不含**后台 `ModelRun` 记账/流水、候选提取/记忆库写入、遗忘重建、模型 token 计费核算；生成器 `modelRunId` 仍为 null（无后台记账）。
- 冷却/blockedUntil/stats 审计都仅内存，重启/进程退出后清零（无新表、无迁移、不持久化）；计时器只存在于启用 V2 的宿主进程且默认不启动。
- 未做：持久审计/持久冷却、后台 `ModelRun` 记账流水（本切片只有 `scheduler.stats()` 的内存计数与 50 条环形 `recent` 元组，可选 `logger`，重启即失）。
- 本切片不改生产 `companion-v2.json`、不迁移/写入生产数据库、不启动 GUI、不调用真实模型。
