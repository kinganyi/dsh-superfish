<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/social.jpg">
    <img src="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/tide.jpg" width="100%" alt="SuperFish 3.0 Beta · 潮汐来信。让每次 AI 协作，都有下文。">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-superfish?activeTab=versions"><img src="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/beta.svg" alt="npm beta"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/host.svg" alt="DeepSeek Harness 插件"></a>
  <a href="./LICENSE"><img src="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/license.svg" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="#desk">会话协作</a> · <a href="#review">审稿</a> · <a href="#memory">记忆</a> · <a href="#go">安装</a> · <a href="#inside">架构与源码</a>
</p>

**SuperFish 是 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的开源项目协作与记忆插件。** 你可以在一个对话里指挥多个 AI 会话分头工作，回到同一个地方审稿、改稿、定稿。下次再开会话，伙伴还能沿用你确认过的经验。

> 🎏 **上手前先读**：[作者写的《必读丨SuperFish 说明》](https://larkcommunity.feishu.cn/wiki/Z314wIp1iif6YbkCgBgcFeQTnJd) —— 含适用边界（仅限个人本机使用）、作者小故事、3.0 Beta 演示与开发思路；也可以直接把这个链接交给你的 AI 读，帮它判断适不适合安装。

<a name="desk"></a>

https://github.com/user-attachments/assets/b68775dc-b479-40af-8bb8-c043d2015b0f

## 发一条消息，几个会话一起开工

海边驿站攒了三百多封读者来信。你想把它们做成一期数字特刊。打开 DSH，在项目经理的会话里说：

> 这期做《潮汐来信》。请大家分头做封面、选稿和拆信网页，先给我看封面。

![工作示意。中间的项目经理安排分工，左侧三个会话陆续开始工作。可以旁观选稿、选中文字转发给网页会话，在右栏找到资料或追加便签。](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/desk.svg)

<sub>工作示意 · 以已绑定会话、开启协作的项目为例。项目经理按需唤起相关会话。</sub>

**看左边，谁在忙一眼就知道。** 封面、选稿、网页几个会话陆续转起来。想知道选稿进展，点会话旁的「旁观」，小窗里就能看到它正处理哪一步。关掉小窗，你还在原来的对话里。

**看到一句好想法，顺手递给另一个会话。** 比如「信封打开时，让纸船漂出来」。选中这句话点「转发文本」，挑中网页会话，补一句「手机上也要能点开」。可以先放进对方的输入框，也可以直接发送。整条消息也能转发。

**往右看，资料和常用的提示词就在手边。** 开工时，「项目资料」里只有目录和简报。做着做着，排期表、设计说明和分镜脚本也收了进来。新会话要接手，点「提示词」就能把查找项目资料的方法放进输入框。常说的「两版并排放，标出各自适合的场景」也可以存成「提示词便签」，随时追加到草稿里。

封面先到了。你从右栏的 **项目成果** 打开它，把意见转给设计师。选稿那边继续忙，网页那边等你定下配色。整个过程，你都可以留在最初那个会话里。

<details>
<summary><b>看项目资料实拍</b>　·　随手记的便签，怎样让同一个项目里的伙伴也用得上？</summary>

便签可以同步到项目资料库，也可以单独设置跨项目可见。前者方便项目内共享，后者方便你在不同项目复用同一句话。资料是否对伙伴开放，由共享设置决定。

![演示项目的七份资料，包括海报要点便签、排期、预览端口、工作目录、交互说明、脚本与简报](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/library.png)

</details>

<a name="review"></a>

## 审稿时，把意见留在那一版上

第一版是月夜里的纸船，第二版是晨雾中的鲸。你更喜欢第二版，只担心刊名会挡住灯塔。切到那张图，框出左上角，写下 **「刊名放在左上方，别挡住灯塔的光。」**

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/mark.png">
  <img width="100%" src="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/review.gif" alt="演示项目实拍。切换纸船和鲸两版封面，框选批注位置，选择要收到意见的伙伴。">
</picture>

<sub>「潮汐来信」内置演示项目 · 切换版本、框选批注、选择接收人　<a href="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/mark.png">看高清静帧 ↗</a></sub>

在 **现场**，你能区分「只是提个想法」和「要求改一版」。前者让伙伴先听听意见，后者明确要交新稿。满意了就点「收下这一版」。过几周想找回它，去 **作品** 按类型或来源筛选，还能沿着「原地看来路」找到它所属的项目和版本。

<details>
<summary><b>看现场实拍</b>　·　九件成果同时推进，哪几件在等我？</summary>

「正在推进」把需求原文、历次交付和伙伴的来话放在一起。图中手册到了第五版，右侧写明这次更新了暖金色板和纸张打样参数。

![正在推进，手册第五版与第一至第五版切换、伙伴来话和修改入口](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/project.png)

「全部作品」按件看进度。选稿和排版还在做，海岸实拍图集遇到阻碍，另有三件等你审片。

![现场里的九件成果，分别显示待开工、伙伴在做、待你审片和遇到阻碍](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/work.png)

</details>

<a name="memory"></a>

## 下一期，哪些事值得记住？

**「这期用鲸」是这期的决定。「每次交两版，并说明各自适合的场景」才值得下次继续用。** SuperFish 把原始材料、你认可的经验和伙伴的工作方法分开保存。

| 你想找什么 | 去哪里 | 在《潮汐来信》里 |
| --- | --- | --- |
| 当时到底说了什么？ | **语料** | 找到讨论刊名位置的那段原话，回看上下文。 |
| 现在以哪份文件为准？ | **知识文档** | 打开特刊简报，查原文、来源和版本。 |
| 下次还要提醒吗？ | **AI 记忆** | 把「封面要留出刊名的位置」留给相关伙伴或项目。 |
| 怎样让伙伴照这个方法做？ | **职能** | 把出两版、说明取舍、检查遮挡写进工作步骤，发布后挂载给设计师。 |

![关系图谱实拍，左边是知识文档，右边是 AI 记忆与职能，可以搜索和定位关联节点](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/map.png)

<sub>关系图谱 · 左边看文档之间的关系，右边看经验和方法的关联。可以按关键词定位节点。</sub>

### 同一位伙伴，换个会话也能接着合作

**会话** 是具体干活的窗口，**伙伴** 是你反复合作的对象，**岗位** 决定它在这个项目里能做什么。比如同一位体验设计师，在特刊里负责视觉，在另一个项目里可以只接一项改版任务。她能带上已挂载的职能和适用的长期记忆，项目资料按各自的共享范围取用。

![伙伴实拍，超级肥鱼与九位专业伙伴，涵盖产品、架构、工程、质量、评审、安全、发布、复盘和体验设计](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/partners.png)

### 超级肥鱼怎样从这次合作里学习

在 **日常总控**，你可以直接和超级肥鱼讨论手头的工作。进入 **经验学习**，她能从历史对话和知识库中筛选值得回看的内容，整理记忆与职能。到了 **系统进化**，你可以查看提案、修订后采纳、暂缓、拒绝，或就一条提案授权 AI 判断。

![经验学习实拍，选择历史对话、知识库或记忆与职能，查看筛选进度和各批次记录](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/learning.png)

<sub>经验学习 · 画面中的数量来自一个实际使用环境。初筛选出的是待精读片段，只有采纳的经验才进入记忆，职能修订另行发布。</sub>

<details>
<summary><b>换个项目看</b>　·　做软件、写专栏、整理知识库</summary>

- **做软件**　让一个会话修导出功能，另一个准备边界样例。把复验设为依赖修复交付的任务。下次再碰到同类故障，先查当时的复现条件和验证记录。
- **写专栏**　把采访原文和写作指南放在知识库里，交给不同会话整理引文与校对事实。把主编反复强调的用词偏好留给写作伙伴。
- **整理知识库**　只用一个会话也可以。从某条记忆回看出处，把只适用于旧项目的决定留在原处，给长期有效的经验补上适用条件。

</details>

<a name="go"></a>

## 安装 3.0 Beta · 潮汐来信

当前内测版 [`3.0.0-beta.7`](https://www.npmjs.com/package/dsh-superfish/v/3.0.0-beta.7) 走 npm 的 `beta` 通道。已安装 DSH 的用户可以在「插件 → 添加插件」填写 `dsh-superfish@beta`，也可以用命令行。把 `<profile>` 换成你正在使用的配置名。

```sh
dsh plugin --profile <profile> add dsh-superfish@beta
```

正常关闭并重启 DSH，打开 **SuperFish → 新手指引**。想先看效果，可以从内置的「潮汐来信」开始。已有自己的项目，则可以直接整理工作区或现有会话。

> [!NOTE]
> 本版面向个人在可信的本机 DSH 环境中使用，暂不开放跨设备、跨 Agent 协作。项目记录保存在本机。使用在线模型时，参与分析的内容可能发给你配置的模型服务。导入资料前，请先确认共享范围和模型设置。

<details>
<summary>兼容范围、指定版本和本地安装包</summary>

需要 Node.js `>=24.22.3` 和 DSH `>=0.4.1-alpha.1 <0.5.0-0`，已实测基线为 `0.4.1-alpha.1` 与 `0.4.1-alpha.2`。升级前建议备份已有数据。选择一种安装方式即可。

```sh
# 固定 npm 版本，将 <version> 替换为实际版本号
dsh plugin --profile <profile> add dsh-superfish@<version>

# 已有预构建安装包
dsh plugin --profile <profile> add <本地tgz路径>
```

需要分发相同构建时，可以使用同一个 `.tgz`。GitHub 自动生成的 `Source code (zip)` 和源码目录都不能直接当插件安装包。安装无须 `prepare` 或 `allowBuilds`，请勿在 DSH 的 profile 目录里运行 `pnpm install`。

远端运行边界如实说明：**旧驻点 · 一次性远程执行**（设为远端驻点的任务按一次性远程执行处理，**不唤醒本地成员会话**）；**远端持久分身（Phase1A+1B，本地集成；`avatarEnabled` 默认关闭，生产未启用）**，其 Phase1B 桥当前**只记录请求后立即返回 deferred**。


</details>

<details>
<summary>主题、模型预算、权限与备份在哪里调？</summary>

进入「设置」可跟随 DSH 切换明暗、调整字号和自定义配色。模型路由与预算、能力开关、权限与审计、存储与备份也在这里。

![设置实拍，自定义主题编辑器和左侧的模型、权限、存储及备份入口](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/preferences.png)

</details>

<a name="inside"></a>

## 架构与源码

**DSH 运行会话、工具和模型，SuperFish 组织项目关系、协作和长期记录。** 两者靠会话标识关联。派给谁、谁收到了、谁真的交出了文件，分别有记录。因此，一个会话还在等回复时，你可以先核对另一个会话交来的版本。

[![从发起项目到复用经验的系统数据流，点击放大](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/13.svg)](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/13.svg)

<sub>全系统数据流 · <a href="https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/13.svg">打开矢量原图 ↗</a>　图集对应 <a href="https://github.com/kinganyi/dsh-superfish/tree/fa39f9ab113d929b02ffc32b2e7c672b939a4467">3.0.0-beta.7 发布源码</a></sub>

| 从一个问题开始读 | 实现入口 |
| --- | --- |
| 左右侧栏和消息操作如何挂进 DSH？ | [旁观窗](./src/client/spectate/index.tsx) · [右侧项目助手](./src/client/sidebar-rail/index.tsx) · [消息与选区](./src/client/native-slots/registerNativeSlots.ts) · [转发](./src/client/forward/SessionForwardDialog.tsx) |
| 会话启动时，能看到哪些内容？ | [宿主接入](./src/host/index.ts) · [项目岗位](./src/host/project-role-context.ts) · [共享记忆](./src/host/shared-memory-context.ts) · [已挂载职能](./src/host/skills-provider.ts) |
| 谁能开工？中断后怎样避免重复派发？ | [委派与依赖](./src/app/delegation-coordinator.ts) · [会话唤醒与回执](./src/app/steering-dispatcher.ts) · [成果跟进](./src/app/projects/n1-project-follow-service.ts) |
| 信息如何留下来，再变成候选经验？ | [资料收录](./src/app/library-capture.ts) · [分析批次](./src/app/analysis-runner.ts) · [后台任务](./src/app/ai-task-worker.ts) |

<details>
<summary><b>展开全部 15 张技术图</b>　·　按问题阅读，可放大看细节</summary>

| 主题 | 图解 |
| --- | --- |
| 认识系统 | [01 两条记录](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/01.svg) · [02 六个模块](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/02.svg) · [03 宿主与本地存储](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/03.svg) |
| 分工与交付 | [04 分轮与定稿](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/04.svg) · [05 多会话编排](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/05.svg) · [06 会话上下文](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/06.svg) |
| 经验从哪来 | [07 资料与方法](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/07.svg) · [08 伙伴与岗位](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/08.svg) · [09 学习与决策](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/09.svg) |
| 持续工作 | [10 DSH 调用时序](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/10.svg) · [11 长工程维护](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/11.svg) · [12 超级肥鱼](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/12.svg) |
| 深入运行机制 | [13 全系统数据流](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/13.svg) · [14 三种调度机制](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/14.svg) · [15 中断与恢复](https://raw.githubusercontent.com/kinganyi/dsh-superfish/ac0a3088e3dd2c94138bc7c82b42772f6fef5dd7/atlas/15.svg) |

</details>

---

**哪一步还需要你反复交代？** 欢迎在 [Issues](https://github.com/kinganyi/dsh-superfish/issues) 里讲一个具体场景。遇到故障时，请附上 DSH 和插件版本，隐去私密对话、凭据和本机路径。

<p align="center"><a href="https://www.npmjs.com/package/dsh-superfish">npm</a>　·　<a href="https://github.com/kinganyi/dsh-superfish/tree/showcase">项目图集</a>　·　<a href="https://github.com/kinganyi/dsh-superfish/blob/showcase/compatibility.md">版本适配</a>　·　<a href="./LICENSE">MIT License</a>　·　<a href="#desk">回到开头 ↑</a></p>
