/**
 * Script and copy constants for the first-run preset demo.
 * Every Chinese literal stays short and clean so copy-lint has zero findings.
 */
import type { LibraryKind } from "../../domain/library.ts";
import type { PdfPageSpec } from "./media.ts";
import { PRESET_PROMPT_NOTES } from "./prompt-notes.ts";

export const PRESET_BLANK_PROJECT_KEY = "blank-project";
export const PRESET_BLANK_PROJECT_NAME = "空项目";
export const PRESET_DEMO_PROJECT_KEY = "tidal-letter";
export const PRESET_DEMO_PROJECT_NAME = "演示项目「潮汐来信」";

export const PRESET_GOAL_TITLE = "潮汐来信 · 特刊项目目标";

export const PRESET_GOAL_V1 = [
  "# 潮汐来信 · 数字特刊项目目标",
  "",
  "## 背景与初心",
  "海边驿站一年收留了三百多封读者来信。",
  "写信的人把没说完的话交给了潮声。",
  "我们想把这些信与海岸影像做成一份特刊。",
  "既出一份可阅读的数字特刊，也做一页互动拆信页。",
  "",
  "## 作品气质",
  "文字克制、有体温，不堆砌辞藻。",
  "像夜里灯塔下读信，安静而明亮。",
  "主色取自深海蓝靛与日落暖金。",
  "",
  "## 核心交付",
  "主视觉海报两版与阅读趋势图。",
  "可直接打开的交互信件网页源码。",
  "创作简报、手册与两版分镜脚本。",
  "潮声小样、排期表与素材压缩包。",
  "",
  "## 信任与边界",
  "来信引用须隐去写信人真实姓名。",
  "未确认授权的摄影图只做内部审片。",
  "成果定稿与关键成果生效由现场人亲自点选。",
].join("\n");

export const PRESET_GOAL_V2 = [
  "# 潮汐来信 · 特刊项目目标",
  "",
  "## 本版修订说明",
  "在首版文学基调上补齐三幕阅读节奏。",
  "加入潮声节点、拆信手感与弱网可读底线。",
  "",
  "## 背景与初心",
  "海边驿站一年收留了三百多封读者来信。",
  "写信的人把没说完的话交给了潮声。",
  "我们把信、潮汐色板与海声做成一份数字特刊。",
  "线上互动页负责第一次相遇，纸上手册负责细读。",
  "",
  "## 三幕阅读节奏",
  "第一幕潮起：深色海面升起月亮与信封星图。",
  "第二幕拆信：轻点火漆印，信纸缓缓展开。",
  "第三幕回响：读者读到末句时听见钟声落下。",
  "",
  "## 作品气质与色板",
  "文字克制、具体，写海浪也写普通人的心事。",
  "深海蓝靛压住画面，日落暖金落在关键处。",
  "潮绿用于辅助信息，珊瑚色只给火漆与重点按钮。",
  "",
  "## 验收口径",
  "海报、网页、手册、声音与排期作品都能现场打开。",
  "电脑与手机屏上文字清晰，弱网下正文仍可读。",
  "来信隐去真实姓名，未授权照片不进入公开版本。",
  "所有定稿与人门签字留给现场本人完成。",
].join("\n");

export type PresetStreamSpec = {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly weight: number;
};

export const PRESET_STREAMS: readonly PresetStreamSpec[] = [
  { key: "content", name: "内容与文案", description: "来信整理、编者按与特刊文稿", weight: 30 },
  { key: "visual", name: "视觉与海报", description: "主视觉海报、版式与色彩系统", weight: 40 },
  { key: "web-sound", name: "网页与声音", description: "交互信件网页与潮声小样", weight: 30 },
];

export const PRESET_ROLE_SESSIONS = {
  pmTitle: "潮汐来信 · 项目经理",
  leaderTitle: "潮汐来信 · 视觉负责人",
  workerTitle: "潮汐来信 · 内容创作",
  leaderStreamKey: "visual",
  workerStreamKey: "content",
} as const;

export type PresetArtAsset = {
  readonly fileName: string;
  readonly width: number;
  readonly height: number;
  readonly sourceType: "owner-created";
};

export const PRESET_ART_ASSETS = {
  night: { fileName: "tide-letter-night.webp", width: 1536, height: 1024, sourceType: "owner-created" },
  dawn: { fileName: "tide-letter-dawn.webp", width: 1536, height: 1024, sourceType: "owner-created" },
} as const satisfies Record<string, PresetArtAsset>;

export type PresetLibraryTemplate = {
  readonly kind: LibraryKind;
  readonly title: string;
  readonly locationMode: "relative" | "root" | "fixed";
  readonly locationValue: string;
  readonly note: string;
  readonly environment: string;
};

export const PRESET_LIBRARY_ITEMS: readonly PresetLibraryTemplate[] = [
  {
    kind: "document", title: "创作简报与章节大纲", locationMode: "relative",
    locationValue: "docs/creative-brief.md",
    note: "特刊定位、读者画像与四章结构说明", environment: "本地文稿",
  },
  {
    kind: "document", title: "分镜脚本修订版文稿", locationMode: "relative",
    locationValue: "docs/storyboard-v2.md",
    note: "补入潮声节点的三幕拆信分镜", environment: "本地文稿",
  },
  {
    kind: "document", title: "网页交互设计说明", locationMode: "relative",
    locationValue: "web/interaction-design.md",
    note: "拆信动效、字阶与色彩约定", environment: "设计说明",
  },
  {
    kind: "workspace", title: "特刊项目工作目录", locationMode: "root",
    locationValue: "",
    note: "海报、网页与声音原件都保存在此目录", environment: "本机目录",
  },
  {
    kind: "service", title: "本地静态预览端口", locationMode: "fixed",
    locationValue: "127.0.0.1:4173",
    note: "本地预览信件网页所用的静态服务端口", environment: "本机环境",
  },
  {
    kind: "dependency", title: "特刊排期工作簿", locationMode: "relative",
    locationValue: "sheets/release-schedule.xlsx",
    note: "分组排期与里程碑两张工作表", environment: "排期表格",
  },
  {
    kind: "note", title: "海报审片要点备忘", locationMode: "fixed",
    locationValue: "项目手记/海报审片备忘",
    note: "夜汐纸船火漆很点睛，晨潮看飘信动线", environment: "项目手记",
  },
];

export type PresetKrProposalSpec = {
  readonly streamKey: string;
  readonly botRoleKey: string;
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly requiredKinds: readonly ("path" | "link")[];
  readonly rationale: string;
};

export const PRESET_KR_PROPOSALS: readonly PresetKrProposalSpec[] = [
  {
    streamKey: "content", botRoleKey: "product-manager",
    title: "十二封读者来信精选定稿",
    deliverable: "特刊正文精排版与出处对照表",
    visibleOutcome: "打开文稿即可读到十二封完整来信",
    acceptance: "来信十二封且出处可查；编者短引每段不超百字",
    requiredKinds: ["path"],
    rationale: "依据项目目标 v2 的章节计划提出",
  },
  {
    streamKey: "visual", botRoleKey: "designer",
    title: "晨潮与夜汐双版海报定稿",
    deliverable: "两版主视觉海报原图与阅读趋势图",
    visibleOutcome: "作品页点开即可看到海报大图与图表",
    acceptance: "海报尺寸达标；夜汐与晨潮两版色调差异清晰",
    requiredKinds: ["path"],
    rationale: "对齐主视觉双版本迭代方向",
  },
  {
    streamKey: "web-sound", botRoleKey: "engineer",
    title: "互动信件页公开试读链接",
    deliverable: "可公开访问的互动信件试读网址",
    visibleOutcome: "点开网址可拆信阅读并听到潮声",
    acceptance: "电脑与手机浏览器均可打开；弱网正文仍可读",
    requiredKinds: ["link"],
    rationale: "便于首批读者在线试读与转发",
  },
];

export type PresetDeliveryFormat =
  | "poster-night-webp" | "poster-dawn-webp" | "chart-png"
  | "letter-html" | "interaction-md"
  | "brief-md" | "storyboard-v1-md" | "storyboard-v2-md" | "manual-v1-pdf" | "manual-v2-pdf"
  | "theme-wav" | "schedule-xlsx" | "schedule-csv" | "manifest-json" | "journal-txt" | "kit-zip";

export type PresetDeliverySpec = {
  readonly id: string;
  readonly groupId: string;
  readonly versionLabel: string;
  readonly format: PresetDeliveryFormat;
  readonly relPath: string;
  readonly deliveryKind: "image" | "audio" | "file";
  readonly title: string;
  readonly summary: string;
};

export type PresetOutcomeSpec = {
  readonly key: string;
  readonly name: string;
  readonly specLines: readonly string[];
  readonly status: "pending" | "running" | "blocked" | "review";
  readonly progressNote?: string;
  readonly blockReason?: string;
  readonly assignRole?: "leader" | "worker";
  readonly deliveries?: readonly PresetDeliverySpec[];
};

export const PRESET_OUTCOME_PLAN: readonly PresetOutcomeSpec[] = [
  {
    key: "pending-zine-call",
    name: "线下读者手写信征集说明",
    specLines: ["写一份线下手写信征集说明", "说清征稿主题、寄送方式与授权范围"],
    status: "pending",
  },
  {
    key: "pending-proofread",
    name: "发布前事实核查与错字校对",
    specLines: ["核对特刊引文、地名与日期", "逐页排查错别字与标点误用"],
    status: "pending",
  },
  {
    key: "running-letters",
    name: "读者来信精选辑录与编者按",
    specLines: ["从首批来信中挑选十二封代表作", "为每封来信写一段百字编者短引"],
    status: "running",
    progressNote: "已选出九封候选来信，正在核对称谓",
    assignRole: "worker",
  },
  {
    key: "running-layout",
    name: "特刊内页版式与纸张打样",
    specLines: ["按小开本排布来信与潮汐插图", "比对三种纸张的暖金显色效果"],
    status: "running",
    progressNote: "已完成前两折版式，等待纸样比对",
    assignRole: "leader",
  },
  {
    key: "blocked-photo-rights",
    name: "海岸实拍图集公开发布",
    specLines: ["整理十二张海岸摄影用于特刊插图", "核对拍摄信息与图注顺序"],
    status: "blocked",
    blockReason: "等待确认线下摄影图的公开发布授权回执",
  },
  {
    key: "review-visual",
    name: "主视觉海报与阅读图表",
    specLines: ["给出夜汐与晨潮两版主视觉", "附读者阅读趋势对比图供审片"],
    status: "review",
    deliveries: [
      {
        id: "od_preset_poster_night", groupId: "og_preset_poster_1", versionLabel: "第 1 版",
        format: "poster-night-webp", relPath: "posters/tide-letter-night.webp", deliveryKind: "image",
        title: "夜汐纸船主视觉水彩海报", summary: "水彩海雾弯月与纸船信封火漆",
      },
      {
        id: "od_preset_poster_dawn", groupId: "og_preset_poster_2", versionLabel: "第 2 版",
        format: "poster-dawn-webp", relPath: "posters/tide-letter-dawn.webp", deliveryKind: "image",
        title: "晨潮蓝鲸主视觉水彩海报", summary: "水彩蓝鲸送信与灯塔暖光",
      },
      {
        id: "od_preset_chart_v3", groupId: "og_preset_chart_3", versionLabel: "第 3 版",
        format: "chart-png", relPath: "charts/reading-trends.png", deliveryKind: "image",
        title: "读者阅读趋势图表", summary: "三组阅读来源对比与增长趋势线",
      },
    ],
  },
  {
    key: "review-web",
    name: "交互信件网页与视觉说明",
    specLines: ["做出可点击拆信的信件网页", "附一份交互与版式设计说明"],
    status: "review",
    deliveries: [
      {
        id: "od_preset_html_1", groupId: "og_preset_html_1", versionLabel: "第 1 版",
        format: "letter-html", relPath: "web/tidal-letter.html", deliveryKind: "file",
        title: "潮汐来信互动拆信网页源码", summary: "内嵌样式与点击拆信动画的单文件网页",
      },
      {
        id: "od_preset_webmd_2", groupId: "og_preset_webmd_2", versionLabel: "第 2 版",
        format: "interaction-md", relPath: "web/interaction-design.md", deliveryKind: "file",
        title: "网页交互与版式设计说明", summary: "拆信动效、字阶与色彩令牌说明",
      },
    ],
  },
  {
    key: "review-manual",
    name: "创作手册与分镜脚本",
    specLines: ["沉淀多章节创作简报与分镜", "输出两版可打印的创作手册"],
    status: "review",
    deliveries: [
      {
        id: "od_preset_brief_1", groupId: "og_preset_manual_1", versionLabel: "第 1 版",
        format: "brief-md", relPath: "docs/creative-brief.md", deliveryKind: "file",
        title: "潮汐来信多章节创作简报", summary: "定位、读者画像与四章内容大纲",
      },
      {
        id: "od_preset_sb1_2", groupId: "og_preset_manual_2", versionLabel: "第 2 版",
        format: "storyboard-v1-md", relPath: "docs/storyboard-v1.md", deliveryKind: "file",
        title: "互动特刊分镜脚本初版", summary: "七镜头初版节奏与画面提示",
      },
      {
        id: "od_preset_sb2_3", groupId: "og_preset_manual_3", versionLabel: "第 3 版",
        format: "storyboard-v2-md", relPath: "docs/storyboard-v2.md", deliveryKind: "file",
        title: "互动特刊分镜脚本修订版", summary: "补入潮声节点与转场停顿",
      },
      {
        id: "od_preset_pdf1_4", groupId: "og_preset_manual_4", versionLabel: "第 4 版",
        format: "manual-v1-pdf", relPath: "docs/manual-v1.pdf", deliveryKind: "file",
        title: "创作手册说明书第一版 PDF", summary: "含色板与矢量波形的第一版说明书",
      },
      {
        id: "od_preset_pdf2_5", groupId: "og_preset_manual_5", versionLabel: "第 5 版",
        format: "manual-v2-pdf", relPath: "docs/manual-v2.pdf", deliveryKind: "file",
        title: "创作手册说明书第二版 PDF", summary: "更新暖金色板与纸张打样参数",
      },
    ],
  },
  {
    key: "review-pack",
    name: "声音小样与排期素材包",
    specLines: ["汇总潮声小样与排期表", "打包色卡、曲线与元数据素材"],
    status: "review",
    deliveries: [
      {
        id: "od_preset_wav_1", groupId: "og_preset_pack_1", versionLabel: "第 1 版",
        format: "theme-wav", relPath: "audio/tide-theme-demo.wav", deliveryKind: "audio",
        title: "潮汐来信主题潮声小样", summary: "十四秒海浪呼吸与五声钟声音色",
      },
      {
        id: "od_preset_xlsx_2", groupId: "og_preset_pack_2", versionLabel: "第 2 版",
        format: "schedule-xlsx", relPath: "sheets/release-schedule.xlsx", deliveryKind: "file",
        title: "特刊分组排期工作簿", summary: "分组排期与里程碑两张工作表",
      },
      {
        id: "od_preset_csv_3", groupId: "og_preset_pack_3", versionLabel: "第 3 版",
        format: "schedule-csv", relPath: "data/release-schedule.csv", deliveryKind: "file",
        title: "特刊排期明细数据表", summary: "逗号分隔的排期明细数据",
      },
      {
        id: "od_preset_json_4", groupId: "og_preset_pack_4", versionLabel: "第 4 版",
        format: "manifest-json", relPath: "data/artwork-manifest.json", deliveryKind: "file",
        title: "作品色彩与素材元数据", summary: "主色色值与素材来源登记清单",
      },
      {
        id: "od_preset_txt_5", groupId: "og_preset_pack_5", versionLabel: "第 5 版",
        format: "journal-txt", relPath: "notes/field-journal.txt", deliveryKind: "file",
        title: "海边驻留创作手记", summary: "三天采潮与写信人访谈片段记录",
      },
      {
        id: "od_preset_zip_6", groupId: "og_preset_pack_6", versionLabel: "第 6 版",
        format: "kit-zip", relPath: "bundles/tidal-letter-kit.zip", deliveryKind: "file",
        title: "潮汐来信素材打包合集", summary: "含色卡、曲线与说明的素材压缩包",
      },
    ],
  },
];

export const PRESET_SCHEDULE_HEADERS = ["分组", "任务", "承接角色", "开始日", "交付日", "权重", "状态"];

export const PRESET_SCHEDULE_ROWS: ReadonlyArray<ReadonlyArray<string | number>> = [
  ["内容与文案", "读者来信精选辑录", "执行成员", "第1天", "第5天", 30, "进行中"],
  ["视觉与海报", "晨潮主视觉海报", "视觉负责人", "第2天", "第7天", 40, "待审片"],
  ["网页与声音", "拆信网页联调", "项目经理", "第4天", "第9天", 30, "进行中"],
  ["内容与文案", "特刊错字校对", "执行成员", "第9天", "第11天", 30, "待开工"],
  ["视觉与海报", "海岸图授权核对", "视觉负责人", "第3天", "第10天", 40, "受阻"],
  ["网页与声音", "潮声小样混音微调", "项目经理", "第5天", "第8天", 30, "待审片"],
];

export const PRESET_MILESTONE_HEADERS = ["里程碑", "目标日", "证据位置", "权重"];

export const PRESET_MILESTONE_ROWS: ReadonlyArray<ReadonlyArray<string | number>> = [
  ["创作简报定稿", "第2天", "创作简报文稿", 30],
  ["主视觉双版审片", "第6天", "海报作品卡", 40],
  ["拆信网页试读", "第8天", "网页源码卡", 20],
  ["特刊整包交付", "第11天", "素材合集压缩包", 10],
];

export const PRESET_BRIEF_MD = [
  "# 潮汐来信创作简报",
  "",
  "## 一、这份特刊为谁而做",
  "为在海边住过、离开过或想念海的人而做。",
  "他们不需要宏大的海景明信片。",
  "他们想读到一封像自己写下的信。",
  "",
  "## 二、内容四章结构",
  "### 第一章 潮起时收到的信",
  "选三封与归期有关的短笺，配夜色海面。",
  "### 第二章 没有寄出的地址",
  "选四封涂掉地址的信，谈遗憾与释然。",
  "### 第三章 海风留下的名字",
  "选三封写给旧友的信，附潮汐手绘线条。",
  "### 第四章 把话交给下一次涨潮",
  "留两页空白给读者写下自己的一句话。",
  "",
  "## 三、视觉语言",
  "夜汐版用青蓝水彩海雾托起弯月与纸船。",
  "晨潮版用暖纸留白衬出蓝鲸与飘信。",
  "信封与火漆印作为贯穿海报与网页的母题。",
  "",
  "## 四、互动体验原则",
  "第一屏只给一枚火漆印和一句邀请。",
  "点下去之后信纸展开，不要弹窗打断。",
  "声音默认静音，由读者主动点开潮声。",
  "",
  "## 五、现场验收与后续",
  "先看海报两版的情绪差异。",
  "再读简报与分镜，挑一份收下定稿。",
  "关键成果提案留在列表里等本人认可。",
].join("\n");

export const PRESET_INTERACTION_MD = [
  "# 交互信件网页设计说明",
  "",
  "## 首屏构图",
  "上方是深海蓝到暮紫的渐变夜空。",
  "中央放一封半阖的纸质信封。",
  "信封正中放珊瑚红火漆印按钮。",
  "",
  "## 拆信动效",
  "点击火漆印后信封上盖向上翻开。",
  "信纸从信封里升起并展开成全幅卡片。",
  "整段动画控制在六百毫秒左右。",
  "",
  "## 色彩令牌",
  "底色使用深海蓝靛。",
  "信纸使用暖米白。",
  "强调色使用火漆珊瑚红与潮金。",
  "",
  "## 无障碍与弱网",
  "按钮可用键盘聚焦并按回车触发。",
  "所有样式与脚本内嵌在单个文件里。",
  "不请求任何外部字体或图片。",
].join("\n");

export const PRESET_STORYBOARD_V1 = [
  "# 互动特刊分镜脚本 · 初版",
  "",
  "## 镜头一 远海夜色",
  "时长四秒，黑场渐亮到靛蓝海面。",
  "远处只有一条暖金色地平线。",
  "",
  "## 镜头二 月亮升起",
  "月亮从海平线缓慢升到画面上三分之一。",
  "月光在海面拉出一条细碎光路。",
  "",
  "## 镜头三 信封出现",
  "星光在月亮左侧连成一个信封轮廓。",
  "火漆印在信封中央轻轻亮起。",
  "",
  "## 镜头四 点击拆信",
  "手指或光标落在火漆印上。",
  "火漆轻响一声，信纸向上展开。",
  "",
  "## 镜头五 第一封信",
  "正文逐行显现，节奏放慢。",
  "背景保留极轻的海浪底声。",
  "",
  "## 镜头六 读者回信",
  "画面切到空白信纸。",
  "邀请读者写下一句想说的话。",
  "",
  "## 镜头七 潮声收尾",
  "信纸化作微光落回海面。",
  "月亮留在原地，画面淡出。",
].join("\n");

export const PRESET_STORYBOARD_V2 = [
  "# 互动特刊分镜脚本 · 修订版",
  "",
  "## 修订要点",
  "把七镜头收紧为更清晰的三幕节奏。",
  "为每次转场留出两秒呼吸停顿。",
  "加入五声钟声音色作为叙事标点。",
  "",
  "## 第一幕 潮起",
  "开场不再是黑场，直接从潮光微亮开始。",
  "第一声低音钟在月亮越过海平线时响起。",
  "信封星图的出现晚半拍，给海留出安静。",
  "",
  "## 第二幕 拆信",
  "火漆印 hover 时有微弱暖光呼吸。",
  "按下瞬间先静半秒再翻开信封。",
  "信纸展开时海浪声退远，突出纸面安静。",
  "",
  "## 第三幕 回响",
  "每封信末尾留一枚小月亮书签。",
  "读完最后一行才响起高音钟泛音。",
  "结尾不做自动跳转，停在读者自己的时间。",
  "",
  "## 待现场确认",
  "高潮段落钟声密度是否还要再减。",
  "结尾邀请留言是否默认收起。",
].join("\n");

export const PRESET_JOURNAL_TXT = [
  "潮汐来信 · 海边驻留创作手记",
  "",
  "第一天，退潮后的滩涂像一张摊开的旧信纸。",
  "驿站老板娘把信按年份收在木盒里。",
  "最旧的一封写了三行，落款只有一个小名。",
  "",
  "第二天，凌晨四点去看涨潮前的海。",
  "天还没亮，海平线先透出一线很窄的橙。",
  "那一刻决定把第二版海报改成晨潮色。",
  "",
  "第三天，录了十五分钟远处的浪声。",
  "后来只取其中最慢的一段呼吸。",
  "钟声用五个音，因为多了就像提醒。",
  "",
  "留给现场体验的人一句话：",
  "别急着一次读完，像拆一封真的信那样。",
].join("\n");

export const PRESET_LETTER_HTML = [
  "<!DOCTYPE html>",
  "<html lang=\"zh-CN\">",
  "<head>",
  "<meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
  "<title>潮汐来信 · 海边特刊</title>",
  "<style>",
  "  :root { --ink: #182238; --paper: #fbf6ea; --coral: #d95535; --gold: #f3be6b; }",
  "  * { box-sizing: border-box; }",
  "  body { margin: 0; min-height: 100vh; font-family: serif; color: var(--paper);",
  "    background: radial-gradient(circle at 76% 26%, rgba(255,220,150,.28), transparent 18%),",
  "    linear-gradient(180deg, #0c1430 0%, #1d3566 38%, #6f4c7c 52%, #102c46 53%, #091b2f 100%);",
  "    display: flex; align-items: center; justify-content: center; padding: 48px 20px; }",
  "  main { width: min(680px, 100%); text-align: center; }",
  "  h1 { font-size: 34px; letter-spacing: .18em; font-weight: 600; margin: 0 0 10px; }",
  "  .sub { color: #f2cf93; font-size: 15px; letter-spacing: .12em; margin-bottom: 34px; }",
  "  .envelope { position: relative; background: #efe4cc; color: var(--ink); border-radius: 8px;",
  "    padding: 54px 38px 38px; box-shadow: 0 26px 70px rgba(0,0,0,.38); transition: transform .5s ease; }",
  "  .flap { position: absolute; left: 0; top: 0; width: 100%; height: 120px; pointer-events: none;",
  "    background: #e6d7b8; clip-path: polygon(0 0, 100% 0, 50% 100%);",
  "    transform-origin: top center; transition: transform .65s ease, z-index .1s; z-index: 3; }",
  "  .seal { position: relative; z-index: 4; width: 76px; height: 76px; border-radius: 50%; border: none;",
  "    background: radial-gradient(circle at 35% 30%, #ef7654, #b8371d); color: #fff5e8;",
  "    font-size: 26px; cursor: pointer; box-shadow: 0 6px 18px rgba(184,55,29,.4);",
  "    transition: transform .25s ease; }",
  "  .seal:hover { transform: scale(1.06); }",
  "  .seal:focus-visible { outline: 3px solid var(--gold); outline-offset: 4px; }",
  "  .letter { position: relative; z-index: 2; max-height: 0; overflow: hidden; opacity: 0;",
  "    transform: translateY(-18px); transition: max-height .7s ease, opacity .6s ease, transform .7s ease, margin .7s ease; }",
  "  .opened .flap { transform: rotateX(180deg); z-index: 1; }",
  "  .opened .seal { transform: translateY(-6px); }",
  "  .opened .letter { max-height: 900px; opacity: 1; transform: translateY(0); margin-top: 24px; }",
  "  .letter h2 { font-size: 24px; color: var(--ink); margin: 0 0 18px; }",
  "  .letter p { font-size: 18px; line-height: 2; color: #2c3345; margin: 0 0 14px; text-align: left; }",
  "  .tabs { margin-top: 26px; display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }",
  "  .tabs button { border: 1px solid rgba(243,190,107,.55); background: rgba(12,20,48,.45); color: #f7e3ba;",
  "    padding: 9px 16px; border-radius: 999px; font-size: 15px; cursor: pointer; }",
  "  .hint { margin-top: 20px; font-size: 14px; color: #d6c7a7; }",
  "</style>",
  "</head>",
  "<body>",
  "<main>",
  "  <h1>潮汐来信</h1>",
  "  <div class=\"sub\">海边驿站留声计划 · 数字特刊试读</div>",
  "  <section id=\"card\" class=\"envelope\">",
  "    <div class=\"flap\"></div>",
  "    <button id=\"seal\" class=\"seal\" type=\"button\" aria-label=\"拆开这封信\">潮</button>",
  "    <article class=\"letter\">",
  "      <h2 id=\"ltitle\">潮起时收到的第一封信</h2>",
  "      <div id=\"lbody\"></div>",
  "    </article>",
  "  </section>",
  "  <div class=\"tabs\">",
  "    <button type=\"button\" data-idx=\"0\">第一封 · 归期</button>",
  "    <button type=\"button\" data-idx=\"1\">第二封 · 灯塔</button>",
  "    <button type=\"button\" data-idx=\"2\">第三封 · 回信</button>",
  "  </div>",
  "  <div id=\"hint\" class=\"hint\">轻点火漆，拆开这封潮汐来信</div>",
  "</main>",
  "<script>",
  "  const letters = [",
  "    { t: '潮起时收到的第一封信', " +
    "p: ['见字如面。', '我今天在海边站了很久，浪一层一层上来，像有人轻轻拍门。', " +
    "'以前总以为归期要等别人给，现在明白，潮水涨满的时候，船自然就会回来。'] },",
  "    { t: '灯塔下没有寄出的信', " +
    "p: ['你问我灯塔下冷不冷。', '风确实大，可灯光每转一圈，海面就亮一次，' + " +
    "'像有人在很远的地方反复喊我的名字。', " +
    "'我把没说完的话写在沙滩上，涨潮时它替我收走了。'] },",
  "    { t: '写给下一次涨潮的回信', " +
    "p: ['谢谢你上次的来信。', '我把信折成四折，压在窗台的贝壳下面。', " +
    "'如果你再来海边，不必带什么礼物，只要挑一个起风的黄昏，听一次潮就够了。'] },",
  "  ];",
  "  const card = document.getElementById('card');",
  "  const seal = document.getElementById('seal');",
  "  const hint = document.getElementById('hint');",
  "  const ltitle = document.getElementById('ltitle');",
  "  const lbody = document.getElementById('lbody');",
  "  function renderLetter(i) {",
  "    ltitle.textContent = letters[i].t;",
  "    lbody.innerHTML = '';",
  "    letters[i].p.forEach(function (text) {",
  "      const p = document.createElement('p'); p.textContent = text; lbody.appendChild(p);",
  "    });",
  "  }",
  "  renderLetter(0);",
  "  function syncHint() {",
  "    hint.textContent = card.classList.contains('opened') ? '信纸已展开，海风正在读给你听' : '轻点火漆，拆开这封潮汐来信';",
  "  }",
  "  seal.addEventListener('click', function () { card.classList.toggle('opened'); syncHint(); });",
  "  document.querySelectorAll('.tabs button').forEach(function (btn) {",
  "    btn.addEventListener('click', function () {",
  "      renderLetter(Number(btn.getAttribute('data-idx')));",
  "      card.classList.add('opened'); syncHint();",
  "    });",
  "  });",
  "</script>",
  "</body>",
  "</html>",
].join("\n");

export const PRESET_MANUAL_V1_PAGES: readonly PdfPageSpec[] = [
  {
    heading: "Tidal Letter - Creative Manual",
    subheading: "Volume 1 - Night Tide Edition | Print and Digital Special",
    lines: [
      "01. Concept: a small literary special built from real coastal letters.",
      "02. Mood: restrained, warm, and luminous - like reading by a beacon.",
      "03. Palette anchor: deep sea indigo paired with sunset amber.",
      "04. Motif: an envelope constellation with a coral wax seal.",
      "05. Wave rhythm: layered sine bands with broken moonlight glitter.",
      "06. Typography: generous margins, quiet body copy, clear hierarchy.",
      "07. Chapters: Arrival, Unsent Address, Names on Wind, Next Tide.",
    ],
    swatches: [
      { x: 44, y: 430, w: 108, h: 78, color: [16, 26, 64], label: "Deep Indigo" },
      { x: 168, y: 430, w: 108, h: 78, color: [92, 62, 118], label: "Dusk Violet" },
      { x: 292, y: 430, w: 108, h: 78, color: [238, 152, 84], label: "Sunset Amber" },
      { x: 416, y: 430, w: 108, h: 78, color: [214, 82, 52], label: "Seal Coral" },
    ],
    waveColor: [28, 78, 136],
  },
  {
    heading: "Spread System and Motion",
    subheading: "Volume 1 - Layout grid and interaction notes",
    lines: [
      "01. Grid: twelve columns with a wide inner gutter on each spread.",
      "02. Poster canvas: 1536 x 1024 px watercolor on warm cotton paper.",
      "03. Envelope unfold: 650 ms flap rotation, 700 ms paper reveal.",
      "04. Sound motif: slow surf breath with five-note pentatonic bells.",
      "05. Accessibility: keyboard focus on the wax seal, readable contrast.",
      "06. Offline rule: single-file HTML with zero external asset requests.",
      "07. Review status: awaiting live review on the works page.",
    ],
    swatches: [
      { x: 44, y: 430, w: 150, h: 78, color: [251, 246, 234], label: "Paper Ivory" },
      { x: 212, y: 430, w: 150, h: 78, color: [28, 60, 98], label: "Night Sea" },
      { x: 380, y: 430, w: 144, h: 78, color: [243, 190, 107], label: "Tide Gold" },
    ],
    waveColor: [64, 96, 160],
  },
];

export const PRESET_MANUAL_V2_PAGES: readonly PdfPageSpec[] = [
  {
    heading: "Tidal Letter - Creative Manual",
    subheading: "Volume 2 - Dawn Tide Edition | Revised Color and Print Proof",
    lines: [
      "01. Revision focus: brighter dawn horizon and richer teal wave layers.",
      "02. Palette anchor: rose-coral sky balanced by warm peach gold.",
      "03. Paper proof: warm ivory stock keeps coral from turning muddy.",
      "04. Poster canvas: 1536 x 1024 px warm ivory negative space.",
      "05. Moonlight column widens slightly toward the foreground.",
      "06. Chapter openers now start with a single short epigraph line.",
      "07. All quoted letters keep sender names anonymized.",
    ],
    swatches: [
      { x: 44, y: 430, w: 108, h: 78, color: [24, 52, 92], label: "Dawn Navy" },
      { x: 168, y: 430, w: 108, h: 78, color: [206, 96, 106], label: "Rose Coral" },
      { x: 292, y: 430, w: 108, h: 78, color: [252, 196, 126], label: "Peach Gold" },
      { x: 416, y: 430, w: 108, h: 78, color: [24, 118, 128], label: "Tide Teal" },
    ],
    waveColor: [24, 128, 138],
  },
  {
    heading: "Three-Act Pacing and Audio",
    subheading: "Volume 2 - Interaction and acceptance checklist",
    lines: [
      "01. Act I (Rising Tide): indigo sky, low bell at moon horizon.",
      "02. Act II (Unfold): half-second stillness before the seal opens.",
      "03. Act III (Echo): surf recedes, one high harmonic bell closes.",
      "04. Pause two seconds between scene transitions by default.",
      "05. Reduced motion fallback: instant open without flap rotation.",
      "06. Acceptance is manual: the reviewer selects the winning version.",
      "07. KR proposals stay pending until explicitly approved.",
    ],
    swatches: [
      { x: 44, y: 430, w: 150, h: 78, color: [236, 98, 72], label: "Fresh Seal" },
      { x: 212, y: 430, w: 150, h: 78, color: [14, 46, 68], label: "Deep Teal" },
      { x: 380, y: 430, w: 144, h: 78, color: [255, 228, 176], label: "Foam Cream" },
    ],
    waveColor: [24, 140, 136],
  },
];

export function buildArtworkManifest(): Record<string, unknown> {
  return {
    title: PRESET_DEMO_PROJECT_NAME,
    sourceType: "owner-created",
    version: 2,
    canvas: { width: PRESET_ART_ASSETS.night.width, height: PRESET_ART_ASSETS.night.height },
    palettes: {
      nightTide: ["#4E7A9B", "#BFD3D6", "#F5EBD6", "#C84B38"],
      dawnTide: ["#356E94", "#DDE6E2", "#F8F2E4", "#D65A3F"],
    },
    audio: { format: "wav", sampleRate: 44100, channels: 1, seconds: 14, scale: "D-pentatonic" },
    files: PRESET_OUTCOME_PLAN.flatMap((o) => (o.deliveries ?? []).map((d) => ({
      path: d.relPath, title: d.title, version: d.versionLabel,
    }))),
  };
}

export function buildScheduleCsv(): string {
  const rows = [PRESET_SCHEDULE_HEADERS, ...PRESET_SCHEDULE_ROWS];
  return rows.map((r) => r.map((c) => String(c)).join(",")).join("\r\n") + "\r\n";
}

export function buildWaveCsv(): string {
  const lines = ["x,wave_a,wave_b"];
  for (let i = 0; i < 24; i++) {
    const x = i / 4;
    const a = Math.sin(x * 2.1).toFixed(4);
    const b = Math.cos(x * 1.4).toFixed(4);
    lines.push(`${x.toFixed(2)},${a},${b}`);
  }
  return lines.join("\n") + "\n";
}

export function getPresetDemoSeedPlanSummary() {
  const deliveries = PRESET_OUTCOME_PLAN.flatMap((o) => o.deliveries ?? []);
  const extSet = new Set(deliveries.map((d) => d.relPath.split(".").pop()!.toLowerCase()));
  const statusCounts: Record<string, number> = { pending: 0, running: 0, blocked: 0, review: 0 };
  for (const o of PRESET_OUTCOME_PLAN) statusCounts[o.status] = (statusCounts[o.status] ?? 0) + 1;
  return {
    projects: [
      { key: PRESET_BLANK_PROJECT_KEY, name: PRESET_BLANK_PROJECT_NAME, blank: true },
      { key: PRESET_DEMO_PROJECT_KEY, name: PRESET_DEMO_PROJECT_NAME, blank: false },
    ],
    streams: PRESET_STREAMS.map((s) => ({ name: s.name, weight: s.weight })),
    goalVersions: 2,
    outcomeCount: PRESET_OUTCOME_PLAN.length,
    outcomeStatusCounts: statusCounts,
    deliveryCount: deliveries.length,
    formats: [...extSet].sort(),
    libraryItemCount: PRESET_LIBRARY_ITEMS.length,
    krProposalCount: PRESET_KR_PROPOSALS.length,
    sessionTitles: [PRESET_ROLE_SESSIONS.pmTitle, PRESET_ROLE_SESSIONS.leaderTitle, PRESET_ROLE_SESSIONS.workerTitle],
    promptNoteCount: PRESET_PROMPT_NOTES.length,
  };
}
