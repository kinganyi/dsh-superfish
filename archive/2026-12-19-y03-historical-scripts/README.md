# Y-03 · 已退役的 v29/hive 一次性脚本（冻结归档）

> **基线与归属**：`main @ cddcd19`（Wave 0 + Wave 1 已合入）· 分支 `audit/w2-cleanup` ·
> `task_id=i8-w2-cleanup` · `delegation_ref=tree-bc441b21be00afba/i8-w2-cleanup@v1` · `actor=w2-cleanup`
>
> **续跑归属（r2 收尾）**：`task_id=i8-w2-cleanup-r2` · `delegation_ref=tree-bc441b21be00afba/i8-w2-cleanup-r2@v1` · `actor=w2-cleanup-r2`
>
> **归属回绑（r3 收尾）**：`task_id=i8-w2-cleanup-r3` · `delegation_ref=tree-bc441b21be00afba/i8-w2-cleanup-r3@v1` · `actor=w2-cleanup-r3`
>
> **只读封存**：本目录不是活跃脚本面。`package.json`、`scripts/verify-all.mjs`、构建/类型检查、
> 文案/边界门禁都不加载这里的文件。请勿对生产数据运行这些脚本。

## 为什么归档而不是留在 `scripts/`

`dsh-hive` 退役改造已完成：`src/` 与 `tests/` 中已无 `dsh-hive` 运行时依赖（只剩注释里的历史替换说明），
`verify-hive-retire.mjs` 的 T1–T8 仍覆盖当前 K0–K3 契约。下面两份 `SP-RETIRE-HIVE-20261213` 一次性
脚本只被旧 T9 自测引用；审计 06 / 代码解读卷六确认它们带有防护/入口缺陷，不应继续作为可随手执行的运维工具：

| 文件（原路径 `scripts/…`） | 行数 | `cddcd19` blob | 处置 |
|---|---:|---|---|
| `migrate-session-presets.mjs` | 2,504 | `3457f4e0251e40728f3971d715e675e0069801f9` | 原字节归档于此 |
| `prepare-hive-retire-config.mjs` | 1,095 | `05fe98f134e1163831592147bd9a2d32994dde02` | 原字节归档于此 |

已知缺陷（仅作历史出处；本次没有修复，也不要据此执行）：

- `migrate-session-presets.mjs`：`isLiveSessionsDir` 只检查 `sessions` 主目录，漏检同级 `session_projcache`
  （`--scan-projcache` / `--apply-projcache` 等的运行期防护可被绕过）；`isMainModule` 在 Windows 盘符大小写
  不一致时可能静默退出 0。审计 06 §一 / 代码解读卷六 #16。
- `prepare-hive-retire-config.mjs`：`isMainModule` 同样对 Windows 盘符大小写敏感（小写盘符调用可能静默退出 0）。
  审计 06 §一 / 代码解读卷六 #17。
- 两者原被 `scripts/verify-hive-retire.mjs` 的 T9 `--self-test` 子进程回归覆盖；Wave 2 已从该套件移除 T9，
  只保留 T1–T8 活跃回归，避免 `verify-all` 引用已退役脚本。

## 归档字节

归档文件与 `cddcd19` 版本**内容一致**，未改写 import：它们仍写 `import … from "./toolchain.mjs"`，
因此在 `archive/…/` 下直接执行会找不到 `./toolchain.mjs`（预期，防止被误用）。归档副本的当前工作区
SHA-256（按仓库检出的换行形式）：

- `migrate-session-presets.mjs`：`72440cb736c0dc026d712cb81abf843468a5660bea070bed6522c2eaaae0eb24`
- `prepare-hive-retire-config.mjs`：`d234ba7575b1e4f6a583c7069a89daa169544c484df9df82984f89525fb3173f`

确需历史复现时，请在隔离分支/临时目录用 `git show cddcd19:scripts/<name> > <temp>/scripts/<name>`
连同同提交的 `scripts/toolchain.mjs` 还原，并先修复上述缺陷；结论不得直接写回本归档。

## 同批「显式移除、不入归档树」的 v29 一次性脚本

这两份是已执行完毕的一次性 v29 数据修补/审计归档脚本，全仓 0 引用（旧 `verify-all` 也未调度）；按审计 06
「立即删」与 Wave 2 死代码清理口径从 HEAD 移除。**Git 历史与 `cddcd19` 仍可完整恢复**，未改写历史：

| 原路径 | 行数 | `cddcd19` blob | 移除依据 |
|---|---:|---|---|
| `scripts/remediate-case-attribution-v29.mjs` | 2,057 | `8346cb9636c0da59b548d949d33b34c411b84e52` | 0 引用；一次性案例回绑；Wave 0 `df3b968` 已完成脱敏（内置改为合成自测夹具、真实清单改由外部 `--plan` 提供） |
| `scripts/archive-audit-noise-v29.mjs` | 1,468 | `77ef248a3526107737d392da62e1e0c71df33084` | 0 引用；一次性审计噪声归档；帮助注释仍引用不存在的 `tools/analysis-autopilot.mjs`；回滚计数/回执有已知逻辑错（约 `:837`/`:865-867`/`:921`） |

恢复只读副本：`git show cddcd19:scripts/remediate-case-attribution-v29.mjs > <temp>/remediate-case-attribution-v29.mjs`
（另一份同理）。恢复后仍需先按当前 schema 与审计结论复核，不应直接对生产库运行。

## 同批仍保留的活跃回归

- `scripts/verify-hive-retire.mjs`：T1–T8 保留并继续由 `verify-all` 调度（退出 0 仍为 8/8 PASS）；
  仅删除 T9（两条历史迁移脚本的 `--self-test` 依赖）与未再使用的 `spawnSync` 导入。
- `scripts/run-etl.mjs` / `src/storage/etl-from-frozen.ts`（冻结 v1 冷迁）**本次未动**：仍有 `package.json` 的
  `etl` 脚本、`host/index.ts` 导出与 `verify-m0.mjs` 引用，是否下线需产品决策，见审计 06 的「评估清理」项。

## 全量清理台账

文件/符号级清单、验证命令与回退方式见 [`docs/CLEANUP-LEDGER.md`](../../docs/CLEANUP-LEDGER.md)。
