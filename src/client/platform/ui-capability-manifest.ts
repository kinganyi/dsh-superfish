/**
 * UI_CAPABILITY_MANIFEST — 3.0 全站能力保留清单（M01–M36 书房 36 项 + C01–C20 全站 20 项，恰好 56 条）。
 *
 * 每条目对应一组能力标识（交互元素上的 data-sf-cap 属性值）：对应元素写 data-sf-cap 属性即可。
 * 由 scripts/verify-3.0-ui-capabilities.mjs 静态核验（默认模式 + --strict + --self-test）。
 * 内容逐行取自 02-核心产品域详细设计 D7.5 与 03-宿主槽位与前端工程设计 §8.2 的权威矩阵。
 */

export interface UiCapabilityEntry {
  readonly id: string;
  readonly domain: string;
  readonly titleZh: string;
  readonly capIds: readonly string[];
  /** owner 拍板下线前端入口的条目置 true 且 capIds 为空：56 条编号仍保留，但不计入在用能力白名单。 */
  readonly retiredByOwner?: boolean;
  readonly containers: readonly string[];
  readonly targetNote: string;
}

export const M_CAPABILITY_MANIFEST: readonly UiCapabilityEntry[] = [
  {
    id: "M01",
    domain: "library",
    titleZh: "双图谱作为书房全景主视图与左右对称布局",
    capIds: ["library.m01.dual-graph-home"],
    containers: ["L-B"],
    targetNote: "落位「海底书房」默认 map；左右 1:1 对称双窗格；映射兼容旧 graph tab 跳转",
  },
  {
    id: "M02",
    domain: "library",
    titleZh: "Lens 透镜栏（标题点击进全量查阅 + 计数）",
    capIds: ["library.m02.lens-bar"],
    containers: ["L-B"],
    targetNote: "重写 <Lens>：标题点击跳「查阅」对应分段并显示真实计数副标题",
  },
  {
    id: "M03",
    domain: "library",
    titleZh: "层深快捷分段（全景/1/2/3 层）",
    capIds: ["library.m03.depth-segments"],
    containers: ["L-B"],
    targetNote: "Lens 上 <div role=\"group\"> 四个分段按钮各自控制本侧 depth",
  },
  {
    id: "M04",
    domain: "library",
    titleZh: "各自独立缩放与边线深度配置",
    capIds: ["library.m04.zoom-depth"],
    containers: ["L-B"],
    targetNote: "各自 zoom 状态与可选「左右缩放同步」开关（默认关）；支持缩放滑杆+滚轮",
  },
  {
    id: "M05",
    domain: "library",
    titleZh: "真实力导向布局与节点截断统计",
    capIds: ["library.m05.force-layout"],
    containers: ["L-B"],
    targetNote: "复用并升级自有力导向到书房目录 + 保留 120 截断统计与 DB 总数",
  },
  {
    id: "M06",
    domain: "library",
    titleZh: "Leaf 选中叶摘要卡（读原文/看来历/空态查阅）",
    capIds: ["library.m06.leaf-summary"],
    containers: ["L-B"],
    targetNote: "底部双 Leaf 组件：左叶正文 240 字摘录+「读原文」，右叶摘要+「看来历」，未选中显示「全部查阅」",
  },
  {
    id: "M07",
    domain: "library",
    titleZh: "后端 ID 级真实双链解析与同名消歧",
    capIds: ["library.m07.link-resolution"],
    containers: ["L-B"],
    targetNote: "后端解析优先 ID/别名表（新增 vault_doc_alias 或 frontmatter aliases），重名 ambiguous 标琥珀不瞎连；禁用演示固定关系数组",
  },
  {
    id: "M08",
    domain: "library",
    titleZh: "边中文关系标签与弱关联虚线（生产独有 #7）",
    capIds: ["library.m08.edge-labels"],
    containers: ["L-B"],
    targetNote: "原样保留并升级样式与 tooltip 中文说明",
  },
  {
    id: "M09",
    domain: "library",
    titleZh: "跨脑来源桥线（owner 2026-12-28 拍板下线前端入口）",
    capIds: [],
    retiredByOwner: true,
    containers: ["L-B"],
    targetNote: "按 owner 2026-12-28 拍板（IN-029）从双图谱「图谱选项」下拉移除来源桥线入口；底层 collectSourceBridges / SourceLayer 源码保留，不再挂前端能力属性",
  },
  {
    id: "M10",
    domain: "library",
    titleZh: "空库 firstWave 可点击行动引导",
    capIds: ["library.m10.empty-first-wave"],
    containers: ["L-B"],
    targetNote: "左右空态各放真实按钮：左「导入文档」「写第一篇笔记」，右「从对话提炼记忆」（跳进化/冷启动 B）",
  },
  {
    id: "M11",
    domain: "library",
    titleZh: "查阅 Books 三合一筛选与 45 条分页",
    capIds: ["library.m11.books-filter"],
    containers: ["L-B"],
    targetNote: "「查阅」左分段「知识与文档」「记忆与职能」，含类型/目录/标签/待核对筛选与 45 条「继续显示」；右阅读栏互通",
  },
  {
    id: "M12",
    domain: "library",
    titleZh: "文档版本列表、历史读取与恢复",
    capIds: ["library.m12.version-restore"],
    containers: ["L-B"],
    targetNote: "补后端路由（§D7.3 三条版本接口）+ 前端版本下拉列表与恢复确认 Modal；恢复生成新 max+1 版本、乐观锁、可见性取严交集",
  },
  {
    id: "M13",
    domain: "library",
    titleZh: "富 Markdown 阅读与单一「编辑原文」",
    capIds: ["library.m13.markdown-reader"],
    containers: ["L-B"],
    targetNote: "新建安全 React Markdown 渲染器；一个「编辑原文」直改 .md 磁盘原文；保留 1100ms 防抖自动保存与冲突卡",
  },
  {
    id: "M14",
    domain: "library",
    titleZh: "专注阅读模式",
    capIds: ["library.m14.focus-read"],
    containers: ["L-B"],
    targetNote: "阅读栏进入专注模式隐藏干扰栏，正文居中 max-width:72ch",
  },
  {
    id: "M15",
    domain: "library",
    titleZh: "写笔记 Scribe（新建与 AI 起草）",
    capIds: ["library.m15.scribe"],
    containers: ["L-B"],
    targetNote: "顶栏「写笔记」Modal：目录/标签/frontmatter 编辑 + 可选「让 AI 起草/润色」真实调模型返回草稿入编辑器，确认保存走 POST /vault/docs",
  },
  {
    id: "M16",
    domain: "library",
    titleZh: "修订与职能修订提案入口",
    capIds: ["library.m16.revision-entry"],
    containers: ["L-B"],
    targetNote: "阅读栏按类型分流：文档改原文、记忆「提修订建议」走记忆提案表单、职能「修订职能」跳职能提案编辑",
  },
  {
    id: "M17",
    domain: "library",
    titleZh: "图谱 ↔ 查阅双向定位",
    capIds: ["library.m17.graph-reader-locate"],
    containers: ["L-B"],
    targetNote: "阅读栏「定位图谱」切 map 并聚焦该 doc:<id>/mem:<id> 节点高亮邻居；图谱 Leaf「读原文」跳查阅选中该条",
  },
  {
    id: "M18",
    domain: "library",
    titleZh: "真实批量导入 Ingest（含目录/拖拽）",
    capIds: ["library.m18.ingest"],
    containers: ["L-B"],
    targetNote: "顶栏「导入文档」Modal 统一封装：拖拽/选文件（≤2MB）或选本机目录预扫清单 → 同名默认跳过可选覆盖 → 调 ingestVaultBatch 分批落库 + 预填 sf_vault_doc_meta",
  },
  {
    id: "M19",
    domain: "library",
    titleZh: "录入批次账本与整批回滚（生产独有 #2）",
    capIds: ["library.m19.ingest-ledger"],
    containers: ["L-B"],
    targetNote: "收进「整理 → 录入批次」完整展示 vault_import_batches 与回滚按钮，冷启动知识批次同享该列表与回滚服务",
  },
  {
    id: "M20",
    domain: "library",
    titleZh: "断链分组检测与 Binder 管理",
    capIds: ["library.m20.broken-links-binder"],
    containers: ["L-B"],
    targetNote: "「整理 → 断链与双链」展示 missing/ambiguous 列表，每条显示源文件第 N 行与目标名，可直接定位源行",
  },
  {
    id: "M21",
    domain: "library",
    titleZh: "断链就地修复 Relink（改指向 / 补写同名）",
    capIds: ["library.m21.relink"],
    containers: ["L-B"],
    targetNote: "补后端 /vault/links/relink 真实改磁盘文件 + 乐观锁，或「补写同名文档」跳 Scribe 预填标题",
  },
  {
    id: "M22",
    domain: "library",
    titleZh: "缺失本地文档检测与快照还原/永删（生产独有 #3）",
    capIds: ["library.m22.missing-docs"],
    containers: ["L-B"],
    targetNote: "原样保留功能收进「整理 → 文件健康」，UI 换新书房组件风格，从快照还原与永久删除走真实后端路由",
  },
  {
    id: "M23",
    domain: "library",
    titleZh: "知识库回收站：恢复 + 永久删除全部版本强确认（生产独有 #4）",
    capIds: ["library.m23.trash"],
    containers: ["L-B"],
    targetNote: "收进「整理 → 回收站」完整保留恢复与永久删除（二次强确认写明“永久删除全部历史版本不可恢复”）",
  },
  {
    id: "M24",
    domain: "library",
    titleZh: "Discard 丢弃/移入回收站确认弹窗",
    capIds: ["library.m24.discard-confirm"],
    containers: ["L-B"],
    targetNote: "统一轻量确认弹窗（展示标题与可恢复性说明：进回收站可恢复 vs 记忆退役不再注入）",
  },
  {
    id: "M25",
    domain: "library",
    titleZh: "两跳溯源 Trace / ProvenanceDrawer（生产独有 #8）",
    capIds: ["library.m25.provenance-trace"],
    containers: ["L-B"],
    targetNote: "原样保留并扩展顶部显示当前版本完整 sourceRefs 清单与 stale 核对状态，来源点击可 openSession",
  },
  {
    id: "M26",
    domain: "library",
    titleZh: "全部 sourceRefs 失效校验与「待核对」中心（owner 2026-12-28 拍板下线前端入口）",
    capIds: [],
    retiredByOwner: true,
    containers: ["L-B"],
    targetNote: "按 owner 2026-12-28 拍板（IN-032）移除记忆二级顶栏常驻的「待核对 N」按钮；核对 API 与图谱 pending 能力保留兼容，不再挂前端能力属性",
  },
  {
    id: "M27",
    domain: "library",
    titleZh: "选段引用 Cite 到推进组（带来源版本与隐私门）",
    capIds: ["library.m27.cite-to-steering"],
    containers: ["L-B"],
    targetNote: "选段浮动「引用到推进组」→ 调 D2/房间接口发送带版本快照引用卡；私密文档给改共享或仅公开片段选项；点引用卡回历史版本对应行",
  },
  {
    id: "M28",
    domain: "library",
    titleZh: "quoteRecord 与跨会话快速格式化引用",
    capIds: ["library.m28.quote-record"],
    containers: ["L-B"],
    targetNote: "提供「生成引用文本 / 复制引用卡」小弹窗（自动带书名、版本、时间与原文引号块）",
  },
  {
    id: "M29",
    domain: "library",
    titleZh: "SaveToShelf 从交付收进书房",
    capIds: ["library.m29.save-to-shelf"],
    containers: ["L-B"],
    targetNote: "后端 POST /vault/notes/save-from-artifact 按快照 versionId 读真实内容或生成成果笔记 + truth_source_refs 钉 artifact_version；在 <DeliveryReader> 加「收进书房」按钮",
  },
  {
    id: "M30",
    domain: "library",
    titleZh: "记忆合并、关联建立与关系管理",
    capIds: ["library.m30.memory-relations"],
    containers: ["L-B"],
    targetNote: "记忆阅读卡提供「建立关联（选另一记忆并选关系类型）」「合并/替代旧记忆」（用 supersedesEntryId 保留历史）入口",
  },
  {
    id: "M31",
    domain: "library",
    titleZh: "全局搜索 CommandPalette 与 / 快捷聚焦（生产独有 #8）",
    capIds: ["library.m31.command-palette"],
    containers: ["L-B"],
    targetNote: "升级 CommandPalette 搜索域覆盖文档/记忆/职能/项目资料/交付/历史对话，带分类筛选 chip 与键盘上下/Enter；/ 快捷键在书房无 Modal 时聚焦搜索框",
  },
  {
    id: "M32",
    domain: "library",
    titleZh: "双图谱双主题皮肤与 SVG 装饰（深海暗色 / 纸海浅色）",
    capIds: ["library.m32.dual-theme"],
    containers: ["L-B"],
    targetNote: "图谱颜色全部从主题 token 派生（暖金 vs 冰青双轨、浅色纸海/深色深海双主题）；装饰用自绘 SVG 等高线",
  },
  {
    id: "M33",
    domain: "library",
    titleZh: "凭据 15 秒明文保护与缓存隔离（生产独有 #1）",
    capIds: ["library.m33.credential-protection"],
    containers: ["L-B"],
    targetNote: "原组件与逻辑原样保留收进右上「密码与凭证」独立安全视图；在 cache.ts 写死 NEVER_CACHE_PATHS 与 KeepAlive 排除测试",
  },
  {
    id: "M34",
    domain: "library",
    titleZh: "凭据指定会话授权、项目共享与读取审计（生产独有 #1）",
    capIds: ["library.m34.credential-grants"],
    containers: ["L-B"],
    targetNote: "原界面功能保留在「密码与凭证」详情面板，样式统一为书房设计体系",
  },
  {
    id: "M35",
    domain: "library",
    titleZh: "历史版本 diff 对照（全版本任意两版与磁盘对比）",
    capIds: ["library.m35.version-diff"],
    containers: ["L-B"],
    targetNote: "版本弹窗选两版 → 自写行级 LCS diff 纯函数渲染并排/统一增删对照（文字标签「新增/删除」，不用对勾叉号符号）",
  },
  {
    id: "M36",
    domain: "library",
    titleZh: "单篇与批量导出（ZIP / CSV 防公式注入）",
    capIds: ["library.m36.export"],
    containers: ["L-B"],
    targetNote: "顶栏/查阅列表多选「导出」→ 调后端导出接口下载 .md、ZIP 或 CSV；CSV 公式中和与权限过滤",
  },
];

export const C_CAPABILITY_MANIFEST: readonly UiCapabilityEntry[] = [
  {
    id: "C01",
    domain: "projects",
    titleZh: "新建项目、项目编辑与归档（projects-routes.ts:29-125、ProjectManageDrawer create/settings）",
    capIds: ["proj.create","proj.edit","proj.archive"],
    containers: ["L-A"],
    targetNote: "项目页头「+ 新建项目」与「⋯ 项目设置 → 基本设置/归档」（保留 type/contentKind/rootPath/key 规则）",
  },
  {
    id: "C02",
    domain: "projects",
    titleZh: "项目根目录绑定与查看（workspace 根与目录列表）",
    capIds: ["proj.root.manage"],
    containers: ["L-A"],
    targetNote: "项目设置「目录与存储」+ 新建项目可选目录；不暴露 bind_root 术语",
  },
  {
    id: "C03",
    domain: "projects",
    titleZh: "分组创建、改名、调权重、设负责人（streams）",
    capIds: ["proj.stream.manage"],
    containers: ["L-A"],
    targetNote: "分组区「+ 分组」与分组行内编辑弹窗",
  },
  {
    id: "C04",
    domain: "projects",
    titleZh: "会话归属（把会话归入项目并指定分组）",
    capIds: ["proj.session.attribution"],
    containers: ["L-A","L-B"],
    targetNote: "项目页头「会话归属」三态面板 + 上下文卡「改归属」（只写归属不改标题不建岗位）",
  },
  {
    id: "C05",
    domain: "roster",
    titleZh: "花名册岗位任命、换会话、退役（三要素校验）",
    capIds: ["roster.assign","roster.retire"],
    containers: ["L-A"],
    targetNote: "现场 → 项目设置内项目页花名册视图与伙伴详情「所在项目与岗位」",
  },
  {
    id: "C06",
    domain: "steering",
    titleZh: "推进组消息收发、@伙伴、图片附件上传/粘贴（SteeringConsole）",
    capIds: ["steering.send","steering.upload"],
    containers: ["L-B","L-C"],
    targetNote: "<SteeringPanel>（右栏 Tab、浮窗、项目页共用），composer 支持粘贴图片与附件",
  },
  {
    id: "C07",
    domain: "steering",
    titleZh: "hop 拦截提示单行可关、「N 条待放行」chip 与「仅放行本条一次」（现有 9116f03 改进与 governance-routes.ts:712-720）",
    capIds: ["steering.hop.unblock"],
    containers: ["L-B","L-C"],
    targetNote: "<SteeringPanel> 内原样保留该组件逻辑与 localStorage 记忆",
  },
  {
    id: "C08",
    domain: "steering",
    titleZh: "推进组待办问题票回答与升级转 PM（QuestionTicketCard）",
    capIds: ["ticket.answer"],
    containers: ["L-A","L-B","L-C"],
    targetNote: "统一 Ticket 卡（推进组待办、上下文卡、首屏收件箱、随身气泡）",
  },
  {
    id: "C09",
    domain: "delivery",
    titleZh: "KR 提议、认可生效、修订、退役与重新开启（KR 人审 v3.1）",
    capIds: ["kr.propose","kr.approve","kr.revise","kr.retire"],
    containers: ["L-A"],
    targetNote: "项目 KR 卡与 KR 详情（owner 审批入口与 AI 提议入口区分）",
  },
  {
    id: "C10",
    domain: "delivery",
    titleZh: "KR 交付提交、验收通过、退回、撤回、重验（projects-kr-routes.ts 四动作路由）",
    capIds: ["delivery.submit","delivery.accept","delivery.reject","delivery.withdraw","delivery.reverify"],
    containers: ["L-A","L-B"],
    targetNote: "交付卡内联双按钮 + <DeliveryReader> 验收栏 + AI submit_kr_delivery",
  },
  {
    id: "C11",
    domain: "library",
    titleZh: "项目资料库与密码凭证项目关联（ProjectLibrary、sf_library_items）",
    capIds: ["proj.library.open","proj.library.manage"],
    containers: ["L-A"],
    targetNote: "项目页「项目资料」完整面板（资料查看/来源/授权/版本历史）",
  },
  {
    id: "C12",
    domain: "library",
    titleZh: "海底书房 34 项在用能力（M01–M36；M09/M26 已由 owner 2026-12-28 拍板下线前端入口）",
    capIds: ["library.m01.dual-graph-home","library.m02.lens-bar","library.m03.depth-segments","library.m04.zoom-depth","library.m05.force-layout","library.m06.leaf-summary","library.m07.link-resolution","library.m08.edge-labels","library.m10.empty-first-wave","library.m11.books-filter","library.m12.version-restore","library.m13.markdown-reader","library.m14.focus-read","library.m15.scribe","library.m16.revision-entry","library.m17.graph-reader-locate","library.m18.ingest","library.m19.ingest-ledger","library.m20.broken-links-binder","library.m21.relink","library.m22.missing-docs","library.m23.trash","library.m24.discard-confirm","library.m25.provenance-trace","library.m27.cite-to-steering","library.m28.quote-record","library.m29.save-to-shelf","library.m30.memory-relations","library.m31.command-palette","library.m32.dual-theme","library.m33.credential-protection","library.m34.credential-grants","library.m35.version-diff","library.m36.export"],
    containers: ["L-B"],
    targetNote: "海底书房 3 主 tab + 密码凭证专区（矩阵见 02 D7.5）；M09 来源桥线、M26 顶栏待核对入口已按 owner 拍板下线，不再计入在用能力",
  },
  {
    id: "C13",
    domain: "bots",
    titleZh: "BOT 新建（保留高级入口完整创建表单）、人设/红线、改名、头像",
    capIds: ["bot.create.advanced","bot.profile.edit"],
    containers: ["L-A"],
    targetNote: "极简 <QuickCreateBotModal> + 伙伴详情「编辑资料/人设」高级表单（原高级字段一个不丢）",
  },
  {
    id: "C14",
    domain: "bots",
    titleZh: "职能挂载与卸载、职能修订编辑器（steps/边界/动机/案例）、版本切换、发布/回滚/评审（BotsFunctionsPage.tsx:1308,1384 各 modal）",
    capIds: ["fn.mount","fn.revision.edit","fn.publish","fn.rollback"],
    containers: ["L-A"],
    targetNote: "伙伴 → 职能修订工作台内完整修订、发布人门与回滚；伙伴详情可挂载/发布职能",
  },
  {
    id: "C15",
    domain: "bots",
    titleZh: "BOT 权限策略矩阵编辑与 writer 写锁接管（modal===\"writer\"、bot.writer.takeover）",
    capIds: ["bot.policy.edit","bot.writer.takeover"],
    containers: ["L-A"],
    targetNote: "设置 → 权限与审计内伙伴权限策略矩阵，伙伴详情提供只读权限摘要与跳转",
  },
  {
    id: "C16",
    domain: "evolution",
    titleZh: "进化提案采纳、改后采纳、带理由拒绝、搁置与 AI 委派（ReviewDesk）",
    capIds: ["evo.adopt","evo.edit_adopt","evo.reject","evo.snooze","evo.delegate"],
    containers: ["L-A"],
    targetNote: "进化页与首屏收件箱共享 <ProposalReviewCard> 全动作保留",
  },
  {
    id: "C17",
    domain: "evolution",
    titleZh: "后台 AI 任务 parked 查看与人门 unpark 恢复（unparkAiTask）与品味案例记录",
    capIds: ["ai.task.unpark"],
    containers: ["L-A"],
    targetNote: "进化页「运行与任务」子页（显示 parked 原因、重试与 unpark 人门）",
  },
  {
    id: "C18",
    domain: "settings",
    titleZh: "模型路由、decider 模型配置与全局/作用域预算额度设置（ModelsBudgetSection）",
    capIds: ["settings.model.budget"],
    containers: ["L-C"],
    targetNote: "设置「模型与预算」保留完整模型目录、decider 选择与预算编辑表单",
  },
  {
    id: "C19",
    domain: "settings",
    titleZh: "存储分层（StorageTieringCard）、语料接入来源与令牌管理（sf_corpus_ingest_tokens）、访问日志查看（corpus-storage/ 4 卡）",
    capIds: ["storage.tiering","corpus.sources","corpus.tokens","corpus.access_log"],
    containers: ["L-C"],
    targetNote: "设置「存储与备份 → 语料与分层」完整保留这 4 块能力卡（不在首页重做时弄丢！）",
  },
  {
    id: "C20",
    domain: "settings",
    titleZh: "六层策略规则查看/新增/撤销与审计查询（PoliciesSection、AuditsSection）、交互偏好、健康检查与关于信息",
    capIds: ["policies.manage","audits.view","prefs.edit","health.view","about.view"],
    containers: ["L-C"],
    targetNote: "设置「权限与审计」「交互偏好」「健康与备份」「关于」；顺手修 PoliciesSection 新增规则硬编码 global/* 的缺陷（改为可选具体 capability 与 scopeKind/scopeId，默认最小范围防误放大权限）",
  },
];

export const UI_CAPABILITY_MANIFEST: readonly UiCapabilityEntry[] = Object.freeze([
  ...M_CAPABILITY_MANIFEST,
  ...C_CAPABILITY_MANIFEST,
]);

export const ALL_DATA_SF_CAP_IDS: readonly string[] = Object.freeze([
  ...new Set(UI_CAPABILITY_MANIFEST.flatMap((entry) => entry.capIds)),
]);

const CAPABILITY_BY_ID: ReadonlyMap<string, UiCapabilityEntry> = new Map(
  UI_CAPABILITY_MANIFEST.map((entry) => [entry.id, entry]),
);

/** 按条目编号（M01–M36 / C01–C20）查条目。 */
export function getCapabilityById(id: string): UiCapabilityEntry | undefined {
  return CAPABILITY_BY_ID.get(String(id).trim().toUpperCase());
}

/** 按能力标识反查所属条目。 */
export function getCapabilityByCapId(capId: string): UiCapabilityEntry | undefined {
  const target = String(capId).trim();
  return UI_CAPABILITY_MANIFEST.find((entry) => entry.capIds.includes(target));
}

/** 某一类条目（如 M 或 C）的全部能力标识。 */
export function getCapabilityIdsForEntry(id: string): readonly string[] {
  return getCapabilityById(id)?.capIds ?? [];
}
