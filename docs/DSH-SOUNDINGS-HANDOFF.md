# SuperFish 新版 · 给 DSH 维护者的合入与部署方案

2026-12-16 ｜ 候选分支 `codex/soundings` ｜ 已做隔离预览，未合入主仓，未部署

**当前有一项独立于代码测试的发布阻断。** 桌面 profile 的声明路径和实际可解析路径不一致。可以先做独立集成和测试，核对完装载路径并获得用户对预览的发布确认后再更新正式环境。本交接文档不授予发布权限。

| 项目 | 值 |
| --- | --- |
| 主仓 | `I:\app\dsh-superfish`，包版本保持 2.9.0 |
| 工作树 | `I:\app\codex\worktrees\soundings\dsh-superfish` |
| 实现提交 | `0c2a9a9e0364f3e5d5181d1f55a7a4425885d097`，含完整前后端、检查与示例脚本 |
| 父提交 | `38b600ef4385e0513e9cdfa0116224ec54a3d24a`，含 owner 继续推进讨论 |
| 文档 | [产品范围与后续路线](./SUPERFISH-NEXT.md) · [架构与数据边界](./architecture-consolidation.md) |
| 当前预览 | [浅色](http://127.0.0.1:41993/) · [深色](http://127.0.0.1:41993/?theme=dark)，切回跟随宿主时 URL 主题生效 |

本次包含主机代码与控制库扩展，旧前端交接文档只作历史记录。不要单独替换 client.js，也不要重新拣选旧前端提交。

## 1. 先核对 DSH 的实际装载位置

此机检查时，`I:\app\DSH-Home\home\profiles\desktop\package.json` 的 bundles 启用了 dsh-superfish，依赖声明指向 `I:\app\dsh-superfish`。其 `node_modules\dsh-superfish` 却是一个指向 `I:\app\superfish\dsh-plugin` 的符号链接，目标是另一仓库的旧版 0.2.0。系统 Node 与 Electron Node 从该 profile 解析出的主机和客户端均在旧目录。检查时安装锚点没有先命中同名包。

这是对磁盘和候选解析结果的检查。正在运行的 DSH 可能有自己的安装锚点、profile、缓存和已加载模块。先由 DSH 侧查明本次运行实际使用的启动参数、安装锚点、profile 和已装载插件路径。检查脚本按本机 DSH 源码 `packages/boot/app-boot/src/profile.ts` 的 resolveBundleDir 顺序查找。它只读取清单和文件信息，不装载插件或打开数据库。

下列命令使用同一个 PowerShell 会话。路径若有变化先按实际安装修正。Electron 只以 Node 模式运行。用 spawnSync 等待 GUI 子系统的可执行文件返回退出码。

```powershell
$Repo = 'I:\app\dsh-superfish'
$Delivery = 'I:\app\codex\worktrees\soundings\dsh-superfish'
$Change = '0c2a9a9e0364f3e5d5181d1f55a7a4425885d097'
$env:DSH_SOURCE = 'I:\app\dsh-build\src-0.3.0-rc.2'
$env:DSH_HOME = 'I:\app\DSH-Home\home'
$env:DSH_ELECTRON = 'I:\app\DSH-Home\app\DeepSeek Harness.exe'
$ProfileDir = Join-Path $env:DSH_HOME 'profiles\desktop'
$InstallAnchor = 'I:\app\DSH-Home\app\resources\app.asar\package.json'
Set-Location -LiteralPath $Delivery
function Test-SuperFishReleasePath {
  node -e "const p=require('node:child_process').spawnSync(process.env.DSH_ELECTRON,process.argv.slice(1),{stdio:'inherit',env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}});process.exit(p.status??2)" scripts/check-profile-resolution.mjs --profile $ProfileDir --install-anchor $InstallAnchor --expected $Repo
  if ($LASTEXITCODE -ne 0) { throw '发布路径或产物不符，请保留现场并检查 DSH 配置' }
}
Test-SuperFishReleasePath
```

按本轮观察，上一步会报错，符合预期。若实际入口不同，用正确的 profile 和锚点复核。若确认该 profile 误指旧插件，先记录原符号链接的类型、原始目标、清单和可回退的安装状态。在用户同意的维护窗口中，通过 DSH 的插件维护流程修复指向，复检必须命中正式发布目录。不要把旧仓当发布目录，不要用测试工作树替换生产链接，不要在 profiles 下执行 pnpm install，不要在 profile 里重复插入同名 Cordis 行。修复映射可能会改变下一次启动的插件版本，需要单独记录。

## 2. 独立集成

同一仓库优先引用完整提交号。若转交的是增量 bundle，先用 `git bundle verify <文件>` 复核父提交是否存在，再执行 `git fetch <文件> refs/heads/codex/soundings`。不要导入预览数据库。先核查主线最新提交和未提交改动，主仓保持原状。

```powershell
Set-Location -LiteralPath $Repo
git status --short --branch
$Start = git rev-parse main
git merge-base --is-ancestor "$Change^" $Start
if ($LASTEXITCODE -ne 0) { throw '当前主线不包含交付基线，请先审查主线演进' }
$Tag = Get-Date -Format 'yyyyMMdd-HHmmss'
$Integration = "I:\app\codex\worktrees\review-$Tag\dsh-superfish"
git worktree add -b "review/soundings-$Tag" $Integration $Start
if ($LASTEXITCODE -ne 0) { throw '未能创建独立集成工作树' }
Set-Location -LiteralPath $Integration
git cherry-pick $Change
if ($LASTEXITCODE -ne 0) { throw '先逐项处理冲突，再重新验收' }
$Integrated = git rev-parse HEAD
git diff --check $Start HEAD
if ($LASTEXITCODE -ne 0) { throw '检查变更格式' }
node scripts/verify-all.mjs
if ($LASTEXITCODE -ne 0) { throw '集成门禁失败' }
node scripts/build-artifact-check.mjs
if ($LASTEXITCODE -ne 0) { throw '构建指纹不符' }
```

以上只拣选一笔实现，文档可另行纳入。若选择整支合并，应先检查分支差异和合并父链，并据此调整回退提交。若主线已经含有等效实现，先比对再决定，避免二次拣选。主线前进时重新集成。verify-all 已经会构建一次，禁止并发构建。使用支持原生 TypeScript 类型擦除和 node:sqlite 的 Node，确保第二运行时存在，预期为 5 项共用检查加 23 组动态检查各跑两遍。

## 3. 复现预览

当前预览的数据在交付工作树 `.tmp\tide-b694HG`，只含生成的示例。服务已经运行时直接访问。要从集成树重验，先串行完成构建，再在集成树执行下列命令。

```powershell
node scripts/seed-companion-preview.mjs
```

脚本在当前工作树的 .tmp 下生成唯一目录，打印启动命令。用打印的实际目录和一个空闲端口，例如 `node scripts/preview-server.mjs --port 41997 --data-dir ".tmp/tide-实际后缀"`。不传 data-dir、指定生产路径、复用其他进程占用的目录或启用 allow-live-write 都不适用于预览。只监听本机回环，允许本机免认证模拟本人，勿存个人资料或对外开放端口。前端刷新读取最新 client.js，主机代码变化后需要重启对应隔离服务。

### 验收清单

- 亮暗色、跟随宿主、紧凑模式、六个入口、原生会话跳转和全局快捷对话。展开工作线后右栏和左侧标题不跳动。新项目与旧项目的进度仍取会话任务汇总。
- 示例含 3 条工作线、7 个会话、5 个 BOT、9 项草稿职能、63 篇知识、54 条记忆。双脑左右各 63 个节点。选中与取消节点不增加页面高度。讨论组、图片粘贴、回复和继续推进讨论连续可达。
- 主页点击约定，在详情中履约、恢复或改期。测试「请记住……」确认、修订、跨段查询与查看旧版。检查未确认的建议没有成为正式记录。测试「开启免打扰」和「切到深色模式」需要点确认，验证后恢复原设置。
- 真机用无敏感内容的对话从模型 A 切到 B，确认可以接着聊。主动选本地后恢复模型，确认勾选界面和发送范围。自动回退后恢复模型，普通问题仍可接续。关闭资料许可，检查不可再查阅已关闭来源。用虚构文本测前史单轮附件和停止回答。不要拿私人档案做验收样本。
- 在真实桌面检查本人身份传递、模型目录、会话切换、输入法、宿主重启后身份 ID、执行回执和原设置。未授权请求预期 403。可用模型属于宿主，隔离预览无真实模型服务。

## 4. 仅在本人确认发布后

1. 记录本次验收的 Start、Integrated、实际加载路径和当前版本。使用原有热备份取得一致性快照，包括控制库和需要保留的语料及冷卷。另备份知识库外部文件、存储路径配置、profile 和已部署的完整 lib，注明对应提交。核对备份能在隔离环境打开。安排保存工作，正常退出宿主，避免两个进程争用同一数据目录。
2. 独立复查第一节的装载结果和实际宿主参数。确认 main 仍等于 Start，主仓和集成树干净，Integrated 的父提交等于 Start，验收后无其他变更。任何一项有变化就回到集成步骤。
3. 在主仓执行 `git merge --ff-only $Integrated`，成功后串行执行 `node scripts/build.mjs` 和 `node scripts/build-artifact-check.mjs`。一次性保持主机、客户端、语料 worker、声明、迁移和构建指纹配套。构建失败不要启动宿主。再次运行发布路径检查。
4. 正常启动 DSH，核准启动日志中的插件路径与版本、六个入口、原数据规模和三库健康，再做真机验收。若 UI 有主页但主机 /companion 返回 404，优先检查主机是否仍为旧构建。503 先查控制库扩展版本或初始化日志，403 先核对本人身份传递，不能放开生产认证。

### 数据与回退

第一次打开新版主机会在 control.sqlite 中以事务建立 sf_companion_* 扩展 v1，含身份、对话、消息、版本化记录及 FTS5 索引。主线控制库 v12、记忆库 v7、语料库 v4 的迁移号没有改变。插件包号仍为 2.9.0，核对候选版本应看提交和产物指纹。

- 只做了隔离集成时，保留现场供诊断即可。没有生产数据迁移。
- 已发布后若需回退，先停止宿主并备份新增数据。若只有该笔集成且没有后续改动，核对提交号再 `git revert --no-edit $Integrated`，成功后串行重建并校验。若有新提交，单独评估依赖和冲突，保留用户改动。不要强制重置。
- 构建不可用时，恢复与回退源码匹配的整套 lib。若维护窗口还调整了 profile，按原始记录恢复相匹配的装载状态，分别复核主机和前端。旧代码可忽略附加表，不要手删表、锁或用示例库覆盖生产。回滚源码不会撤销已确认的主题或免打扰设置。
- 整库恢复只用于明确的数据事故。恢复到发布前会丢失此后新增的对话、记忆和其他业务写入。先保留故障现场和当前一致性备份，单独核对数据损失范围并取得本人同意。个人 JSON 导出用于审阅，不能直接代替整库恢复。

## 5. 已取得的证据

- 交付树 `.tmp/final.log` 显示 verify-all 51/51 通过，系统 Node 26.14.0、DSH Electron Node 24.22.3。严格类型检查零错误，211 个文件分层检查零违规，宿主契约 43/43。实际使用 DSH_SOURCE 指向 rc.2 源码，历史检查名称仍可能显示 alpha.1。已有测试发现正式宿主持锁时按设计跳过了生产快照逐字节比较，隔离副本迁移检查仍执行。
- Edge 无头验证了亮暗主题、九种宽度、到期入口、记录和修订、前史导入、全局对话、设置确认、项目跳转和图谱交互。1059 × 871 下工作线展开前后按钮位置和宽度一致，图谱选择前后高度一致。模型交接用模拟服务验证，未调用真实账户。发布路径检查在上述本机配置下预期失败，不包含在 51 项代码检查中。
- 本次交付树 lib 的 SHA-256 如下。不同工作树路径、换行符和工具链可能影响构建结果，应在各自工作树对照本次生成的 build-stamp.json。

| 文件 | SHA-256 |
| --- | --- |
| index.js | `091a09506d2ebb437774c4085fa7653ea2d932a4c7d8e262c5693034aad2e7b4` |
| client.js | `aeb6771c112ef5be77203248396b1e00cc056418159658393f0e91c7f679d81d` |
| corpus-worker.js | `135738133f1bc6dd5f9319b94dd3ecb777dc6756263ebc403f884eff375261ef` |
