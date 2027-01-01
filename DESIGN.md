# SuperFish 设计规范

更新：2026-12-30

## 方向
参照物是晨光画室里的作品舞台与书房：一件作品或一个正在推进的现场摊在明亮桌面中央，审片灯、色卡与修订尺退到发丝线与浅蓝纸面层级里；只有人伸手动作的位置（主按钮、当前选中项）落下高饱和蓝，她的立绘与动态只在画室尽头的主场大幅出现。（用户确认）

## 品牌资产（不动）
- 金色鲸鱼 Logo 使用 `src/client/agent/home/portrait/assets/logo-golden-whale.svg`；金瞳蓝发的「她」（超级肥鱼）主立绘与微笑差分使用 `src/client/agent/home/portrait/assets/r2-she-golden-master.webp`、`src/client/agent/home/portrait/assets/r2-she-golden-smile.webp`。（用户确认）
- 主场背景融合底图只用 `src/client/agent/home/portrait/assets/r2-studio-seaside-bg.webp` 或 `src/client/agent/home/portrait/assets/m3-home-bg.webp`，不另换风格冲突的背景图。（用户确认）
- 立绘克制：大幅立绘与循环立绘视频只在「超级肥鱼」主场出现，其它工作界面最多放小头像 `DiverPortrait`（定义于 `src/client/pages/bots/Mariners.tsx`），不在项目、记忆、设置页铺大幅人物立绘。（用户确认）
- 伙伴头像体系：伙伴头像统一由 `src/client/pages/bots/Mariners.tsx` 的 `DiverPortrait` 配合 `src/client/pages/bots/avatar.ts` 的 `useAvatar` 读取本机头像偏好渲染，换头像走 `src/client/pages/bots/AvatarPicker.tsx` 与 `saveAvatar`；不用几何印章顶替伙伴头像位，卡角也不放 `src/client/components/partners/CraftSeal.tsx` 的几何印章（手艺水彩横幅与左上工艺标签保留）。（用户确认）
- 定稿美术素材元数据 `sourceType` 一律为 `'owner-created'`（类型 `FinalAssetSourceType` 定义在 `src/client/agent/home/portrait/assets/manifest.ts`），不添加任何其它来源补丁标签。（用户确认）
- 品牌立绘、鲸鱼图与定稿视频一律通过 /superfish/api/v3/final-assets/ 静态 HTTP 资产路由加载（产品代码里写路由字符串，不写代码内嵌 base64 大图串）。（用户确认）

## 语义角色
颜色与变量数值的唯一源头在 `src/shared/theme-colors.ts`（`ThemeTokens` 字段与 `themeVarsFromTokens` 输出），经 `src/client/theme.ts` 的 `tokensToCssVars` 挂到壳层容器；本节只规定角色用在哪，不另建第二份色值表。（Agent 推断）
- `--sf-bg`：壳层与页面基底，浅色默认亮蓝白 `#F3F7FF`，不作卡片正文底色。（用户确认）
- `--sf-surface`：卡片、舞台视口外框与弹窗主体的纯白面块（`#FFFFFF`），承载 `--sf-ink` 正文。（用户确认）
- `--sf-surface-subtle` 与 `--sf-surface-hover`：浅蓝纸面分组底与悬停底，用于侧栏/次要分组与行悬停，不用来充当主按钮。（Agent 推断）
- `--sf-hairline` 与 `--sf-border`：1px 发丝分隔线与控件边框；`ThemeTokens` 的 `borderStrong` 槽只用于需强调的输入控件轮廓，不靠粗边框分块。（Agent 推断）
- 暗色基底与墨色：暗色下 `--sf-bg` 取深靛蓝 `#0B1326`、`--sf-surface` 取 `#14203B`、`--sf-ink` 取 `#F4F8FF`（同名变量按主题解析，数值写于 `src/shared/theme-colors.ts` 暗色槽位），暗色同样明快不灰暗。（用户确认）
- 暗色主强调：暗色按钮实心主色用 `--sf-btn-primary-bg`（`#1E6BFF` 配白字），文字强调色用 `#5BA0FF`，选中软底用半透明蓝预计算值；暗色面板上的说明小字对 `#14203B` 同样 ≥4.5:1。（用户确认）
- `--sf-ink`：标题与正文主墨（`#101B33` 深墨蓝，白底对比度 >14:1），浅蓝软底上同样用它。（用户确认）
- `--sf-ink-2` 与 `--sf-ink-3`：次级说明文字与最弱辅助小字；15px 辅助文字最浅只能用 `--sf-ink-3` 这一档，禁用更浅的灰字。（用户确认）
- 对比度底线：所有正文、标签、徽章与说明文字（含 15px 小字）前景与底色对比度 ≥4.5:1；控件边框对相邻底色 ≥3:1。（用户确认）
- `--sf-btn-primary-bg`（实心主按钮底 `#0B63F6`）、`--sf-btn-primary-fg`（按钮文字 `#FFFFFF`）、`--sf-btn-primary-hover-bg`（悬停 `#004FDB`）：只用于当前视图/表单/弹窗唯一主按钮与主操作，普通次级按钮不铺实心蓝底。（用户确认）
- 选中态：一级页签、列表选中项与分段页签选中态用软底 `#E6F0FF` + 文字/图标 `#0956D6` + 边线或下划线 `#0B63F6`，三值写于 `src/shared/theme-colors.ts` 或所在目录的预计算色板文件；`--sf-zone-accent` 仅作当前区域强调色，不大面积铺底。（用户确认）
- 辅助鲜艳强调（珊瑚、暖金、翠绿、星紫、天青）一律「浅软底 + 深一档字」成对使用；高饱和图形色块只做图形、进度或边线，不让 15px 小字压在上面。（用户确认）
- 状态色：成功、警告、危险分别取 `ThemeTokens` 的 `ok`、`warn`、`danger` 槽文字色配对应 Soft 浅底槽，不用状态色块直接当正文背景。（Agent 推断）
- 字体：中文与正文统一用 `--dsw-font-family` 宿主字体栈（回退 PingFang SC / Microsoft YaHei，像 DSH 官方原生功能），代码与长数字用等宽字体栈（`src/shared/theme-colors.ts` 中 mono 槽），标题靠字重与字号分层。（用户确认）
- 字号硬规则：所有用户可读文字（含标签、徽章、表格、元数据与 portal 弹窗内部文字）字号 ≥15px；弹窗脱离外层容器挂载时组件内部自己写 ≥15px。（用户确认）
- 形状：`--sf-r-panel`（面板 12px）与 `--sf-r-ctrl`（控件 8px）承担主圆角，小徽章用 4px 微圆角；纸张质感 `paperGrain` 默认保持 0，不叠纸纹噪点。（用户确认）
- 间距节奏：卡片内边距取 16–24px、页面区块间距取 24–32px、同一工具行内控件间距取 8–12px，以 4/8px 网格对齐；同级列表行高一致，不用随机魔法数凑对齐。（Agent 推断）
- 层级与阴影：优先用 `--sf-surface` 面块层级加 `--sf-hairline` 发丝线分层；阴影只给浮层、弹窗与当前聚焦舞台，不给每张普通卡片都加投影。（Agent 推断）
- 键盘焦点：`focus-visible` 态必须有清晰外轮廓或焦点角标框，不能只靠文字颜色轻微变亮；焦点指示对相邻背景对比度 ≥3:1。（Agent 推断）
- 功能图标统一用 24px 网格、currentColor 描边的线性 SVG（线宽 1.5–1.8），不用彩色 emoji 充当功能图标或状态的唯一载体。（Agent 推断）
- 动效：统一使用 `src/client/styles/motion.ts` 的 `SF_MOTION` 与 `UI_MOTION_CSS`，缓动用 `--sf-ease-out`，弹性反馈用 `--sf-ease-spring-soft`；按压 80ms 入 / 185ms 出，悬停 110–150ms，浮层进出 185–200ms。（Agent 推断）
- 动效属性：过渡只动 `transform` 与 `opacity`（加小面积背景/边框色），禁止过渡 `all` 和布局宽高（微型页签指示器除外）；`prefers-reduced-motion` 开启时停掉动画与缩放，只保留 140ms 透明度/颜色淡入。（Agent 推断）
- 透明与软底色在 `src/shared/theme-colors.ts` 用 `mixOpaque` 或 `rgba(...)` 预计算为确定值，组件内不写运行时颜色混合函数。（用户确认）

## 可用组件
- 按钮统一用 `src/client/components/ui/SfButton.tsx` 的 `SfButton`：`primary` 实心主按钮每个表单/视图只突出当前下一步一个，其余用 `secondary`、`ghost` 或 `danger`，默认 `type="button"`。（用户确认）
- 按钮图标与图标库统一用 `src/client/components/ui/icons.ts`（从 `src/client/components/ui/index.ts` 导入）：加号用 `SfPlusIcon`、外链用 `SfExternalLinkIcon` 并经 `SfButton` 的 `icon` 插槽传入；禁在按钮里写裸字符 `+` 或 `＋` 充当图标，图标与文字中心偏差须 ≤1.5px。（用户确认）
- 加载与完成反馈：异步中按钮用 `SfButton` 自带 `loading`（转圈、禁重复点击并设 `aria-busy`），完成用 `success` 内联勾，不弹阻断式「操作成功」大弹窗；加载占位统一用 `src/client/components/SfLoading.tsx` 而非自写转圈。（Agent 推断）
- 单行输入 `src/client/components/ui/SfInput.tsx` 与多行输入 `src/client/components/ui/SfTextarea.tsx`：新表单先用这两个，不手写裸 input/textarea 样式。（Agent 推断）
- 下拉选择统一从 `src/client/components/ui/SfSelect.tsx` 引入（经 `src/client/components/ui/index.ts`），不新用旧位置的 `src/client/components/SfSelect.tsx`。（Agent 推断）
- 开关 `src/client/components/ui/SfSwitch.tsx` 与字段容器 `src/client/components/ui/SfField.tsx`：开关只在有真实后端字段持久化时启用，没有持久化的开关撤下或明确禁用并写明原因。（用户确认）
- 页内分段页签用 `src/client/components/ui/SfTabs.tsx`；壳一级导航保留 `src/client/stage-n1/shell/index.tsx` 的壳页签容器与样式结构，不在页内再画一套一级壳。（Agent 推断）
- 进出过渡与减少动效感知用 `src/client/components/ui/motion.tsx` 的 `SfPresence` 与 `usePrefersReducedMotion`（可经 `src/client/components/ui/index.ts` 引入），不用自写定时器驱动显隐动画。（Agent 推断）
- 所有弹窗统一走 `src/client/components/ui/SfDialog.tsx` 的 `SfDialog`（portal 挂载、栈式层级、最大高度 `min(860px, 88vh)`、底部操作栏固定可见），不自绘全屏遮罩大弹窗。（用户确认）
- 来源溯源抽屉统一用 `src/client/components/ProvenanceDrawer.tsx` 的 `ProvenanceDrawer`（传 `target`、`onNavigate`、`onClose`）：点击溯源入口必须真实打开它，禁止传空回调让点击无反应。（用户确认）
- 晨光放映舞台容器 `src/client/components/scenes/StageLens.tsx`（`StageLens`）用于画面类成果的版本对比与审片，双槽淡入不闪白与三档决策坞版式以它的代码为准。（Agent 推断）
- 作品委托单与检视面板分别用 `src/client/components/scenes/CommissionSheet.tsx`（`CommissionSheet`）与 `src/client/components/scenes/InspectionPanel.tsx`（`InspectionPanel`）：需要下达/说明委托或并排核对指标时复用这两个场景组件，不另画同构弹窗。（Agent 推断）
- 伙伴头像 `src/client/pages/bots/Mariners.tsx` 的 `DiverPortrait`（传 `bot` 与 `useAvatar` 得到的 `avatar`）与换头像 `src/client/pages/bots/AvatarPicker.tsx`：工作界面与伙伴卡共用这一套，不另画几何徽记冒充头像。（用户确认）
- 职能修订编辑器唯一实现 `src/client/pages/bots/FunctionDraftEditor.tsx`（`FunctionDraftEditor`）：伙伴详情与职能库都复用它，减负只改布局与折叠，不另写简化假修订表单。（用户确认）
- 设备与 Agent 唯一实现 `src/client/agent-link/DeviceAgentBoard.tsx` 与配置弹窗 `src/client/agent-link/DeviceConfigDialog.tsx`：正式设置页只挂在 `src/client/pages/SettingsPage.tsx` 的 `w3probe` 槽，任何页面不得另画设备面板。（用户确认）
- 跨端会话接续组件 `src/client/agent-link/SessionLinkForm.tsx` 与 `src/client/agent-link/SidebarSessionCombobox.tsx`：换皮时保留全部 `aria-label`、`role`、失效哨兵 option 与根属性契约（`src/client/stage-n1/project-follow/quick-session.tsx` 的「会话名称」input 保持唯一）。（用户确认）

## 灵魂壳（56px 顶栏、五入口与保活守卫）
- 顶栏容器 `<header className="sf-soul-topbar">` 高 `56px`、`flex: none`、底 `var(--sf-surface)`、下缘 `1px` `var(--sf-hairline)` 发丝线；左上只放 24px 小鲸鱼商标 `<SuperfishBrandMark size={24} />`，不放黄色大圆饼、不写大号品牌英文文字标。（用户确认）
- 顶栏采用单逻辑 tablist + `aria-owns`：`<div role="tablist" aria-label="主导航">`（同时带 `n1-shell-tabs` 类）直接子元素严格为前 5 个 `role="tab"`（现场、作品、记忆、伙伴、超级肥鱼）；「设置」`role="tab"`（id `sf-soul-tab-settings`）放在右侧 `.sf-soul-topbar-actions` 内最后一位，由 `aria-owns` 按六项顺序关联。（用户确认）
- `.sf-soul-topbar-actions` 从左到右顺序固定为：全局搜索图标按钮（`aria-label="全局搜索"`）→ `src/client/onboarding/OnboardingGuideEntry.tsx` 的 `OnboardingGuideEntry`（不传 `apiBase`，回调分别直落现场目标视图与宿主会话）→ `StarEntry` → 「设置」tab。（用户确认）
- 一级页签外观：18px 细线图标（`strokeWidth` 1.5、`currentColor`）+ 16px 文字（未选 400 / 选中 600）+ 底部 `2px` 品牌蓝 `#0B63F6` 选中细线，选中态背景通透不铺厚胶囊；6 个 tab 共享同一个按数组下标计算的 `onKeyDown`，`ArrowRight`/`ArrowLeft`/`Home`/`End` 跨 DOM 容器循环选中并聚焦目标 tab。（用户确认）
- 暖金成长邀约印记由 `usePendingEvolutionSummary`（导出见 `src/client/home/index.ts`）驱动：仅当 `count > 0` 时在「超级肥鱼」tab 右侧紧邻位置渲染独立小 `<button>`（禁止 button 嵌套），暖金软底配深琥珀字（≥15px，`prefers-reduced-motion` 下关闭呼吸动效）；`count === 0` 完全不渲染；点击发 `proposal` 目标（`latestProposalId` 为空时传空字符串落成长舞台默认列表）。（用户确认）
- 壳直接 import 并挂载五个真实灵魂页面入口，不用 `<div>` 替身：现场 `src/client/field/index.ts`、作品 `src/client/works/index.ts`、记忆 `src/client/components/memory/index.ts`、伙伴 `src/client/components/partners/index.ts`、超级肥鱼 `src/client/home/index.ts`；设置页复用 `src/client/stage-n1/shell/ShellFiveBridge.tsx` 的 `FiveShellSettingsPage` 桥接并用类型化 `cloneElement` 注入 `isActive`、`requestedSection`、`requestedAnchor`、`navSeq`。（用户确认）
- `src/client/index.tsx` 用无 `port` 的稳定实例（`createSuperfishNavigator({ surface: "main" })` + `useMemo`）与 `NavigatorProvider` 包住壳；壳对深链只订阅 `src/client/platform/navigator.ts` 的 `onSfNavigateEvent` 单通道（不订阅 window 事件、不订队列订阅器、不订实例 `onNavigate`），挂载 effect 先订阅再排空挂载前队列，`WeakSet` 防同引用重放，ack 传队列原引用精确移除；壳内部发起导航直调本地分发不再向总线自广播。（用户确认）
- 保活铁律：按 `visited` 懒挂载、访问后永不卸载，所有已访问面板常驻 DOM 并用显式 inline `display: block/none` 加 `hidden` 双保险切换，向子页传 `isActive` 供暂停视频与轮询（子页内部不得因 `isActive=false` 卸载编辑器）；`session` 深链只调宿主打开会话（500ms 同 id 去重）不切一级页，`onboarding-run` 在单层 `SfDialog`（`src/client/components/ui/SfDialog.tsx`）内条件挂载 `IngestProgressCard` 关窗即停轮询。（用户确认）
- 离开守卫（`src/client/stage-n1/shell/shellLeaveGuard.ts`）只查当前要离开一级页的守卫：切页与深链下发的 `navTarget` 更新全部放进守卫 `proceed` 闭包，只有放行才写 state（用户取消则零残留、已 ack 深链不重放）；`registerLeaveGuard` 引用恒定，注销函数幂等且仅在当前守卫引用匹配时删除；同一时刻 modal 弹窗数 ≤1。（用户确认）
- 全 13 个 `SfNavTarget` 映射集中在纯函数 `src/client/stage-n1/shell/soulNavMapper.ts`：`artifact` 按置顶补丁直落作品库 `worksNav`（匹配 `artifactId`/`versionId`，不串行 N+1 查归属）；`delivery` 按契约 17 §4.3 原文落现场 `project`（下发 `FieldNavTarget` 携带 `key` 为 `projectKey`、`view` 为 `results`、`krId`、`workId` 为 `deliveryId`、`seq`，由现场在「正在推进」定位成果与版本或按 `krId` 聚焦，找不到给诚实提示）；`memory` 构造 `MemoryNavTarget` 绝不带 `query` 键；`bot` 空 `botId` 只切一级页；`proposal` 与 `analysis` 只下发 `homeNav` 单通道给 `SheHomePage`（`proposal` 回调回报结果不在回调里二次导航；`analysis` 落「她的成长 → 后台批次」`corpus_triage` 主位，不自动弹窗不发 POST）。（用户确认）
- 打开会话双路径：给 S1/S2/S3 与全局搜索的 `handleOpenAnySession` 拉 `GET /sessions` 按 `sessionId` 或 `sessionUid` 匹配后传 `sessionId`（不用不存在的 `id` 字段）给宿主，失败只给非阻断提示；给 S5 的 `openSessionForShe` 在参数为空时解析旗舰 `isFlagship` 且 active 的最近 active/idle 会话 `sessionId`，任何失败必须 reject，绝不吞掉 Promise 让界面假报已打开。（用户确认）
- 全局搜索与权限/凭证收口：顶栏挂 `src/client/components/global-search/index.ts` 的 `GlobalSearchDialog` 与 `useGlobalSearchHotkey`（快捷键 Ctrl/Cmd+K 打开，传 `onOpenCorpusSearch` 落记忆「语料」镜头）；`src/client/pages/SettingsPage.tsx` 保持 12 个分区 key 不变，`security` 分区把原 `PoliciesSection` 包进 `id="bot-policy-panel"` 锚点（不挂第二份权限表），`storage` 分区在 `group === "storage"` 条件内直接挂 `src/client/components/governance/CredentialSettingsPanel.tsx`（外层不包重复 `id` 容器，切出分区立即卸载擦除明文），锚点选择器同时兼容 `[data-setting-anchor]` 与 `[id]`。（用户确认）
- 首次卡挂载锚点：在 `src/client/stage-n1/shell/index.tsx` 的 `project` 分支 Fragment 内、`<FieldSpacePage>` 正上方保留唯一一处 `{/* SHELL_ONBOARDING_FIRST_RUN_CARD_SLOT */}` 注释，壳本身不 import 也不渲染首次卡组件，由一期联合预合时按该锚点补 2 行。（用户确认）

## 样板页面
- `src/client/field/index.ts`（`FieldSpacePage`）：「现场」一级页真实实现（正在推进 / 全部作品 / 项目资料 / 项目设置四原名镜头签），取值以它的代码为准。（用户确认）
- `src/client/works/WorksPage.tsx`：「作品」一级页真实实现（跨现场作品库画廊 + 原地看来路侧舱 + 拉回现场 + 多形态审片），取值以它的代码为准。（Agent 推断）
- `src/client/components/memory/MemoryWorkspace.tsx`：「记忆」一级页真实实现（记忆 / 知识库 / 语料 / 关系图谱四原名镜头签，本页不放密码凭证页签），取值以它的代码为准。（用户确认）
- `src/client/components/partners/LivePartnersPage.tsx`：「伙伴」一级页真实实现（全部伙伴 / 伙伴详情 / 职能修订，内嵌减负职能修订工作台），取值以它的代码为准。（用户确认）
- `src/client/home/SheHomePage.tsx`：「超级肥鱼」一级页真实实现（日常与总控 / 她的成长双子页；她的成长含成长舞台 / 经验分诊 / 后台批次 / 成长记录四原名子签），取值以它的代码为准。（用户确认）
- `src/client/stage-n1/shell/index.tsx`：56px 灵魂壳容器（现场 / 作品 / 记忆 / 伙伴 / 超级肥鱼 + 右侧设置）与懒挂载保活面板结构的唯一实现，取值以它的代码为准。（用户确认）
- `src/client/pages/SettingsPage.tsx` 与 `src/client/pages/bots/FunctionDraftEditor.tsx`：设置页与职能修订编辑器真实零件库，由灵魂壳页面复用并保留跨端设备与执行器挂载，取值以它们的代码为准。（Agent 推断）
- `src/client/agent/home/OneSelfHomeProduction.tsx`：品牌小鲸鱼标彩蛋弹窗内保留的本体房真实实现，其壳挂载方式以 `src/client/index.tsx` 的 `selfHome` 传入为准。（用户确认）

## 用户取舍
- 2026-12-30：选定方向 A/1A/2A；一级入口固定为现场、作品、记忆、伙伴、超级肥鱼五个，右侧放设置；前台用户可见文案去除「工作线」概念与「工作线」三字。（用户确认）
- 2026-12-30：终局只保留这一套统一新壳并彻底退役经典壳，不留永久「经典壳二级入口博物馆」。（用户确认）
- 2026-12-30：今晚发版因经典 6 项独有能力尚未迁完，暂留经典壳过渡入口不强行删除；迁完并验收后再删。（Agent 推断）
- 2026-12-30：喜欢明亮、鲜艳的颜色，不喜欢温柔低饱和的米黄配深青灰；改法是默认色板用高饱和主蓝 `#0B63F6`（文字强调用 `#0956D6`）与亮蓝白基底 `#F3F7FF`、纯白面块 `#FFFFFF`。（用户确认）
- 2026-12-30：伙伴卡右下原印章位放真实伙伴头像（`DiverPortrait`，64–72px、3px 白环加柔影），几何印章从卡角退役，不用印章顶替头像。（用户确认）
- 2026-12-30：作品默认状态按类型分型——图片、视频、音频、文本、网址链接、裸链接字符串、办公/表格/PDF/压缩包与兜底快照各有预设交互；裸链接用紧凑条不撑大图，无快照 `none` 态不放假按钮，类型源头对齐 `W3PreviewKind`（定义于 `src/client/stage-n1/project-follow/w3-client.ts`）。（用户确认）
- 2026-12-30：行内「解绑」等危险动作与主信息簇内聚（紧跟内容右侧、行内容簇宽度受控，不远甩到超宽行最右），带行内两步确认（写明对象与后果）和确认后的「撤销/重新绑定」入口；只有真实重新绑定接口成功才报已恢复。（用户确认）
- 2026-12-30：按钮图标与文字必须垂直居中（flex 居中、图标 SVG 块级不伸缩、文字用 span 包裹、行高 1.2），加号用 SVG 组件不用裸 `+` 字符，CDP 实测中心差 ≤1.5px。（用户确认）
- 2026-12-30：配置项必须与真实后端字段、接口、数据一致——伙伴名/职能名与 `roleKey` 从接口动态读（质量工程师为 `qa` 非 `quality`），旗舰用 `isFlagship`（后端 `is_flagship = 1`）判而非昵称；花名册严格 `pm`、`leader`、`worker` 三岗位互斥且 PM 唯一、不清 `streamId`、标题存真实会话标题；不做假花名册、假资料、假设备面板与无持久化假开关。（用户确认）
- 2026-12-30：职能修订用渐进披露减负（主区三段页签「步骤与内容 / 测试与差异 / 发布前检查」、默认收起高级折叠、回滚收入历史行内确认、底栏按状态机只亮当前下一步唯一主按钮），但 25 个动作、20 个字段与 `criteria` 逐条内联人门能力一个不删。（用户确认）
- 2026-12-30：超级肥鱼主场要有可互动的动态立绘视频（不能只是静态图或纯占位）。（用户确认）
- 2026-12-30：立绘互动默认节奏定为待机循环片 + 点击触发微笑招手反应片、打字/聚焦触发倾听反应片，视频失败或减少动效时降级静态差分图。（Agent 推断）

## 不要做
- 禁在 `src/client/` 样式与组件里使用 CSS `color-mix(`（门禁硬拦；透明与混合色一律在 TS 预计算）。（用户确认）
- 禁任何用户可读文字字号小于 15px（包括 portal 弹窗里的标签、徽章、表格与提示小字）。（用户确认）
- 禁文案出现「您」、裸露英文 Owner，禁「主脑」等内部旧代号外露，禁前台出现「工作线」三字。（用户确认）
- 禁弹窗或浮层遮挡、inert 或拦截 DSH 右上角窗体控制按钮属性 `data-window-controls`，弹窗高度不超过 `min(860px, 88vh)` 且底部操作栏始终可见。（用户确认）
- 禁非用户显式点击自动发起 POST 写请求、自动探测设备/环境、自动复制提示词或自动发送消息；只读页面打开只发 GET。（用户确认）
- 禁用本地定时器（setTimeout）编造 AI 回复假装是她说的，禁在接口失败或未持久化时假报「已保存 / 已验收 / 已恢复 / 已接通」。（用户确认）
- 禁搜索结果、待办卡片或通知点击后只切一级页签而不打开具体目标对象；跳转必须携带真实对象标识走领域导航或打开对应详情弹窗。（用户确认）
- 禁作品里的网址或裸链接默认内嵌未授信 iframe 加载外网页面，默认走域名安全信息卡 + 显式外跳与手动点击复制。（用户确认）
- 禁在高饱和亮色图形底或亮按钮底上放低对比度小字；主按钮 `#0B63F6` 配白字是上限基准，更浅的亮蓝/暖金/珊瑚色块只能配深字或纯图形。（用户确认）
- 禁非人类本人代签职能正式发布、等级核定与验收标准 `criteria`，禁 AI 伪造人类签字身份；有效授权必须写齐 `actor`、`on_behalf_of`、`recorded_by`、`delegation_ref` 四项。（用户确认）
- 禁在 shell.overlay 整层外层开启鼠标事件拦截挡住整个 DSH 点击；外层保持穿透，只让可见球体、气泡卡片与浮窗本体接收点击，且不遮原生输入框发送按钮。（用户确认）
- 禁在伙伴徽记/头像映射里写死旧昵称或错误 `roleKey` 字符串，禁把「未发布职能」当成「未挂载职能」过滤伙伴能力（未发布但已挂载的职能只是不注入提示词）。（用户确认）

## 待迁移
- `src/client/App.tsx`：经典壳主面板分支（经 `src/client/index.tsx` 的 `classic=1` 或本地 `sf.ui.classicMode` 二级入口进入）今晚为保能力暂留兼容，属于过渡态；待契约 05 的 6 项独有能力（全局搜索 `src/client/components/CommandPalette.tsx`、权限策略表 `src/client/pages/BotPolicyPanel.tsx`、完整职能修订唯一化、角色契约 3 字段、现场治理页签如 `src/client/pages/projects/KrLifecycleActions.tsx`、回收站与断链入口）在新壳迁移并验收通过后，删除经典分支、`classic-only` 闭包与旧入口，不留永久「二级入口博物馆」。（Agent 推断）
- 存量原生 `<select>` 下拉：跨端文件实测分布为 `src/client/agent-link/SessionLinkForm.tsx` 4 处、`src/client/stage-n1/project-follow/quick-session.tsx` 6 处、`src/client/agent-link/AgentLinkPanel.tsx` 4 处、`src/client/agent-link/DeviceConfigDialog.tsx` 2 处、`src/client/agent-link/DeviceAgentBoard.tsx` 1 处（另 `src/client/pages/SettingsPage.tsx` 与 `src/client/stage-n1/project-follow/panels.tsx` 各自仍有原生下拉）；统一换 `SfSelect` 前须先核对 `tagName === 'SELECT'` 断言与 `role="combobox"` 定位冲突并与跨端同步更新测试。（Agent 推断）
- 旧弹窗底座收敛：`SfGlassModal`（定义于 `src/client/components/Primitives.tsx`）与 `src/client/modals/StandardDialog.tsx` 的存量生产调用点后续批次迁移到 `SfDialog` 直至计数归零；`src/client/agent-link/AgentLinkPanel.tsx` 与右栏「会话模式」的替换须先与跨端会话及总控对齐受影响测试，不直接删 B 类旧文件。（Agent 推断）
- 经典旧记忆与旧伙伴页：`src/client/pages/MemoryVaultPage.tsx`、`src/client/pages/BotsFunctionsPage.tsx` 仍为旧版式，仅供经典分支与未迁移独有能力参照，新壳不再挂载它们；其独有能力迁完后随经典壳一并退役。（Agent 推断）
- 新壳内记忆与伙伴的残余旧子面板：`src/client/stage-n1/knowledge/index.tsx` 与 `src/client/stage-n1/partner-bot/index.tsx` 内尚未套上新场景容器与明亮预计算色板的局部抽屉、弹窗与写死色值，按本规范后续逐页收口；本节全部清零后删除整个「待迁移」一节。（Agent 推断）
