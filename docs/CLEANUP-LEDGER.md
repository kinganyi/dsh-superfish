# Wave 2 · Y-03 清理台账（审计 `dsh-superfish_full_20261219`）

> **基线**：`main @ cddcd19`（Wave 0 + Wave 1 已合入）· **分支**：`audit/w2-cleanup`
> **归属**：`task_id=i8-w2-cleanup-r3` · `delegation_ref=tree-bc441b21be00afba/i8-w2-cleanup-r3@v1` · `actor=w2-cleanup-r3`
> **范围**：只覆盖审计 06 的 Y-03（死文件 / 僵尸脚本 / 零调用封装 / `sqlite-storage.ts` 机械转发样板），
> 不代表 Wave 2 其余审计项或 Wave 3 已完成。未改主仓、生产库、profile 或远端，未做任何数据迁移。

## 一、已移除 / 已归档（逐提交）

| 审计项 | 变更 | 提交 | 回退方式 |
|---|---|---|---|
| 06 §一 死文件 | 删除 `src/client/pages/projects/ProgressBars.tsx`（81 行，0 引用；由项目原语取代） | `3ceec62` | `git revert 3ceec62` 或 `git show cddcd19:<path>` |
| 06 §2.3 零调用封装 | 删除 `src/client/api.ts` 150 行：7 个 `SuperfishApi` 方法（`listAttentionItems`、`ackAttentionItem`、`dismissAttentionItem`、`dispatchNotification`、`deleteCorpusSession`、`getAnalysisAutoRuns`、`listVaultTags`）与 8 个顶层 KR 辅助（`listKrProposals`、`createKrProposal`、`createKr`、`listKrDeliveries`、`submitKrDelivery`、`withdrawKrDelivery`、`reverifyKrDelivery`、`nudgeKr`）；保留全部 DTO 类型与活跃端点 | `35cc201` | `git revert 35cc201` |
| 06 §一 历史脚本 | `migrate-session-presets.mjs`、`prepare-hive-retire-config.mjs` 原字节归档至 `archive/2026-12-19-y03-historical-scripts/`（blob 见该目录 README）；`archive-audit-noise-v29.mjs`、`remediate-case-attribution-v29.mjs` 从 HEAD 移除，`cddcd19` blob 与恢复方法记在 README；`scripts/verify-hive-retire.mjs` 仅移除 T9 子进程自测与无用 `spawnSync` 导入，T1–T8 保留 | `5d4c697` | `git revert 5d4c697`；历史脚本按归档 README 用 `git show cddcd19:<path>` 恢复只读副本，不得直接对生产数据执行 |
| 06 §三 机械转发 | `src/storage/sqlite-storage.ts`：从类体移除 257 个纯透传方法，改由 `SAME_NAME_FORWARDS`（243 项）/ `RENAMED_FORWARDS`（14 项）在模块加载时一次性装到 `SqliteStorage.prototype`（不可枚举，保持类方法语义）；另删除死方法 `private count()`；清理因本次收敛失效的类型导入与注释。**未删除任何 `StoragePort` 导出或行为** | 收尾提交 | `git revert <收尾提交>` |

### `sqlite-storage.ts` 收敛的保持项

- 导出不变：`OpenStorageOptions`、`CorpusRelocationExternalHooks`、`StorageGenerations`、`SqliteStorage`（值与类型）；通过 `export interface SqliteStorage extends StoragePort {}` 声明合并保留完整体验，`lib/index.d.ts` 仍含合并后的公开面。
- 运行时核查：全新实例上 `StoragePort` 的 **283 个方法 + 2 个数据属性**全部存在；283 个方法均在原型且不可枚举、不被实例字段遮蔽。模板里的 257 条转发逐条验证：`this` 绑定到目标子 Store，实参原样透传，返回值（含对象身份）不变；每一类子 Store（m1/m1Gov/m1Kr/m1Patrol/m2/m3/m4/m5/m5Attention/m5Corpus/m5Stations/`_corpusV3`/`locationManager`）都有真实读写冒烟抽样。
- 有状态/非透传逻辑保留为显式成员：语料句柄生命周期（`corpusDb`/`corpusV3` getter、relocation hooks、读写句柄）、迁移健康、schema/overview 计数、事件迭代/事务/哈希链追加、设置、`getProjectDetail`、`getAnalysisBatchOwner`、`runOnlineBackup`、`searchColdCorpusVolumes`、`readCorpusSegmentWithContext`、代际计数、analyst/tombstone 缓存、`resolveProjectIdByCwd`、`close`。
- 删除的 257 个方法逐一与重构前的类体做了静态比对：目标 Store/方法名完全一致，全部为单表达式纯转发，无被误归类的加工逻辑；唯一未转发的被删成员是死方法 `count()`。

## 二、保留 / 明确未动

- `scripts/verify-hive-retire.mjs` T1–T8 保留并继续调度（8/8 PASS）；历史脚本的 `--self-test` 依赖随 T9 移除。
- `scripts/run-etl.mjs` 与 `src/storage/etl-from-frozen.ts` **未下线**：仍有 `package.json` 的 `etl` 入口、宿主导出与 `verify-m0` 引用，属审计 06「评估清理」的产品决策项。
- 归档脚本保持 `cddcd19` 字节不变，其已知缺陷（`isLiveSessionsDir` 漏检 `session_projcache`、Windows 盘符大小写 `isMainModule`、v29 回滚逻辑错误等）**未修复**，只作历史出处。
- 审计 06 §二/§三 中 Y-03 之外的其他领域层、前端、ETL 与文档项不在本线清理范围，未改动。

## 三、防回归门禁

- 新增 `scripts/verify-y03-cleanup.mjs` 并登记进 `scripts/verify-all.mjs` 的 `suites`；套件数 45 → 46，门禁总数 101 → 103（共享 9 + 46 套 × 2 运行时 + Vitest × 2）。`README.md`、`CONTRIBUTING.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT-LIBRARY.md` 的计数已同步。
- `verify-y03-cleanup` 守卫：① 从真实 `StoragePort` 源码枚举成员并核对运行时公开面；② 解析真实转发表并对 257 条转发逐条做 spy 绑定/参数/返回值探针 + 真实 Store 抽样；③ 已删组件与 15 个 client 封装不得回流（同时确认活跃 API 仍在）；④ 4 个退役脚本不得回到活跃路径，归档副本的 git blob 与 README 溯源须对齐，`verify-hive-retire` 保留 T1–T8 且不再含自测子进程；⑤ 内建变异探针（隐藏方法 / 实例遮蔽 / 可枚举原型方法 / 死封装回流 / 归档字节漂移 / 退役引用正则）证明检查器会变红。
- 门禁脚本自身列在退役名扫描的排除项中（它必须包含这些名字作为负向断言）；其余 `scripts/*.mjs`、`package.json`、`verify-all.mjs` 均不得引用退役脚本。

## 四、验证复现（在分支工作树根目录，系统 Node 与 DSH Electron 内置 Node 均适用）

```text
node scripts/typecheck.mjs
node scripts/build.mjs                     # 含 build-artifact-check
node scripts/copy-lint.mjs
node scripts/boundary-check.mjs
node scripts/privacy-check.mjs
node scripts/verify-y03-cleanup.mjs
node scripts/verify-hive-retire.mjs
node scripts/verify-m0.mjs
node scripts/verify-m1.mjs
node scripts/verify-phase-c-cognition.mjs
node scripts/verify-o09-storage-hardening.mjs
node scripts/verify-r09-storage-integrity.mjs
node scripts/verify-o04-storage-reliability.mjs
node scripts/verify-o03-self-proof.mjs
node scripts/verify-o10-governance-integrity.mjs
node scripts/verify-all.mjs                # 103 门；第二运行时自动发现 DSH Electron
```

- 双运行时运行 Electron 时需设 `ELECTRON_RUN_AS_NODE=1`，并传入脚本绝对路径（或直接由 `verify-all` 调度）。
- 2026-12-19 收尾实测：typecheck `errors:0`；`build` 尾部 `build-artifact-check PASS`；copy-lint、boundary、privacy 均 `EXIT 0`；上述受影响套件系统 Node 全绿，Electron Node 下 `verify-y03-cleanup`（5/5）、`verify-hive-retire`（8/8）、`verify-m0`（8/8）、`verify-m1`（7/7）、`verify-phase-c-cognition`（10/10）、`verify-r09-storage-integrity`（7/7）通过；`verify-o09-storage-hardening` 首轮 Electron 出现 1 次 T5 DirLock 多进程竞态残留偶发失败，随后连续 3 次均 10/10 PASS。
- 全量 `verify-all` 收尾尝试（系统 Node）：plan 103 门；9 项共享门禁与 `verify-m0`–`verify-m6` 通过后停于 `verify-v23-hardening` T4。原因为 `preview-server` 的 `.superfish.lock` mtime 快照在两个子进程期间跨过 live DSH 宿主约 5.003s 一次的生产锁心跳（隔离单跑同套件仍 14/15，仅 T4 同一断言；其余 14 项及隔离迁移演练通过）；与本分支改动无关，未改生产锁、未停宿主，也未据此宣称全量 103/103。
- 本次未改 schema/迁移/数据；回退只需按上表 `git revert` 对应提交，无生产数据回滚步骤。

## 五、残余与后续

1. 环境性偶发（均非本线改动，未修复、未写成绿）：① o09 T5 在 Electron 首轮出现一次 `.superfish.lock.reap-claim.lock` 残留，系统 Node 与 Electron 重跑均通过，建议单列排查 DirLock 多进程竞态；② v23 T4 在 live DSH 宿主持有生产锁时与宿主每约 5s 的锁心跳抢 mtime 快照，建议测试侧在 live host 持有锁时跳过 mtime 断言或改为存在性/内容断言，单列处理。
2. `run-etl.mjs` / `etl-from-frozen.ts` 仍留，需产品决策是否下线。
3. 归档两条 hive 迁移脚本的已知缺陷仅在 README 记档，未修复也不应执行。
4. 本线只收敛 `sqlite-storage.ts` 的机械透传；审计 06 其余冗余/过度设计项未在本分支处理。
