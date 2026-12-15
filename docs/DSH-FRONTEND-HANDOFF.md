# SuperFish 前端合入与部署方案

供 DSH 侧维护者执行 · 2026-12-15 · 原状态：**已完成隔离预览，未合入 main，未部署**（以下为交接原文，保留作历史记录）

> **DSH 侧集成与发布记录（2026-12-15 14:48 +08:00）**：已由 DSH 主线维护者独立完成复核、隔离集成、全量验收与主仓合入。交付提交 `e4758c2` 被拣选为 `e30a28d`（基于 `9438bab`）；另以 `8a86509` 修正 `verify-v28-session-hygiene` 的 control v11 校验并纳入 `verify-all`；`codex/tideline-ui` 以普通合并 `fb70e79` 纳入交接文档；已被取代的 `codex/tideline` 开发快照以保留主线的 ours 策略记录为祖先 `9a22263`，其旧 WIP 未回写主线。主仓构建 `lib/client.js` SHA-256 与交付记录逐字节一致（`9847b5ce94a3a1c34deb8b8d99f8bb774aeb3066410805c60562fbc6534ffad0`）；最终 `verify-all` **47/47 全绿**（系统 Node 侧 26 步含 21 组套件，加上 21 组 Electron Node 套件；`verify-v28-session-hygiene` 双运行时均 5/5、98 断言），日志 `.tmp/verify-all-frontend-final.log`。全部 8 个非 main 本地分支已并入 main 并删除，7 个非 main 工作树已移除；原临时预览证据归档到工作区 `.tmp/frontend-handoff-20261215/`，临时预览服务已停止。部署前 `lib` 备份在 `I:\app\superfish-lib-20261215-143800`。后续状态以工作区 `SESSION_STATE.md` 与 `docs/` 为准。

> **只拣选 `e4758c20182849bef18865c331562c9f76a9169e`。** 先在独立集成工作树验收。用户确认预览并授权正式发布后，才能更新主仓和桌面端。此文档本身不授权发布。

| 项目 | 本次交付 |
| --- | --- |
| 同一 Git 仓库 | `I:\app\dsh-superfish` |
| 交付工作树 | `I:\app\codex\worktrees\tideline\dsh-superfish`，分支 `codex/tideline-ui` |
| 前端提交 | `e4758c20182849bef18865c331562c9f76a9169e`，单一父提交，另有一笔独立交接文档提交 |
| 基线 | `9438bab872572730b40f859b37dabd12604b6e92`，插件包 `dsh-superfish@2.9.0` |
| 改动边界 | `src/client/**` 内 81 个文件，另含 [设计说明](./frontend-design.md) 和 [海景图集说明](./seascape-prompt.md) |
| 不变部分 | 版本号、API 类型、后端、宿主注入清单、SQL、迁移、依赖和测试脚本均沿用基线 |
| 本机构建参考 | `lib/client.js` 的 SHA-256 为 `9847b5ce94a3a1c34deb8b8d99f8bb774aeb3066410805c60562fbc6534ffad0`。集成分支若有新改动，以该次构建生成的 `lib/build-stamp.json` 为准 |

研发分支 `codex/tideline` 含早期工作快照和多次合并。不要整支合入，不要复制整个目录或用旧版测试覆盖主线。交付提交已保留 2.9.0 的 `publishIntent`、修订草稿处理和发布失败回读。旧组件 `NavPopover.tsx` 与 `OverlayHost.tsx` 的删除是有意的。插画随客户端打包，不需要额外的静态服务器。

## 1. 先看预览

- [示例项目 · 41988](http://127.0.0.1:41988/) 有三条工作线、七个会话、两个讨论组、63 篇文档和 54 条记忆。适合看展开、聊天和双脑。服务启动时载入后端，前端刷新时读取工作树最新构建。
- [大样本副本 · 41986](http://127.0.0.1:41986/) 在 2.9.0 上启动，验收时有 4 个项目、296 篇文档、592 条记忆与 13 个 BOT。适合核对长列表、真实规模图谱及主线接口。
- 两个入口均为本机临时服务。刷新后用「设置」切换浅色、深色、跟随宿主。`?theme=dark` 只模拟宿主偏好，插件里明确指定的主题优先。
- 本机如需恢复服务，先检查端口和脚本路径，确认原服务已停止。仅在上述交付工作树下按需运行 `node .tmp/demo.mjs --port 41988` 或 `node .tmp/current.mjs --port 41986`。分别固定使用 `.tmp/demo` 和 `.tmp/data-current`。同一隔离数据目录只能有一个服务。若需要预览重新集成的版本，先让服务读取对应候选工作树的构建，并单独准备数据副本。
- `.tmp`、本地截图、预览脚本和数据均未提交。严禁预览连接 `I:\app\DSH-Home\.dsh-data\superfish`，不要复制锁文件或删除生产锁。独立服务用于本机预览，禁止作为正式服务发布。

## 2. 在主仓之外集成

当前桌面插件挂载点 `I:\app\DSH-Home\home\profiles\desktop\node_modules\dsh-superfish` 是指向 `I:\app\dsh-superfish` 的目录联接。**在主仓运行 build 或 verify-all 会改写宿主读取的 lib。** 预验只在集成工作树运行。不要在 profiles 下安装依赖，不要修改联接或 Cordis 配置，不要并发构建。

下面各段使用同一 PowerShell 会话。先确认本机分支和挂载关系未变化。目录名若已占用，换一个新的集成目录和分支名，保留原目录。

```powershell
$Repo = 'I:\app\dsh-superfish'
$Candidate = 'e4758c20182849bef18865c331562c9f76a9169e'
$Base = '9438bab872572730b40f859b37dabd12604b6e92'
$Stage = 'I:\app\codex\worktrees\sf-integration\dsh-superfish'
$Integration = 'integrate/superfish-tideline'
Get-Item -LiteralPath 'I:\app\DSH-Home\home\profiles\desktop\node_modules\dsh-superfish' |
    Select-Object FullName, LinkType, Target
git -C $Repo status --short --branch
git -C $Repo show --stat --oneline $Candidate
if ($LASTEXITCODE -ne 0) { throw '找不到前端提交，请先核对本地仓库' }
$Start = git -C $Repo rev-parse main
git -C $Repo merge-base --is-ancestor $Base $Start
if ($LASTEXITCODE -ne 0) { throw '目标主线不含交付基线，请先核对版本' }
git -C $Repo diff --stat $Base $Start -- src/client
git -C $Repo worktree add -b $Integration $Stage $Start
if ($LASTEXITCODE -ne 0) { throw '创建集成工作树失败' }
Set-Location -LiteralPath $Stage
git cherry-pick -x $Candidate
if ($LASTEXITCODE -ne 0) { throw '请逐项解决集成冲突后继续验收' }
git diff --check $Start HEAD
if ($LASTEXITCODE -ne 0) { throw '发现补丁格式问题' }
git diff --name-status $Start HEAD
git diff --exit-code $Start HEAD -- . ':(exclude)src/client/**' ':(exclude)docs/**'
if ($LASTEXITCODE -ne 0) { throw '出现交付范围外的修改' }
$Integrated = git rev-parse HEAD
```

如果本机只有交付包 `superfish-ui-e4758c2.bundle`，在 `git show` 之前用 `git -C $Repo bundle verify <实际包路径>` 核验，再用 `git -C $Repo fetch <实际包路径> refs/heads/codex/tideline-ui` 取回对象。交付包要求本机已有基线及其历史。无需推送到远端。

如主线已前进，逐项保留更新的业务行为。特别检查 `src/client/api.ts`、`pages/bots/FunctionDraftEditor.tsx` 的弃用意图、发布确认和失败回读，以及对话附件、成员归属和审批接口。冲突处理后用 `git add -- <已处理文件>` 和 `git cherry-pick --continue`，再重新检查差异。若决定取消此次拣选，在集成工作树执行 `git cherry-pick --abort`。

## 3. 构建和验收

本机验收使用系统 Node 26.14.0 与 DSH Electron 内置 Node 24.22.3。构建工具来自 DSH 源码环境。以下 `DSH_HOME` 指向为旧迁移演练单独准备的本机隔离副本，只对当前测试进程及其子进程生效。换机时需要另备满足 `verify-v24-steering.mjs` T2 的历史样本。测试会优先查找工作树父目录相邻的 `DSH-Home`，请保持集成目录与正式安装分离。

```powershell
Set-Location -LiteralPath $Stage
$env:DSH_SOURCE = 'I:\app\dsh-build\src-0.3.0-rc.2'
$env:DSH_HOME = 'I:\app\codex\worktrees\tideline\dsh-superfish\.tmp\layout-qa\home'
$Fixture = Join-Path (Split-Path -Parent $env:DSH_HOME) '.dsh-data\superfish\control.sqlite'
if (-not (Test-Path -LiteralPath $Fixture)) { throw '先准备独立的历史测试样本' }
node scripts/verify-all.mjs
if ($LASTEXITCODE -ne 0) { throw '验收未通过，请停在集成工作树' }
node scripts/build-artifact-check.mjs
if ($LASTEXITCODE -ne 0) { throw '构建指纹不一致' }
git status --short
```

`verify-all` 已包含构建。若工作树未自动发现 DSH Electron，补跑下段。以子进程方式使用内置 Node，不启动桌面界面。测试结束后关闭这个测试终端，正式启动 DSH 时不要沿用测试环境变量。

```powershell
@'
const fs = require("node:fs")
const { spawnSync } = require("node:child_process")
const exe = "I:/app/DSH-Home/app/DeepSeek Harness.exe"
const manifest = fs.readFileSync("scripts/verify-all.mjs", "utf8")
const tests = [...manifest.matchAll(/name: "(verify-[\w-]+) \(system node\)/g)]
if (tests.length < 20) throw Error("请检查当前主线验收清单")
for (const [, test] of tests) {
  const result = spawnSync(exe, ["scripts/" + test + ".mjs"], {
    stdio: "inherit", windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
  })
  if (result.error || result.status !== 0) throw result.error || Error(test)
}
'@ | node -
if ($LASTEXITCODE -ne 0) { throw '内置运行时验收未通过' }
```

### 本轮记录

- 严格类型检查、边界检查、构建与指纹校验通过。宿主兼容契约 43/43，自检捕获 61 个变异。按主线清单分别运行 20 组系统 Node、20 组内置 Node 用例，最终 40/40 通过。首次从工具环境运行时 M5 找不到本机 Node 可执行程序，v24 缺历史样本，改用本机 PowerShell 及上述隔离样本后均通过。
- **额外旧用例有基线问题。** 主线 `scripts/verify-v28-session-hygiene.mjs` 未列入 `verify-all`，T1 写死控制库为 v10，实际主线已包含 `0011_v29_loop_closure.sql`。原脚本结果为 4/5。使用研发分支 `be8ec1f` 已有的 v11 校验副本，两种运行时均通过 5/5、98 个断言。副本同时核对附件列、修订快照列及 v8 升级回放。可用 `git diff 9438bab be8ec1f -- scripts/verify-v28-session-hygiene.mjs` 单独审查。此差异留给主线维护者处理，前端交付未改测试和数据库。
- Edge 在 360、480、840、1059、1300 像素宽度下分别检查 22 个页面状态，共 110 个。覆盖亮暗主题和 Windows 占位滚动条。自动化中的写请求由浏览器拦截模拟，主线运行时测试使用隔离数据。
- 独立预览已挂载并模拟测试会话标注和决策卡。正式 DSH 的会话跳转、实际动作卡集成、系统缩放和重启持久性仍需在宿主中复核。

### 人工复核重点

| 场景 | 通过条件 |
| --- | --- |
| 项目跟进 | 1059 × 871 下反复展开工作线和会话，页头与右侧讨论区宽度不变。筛选和清空时输入框不缩短。工作线进度与会话汇总一致。 |
| 讨论 | 切换组、回复、指定接收人、粘贴图片和多行输入均可用。输入高度达上限后内部滚动。只在示例环境测试发送。 |
| 知识与图谱 | 个人知识库、共享记忆、断链与入库可达。图谱选中节点或展开关系时画布不变高，Esc 先收关系列表再取消选中。 |
| 角色与进化 | 头像选择、上传和裁剪可达。职能草稿、证据、发布与回滚入口保留。分析引擎按钮对齐，授权与拒绝确认可取消。不要对真实数据执行发布或撤销。 |
| 设置与浮层 | 成功、失败、手动关闭、悬停、重读均不挤动表单。删除确认靠近按钮并默认聚焦取消，Esc 恢复焦点。隐藏工作区不浮出通知。 |
| 宿主 | 主题跟随和手动覆盖正常，紧凑模式、联合检索、溯源和原生会话入口可达。检查弹窗焦点、中文输入法和宿主侧栏。 |

## 4. 仅在用户同意发布后更新桌面端

1. 记录 `$Start` 和 `$Integrated` 两个完整提交号。确保验收的集成提交未再变化、主仓仍在 main、工作区干净、主线未前进。任何一项改变都应重新集成验收。安排保存工作并正常退出 DSH，确认其他构建已结束。不要强制结束进程或操作数据库。
2. 用新 PowerShell 会话进入 `I:\app\dsh-superfish`。把前述两个提交号分别设为 `$Start` 与 `$Integrated`。备份主仓部署前完整的 `lib` 到仓库外的唯一目录，记录挂载路径。若有主线源码与现有构建不配套的情况，先查明当前实际运行版本。
3. 只在这个发布窗口执行下段。工作树已经在同一 Git 仓库内，无需拷贝源文件或手动覆盖单个 bundle。

```powershell
Set-Location -LiteralPath 'I:\app\dsh-superfish'
if ((git branch --show-current) -ne 'main' -or (git status --porcelain)) { throw '主仓状态已改变' }
if (-not $Start -or -not $Integrated -or (git rev-parse HEAD) -ne $Start) { throw '请重新核对验收提交' }
if ((git rev-parse "$Integrated^") -ne $Start) { throw '集成提交必须直接基于已核对主线' }
$Backup = Join-Path 'I:\app' ('superfish-lib-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
if (Test-Path -LiteralPath $Backup) { throw '请另选备份目录' }
Copy-Item -LiteralPath '.\lib' -Destination $Backup -Recurse -ErrorAction Stop
git merge --ff-only $Integrated
if ($LASTEXITCODE -ne 0) { throw '主线已变化，请重新集成' }
node scripts/build.mjs
if ($LASTEXITCODE -ne 0) { throw '构建失败，保持 DSH 关闭并执行回滚' }
node scripts/build-artifact-check.mjs
if ($LASTEXITCODE -ne 0) { throw '指纹失败，保持 DSH 关闭并执行回滚' }
```

4. 正常启动 DSH，打开 SuperFish，复查五个工作区及宿主项。记录部署前后提交、备份目录、构建指纹和验收结论。正式环境仅做非破坏性检查。

## 5. 回滚

- 合入前直接停止在集成工作树。若拣选尚有冲突，使用 `git cherry-pick --abort`。主仓和已运行的 DSH 无需改变。
- 已合入且发布失败时，保持或恢复 DSH 关闭。核对主仓状态及实际合入提交。若本次是上述单一提交且尚无后续改动，执行 `git revert --no-edit $Integrated`，成功后串行重建并运行 `node scripts/build-artifact-check.mjs`。有后续提交或冲突时交由主线维护者单独处理，禁止强制重置。
- 如无法重建，先确认源码和备份确实属于同一版本，再将失败的 `lib` 整体移至独立故障留档目录，恢复原 `lib` 的完整备份，校验通过后再启动。不要混搭 `client.js`、`index.js`、`migrations` 和 `build-stamp.json`。
- 本交付没有数据库变更。回滚勿还原或清空生产数据，也不要把隔离样本同步到 DSH。头像仅存在各浏览器或宿主的本地存储中，不随 Git 交付。
