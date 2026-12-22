# 长线程 ThreadSummary 真实滚动验收（2026-12-22 13:59）

结论：真实模型闭环 **46 PASS / 0 FAIL**（fork `scratch/r1-boundary/R1-SUMMARY-ROLL-E2E.md`）。MIT clean `647f34c` / build `2.11.0+647f34c`、`gitDirty=false`；全新 `r1-rollover` + 生产备份克隆；真实模型调用仅3次（v1、滚动v2、聊天），无重试。生产零写、无 tracked 改动。

## 关键证据

- **≤80 初始摘要**：目标线程 ct_01MA7DZT… 基线36条（seq9–44）；owner refresh →200 generated v1、耗时15223ms、629字纯中文，sourceMessageIds 36个全匹配，modelRunId:null；capture `001.json` 真实 `opencode-go-plus/deepseek-v4.1-flash-free` 200 stop（91 deltas），generator输入36条、无 previousSummary；provider 0→1；records/self/core不变。
- **>80 隔离数据**：仅隔离 clone 给目标+48条（seq45–92）→84条，另一线程+76条（seq93–168）→84条；总消息168，所有消息IDs唯一/角色交替合法/时间单调，标记为合成测试；未写生产。追加后目标旧 v1 逻辑 stale `thread_advanced`（raw active）。
- **无摘要>80 fail-closed**：另一84条无线程 refresh → **409 SUMMARY_ROLLUP_REQUIRED**，provider仍1、0 delta、0新capture、无摘要写入/无任何写。 
- **真实滚动 v2**：目标 refresh →200 generated true/version2 active，耗时5622ms，覆盖 **seq9–92**，source IDs **84=旧36∪新48** 按序，654字纯中文，modelRunId:null。
- **真实 previousSummary**：capture `002.json` provider 200 stop（99 deltas，原始文本==v2）；generator `messages` **仅48条 seq45–92**（无任何旧 seq≤44），字段仅 role/seq/text；`previousSummary={version:1, coveredEndSeq:44, text:<逐字等于v1全文>}`；不是全量84条摘要。 
- **版本/状态**：旧v1 `stale/thread_advanced`、retiredAt非空，保留旧36 IDs/原文；新v2唯一active；GET active=v2、history=[v2 active,v1 stale]。messages168/attempts8/runs8/records4/self0/core0不变；provider 1→2。 
- **滚动后真实聊天**：目标seq92 previousId，发“请用一句话确认你收到了更新后的摘要。”→200 final stop，耗时4967ms，18个NDJSON事件；回复：“我已经收到更新后的摘要，内容覆盖到 seq 9–92，包含此前的日期确认、‘船长花园’任务线、记忆与天气相关对话，以及 24 轮隔离滚动测试。” 新增seq169/170，目标86条、全库170，attempts9/runs9/summaries2/records4/self0/core0；provider 3。 
- **workContext注入**：capture `003.json` 的 `workContext.threadSummary` 精确为v2 `{id:cts_01MAE50ACS…,version:2,coveredRange:"seq:9-92",text:<逐字等于v2>}`，不是v1；coreMemory=[]；systemSha256与上一轮真实capture相同（`74bdd40c…`，2214 chars），stablePrefixSelf identical safe_fallback、constitution v1；v2文本/id不在systemText。聊天后GET：v2逻辑stale `thread_advanced`，两版保留，无第三版本。
- **摘要内容观察**：v2保留旧摘要日期确认、称呼“安逸/超级肥鱼”、先结论/≤3要点/细节到主页、记忆须用户确认、1+1=2、身份/无工具、水循环、天气不可查与成都青白江出差待确认；新增准确写入“此后进行了24轮隔离滚动测试，每轮简短回应并确认收到，称该轮记录正常”。纯中文，无JSON/Markdown/工具调用/明文密钥。
- **清理/生产零改**：隔离DSH/代理停，4394/4395/3435关闭仅生产7797/8465；隔离清理；生产DB当时2 threads/44 msgs/8 attempts/8 runs/0 summaries/4 records(total versions)/0 self/0 core；生产 config sha 未改；token/cookie扫描0命中；MIT/fork clean未改tracked。

## 限制与未做

- >80段为隔离 clone 内的合成测试消息，不是生产真实长对话；未写生产。
- 真实E2E只覆盖成功路径及无摘要fail-closed；未覆盖 provider429/失败/输入超字数等失败分支（单测覆盖）。
- 自动/后台摘要触发、后台ModelRun记账、遗忘后自动重建、候选自动提取仍未实现；Gate2 未签收。
