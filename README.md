# SuperFish

**给 DeepSeek Harness 的第二大脑与项目治理插件。**

SuperFish 是运行在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）里的一个插件。它把你和 AI 的共同工作台补齐四件事：

- **记忆**：你和 AI 说过的话、做过的决定，跨会话留得下来，下次开新会话还能找回。
- **项目**：项目、工作线、BOT 花名册、推进组讨论，都有地方放、有人跟进。
- **职能与进化**：把做过的事沉淀成可复用的「职能」，用记分卡对账——变好了还是退化了，有数可查。
- **人在环**：AI 只负责提案，拍板的人永远是你。

---

## 它长什么样

安装并启用后，DSH 的 SuperFish 面板有五页：

- **项目**：项目总览、工作线、BOT 与岗位、项目推进组（讨论串、@ 提及、附件）。
- **BOT 与职能**：职能（`sffunction@1`）列表、修订版本、记分卡与四门校验。
- **记忆与知识**：记忆条目、知识库与语料、双脑图谱、两跳溯源。
- **进化**：待你拍板的提案、三个分析组（知识库 / 全域语料 / 记忆整理）的自动运行。
- **设置**：模型路由、预算、存储位置等。

SuperFish 还会在 DSH 里注册一套以 `superfish_` 开头的工具，让 AI 能够读写记忆、提议与更新职能、操作项目与推进组——**所有正式生效的动作都要过你这一关**。

## 安装

**你需要先装好 DeepSeek Harness（DSH）0.3.0-rc.2 或更新版本。**

当前版本尚未发布到 npm，请从本仓库的源码目录安装：

```sh
git clone https://github.com/kinganyi/dsh-superfish.git
dsh plugin --profile <你的 profile 名> add ./dsh-superfish
```

把 `<你的 profile 名>` 换成你正在用的 DSH profile（桌面端通常是 `desktop`）。装好后**正常关闭并重启 DSH** 让插件生效。

> 如果你用的是 DSH 桌面版，也可以打开「插件 → 添加插件」，直接选择这个目录。

## 第一次用，可以这样开始

1. 在「项目」里建一个项目，填上名字和说明。
2. 给你的 BOT 分配岗位（比如「项目负责人」或者某条工作线的成员）。
3. 在「项目推进组」里，对着 BOT 说话、派活、讨论；消息会留下讨论串。
4. 当 AI 跑出了值得记下来的东西，它会变成一条**提案**放进「进化 → 待我拍板」——你可以直接采纳、改一句再采纳，或者带理由拒绝。
5. 采纳过的内容会进入记忆或职能，**下一个会话**的 AI 开场就能看到。

## 数据在哪里

- 全部数据都在**你自己的电脑上**：`DSH 数据目录/superfish/` 下的三个 SQLite 库（control / memory / corpus）。
- 插件不上传你的记忆、语料或项目数据到云端。
- 看「设置」里的存储位置可以确认当前数据目录。

## 给开发者

- 源码：`src/`（TypeScript / TSX），构建产物：`lib/`（不随仓库提交，由构建生成）。
- 需要 Node ≥ 24.22.3。

```sh
node scripts/typecheck.mjs
node scripts/build.mjs          # 构建 lib/ 并校验产物指纹
node scripts/verify-all.mjs     # 全量门禁
```

## 许可

[MIT](./LICENSE) © 2026 anyi
