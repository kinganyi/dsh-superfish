# 红队阻断项修复记录（2026-12-22，MIT 4fb7298 → 790b358）

来源：异构红队 `qa-redteam-f90d894` 报告（fork scratch/qa-redteam-f90d894/REPORT-gate.md）；对基线 f90d894 判定“条件通过＋3阻断（2 High、1 Medium）”。本记录只描述修复后代码与验证，不改变原报告。

## 已修复

- **A1 遗忘摘要复活（High）**：新增 control v36 `0036_v51_companion_forgotten_messages.sql`（append-only tombstone，仅 ids/time/reason，无 text）。`CompanionForgetService` 写墓碑并报告 `forgottenMessageIds`；`CompanionThreadSummaryService` 的短线程全量与长线程 rolling 输入对墓碑来源替换为 `[已遗忘]`/拒绝旧摘要；`getActive` 对激活时间≤墓碑的摘要判 `source_forgotten`（重建后激活的新摘要在墓碑之后才可 active）；模型历史直路/V2排除墓碑；`pendingProposals`/saveRecord/proposal save 拒绝墓碑来源；Conversation 墓碑消息不显示建议/保存/忽略/存为记录，保留原回复正文。
- **A2 生成竞态（High）**：`summarizeThread` 生成前记录 forgotten 集、await 后 `recordGenerated` 前复核；新增遗忘导致 `SUMMARY_SOURCE_FORGOTTEN`，不落新 active、不覆盖旧状态；并发 force 串行化同样复核。
- **F1-1/F1-2 自动摘要闸门与关闭开关（Medium）**：`CompanionSummaryAutoScheduler.tick` 每个 tick 读 `profile.allowContext===true && !quiet` 才可工作；否则 `context_disabled`/`quiet` 0 modelCalls/0 列线程/0 generate。`ThreadSummarySheet` 自动摘要区移出摘要 `snap` 条件，摘要 GET 失败/无active摘要时仍可读取策略并关闭，开启不可用。
- **B1 流截断（Medium，provider相关）**：`streamLlmText` 未收到任何 finish chunk 不再默认 `stop`，视为 error/未完成，截断文本不作完整成功；正常有 finish 的路径保持。
- **附带**：session-alerts 拒绝未知 query；pet 投影带 dismissed 标记；ChangeLedger/调用计数等低成本严格性处理见代码 diff；未把 owner-confirm 的 body boolean 设计风险当已修。

## 验证与边界

- 新/改动红线套件：`tests/companion-forget-suppression.test.ts`、`companion-forget-service.test.ts`、`companion-summary-auto-policy.test.ts`、`companion-thread-summaries.test.ts` **94/94**；独立重跑 8 个受影响迁移断言 **248 项中的前轮失败已清**；`typecheck` 0 errors；clean build `2.11.0+790b358` gitDirty=false；artifact PASS；boundary368/0；copy372；privacy0。
- 全仓全量：**1389/1390**，唯一未过是 `tests/companion-forget-ui.test.ts U01` 在重负载全量下的 `findByRole` 默认1s等待超时；同文件隔离重跑（与两个其他耗时测试一组）**59/59全过**，非生产/逻辑失败。此前一次全量里 avatar 计时 flake 同理由。
- 未修/残余：SelfRevision taint/rollback 不复活、完整 provenance DAG、物理 purge 全控副本、自动摘要后台 ModelRun 记账/持久 cooldown、自动候选提取、gateway owner-confirm 绑定 token/预算强制等仍列为后续；未接真实 provider/工具循环/真实载体；未部署生产。
