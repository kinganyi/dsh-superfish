<!-- source-sha256: d008d1e05aff734567e67eb18b75f58b62200ad633a8d599ea8f3cc91f75713d -->
# SuperFish 版本与 DSH 宿主适配对照表

> 对应 npm 包 [`dsh-superfish`](https://www.npmjs.com/package/dsh-superfish) · 随发版与版本核对同步更新

## 先看这几条规则（选版本前必读）

1. **两个安装通道**：npm `latest` 是默认正式标签，`beta` 是内测标签（当前 `latest` = `2.11.2`，`beta` = `3.0.0-beta.7`）。内测安装：`dsh plugin --profile <profile> add dsh-superfish@beta`；指定版本精确安装：`dsh plugin --profile <profile> add dsh-superfish@<版本号>`。
2. **「范围覆盖」不等于「实测通过」**：`engines.dsh` 是 DSH 官方自动拦截的版本范围（包不含该范围时宿主会拒绝启用或更新）；只有标 🟢 的组合才是真实环境跑过验证的（不表示所有边角扩展路径均无已知边界）。
3. **版本号相同，内容可能不同**：个别历史阶段存在同号不同源码/数据库结构的情况，回退或选版请同时看下方的三库结构版本（`control/memory/corpus`），不要只看版本号。
4. **回退代码 ≠ 回退数据**：数据库结构升级后旧代码不会自动把数据库降回去。凡标注 `restore-only` 的版本，回退前必须先退出桌面并恢复升级前整组三库一致备份；不要只退回代码。
5. **历史包不删除**：已发布 npm 版本永久保留（不主动撤回删除），存在严重风险的版本用 `deprecated` 警告标记并指向替代版。

## 表一 · 各版本身份、宿主范围与数据库结构

| 版本 | npm 当前标签 / 状态 | 声明的 `engines.dsh` | 三库结构 `C/M/K` | 降级模式 | 说明 |
|---|---|---|---|---|---|
| [3.0.0-beta.7](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.7) | 当前标签：`beta` | `>=0.4.1-alpha.1 <0.5.0-0` | `83/11/6` | `restore-only` | **当前 beta 内测推荐版**：内测说明焕新版（83/11/6 结构）：业务代码与 m7 封版源码逐字节一致，`engines.dsh` 为 `>=0.4.1-alpha.1 <0.5.0-0`；包内介绍文档更新为新版并附标准 GitHub Release 三件套。 [Release 与离线包](https://github.com/kinganyi/dsh-superfish/releases/tag/v3.0.0-beta.7) |
| [3.0.0-beta.6](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.6) | 历史版本（无标签指向） | `>=0.4.1-alpha.1 <0.5.0-0` | `83/11/6` | `restore-only` | 3.0 Beta 内测第 6 版（83/11/6 结构）：源码树与封版一致，`engines.dsh` 收窄为 `>=0.4.1-alpha.1 <0.5.0-0`，附标准 GitHub Release 离线包与校验清单。 [Release 与离线包](https://github.com/kinganyi/dsh-superfish/releases/tag/v3.0.0-beta.6) |
| [3.0.0-beta.5](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.5) | 历史版本（无标签指向） | `>=0.3.0-rc.2 <0.5.0-0` | `83/11/6` | `restore-only` | 3.0 Beta 内测第 5 版（83/11/6 结构）；npm 包源码树比 beta.6 起的同源版多带 55 个旧源码文件，新装内测请优先看当前 `beta` 推荐版。 |
| [3.0.0-beta.3](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.3) | 历史版本（无标签指向） | `>=0.4.0-rc.1 <0.5.0-0` | `81/11/6` | `restore-only` | 早期 3.0 内测版（81/11/6 结构，比当前少 2 项 control 迁移），已由后续版本取代。 |
| [3.0.0-beta.2](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.2) | 历史版本（无标签指向） | `>=0.4.0-rc.1 <0.5.0-0` | `81/10/5` | `restore-only` | 早期 3.0 内测版（81/10/5 结构），已由内测后续版本取代。 |
| [3.0.0-beta.1](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.1) | 历史版本（无标签指向） | `>=0.4.0-rc.1 <0.5.0-0` | `81/10/5` | `restore-only` | 早期 3.0 内测版（81/10/5 结构），已由内测后续版本取代。 |
| [2.11.2](https://www.npmjs.com/package/dsh-superfish/v/2.11.2) | 当前标签：`latest` | `>=0.3.0-rc.2 <0.5.0-0` | `45/9/5` | `restore-only` | npm 默认标签 `latest` 指向的 2.x 正式版，但已标记弃用警告：此包数据库结构仅到 control 45（45/9/5），与后续内测的 83/11/6 结构不同；已升级 3.0 内测的用户切勿安装它回退。 |
| [2.10.0](https://www.npmjs.com/package/dsh-superfish/v/2.10.0) | 历史版本（无标签指向） | `>=0.3.0-rc.2 <0.4.0` | `14/8/4` | `restore-only` | 旧 2.x 版本（14/8/4 结构），已被新版取代，不建议用于新装或回退新库。 |
| [2.9.1](https://www.npmjs.com/package/dsh-superfish/v/2.9.1) | 历史版本（无标签指向） | `>=0.3.0-rc.2 <0.4.0` | `14/8/4` | `restore-only` | 旧 2.x 版本（14/8/4 结构），已被新版取代，不建议用于新装或回退新库。 |
| [2.9.0](https://www.npmjs.com/package/dsh-superfish/v/2.9.0) | 历史版本（无标签指向） | `>=0.3.0-rc.2 <0.4.0` | `14/8/4` | `restore-only` | 旧 2.x 版本，数据库结构较老（14/8/4）；声明上界 <0.4.0 会包含 0.4.0-alpha 预发布。已被新版取代。 |
| [0.0.0-stage](https://www.npmjs.com/package/dsh-superfish/v/0.0.0-stage) | 已标弃用警告 | 未声明（全放行） | 未标定 | `restore-only` | 2026-12 早期测试包，未声明 engines.dsh，已标记弃用警告，请勿使用。 |
| 3.0.0-beta.4（仅 GitHub） | 未发 npm | `>=0.3.0-rc.2 <0.5.0-0` | `83/11/6` | `restore-only` | 曾推送到 GitHub main 的历史快照，未发布到 npm，无 Git tag，npm 用户无法安装此版本。 |

> 注：`C/M/K` 分别指 `control` / `memory` / `corpus` 三库的数据库迁移结构版本号，不是文件个数（例如 corpus 结构版本 6 对应 5 个迁移文件属正常跳号设计）。

## 表二 · 已核对的「DSH 宿主 × SuperFish 版本」组合

| DSH 宿主版本 | SuperFish 版本 | 验证结论 | 声明范围覆盖？ | 使用建议 |
|---|---|---|---|---|
| `0.4.1-alpha.1` | `3.0.0-beta.5` | 🟢 实测通过 | 是 | 同源码封版已在此 DSH 版本正式环境实测通过；新装内测建议直接选同源码的标准内测推荐版 `3.0.0-beta.7`。 |
| `0.4.1-alpha.1` | `3.0.0-beta.5` | 🟡 静态核对通过·待真机验证 | 是 | 声明范围覆盖且构建测试通过，但此精确包未单独做完整真机安装验收；首次安装前建议先备份数据。 |
| `0.4.1-alpha.1` | `2.11.2` | ⚪ 声明覆盖·未做适配核对 | 是 | 声明范围虽覆盖，但此 npm 包为旧数据库结构（45/9/5），已标弃用警告，不建议安装或回退。 |
| `0.4.1-alpha.1` | `3.0.0-beta.1` | ⚪ 声明覆盖·未做适配核对 | 是 | 声明范围覆盖此宿主版本，但尚未做针对性真机回归测试；如需使用请先备份并小范围验证。 |
| `0.4.1-alpha.1` | `3.0.0-beta.2` | ⚪ 声明覆盖·未做适配核对 | 是 | 声明范围覆盖此宿主版本，但尚未做针对性真机回归测试；如需使用请先备份并小范围验证。 |
| `0.4.1-alpha.1` | `3.0.0-beta.3` | ⚪ 声明覆盖·未做适配核对 | 是 | 声明范围覆盖此宿主版本，但尚未做针对性真机回归测试；如需使用请先备份并小范围验证。 |
| `0.4.1-alpha.2` | `3.0.0-beta.5` | 🟢 实测通过 | 是 | 同源码封版已在此 DSH 版本正式环境实测通过；新装内测建议直接选同源码的标准内测推荐版 `3.0.0-beta.7`。 注：此宿主版本下外部 ACP 扩展连接存在已知兼容问题（不影响日常对话与项目功能）。 |
| `0.4.1-alpha.2` | `2.11.2` | ⚪ 声明覆盖·未做适配核对 | 是 | 声明范围虽覆盖，但此 npm 包为旧数据库结构（45/9/5），已标弃用警告，不建议安装或回退。 |
| `0.4.0-rc.1` | `3.0.0-beta.1` | ⚪ 声明覆盖·未做适配核对 | 是 | 声明范围覆盖此宿主版本，但尚未做针对性真机回归测试；如需使用请先备份并小范围验证。 |
| `0.3.0-rc.4` | `3.0.0-beta.3` | 🟠 声明范围外·需豁免或新版 | 否 | 声明范围不含此宿主版本，DSH 官方机制会拦截加载。不建议强行豁免，请升级 DSH 或换匹配版本。 |
| `0.4.1-alpha.1` | `3.0.0-beta.6` | 🟡 静态核对通过·待真机验证 | 是 | 声明范围覆盖且构建测试通过，但此精确包未单独做完整真机安装验收；首次安装前建议先备份数据。 |
| `0.4.1-alpha.1` | `3.0.0-beta.7` | 🟡 静态核对通过·待真机验证 | 是 | 当前推荐内测版本（npm `beta` 标签指向 `3.0.0-beta.7`）：构建与发布测试全过，离线包与 npm 包哈希一致；首次全新安装前建议备份数据。 |
| `0.4.1-alpha.2` | `3.0.0-beta.7` | 🟡 静态核对通过·待真机验证 | 是 | 当前推荐内测版本（npm `beta` 标签指向 `3.0.0-beta.7`）：构建与发布测试全过，离线包与 npm 包哈希一致；首次全新安装前建议备份数据。 注：此宿主版本下外部 ACP 扩展连接存在已知兼容问题（不影响日常对话与项目功能）。 |

---

离线安装包与逐版发布说明见 [GitHub Releases](https://github.com/kinganyi/dsh-superfish/releases)；所有已发布历史版本也可在 [npm 版本列表](https://www.npmjs.com/package/dsh-superfish?activeTab=versions) 查看并精确安装。
