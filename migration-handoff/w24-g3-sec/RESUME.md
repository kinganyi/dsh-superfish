# G3 知识与资料保护交接

截至 2026-12-27，分支 `feat/3.0-w24-g3-fix`，工作树 `I:\app\sf3-worktrees\w24-g3-fix`，基线 `61feb1a3`，任务 `tree-5b7e58b406032108/w4-review-debt-zero@g3-sec-knowledge-fix`。PM 要求立即停止新增工作并交接。以下行号均按基线及审查报告定位。

## 已提交和实测

- `8e415d8` 处理 G3 R1、R2、R3、O1、O2、O3、O9。`src/storage/m3-memory-vault-store.ts` 在整批预检时拒绝覆盖未登记原件，始终使用库内相对路径，补偿前核对写入字节，未完成补偿可用批次号及私有 `vault-recovery` 记录重试。回滚核验版本身份，保留后续人工修改，区分跳过和失败，失败不登记成功，可接续，按主键取回执。覆盖和回滚保留隐藏设置。`src/domain/engine.ts` 仅 `rollbackImportBatch` 的回执计数，`src/host/routes/memory-vault-routes.ts` 仅批量输入校验，拒绝非法布尔值与缺失正文，接受显式空串。`tests/v3-sec-lib-vault.test.ts` 首批 12 项原版全失败，修复后全通过，补测 2 项重试和数据库中断通过。底层文件系统最后一次校验与删改之间仍有外部并发窗口，未宣称跨文件系统事务原子性。
- `3b8a329` 处理 G3 R4。`src/storage/m4-decision-evolution-store.ts` 仅 `memory_consolidate` 认领和正文读取过滤 active 与 ai_visible，并为同进程样本保留按内容散列核验的实时可见性。`src/host/analysis-tools.ts` 在工具返回前复核，`src/app/analysis-runner.ts` 在异步路由之后、分块送模前复核，最近记忆回退限定 AI 可见。`tests/v3-sec-lib-analysis.test.ts` 4 项原版全失败，修复后全通过。跨进程或序列化会失去动态 getter，后续如改变调用方式须在消费端重新查询。
- 累计 18 项新用例分批通过，均用 Vitest `--no-cache --maxWorkers=2`，成功运行退出码 0。`3b8a329` 上 `node scripts/typecheck.mjs` 退出 0，TypeScript 6.0.3，0 错误。因紧急停工，未跑全部已有相关回归、copy-lint、boundary-check 或真实宿主验收。

## 留给 DeepSeek 的未完成项

两份报告位于 `I:\app\DSH-Home\workspace\superfish-工作区\outputs\3.0产品化总推进-20261226\reviews`。下列工作没有落代码，尚无新增接口可供侧栏直接调用。

1. G3 O4、O5，见 `gpt-review-g3-w2k-be.md` 第 126–154 行。`n1-knowledge-service.ts` 私有 `docItem` 第 338 行把脱敏、trim 后的查阅正文交给 `Document.tsx` 第 95 行编辑。限定只改 `getReaderItem` 和 `updateReaderDocument`，用 `getVaultDocDetail` 的 `sourceContent` 与 `extractVaultBodyText` 构造本人编辑底稿，核对版本、散列及 `diskChanged`，禁止把掩码当原文保存。注意筛选列表也会调用 `getReaderItem`，不要把原文扩散到检索、导出、工具。保存后返回新底稿。PUT 只改 `expectedBase` 校验，禁止第 624 行用当前散列补齐客户端缺失的散列。无效基线 400，旧版仅带版本号和同版本不同散列的过期提交 409。测 BOM、CRLF、首行缩进、末尾空白、手机号和回滚后复用 v2。不要改图谱函数或路由。
2. G5a R1、O1 和来源读取，见 `gpt-review-g5a-siderail-be.md` 第 13–27、45–59 行。`src/app/library-service.ts` 第 467–478 行经典 grant 重建读者时丢失 author 并关闭共享。保留经典显式替换语义，按服务端存量完整身份保留 author，不能信任客户端传入的 author。拟新增 `grantForSessionAdditive(projectId, id, version, member: {sessionUid, botId, membershipId})`，事务内核验版本、项目、有效成员、策略，已共享或已获权不变，追加时保留其它离线成员。测直接换密和候选轮换。拟扩展 `sourceText(id, {forBotDelivery: true, targetSessionUid})`，第 171–182 行现只读来源正文，发给 BOT 需核验目标会话、权限和策略，读取前后均检查来源可见且版本当前，缺失、变更、隐藏、读取失败均拒绝。`src/storage/library-store.ts` 第 49–74 行可强化严格可见性与来源字节标识。不要改侧栏文件，完成后通知 PM 转接。
3. G3 O6，主报告第 156–170 行。`src/app/knowledge/corpus-explorer-service.ts` 目前仅写非规范卷号段号，`m3-memory-vault-store.ts` 两跳只查热库。保存规范 `formatCorpusPointer` 和卷、宿主、会话 ID/UID、loc、part、项目，区分记忆发布范围。按完整身份解析热转冷及直读冷卷，检查删除标记并给出不可用原因，资料提议也保留可解析出处。测试热转冷、直接冷摘和同位置多分段。
4. G3 O7，主报告第 172–185 行。旧 `project` 参与过滤，但详情仅暴露 `project_id`，为空时提议会跳过项目比对。在语料服务从可信行统一解析，显式 ID 优先，旧键只接受唯一匹配，冲突或无法确认时拒绝。给 `LibraryService.propose` 增加可选可信来源项目，事务写入前复核。测旧 A 项目对当前 B 会话、无归属及同项目成功。
5. G3 O8，主报告第 187–201 行。`src/storage/corpus-v3-store.ts` 第 2753–2797 行候选遍历及 prior、oldest 逐会话查询超出写面。服务层尚无保护。先在 `corpus-explorer-service.ts` 增加有界检查，超限明确报错，严禁截断仍声称完整命中数。需要边界外 SQL 时，PM 允许将精确 SQL 与原因写进本目录 `README.md` 交集成，不能改边界外文件。长期采用可取消只读工作线程、按卷版本缓存分组、批量补齐元数据，保持 hitCount 和跨页去重。测单长会话、高频窄筛选、交错会话翻页。
6. G3 Y1–Y5 均未专项修改，按主报告及写面边界再分配。只改原委派列出的文件和方法，不动共享依赖、迁移、图谱、侧栏、主仓或正式宿主。

## 接续验证

在上述工作树设 `DSH_SOURCE=I:\app\dsh-build\src-0.4.0-rc.1`、`DSH_HOME=I:\app\DSH-Home\home`、`DSH_ELECTRON=I:\app\DSH-Home\app\DeepSeek Harness.exe`。用 Python 按文件名和正文筛出 tests 下涉及 m3-memory-vault、vault、library、analysis 和新增 v3-sec-lib 的所有测试，显式传给 `node "$env:DSH_SOURCE\node_modules\vitest\vitest.mjs" run --root "$PWD" --no-cache --maxWorkers=2 @tests`。再跑 `node scripts/typecheck.mjs`、`node scripts/copy-lint.mjs`、`node scripts/boundary-check.mjs`。按组精确添加并提交，最后核查 `git status --short`。
