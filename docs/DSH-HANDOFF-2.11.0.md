# SuperFish 2.11.0 项目资料与密码凭证 · DSH 合入交接

2026-12-19 · 致负责接手的 DSH 开发者或 AI

**当前阶段为本地预览。功能已提交到独立工作树，尚未合入主线、发布或切换正式插件。** 用户要求先预览。收到正式上线指令前，限于源码集成、隔离验证和预览。

| 交付项 | 位置 |
| --- | --- |
| 主仓 | `I:\app\dsh-superfish` |
| 开发工作树 | `I:\app\codex\worktrees\project-library\dsh-superfish` |
| 待合分支 | `codex/project-library`，本机 Git 已有此分支，无须从远端拉取 |
| 功能提交 | `b95d553e07bd21e286457156f73d37d5fffd71ac`，包含代码、验证脚本和使用说明 |
| 开发起点 | `ae9a5fb`。交接时主线为 `ad80f89`，期间主线仅改 README 视频。已用 `git merge-tree --write-tree main HEAD` 模拟合并，无冲突 |
| 配套说明 | [使用、授权、数据生命周期与回退](./PROJECT-LIBRARY.md) · [架构与模块](./ARCHITECTURE.md) |

**接手顺序**　先检查目标分支差异，再合入和构建。完成双运行时全量验证、Edge 验收及隔离 DSH 联调后，向用户反馈预览。最后一次全量运行曾中断，详见下方验证记录。

## 先看成品

在本机打开[浅色预览](http://127.0.0.1:41997/)或[深色预览](http://127.0.0.1:41997/?theme=dark)。预览使用开发工作树 `.tmp/project-library-*` 的临时数据目录（由种子生成），初始数据均为虚构样例。本机预览绕过 DSH 登录，绝对不要在此录入真实凭据。服务停止后按下文重新生成干净样例即可。

1. 在「项目跟进 → 示例项目 · 资料管理 → 项目资料」查看 9 条资料。选「试读版验收清单」对比引用原文和资料版本，再试「引用已有」与「新增资料」。
2. 选「地图接口服务 · API Key → 指定会话」，观察授权对象。转到「知识记忆 → 密码与凭证」，查看「测试服务器 · 登录账号」的项目关联、明文和读取记录。初始样例分别示范本人可见和项目共享。
3. 在「联合检索」输入 `tools-kit`，选「构建工具链」直达相应项目。普通资料进入联合检索，凭据单独检索。窗口变窄时可从详情返回列表。

## 保留的产品约定

- **先复用、再补录。** 项目可以引用知识库文档、当前项目记忆、项目文档、工作目录和 KR 交付物。设备、远程路径、依赖、服务地址、产出和其他说明也可手工添加。外部位置只登记，不会自动扫描、登录或上传。来源有变更时由本人核对，失效或对 AI 不可见的来源不得继续交给 BOT。
- **只存一份秘密。** 系统凭据库保存当前密码或密钥。各项目分别引用和授权。资料版本只记元数据及来源版本，不提供旧密码回滚。项目删除时清理项目资料并解除关联，保留全局凭据。共享凭据更新会影响引用它的所有项目。
- **用户已明确同意同项目的写入会话和获共享会话按需读取单条明文，无需逐次批准。** 绑定活跃项目花名册后才有资格。只关联项目不会默认授权全员。本人手工新增默认仅本人，自动收录的凭据默认允许写入会话。指定成员依赖花名册记录、BOT、内部会话三者。整个项目共享包含以后加入的有效成员。撤权后拒绝后续访问，解密返回前再核验一次。不得以同一 BOT 名称、目录相同或模型自报身份替代这些检查。
- **收录分两路。** 明确、长期可用的单项资料由宿主从新的直接用户输入中识别，先在项目内查重。未确认的新密码不得覆盖旧值。可识别但用途不明的密钥和模型提议进入「待确认」。示例、临时项、混合密钥、明确要求不保存等情形按规则跳过。无历史全文回填。识别规则无法覆盖任意自然语言。
- **凭据的交付方式。** `sfcred://<id>` 是引用，本身不授予访问权。BOT 工具查到引用后按需解密。本版不写入 `.env`、临时明文文件或子进程环境变量。面板复用已验证的 DSH owner 身份，不额外弹出 Windows Hello。只加密密码与密钥，账号、标题、地址、说明和授权元数据可在本地数据库中读取。已发给模型的明文可能保留在模型提供方和宿主历史，撤权无法收回已发送的内容。

## 合并时重点核对

| 改动区域 | 接手时核对的文件与行为 |
| --- | --- |
| 宿主事件与角色上下文 | `src/host/index.ts`、`src/app/session-runtime.ts`、`src/host/project-role-context.ts`。保留实时事件接线、会话归属核对、成员工具指引和关闭时释放凭据进程 |
| 收录与语料 | `src/app/library-capture.ts`、`src/domain/redact.ts`、`src/app/adapters/dsh-adapter.ts`。核对目标 DSH 的用户来源、工具调用 ID、嵌套消息结构。保持原始密码与工具返回值不进入资料元数据，检查可识别内容的语料脱敏 |
| 数据与授权 | `src/app/library-service.ts`、`src/domain/library.ts`、`src/domain/executors-policy.ts`。拒绝优先，允许策略不能代替条目授权。检查 `library.read`、`library.write`、`credential.read`、`credential.write` 与项目级拒绝 |
| 密钥保管 | `src/host/project-secret.ts`。Windows 当前用户 DPAPI，单条最多 16 KiB。通过匿名管道传输，空闲 20 秒后退出。保护服务不可用时拒绝存取密钥，普通资料独立可用 |
| 持久化 | `src/storage/library-store.ts`、`src/storage/m1-projects-store.ts`。控制库幂等建四张表，项目删除与解除关联在同一事务。记忆库和语料库没有新表 |
| 面板与模型工具 | `src/host/routes/library-routes.ts`、`panel-routes.ts`、`library-tool.ts`、`tool-registry.ts`。面板 `/superfish/api/library` 仅 owner 可用。工具 `superfish_project_resource` 仅开放 `search`、`propose`、`reveal`，身份取自宿主，禁止把秘密放入工具参数 |
| 界面 | `src/client/pages/projects/ProjectLibrary.tsx`、`LibraryDetails.tsx`、`LibraryEditor.tsx` 由项目页和记忆页复用。核对 `App.tsx`、`CommandPalette.tsx`、`PoliciesSection.tsx` 的跨页跳转、权限和检索。明文不得进入前端共享缓存 |

## 在隔离集成分支验证

在目标仓库的干净集成分支操作。执行以下检查时，HEAD 应指向待接入的最新主线或集成分支。不要覆盖现有工作树、重置其他人的改动或从开发目录复制构建产物。

```powershell
git status --short --branch
git log -1 --oneline codex/project-library
git diff --stat HEAD...codex/project-library
git merge-tree --write-tree HEAD codex/project-library
```

确认目标分支正确后合入 `codex/project-library`。本地只需功能代码时可选取提交 `b95d553`。两种路径选一种。若主线已升级版本，按接收分支的发布计划调整 `package.json`。请保留主线最新 README 视频链接。

以下路径对应本次 Windows 验证环境，迁移时换成目标 DSH 的源码和可执行文件。所有命令在插件源码根目录运行。按顺序执行，上一项出错时先查看日志。一次只运行一个构建，`verify-all` 已经包含构建。不要在 DSH 的 profiles 目录安装依赖。

```powershell
$env:DSH_SOURCE = 'I:/app/dsh-build/src-0.3.0-rc.4'
$env:DSH_ELECTRON = 'I:/app/DSH-Home/app/DeepSeek Harness.exe'
node scripts/verify-all.mjs
```

```powershell
$env:SF_PLAYWRIGHT = 'I:/app/MOGA-src/node_modules/playwright/index.mjs'
node scripts/verify-library-browser.mjs
```

浏览器测试自行创建临时数据，默认端口 41998。要另开预览，运行 `node scripts/seed-companion-preview.mjs --library`，再运行它输出的启动命令，可换为空闲端口。确认 `--data-dir` 指向新生成的 `.tmp/project-library-*`。严禁连接正式数据目录或使用 `--allow-live-write`。改了宿主代码要重启预览服务。

## 已验证和仍待验证的内容

**本次有分段通过的记录，没有在最终提交上一次跑完 74 项的记录。** 不要把分段结果写成发布验收通过。接收方应在合并后重新跑全量验证。整合后的门禁为 6 项共享基础检查 + 34 组脚本 × 2 个运行时 = 74 项；34 组中已含项目资料 3 个脚本与远程驻点 2 个脚本（主线原 29 组，项目资料单分支记录为 32 组，合入远程驻点后为 34 组）。共享检查中的静态文案门禁 `copy-lint` 为 Wave 3 新增，文案整改各波全部合入前它会按预期报出基线违规；合入后须随全量回归重跑。

| 范围 | 本机结果 |
| --- | --- |
| 静态和构建 | TypeScript 6.0.3 零错误，模块边界检查、宿主兼容检查及其自测、构建和产物指纹检查通过；文案门禁 `copy-lint` 为新增共享检查，待文案整改合入后重跑 |
| 双运行时 | 系统 Node 26.14.0 和 DSH Electron Node 24.22.3 分别通过 `verify-project-secret`、`verify-project-library-session`、`verify-project-library`、`verify-v31-kr-governance`。覆盖篡改、并发、关闭、宿主事件、真实 SQLite、面板、注册工具、跨项目拒绝、轮换及撤权 |
| 全量回归 | 当前整合后的门禁为 6 项基础检查和 34 组双运行时检查，共 74 项（34 组含项目资料 3 个脚本与远程驻点 2 个脚本）。较早一次全量运行（项目资料单分支阶段，当时 32 组）在 Electron 的凭据检查处中断，余下 10 项单独依次通过。改为短时复用凭据进程后，已在两套运行时重测受影响部分。最后一次从头运行在系统 Node 的 `verify-m5.mjs:201` 中断，另测 `where.exe node` 发生过 3 秒超时。未放宽门槛，该脚本两套运行时随后分别通过。整合后的当前 34 组 / 74 项仍待接收方重新跑全量验证 |
| Edge | `verify-library-browser.mjs` 通过。覆盖多行密钥、取消并继续编辑、保存、保留密码修改账号、关联和指定、15 秒隐藏、来源、归档恢复、深色联合检索、窄窗口返回。另在重启后的本机预览确认旧演示密文仍可解密、读取记录延续 |
| 未做 | 未连接正式库，未用真实密码或在线模型验证。Electron 的 Node 模式只验证运行时兼容，桌面宿主的真实用户事件、角色上下文、模型调用和目标版本的安装仍需下列联调 |

开发工作树下 `.tmp/` 有本机日志，未纳入 Git。重点看 `library-final.log`、`library-remaining.log`、`library-last-integration.log`、`library-last-ui.log`、`verify-release-211.log`、`library-m5-recheck.log` 和 `library-m5-standalone.log`。前后几次运行对应不同阶段，不能拼为同一次结果。

## 在隔离 DSH 测试配置中验收

准备 A、B 两个活跃项目。A 有写入会话甲和另一成员乙。B 有会话丙，丙与甲挂同一个 BOT。各会话须通过花名册正式绑定。另备未绑定会话丁。只用临时生成的无效字符串，避免把生产密码或真实 API key 带进复测。

| 操作 | 应看到的结果 |
| --- | --- |
| 甲发送「发布目录：/srv/project/releases」，再重复一次 | A 只增加一条普通资料，可以从联合检索打开 |
| 甲发送「生产服务器：192.0.2.8 账号：tester 密码：」并在同一行冒号后紧接随机 UUID | A 与系统凭据库指向同一条记录，甲可读取，乙、丙、丁不可读取。测试时别在消息中额外写「示例」「临时」等跳过词 |
| 乙试读，随后给乙授权，再撤销 | 未授权时查不到该密钥。获授权后可用 `reveal` 读取，无需再次批准。清空指定会话后仅本人可读。检查读取记录，不回显或粘贴值到报告 |
| 将凭据关联到 B，先不共享，再仅向 B 共享 | 仅关联时丙无权读取。共享后丙可读。解除 B 的引用后丙又失去权限，A 的配置不变 |
| 给甲恢复访问。再次发送相同用途、不同随机值的凭据 | 先进入「待确认」，既有引用仍取旧值。本人确认更新后引用 ID 保持稳定，历史中看不到旧密钥 |
| 撤销成员、替换指定会话、设置 `credential.read` 拒绝或归档凭据 | 旧授权不能带往新会话，拒绝规则生效。普通资料可见性应独立验证 |
| 编辑、隐藏或移除所引用的知识来源 | 变更有提示。过期、不可见、缺失的来源不会通过项目资料交给模型。手动核对来源后再更新 |
| 重新为 B 关联该凭据，再删除测试项目 A | A 的项目资料和授权已清理，B 仍有自己的引用。只在可丢弃测试数据中执行 |
| 检查宿主和语料 | 复核真实用户事件格式、工具名称、角色提示、自动查重、注入和检索结果。核查列表、资料版本、读取记录及可关联的工具语料不含明文。原始宿主聊天和模型输入可能有明文 |

## 获准后上线与回退

1. 记录当前 profile、插件来源、版本和完整安装路径，先通过宿主备份控制库、记忆库、语料库和关联文件。另行确认凭据可在上游重置。Windows 用户或设备变更时不能假设旧密文能解开，详见 [Microsoft DPAPI 说明](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)。
2. 正常退出目标 DSH 并确认数据目录无写入进程。按目标 profile 的插件更新流程切换到完整构建。后端和前端必须同版，保留旧插件供回退。未发布时不要用 npm 上同名旧包代替本地构建。
3. 重启后核对控制库 `sf_library_items`、`sf_library_projects`、`sf_library_versions` 和 `sf_library_events` 初始化，检查工具注册、旧项目数据和两处界面。用无效凭据短验收后清理测试引用和条目。
4. 若出现跨项目越权、明文误入资料历史、原项目数据异常或无法可靠恢复凭据，停止切换。先保全升级后的数据和脱敏日志，退出宿主，切回上一套完整插件。旧插件不了解新表，回退期间避免删除有关项目。需要还原备份时先评估备份后的新增数据，三库和文件作为同一时点恢复。
5. 向用户回报实际集成提交、验证结果、预览地址、未解决项及是否已切正式环境。不要在回报中附带任何真实凭据。
