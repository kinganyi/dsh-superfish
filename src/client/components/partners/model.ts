/**
 * Sample 3 「她与伙伴 / 职能修订」 — data model and seeded preview records.
 *
 * Every record here is local preview data only. Nothing in this module performs
 * network I/O or pretends that a model has been executed. All art comes from the
 * static whitelisted asset route; partner identities use craft imagery and seals.
 */

export const ASSET_BASE = "/superfish/api/v3/final-assets";

export function assetUrl(file: string): string {
  return `${ASSET_BASE}/${file}`;
}

export const SHE_AVATAR_URL = assetUrl("r2-she-golden-master.webp");
export const SHE_PORTRAIT_URL = assetUrl("r2-she-golden-master.webp");

/**
 * Partner identity used by the page. For built-in roles it is the real `roleKey`;
 * for the flagship (roleKey === null) or a freshly created partner it is the real
 * `botId`. `botId` on PartnerDef is always the authoritative backend bot id.
 */
export type PartnerId = string;

export type SealKind = "prism" | "quill" | "gear" | "reticle" | "compass";

export type RoleId = "pm" | "leader" | "worker";

export interface RoleOption {
  readonly id: RoleId;
  readonly label: string;
  readonly hint: string;
}

export const ROLE_OPTIONS: readonly RoleOption[] = [
  { id: "pm", label: "项目经理", hint: "统筹现场目标与推进节奏" },
  { id: "leader", label: "负责人", hint: "带好岗位范围内的协作" },
  { id: "worker", label: "执行成员", hint: "专注完成被委托的职能" },
];

export const ROLE_LABEL: Readonly<Record<RoleId, string>> = {
  pm: "项目经理",
  leader: "负责人",
  worker: "执行成员",
};

/** Visible top-level sections of the partners page. Partner details live in a dialog. */
export type PartnerLens = "all" | "functions";
/** Input-compatible lens names accepted by `initialLens` for old deep-entry call sites. */
export type PartnerLensInput = "all" | "detail" | "revision" | "functions";

export const LENS_ITEMS: readonly { readonly id: PartnerLens; readonly label: string }[] = [
  { id: "all", label: "全部伙伴" },
  { id: "functions", label: "全部职能" },
];

/** Real backend status labels (six states; never flattened into the three-state view). */
export const BACKEND_FUNCTION_STATUS_LABEL: Readonly<Record<string, string>> = {
  published: "已发布",
  review: "审阅中",
  draft: "草稿",
  blocked: "已阻塞",
  deprecated: "已弃用",
  retired: "已退役",
};

export type DetailLens = "functions" | "memory" | "perm";

export const DETAIL_LENS_ITEMS: readonly { readonly id: DetailLens; readonly label: string }[] = [
  { id: "functions", label: "职能库" },
  { id: "memory", label: "人设与记忆" },
  { id: "perm", label: "权限摘要" },
];

export type StepType = "理解与提取" | "画面生成" | "检查与修正";

export const STEP_TYPES: readonly StepType[] = ["理解与提取", "画面生成", "检查与修正"];

export type FunctionStatus = "published" | "review" | "draft";

export const FUNCTION_STATUS_LABEL: Readonly<Record<FunctionStatus, string>> = {
  published: "已发布",
  review: "审阅中",
  draft: "草稿",
};

export type MemoryBucket = "habit" | "preference" | "lesson";

export const MEMORY_BUCKETS: readonly { readonly id: MemoryBucket; readonly label: string }[] = [
  { id: "habit", label: "工作习惯" },
  { id: "preference", label: "用户偏好" },
  { id: "lesson", label: "踩坑教训" },
];

export type PermissionState = "allow" | "approval" | "deny";

export interface PermissionRow {
  readonly capability: string;
  readonly scope: string;
  readonly state: PermissionState;
}

export const PERMISSION_STATE_LABEL: Readonly<Record<PermissionState, string>> = {
  allow: "允许",
  approval: "需逐次审批",
  deny: "拒绝",
};

export interface PartnerArt {
  readonly file: string;
  readonly position: string;
  readonly zoom: number;
  readonly alt: string;
}

export type PartnerMemoryBank = Readonly<Record<MemoryBucket, readonly string[]>>;

export const FLAGSHIP = {
  name: "超级肥鱼",
  functionName: "总控统筹与交付",
  functionSlug: "super-agent-pm",
  statusLabel: "已发布",
} as const;

export interface PartnerDef {
  /** 权威 role_key（契约 13），也是本页的数据主键。 */
  readonly id: PartnerId;
  /** 真实 bot_id：头像本机存储键与所有伙伴接口都使用它。 */
  readonly botId: string;
  /** 真实伙伴显示名（契约 13 / 正式库快照），不再使用任何虚构称谓。 */
  readonly name: string;
  readonly craft: string;
  readonly tagline: string;
  readonly intro: string;
  readonly focusLine: string;
  readonly seal: SealKind;
  readonly art: PartnerArt;
  readonly defaultRole: RoleId;
  readonly principles: readonly string[];
  readonly memory: PartnerMemoryBank;
  readonly permissions: readonly PermissionRow[];
  /** 以下字段来自真实伙伴接口（BotDetailView），供实时编辑与角色契约表单读取。 */
  readonly roleKey?: string | null;
  readonly isFlagship?: boolean;
  readonly status?: string;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly avoidFrozen?: boolean;
  readonly promptText?: string;
  readonly bio?: string;
}

/** 每位真实伙伴的默认内置涂装（0..8 为 9 套机器人涂装，9..14 为 6 款动物 Plate）。 */
export const DEFAULT_PARTNER_AVATAR: Readonly<Record<string, number>> = {
  "product-manager": 1,
  designer: 5,
  architect: 2,
  engineer: 4,
  qa: 3,
  reviewer: 8,
  security: 7,
  release: 9,
  retro: 12,
};

function partnerPermissions(
  allow: { readonly capability: string; readonly scope: string },
): readonly PermissionRow[] {
  return [
    { capability: "读取项目资料", scope: "仅限当前现场", state: "allow" },
    { capability: "从会话收录资料", scope: "仅限当前现场", state: "approval" },
    { capability: allow.capability, scope: allow.scope, state: "allow" },
    { capability: "对外发送消息", scope: "全局可用", state: "approval" },
    { capability: "修改权限策略", scope: "全局可用", state: "deny" },
  ];
}

export const INITIAL_PARTNERS: readonly PartnerDef[] = [
  {
    id: "product-manager",
    botId: "demo-bot-product-manager",
    name: "产品经理",
    craft: "罗盘与航线图",
    tagline: "把模糊的想法收成清楚的需求与边界",
    intro: "摊开罗盘与航线图，先把真实诉求写清楚，再替每一步划定边界与验收口径。",
    focusLine: "绑定职能「需求分析与产品定义」",
    seal: "compass",
    art: {
      file: "r2-artwork-whale-v1.webp",
      position: "30% 42%",
      zoom: 1.16,
      alt: "晨雾海面、蓝鲸与罗盘航线意象的宽幅水彩",
    },
    defaultRole: "pm",
    principles: [
      "先复述委托人的真实诉求，再动笔写需求。",
      "目标、非目标与验收口径必须同时写清。",
      "每个需求条目都要能对应到一条可核对的验收标准。",
      "边界之外的内容不擅自加进本期范围。",
    ],
    memory: {
      habit: [
        "动笔前先把原话里出现的人物、动作与硬约束逐条列出。",
        "每写一条需求都回看它服务于哪个目标。",
        "交付前通读一遍，删掉无法验收的空话。",
      ],
      preference: [
        "偏好先看目标与非目标，再看细分条目。",
        "需求条目按优先级排序，阻断项排在最前。",
        "希望你把「必须做」和「可以后置」分开说清楚。",
      ],
      lesson: [
        "曾经漏写非目标范围，导致后期需求不断膨胀。",
        "验收口径写得含糊，测试阶段才发现双方理解不一致。",
        "没有回看原话就补写需求，加进了委托人没要的功能。",
      ],
    },
    permissions: partnerPermissions({ capability: "撰写与维护需求文档", scope: "仅限当前现场" }),
  },
  {
    id: "designer",
    botId: "demo-bot-designer",
    name: "体验设计师",
    craft: "调色盘与棱镜",
    tagline: "封面、插画与版面气质的共同打磨者",
    intro: "把散落的光色收进纸面，让每一页的呼吸、留白与视线落点都有章法。",
    focusLine: "绑定职能「交互与视觉设计」",
    seal: "prism",
    art: {
      file: "r2-studio-seaside-bg.webp",
      position: "67% 66%",
      zoom: 1.2,
      alt: "临海书桌上的棱镜与调色盘静物水彩",
    },
    defaultRole: "worker",
    principles: [
      "先读原话里的情绪与硬要求，再动笔排布光色。",
      "主光源与色温必须先于局部细节确定。",
      "暖色只作点睛，面积服从整体克制。",
      "交付前放大到 200% 自检边缘与色块。",
    ],
    memory: {
      habit: [
        "动笔前先列出原话关键词，再开始构图。",
        "每次改版都保留上一版的光色参照。",
        "交付前把画片缩到 480px 检查主角是否仍清楚。",
      ],
      preference: [
        "偏好晨光与海雾的冷调底色，暖光只留给灯塔与窗。",
        "标题与正文之间的留白，宁可多留一分。",
        "希望你用「再冷一点」「暖光留住」这样的说法直接提修改。",
      ],
      lesson: [
        "旧版把暖色铺到 31%，被反例测试拦下过一次。",
        "饱和度压得太低时纸面会发灰，需要保留一点泛黄。",
        "远景与海雾交界处最容易出现脏灰，需要单独检视。",
      ],
    },
    permissions: partnerPermissions({ capability: "使用图像生成工具", scope: "全局可用" }),
  },
  {
    id: "architect",
    botId: "demo-bot-architect",
    name: "系统架构师",
    craft: "蓝图与拱桥",
    tagline: "先把结构与边界想清楚，再让每一步稳稳落地",
    intro: "在动工之前铺开蓝图，把系统边界、依赖关系与回退路径一条条画明白。",
    focusLine: "绑定职能「系统架构设计」",
    seal: "gear",
    art: {
      file: "r2-still-life-artbook.webp",
      position: "50% 45%",
      zoom: 1.2,
      alt: "翻开的书页、墨水瓶与精密线稿静物水彩",
    },
    defaultRole: "leader",
    principles: [
      "先画清系统边界与外部依赖，再谈实现细节。",
      "每一个关键接口都要写明失败时的回退路径。",
      "架构取舍必须有约束与风险依据，不拍脑袋。",
      "能用更简单的结构就不要引入新的组件。",
    ],
    memory: {
      habit: [
        "动笔前先列出所有外部依赖与信任边界。",
        "关键决定都附上被否决的备选方案与原因。",
        "交付前把接口、回退与风险项对照复核一遍。",
      ],
      preference: [
        "偏好一页纸的结构总览，关键依赖一眼可见。",
        "风险项按发生概率与影响排序。",
        "希望你把硬约束先摆出来，再讨论可选方案。",
      ],
      lesson: [
        "曾经忽略一个回退路径，弱网时整条链路卡在加载中。",
        "接口没写清失败语义，联调时双方各猜一种实现。",
        "边界画得太宽，把不属于本系统的职责也揽了进来。",
      ],
    },
    permissions: partnerPermissions({ capability: "评审架构与接口方案", scope: "仅限当前现场" }),
  },
  {
    id: "engineer",
    botId: "demo-bot-engineer",
    name: "软件工程师",
    craft: "齿轮与网格",
    tagline: "把页面背后的结构，打磨成安静可靠的机关",
    intro: "在看不见的地方排好齿轮与网格，让每一次翻页都轻、稳、可回退。",
    focusLine: "绑定职能「实现与重构」",
    seal: "gear",
    art: {
      file: "r2-artwork-whale-v2.webp",
      position: "46% 46%",
      zoom: 1.28,
      alt: "夜海蓝鲸、灯笼与灯塔的深蓝水彩",
    },
    defaultRole: "leader",
    principles: [
      "先复现问题，再动手改代码，不凭猜测打补丁。",
      "不删减已有能力，只换更清楚的入口与承载。",
      "每一次修复都要补上可重复运行的回归校验。",
      "对外接口保持稳定，变更要在提交说明里写清楚。",
    ],
    memory: {
      habit: [
        "修复前先写一条能稳定复现问题的最小用例。",
        "改完代码顺手跑一遍类型检查与边界检查。",
        "涉及性能时先量基线，再对比改动后的数字。",
      ],
      preference: [
        "喜欢小步提交，每次只解决一个明确的问题。",
        "变量和函数名宁可长一点，也要让意图一眼看懂。",
        "希望你贴出完整报错与复现步骤，而不是只说「挂了」。",
      ],
      lesson: [
        "旧版分页一次性渲染全章，长章节翻页被拖慢过。",
        "缓存策略没有回退分支时，弱网下会停在加载中。",
        "结构校验若只检查字段存在，导出文件仍可能缺内容。",
      ],
    },
    permissions: partnerPermissions({ capability: "运行构建与测试脚本", scope: "仅限当前现场" }),
  },
  {
    id: "qa",
    botId: "demo-bot-qa",
    name: "质量工程师",
    craft: "放大镜与刻度尺",
    tagline: "替每一页守住细节，也守住不将就的底线",
    intro: "举着放大镜与刻度尺，逐页核对色温、文字与印前边距，不放过细小偏差。",
    focusLine: "绑定职能「验证与故障归因」",
    seal: "reticle",
    art: {
      file: "r2-still-life-artbook.webp",
      position: "74% 56%",
      zoom: 1.42,
      alt: "玻璃瓶、干花与书页边缘的静物细部水彩",
    },
    defaultRole: "worker",
    principles: [
      "判断只说事实与证据，不用「差不多」蒙混过关。",
      "发现的问题要能定位到页码、对象与具体偏差。",
      "拦截之后要给修复建议，而不是只报一个未过。",
      "同一问题连续出现两次，就把它写进检查清单。",
    ],
    memory: {
      habit: [
        "检视前先建一份对照基线，再逐项打钩。",
        "每个问题都记录位置、现象与复现步骤。",
        "交付检视结果前，会把清单再通读一遍。",
      ],
      preference: [
        "偏好用数据说话，例如色温差值与边距毫米数。",
        "问题清单按严重度排序，先列阻断项再列建议。",
        "希望你明确说「这次必须过」还是「还能再改一版」。",
      ],
      lesson: [
        "曾经放过一处 4mm 的折页偏差，印出后整批返工。",
        "只盯颜色时容易漏掉标点，终检要把文字也过一遍。",
        "同一条问题在三次检视里重复出现，说明标准写得太含糊。",
      ],
    },
    permissions: partnerPermissions({ capability: "执行质量检视与抽检", scope: "仅限当前现场" }),
  },
  {
    id: "reviewer",
    botId: "demo-bot-reviewer",
    name: "独立评审员",
    craft: "天平与标尺",
    tagline: "不替你签字，只把证据与分歧摆到桌面上",
    intro: "守着一架天平与一把标尺，逐条对照证据核验结论，把分歧说清楚再谈放行。",
    focusLine: "绑定职能「独立评审」",
    seal: "quill",
    art: {
      file: "r2-still-life-artbook.webp",
      position: "22% 50%",
      zoom: 1.3,
      alt: "对账纸页、羽毛笔与天平意象的静物水彩",
    },
    defaultRole: "worker",
    principles: [
      "只依据可复核的证据下判断，不替作者补理由。",
      "每条意见都要能对应到具体的证据或标准。",
      "先列分歧与风险，再给出是否放行的建议。",
      "评审人不是签字人，最终拍板留给本人。",
    ],
    memory: {
      habit: [
        "评审前先确认评审对象、版本与适用边界。",
        "每条结论旁边都记下对应的证据出处。",
        "提交意见前回看一遍：有没有把偏好当标准。",
      ],
      preference: [
        "偏好结论与证据分栏呈现，方便逐条核对。",
        "意见按阻断项、建议项与疑问项三档归类。",
        "希望你明确给出评审范围与截止时间。",
      ],
      lesson: [
        "曾经把个人偏好写成阻断项，耽误了正常的交付节奏。",
        "没有核验版本就评审，意见落在一份过期的草稿上。",
        "证据缺失时只写了结论，复核时无法追溯依据。",
      ],
    },
    permissions: partnerPermissions({ capability: "提交独立评审意见", scope: "仅限当前现场" }),
  },
  {
    id: "security",
    botId: "demo-bot-security",
    name: "安全工程师",
    craft: "盾牌与锁扣",
    tagline: "在数据出门之前，先替你把门锁好",
    intro: "举着一面盾牌与一把锁扣，沿着数据流逐段核对信任边界、权限与脱敏约束。",
    focusLine: "绑定职能「安全与隐私审查」",
    seal: "reticle",
    art: {
      file: "r2-artwork-whale-v2.webp",
      position: "70% 40%",
      zoom: 1.22,
      alt: "深蓝夜海、锁扣盾形意象与冷色水彩",
    },
    defaultRole: "worker",
    principles: [
      "先画清数据从哪里来、到哪里去，再谈控制措施。",
      "最小权限与默认拒绝是审查的起点。",
      "任何风险项都要写明影响面与可执行的修补建议。",
      "没有验证过的安全结论，不写进报告。",
    ],
    memory: {
      habit: [
        "审查前先梳理一份数据流与信任边界清单。",
        "每个风险项都记录位置、影响与复现路径。",
        "交付前把脱敏与凭据约束逐条再核一次。",
      ],
      preference: [
        "偏好按严重度排序的风险清单，阻断项在最前。",
        "结论要有证据引用，不接受「应该没问题」。",
        "希望你把合规硬约束提前明确。",
      ],
      lesson: [
        "曾经漏看一个日志字段，原文被写进了调试输出。",
        "只检查接口权限时，忘了核对前端本地存储。",
        "修复建议写得过于笼统，开发无法直接落地。",
      ],
    },
    permissions: partnerPermissions({ capability: "执行安全与隐私审查", scope: "仅限当前现场" }),
  },
  {
    id: "release",
    botId: "demo-bot-release",
    name: "发布工程师",
    craft: "风帆与信号灯",
    tagline: "让每一次发布都可验证、可回退、有回执",
    intro: "升起风帆、点亮信号灯，把发布清单、灰度验证与恢复预案串成一条看得见的航线。",
    focusLine: "绑定职能「发布验证与恢复」",
    seal: "compass",
    art: {
      file: "r2-artwork-whale-v1.webp",
      position: "52% 56%",
      zoom: 1.1,
      alt: "晨雾海面、蓝鲸与风帆信号灯意象的宽幅水彩",
    },
    defaultRole: "worker",
    principles: [
      "先确认交付节点与回退点，再排发布顺序。",
      "同一时间只推进一个关键里程碑，避免并发失焦。",
      "任何延期都要提前说明影响，不等到当天再报。",
      "发布后的回执要归档，方便下一次复盘。",
    ],
    memory: {
      habit: [
        "每周一先更新发布清单，标出本周关键节点。",
        "物料交接时逐项确认文件名、版本与数量。",
        "发布完成后当天归档渠道回执。",
      ],
      preference: [
        "偏好一页纸的发布总览，关键节点一眼可见。",
        "变更排期时把原因与影响写在同一条记录里。",
        "希望你提前告知硬截止时间，方便倒排航程。",
      ],
      lesson: [
        "曾经漏掉一个渠道的回执，复盘时无法核对送达时间。",
        "发布清单若散落在多处，最容易漏掉版本核对。",
        "节点赶得太密时验证会被压缩，宁可提前半天预留缓冲。",
      ],
    },
    permissions: partnerPermissions({ capability: "执行发布验证与归档回执", scope: "仅限当前现场" }),
  },
  {
    id: "retro",
    botId: "demo-bot-retro",
    name: "复盘分析师",
    craft: "羽毛笔与年轮",
    tagline: "把做过的交付，沉淀成下一次能用的经验",
    intro: "带着一支羽毛笔与一圈年轮，把交付时间线摊开，归因偏差，也记下真正可复用的做法。",
    focusLine: "绑定职能「交付复盘与经验提炼」",
    seal: "quill",
    art: {
      file: "r2-studio-seaside-bg.webp",
      position: "28% 60%",
      zoom: 1.18,
      alt: "墨韵信纸、年轮与书桌一角的静物水彩",
    },
    defaultRole: "worker",
    principles: [
      "先还原事实时间线，再讨论原因与责任。",
      "归因要落到具体环节，不用「沟通不畅」一笔带过。",
      "每条经验都要能转写成下一次可执行的改进项。",
      "经验沉淀进可检索的记录，而不是留在个人记忆里。",
    ],
    memory: {
      habit: [
        "复盘前先整理一份按时间排序的交付记录。",
        "每条归因旁边都引用对应的事实节点。",
        "结束时把经验改写成带负责人和时间的行动项。",
      ],
      preference: [
        "偏好先看时间线，再看归因与行动项。",
        "行动项按收益与成本排序，优先小步可验证的。",
        "希望你直接指出想复盘的那次交付。",
      ],
      lesson: [
        "曾经只记了结论没记证据，下一次复盘无法复核。",
        "归因写得太宽泛，行动项落不了地。",
        "复盘记录散落在多个会话里，检索时找不到。",
      ],
    },
    permissions: partnerPermissions({ capability: "整理复盘记录与经验条目", scope: "仅限当前现场" }),
  },
];

export interface FunctionStep {
  readonly id: string;
  readonly name: string;
  readonly type: StepType;
  readonly prompt: string;
  readonly references: readonly string[];
  readonly criteria: string;
  readonly evidenceRequired: boolean;
}

export type TestResult = "pass" | "fail" | "untested";

export interface FunctionTest {
  readonly id: string;
  readonly kind: "golden" | "negative";
  readonly name: string;
  readonly input: string;
  readonly output: string;
  readonly oldResult: TestResult;
  readonly draftResult: TestResult;
  /** 真实测试题的期望行为 / 要避免的行为（来自用例库）。 */
  readonly expectedBehavior?: string;
  readonly avoidBehavior?: string;
  readonly status?: string;
}

export interface DiffItem {
  readonly id: string;
  readonly kind:
    | "step-name"
    | "step-prompt"
    | "step-criteria"
    | "step-type"
    | "step-refs"
    | "step-evidence"
    | "step-added"
    | "step-removed"
    | "step-order"
    | "function-criteria"
    | "body"
    | "covers"
    | "does-not-cover"
    | "why-change"
    | "prediction"
    | "tests";
  readonly title: string;
  readonly detail: string;
  /** Stable step id to locate; reorder-safe (never an array index). */
  readonly targetStepId?: string;
  /** Legacy numeric hint only; locate buttons always use `targetStepId`. */
  readonly stepIndex?: number;
}

export interface ScoreRow {
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly trend: "up" | "down";
}

export interface FunctionTestLike {
  readonly id: string;
  readonly kind: "golden" | "negative";
  readonly name: string;
  readonly input: string;
  readonly output: string;
  readonly oldResult: TestResult;
  readonly draftResult: TestResult;
}

/** Full editable draft state for one function (held by PartnersStudio, keyed by function id). */
export interface FunctionDraftState {
  readonly steps: readonly FunctionStep[];
  /** Function-level total acceptance criteria (separate from each step's own criteria). */
  readonly criteria: string;
  readonly body: string;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly whyChange: string;
  readonly prediction: string;
  readonly tests: readonly FunctionTest[];
}

/** Immutable published-version snapshot (online comparison source; never the live draft). */
export interface FunctionSnapshot extends FunctionDraftState {
  readonly version: number;
  readonly scorecard: readonly ScoreRow[];
  readonly examples: { readonly golden: number; readonly negative: number };
}

export interface SourceMemoryRef {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
}

export interface FunctionDef {
  readonly id: string;
  readonly partnerId: PartnerId;
  readonly name: string;
  /** Real backend summary (GET /functions brief or GET /functions/:id detail). */
  readonly summary?: string;
  readonly level?: string;
  readonly slug?: string;
  readonly status: FunctionStatus;
  readonly publishedVersion: number;
  readonly draftVersion: number;
  readonly approvedPreview?: boolean;
  readonly examples: { readonly golden: number; readonly negative: number };
  readonly scorecard: readonly ScoreRow[];
  readonly steps: readonly FunctionStep[];
  readonly criteria: string;
  readonly tests: readonly FunctionTest[];
  readonly diffs: readonly DiffItem[];
  /** Full-field draft defaults (body / boundary lists / whyChange / prediction). */
  readonly body: string;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly whyChange: string;
  readonly prediction: string;
  /** Published snapshot at `publishedVersion` (null/undefined when never published). */
  readonly publishedSnapshot?: FunctionSnapshot | null;
  /** Source memory pointer shown by「查看来源记忆」. */
  readonly sourceMemory?: SourceMemoryRef | null;
  /** Real backend detail bindings (added by the live mapper). */
  readonly botId?: string;
  readonly backendStatus?: string;
  readonly currentRevisionId?: string | null;
  readonly publishedRevisionId?: string | null;
  readonly draftRevisionId?: string | null;
  readonly draftRevisionStatus?: "draft" | "proposed" | "none";
  readonly predictionJson?: Readonly<Record<string, unknown>>;
  readonly revisions?: readonly FunctionRevisionInfo[];
  readonly unmounted?: boolean;
  readonly stepCount?: number;
  readonly caseCount?: number;
  /** Real active mount count from GET /functions and the real mounted bot list from detail. */
  readonly mountedBotCount?: number;
  readonly mountedBots?: readonly MountedBotRef[];
  /** Ownership/source bot (not the same thing as an active mount). */
  readonly ownerBotId?: string | null;
  readonly updatedAt?: string;
  /** True only when this view model came from a full GET /functions/:id detail. */
  readonly detailLoaded?: boolean;
}

export interface MountedBotRef {
  readonly botId: string;
  readonly name?: string;
  readonly isFlagship?: boolean;
}

export interface FunctionRevisionInfo {
  readonly revisionId: string;
  readonly revision: number;
  readonly status: string;
  readonly publishedAt: string | null;
  readonly whyChange: string;
  readonly isCurrentLive: boolean;
  readonly canRollback: boolean;
  readonly decidedBy?: string | null;
  readonly decidedAt?: string | null;
  readonly approvalId?: string | null;
  readonly gates?: Readonly<Record<string, unknown>>;
  readonly observed?: Readonly<Record<string, unknown>>;
  readonly utility?: Readonly<Record<string, unknown>>;
  /** Read-only snapshot fields used by the history version chips. */
  readonly body?: string;
  readonly steps?: readonly FunctionStep[];
  readonly prediction?: string;
  readonly criteria?: string;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
}

export function cloneStep(step: FunctionStep): FunctionStep {
  return { ...step, references: [...step.references] };
}

export function cloneDraftState(draft: FunctionDraftState): FunctionDraftState {
  return {
    steps: draft.steps.map(cloneStep),
    criteria: draft.criteria,
    body: draft.body,
    covers: [...draft.covers],
    doesNotCover: [...draft.doesNotCover],
    whyChange: draft.whyChange,
    prediction: draft.prediction,
    tests: draft.tests.map((test) => ({ ...test })),
  };
}

export function cloneSnapshot(snapshot: FunctionSnapshot): FunctionSnapshot {
  return {
    ...cloneDraftState(snapshot),
    version: snapshot.version,
    scorecard: snapshot.scorecard.map((row) => ({ ...row })),
    examples: { ...snapshot.examples },
  };
}

export function draftFromFunction(func: FunctionDef): FunctionDraftState {
  return cloneDraftState({
    steps: func.steps,
    criteria: func.criteria,
    body: func.body ?? "",
    covers: func.covers ?? [],
    doesNotCover: func.doesNotCover ?? [],
    whyChange: func.whyChange ?? "",
    prediction: func.prediction ?? "",
    tests: func.tests,
  });
}

export function draftFromSnapshot(snapshot: FunctionSnapshot): FunctionDraftState {
  return cloneDraftState(snapshot);
}

export function snapshotFromDraft(
  draft: FunctionDraftState,
  meta: {
    readonly version: number;
    readonly scorecard: readonly ScoreRow[];
    readonly examples: { readonly golden: number; readonly negative: number };
  },
): FunctionSnapshot {
  return {
    ...cloneDraftState(draft),
    version: meta.version,
    scorecard: meta.scorecard.map((row) => ({ ...row })),
    examples: { ...meta.examples },
  };
}

export function draftsEqual(a: FunctionDraftState, b: FunctionDraftState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface DraftBaselineStore {
  readonly drafts: Record<string, FunctionDraftState>;
  readonly saved: Record<string, FunctionDraftState>;
}

/**
 * Reconcile local draft buffers with a fresh list of server functions.
 *
 * - Dirty buffers (drafts !== saved) are preserved while the user is editing.
 * - Clean buffers always adopt the server baseline, including when only the
 *   server step ids changed (a PATCH rebuilds `sf_function_steps`). This lets
 *   published/rolled-back/re-read revisions self-heal to one id family.
 * - If a user edit landed between first paint and the initialization effect
 *   (so `drafts[id]` exists but `saved[id]` is still missing), keep the edit
 *   and only fill in the missing saved baseline.
 */
export function reconcileDraftBaselineStore(
  prev: DraftBaselineStore,
  functions: readonly FunctionDef[],
): DraftBaselineStore {
  let changed = false;
  const drafts: Record<string, FunctionDraftState> = { ...prev.drafts };
  const saved: Record<string, FunctionDraftState> = { ...prev.saved };
  for (const fn of functions) {
    const base = draftFromFunction(fn);
    const cur = drafts[fn.id];
    const curSaved = saved[fn.id];
    if (!cur || !curSaved) {
      if (!cur) drafts[fn.id] = cloneDraftState(curSaved ?? base);
      if (!curSaved) saved[fn.id] = cloneDraftState(base);
      changed = true;
      continue;
    }
    const clean = draftsEqual(cur, curSaved);
    if (clean && !draftsEqual(curSaved, base)) {
      drafts[fn.id] = cloneDraftState(base);
      saved[fn.id] = cloneDraftState(base);
      changed = true;
    }
  }
  for (const id of Object.keys(drafts)) {
    if (!functions.some((fn) => fn.id === id)) {
      delete drafts[id];
      delete saved[id];
      changed = true;
    }
  }
  return changed ? { drafts, saved } : prev;
}

export function normalizedLines(lines: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const text = raw.trim();
    if (text.length > 0 && !out.includes(text)) out.push(text);
  }
  return out;
}

export function emptySnapshot(): FunctionSnapshot {
  return {
    version: 0,
    steps: [],
    criteria: "",
    body: "",
    covers: [],
    doesNotCover: [],
    whyChange: "",
    prediction: "",
    tests: [],
    scorecard: [],
    examples: { golden: 0, negative: 0 },
  };
}

export interface CriteriaChange {
  readonly id: string;
  readonly scope: string;
  readonly stepId?: string;
  readonly oldValue: string;
  readonly newValue: string;
}

function stepContentFingerprint(step: FunctionStep): string {
  return JSON.stringify([
    step.name,
    step.type,
    step.prompt,
    step.criteria,
    step.evidenceRequired,
    step.references,
  ]);
}

function stepTitlePromptKey(step: FunctionStep): string {
  return `${step.name.trim()}\u0001${step.prompt.trim()}`;
}

function normalizedStepChars(step: FunctionStep): string {
  return `${step.name}${step.prompt}`.replace(/\s+/g, "").toLowerCase();
}

function stepBigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (text: string): Map<string, number> => {
    const map = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i += 1) {
      const gram = text.slice(i, i + 2);
      map.set(gram, (map.get(gram) ?? 0) + 1);
    }
    return map;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let overlap = 0;
  for (const [gram, count] of ga) overlap += Math.min(count, gb.get(gram) ?? 0);
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

interface StepPairing {
  readonly draftToBase: ReadonlyMap<number, number>;
  readonly baseToDraft: ReadonlyMap<number, number>;
}

/**
 * Pair a draft's steps with the published baseline without relying on
 * transient render ids alone. The backend rebuilds `sf_function_steps` on
 * every PATCH (new server stepIds), and a published snapshot or a rolled-back
 * baseline may legitimately use another id family.
 *
 * Order:
 *  1) real id equality (normal editing keeps ids stable);
 *  2) identical full content except id (an id rebuild must report 0 diff);
 *  3) identical title+prompt (criteria/type/refs edits on a rebuilt step);
 *  4) uniquely matching title or prompt on both sides;
 *  5) greedy title+prompt similarity >= 0.5 for edited/replaced ids.
 * Unmatched leftovers are genuinely added/removed steps — never paired by
 * blind ordinal, so replacing one unrelated step with another is not hidden.
 */
function pairStepsForComparison(
  baseSteps: readonly FunctionStep[],
  draftSteps: readonly FunctionStep[],
): StepPairing {
  const draftToBase = new Map<number, number>();
  const baseToDraft = new Map<number, number>();
  const pair = (baseIndex: number, draftIndex: number): void => {
    if (baseToDraft.has(baseIndex) || draftToBase.has(draftIndex)) return;
    baseToDraft.set(baseIndex, draftIndex);
    draftToBase.set(draftIndex, baseIndex);
  };
  baseSteps.forEach((baseStep, baseIndex) => {
    if (baseToDraft.has(baseIndex)) return;
    const draftIndex = draftSteps.findIndex((step, index) => !draftToBase.has(index) && step.id === baseStep.id);
    if (draftIndex >= 0) pair(baseIndex, draftIndex);
  });
  baseSteps.forEach((baseStep, baseIndex) => {
    if (baseToDraft.has(baseIndex)) return;
    const fingerprint = stepContentFingerprint(baseStep);
    const draftIndex = draftSteps.findIndex(
      (step, index) => !draftToBase.has(index) && stepContentFingerprint(step) === fingerprint,
    );
    if (draftIndex >= 0) pair(baseIndex, draftIndex);
  });
  baseSteps.forEach((baseStep, baseIndex) => {
    if (baseToDraft.has(baseIndex)) return;
    const key = stepTitlePromptKey(baseStep);
    const draftIndex = draftSteps.findIndex(
      (step, index) => !draftToBase.has(index) && stepTitlePromptKey(step) === key,
    );
    if (draftIndex >= 0) pair(baseIndex, draftIndex);
  });
  const pairUniqueBy = (field: "name" | "prompt"): void => {
    const value = (step: FunctionStep): string => step[field].trim();
    baseSteps.forEach((baseStep, baseIndex) => {
      if (baseToDraft.has(baseIndex)) return;
      const target = value(baseStep);
      if (!target) return;
      const baseMatches = baseSteps
        .map((step, index) => (!baseToDraft.has(index) && value(step) === target ? index : -1))
        .filter((index) => index >= 0);
      const draftMatches = draftSteps
        .map((step, index) => (!draftToBase.has(index) && value(step) === target ? index : -1))
        .filter((index) => index >= 0);
      if (baseMatches.length === 1 && draftMatches.length === 1) pair(baseIndex, draftMatches[0]!);
    });
  };
  pairUniqueBy("name");
  pairUniqueBy("prompt");
  const remainingBase = baseSteps.map((_, index) => index).filter((index) => !baseToDraft.has(index));
  const remainingDraft = draftSteps.map((_, index) => index).filter((index) => !draftToBase.has(index));
  const candidates: Array<{ readonly baseIndex: number; readonly draftIndex: number; readonly score: number }> = [];
  for (const baseIndex of remainingBase) {
    for (const draftIndex of remainingDraft) {
      candidates.push({
        baseIndex,
        draftIndex,
        score: stepBigramSimilarity(
          normalizedStepChars(baseSteps[baseIndex]!),
          normalizedStepChars(draftSteps[draftIndex]!),
        ),
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const candidate of candidates) {
    if (candidate.score < 0.5) continue;
    pair(candidate.baseIndex, candidate.draftIndex);
  }
  return { draftToBase, baseToDraft };
}

export function computeCriteriaChanges(
  baseInput: FunctionSnapshot | null | undefined,
  draft: FunctionDraftState,
): readonly CriteriaChange[] {
  const base = baseInput ?? emptySnapshot();
  const changes: CriteriaChange[] = [];
  if (draft.criteria !== base.criteria) {
    changes.push({
      id: "function-criteria",
      scope: "本职能总体发布验收标准",
      oldValue: base.criteria,
      newValue: draft.criteria,
    });
  }
  const pairing = pairStepsForComparison(base.steps, draft.steps);
  draft.steps.forEach((step, index) => {
    const baseIndex = pairing.draftToBase.get(index);
    const old = baseIndex === undefined ? undefined : base.steps[baseIndex];
    if (!old) {
      // A newly inserted step is a real acceptance-criteria change: old is empty.
      if (step.criteria !== "") {
        changes.push({
          id: `step-criteria-added-${step.id}`,
          scope: `新增步骤「${step.name}」完成标准`,
          stepId: step.id,
          oldValue: "",
          newValue: step.criteria,
        });
      }
      return;
    }
    if (step.criteria !== old.criteria) {
      changes.push({
        id: `step-criteria-${step.id}`,
        scope: `步骤「${step.name}」完成标准`,
        stepId: step.id,
        oldValue: old.criteria,
        newValue: step.criteria,
      });
    }
  });
  base.steps.forEach((old, baseIndex) => {
    if (pairing.baseToDraft.has(baseIndex)) return;
    if (old.criteria !== "") {
      changes.push({
        id: `step-criteria-removed-${old.id}`,
        scope: `已删除步骤「${old.name}」完成标准`,
        stepId: old.id,
        oldValue: old.criteria,
        newValue: "",
      });
    }
  });
  return changes;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function listDelta(oldList: readonly string[], newList: readonly string[]): string {
  const added = newList.filter((item) => !oldList.includes(item));
  const removed = oldList.filter((item) => !newList.includes(item));
  const parts: string[] = [];
  if (added.length > 0) parts.push(`新增：${added.join("、")}`);
  if (removed.length > 0) parts.push(`移除：${removed.join("、")}`);
  return parts.length > 0 ? parts.join("；") : "条目顺序已调整";
}

/**
 * Pure, deterministic diff between a published snapshot and the live draft.
 * Steps are paired by stable `id` (never by array index) so reordering never
 * mis-attributes or mis-locates a diff; prompt lengths use real `.length`.
 */
export function computeDraftDiff(
  baseInput: FunctionSnapshot | null | undefined,
  draft: FunctionDraftState,
): readonly DiffItem[] {
  const base = baseInput ?? emptySnapshot();
  const items: DiffItem[] = [];
  const pairing = pairStepsForComparison(base.steps, draft.steps);

  draft.steps.forEach((step, index) => {
    const baseIndex = pairing.draftToBase.get(index);
    const old = baseIndex === undefined ? undefined : base.steps[baseIndex];
    if (!old) {
      items.push({
        id: `step-added-${step.id}`,
        kind: "step-added",
        title: `新增步骤「${step.name}」（当前第 ${index + 1} 步）`,
        detail: `${step.prompt.length} 字提示词 · ${step.references.length} 个参考来源`,
        targetStepId: step.id,
      });
      return;
    }
    if (step.name !== old.name) {
      items.push({
        id: `step-name-${step.id}`,
        kind: "step-name",
        title: `步骤「${old.name}」改名为「${step.name}」`,
        detail: `当前位于第 ${index + 1} 步；定位按稳定步骤 ID 同步。`,
        targetStepId: step.id,
      });
    }
    if (step.prompt !== old.prompt) {
      items.push({
        id: `step-prompt-${step.id}`,
        kind: "step-prompt",
        title: `步骤「${step.name}」提示词修改（旧 ${old.prompt.length} 字 → 新 ${step.prompt.length} 字）`,
        detail: "提示词内容发生实际变化，发布前请复核。",
        targetStepId: step.id,
      });
    }
    if (step.criteria !== old.criteria) {
      items.push({
        id: `step-criteria-${step.id}`,
        kind: "step-criteria",
        title: `步骤「${step.name}」完成标准（验收 criteria）修改`,
        detail: `旧标准：${old.criteria} → 新标准：${step.criteria}`,
        targetStepId: step.id,
      });
    }
    if (step.type !== old.type) {
      items.push({
        id: `step-type-${step.id}`,
        kind: "step-type",
        title: `步骤「${step.name}」类型修改（${old.type} → ${step.type}）`,
        detail: "步骤类型已调整。",
        targetStepId: step.id,
      });
    }
    if (!sameStringList(step.references, old.references)) {
      items.push({
        id: `step-refs-${step.id}`,
        kind: "step-refs",
        title: `步骤「${step.name}」参考来源修改`,
        detail: `旧：${old.references.join("、") || "无"} → 新：${step.references.join("、") || "无"}`,
        targetStepId: step.id,
      });
    }
    if (step.evidenceRequired !== old.evidenceRequired) {
      items.push({
        id: `step-evidence-${step.id}`,
        kind: "step-evidence",
        title: `步骤「${step.name}」需保留记录：${old.evidenceRequired ? "是" : "否"} → ${step.evidenceRequired ? "是" : "否"}`,
        detail: "证据留存要求已调整。",
        targetStepId: step.id,
      });
    }
  });

  base.steps.forEach((step, baseIndex) => {
    if (!pairing.baseToDraft.has(baseIndex)) {
      items.push({
        id: `step-removed-${step.id}`,
        kind: "step-removed",
        title: `删除步骤「${step.name}」`,
        detail: "该步骤已从当前草稿移除；撤销后自动恢复对照。",
      });
    }
  });

  const baseCommonIds = [...pairing.baseToDraft.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, draftIndex]) => draft.steps[draftIndex]!.id);
  const draftCommonIds = [...pairing.draftToBase.keys()]
    .sort((a, b) => a - b)
    .map((draftIndex) => draft.steps[draftIndex]!.id);
  if (baseCommonIds.join(">") !== draftCommonIds.join(">")) {
    const movedId = draftCommonIds.find((id, index) => baseCommonIds[index] !== id);
    const movedStep = movedId ? draft.steps.find((step) => step.id === movedId) : undefined;
    if (movedId && movedStep) {
      const from = baseCommonIds.indexOf(movedId) + 1;
      const to = draftCommonIds.indexOf(movedId) + 1;
      items.push({
        id: "step-order",
        kind: "step-order",
        title: `步骤顺序调整（「${movedStep.name}」由第 ${from} 步移至第 ${to} 步）`,
        detail: "执行步骤顺序已变化，序号与定位按稳定步骤 ID 同步。",
        targetStepId: movedId,
      });
    }
  }

  if (base.criteria !== draft.criteria) {
    items.push({
      id: "function-criteria",
      kind: "function-criteria",
      title: `本职能总体发布验收标准修改（旧 ${base.criteria.length} 字 → 新 ${draft.criteria.length} 字）`,
      detail: `旧标准：${base.criteria || "（空）"} → 新标准：${draft.criteria || "（空）"}`,
    });
  }
  if ((base.body ?? "") !== (draft.body ?? "")) {
    items.push({
      id: "body",
      kind: "body",
      title: `职能正文（Markdown）已修改（旧 ${(base.body ?? "").length} 字 → 新 ${(draft.body ?? "").length} 字）`,
      detail: "职能正文内容发生实际变化。",
    });
  }
  const oldCovers = normalizedLines(base.covers);
  const newCovers = normalizedLines(draft.covers);
  if (!sameStringList(oldCovers, newCovers)) {
    items.push({
      id: "covers",
      kind: "covers",
      title: `覆盖范围已修改（旧 ${oldCovers.length} 条 → 新 ${newCovers.length} 条）`,
      detail: listDelta(oldCovers, newCovers),
    });
  }
  const oldDoesNot = normalizedLines(base.doesNotCover);
  const newDoesNot = normalizedLines(draft.doesNotCover);
  if (!sameStringList(oldDoesNot, newDoesNot)) {
    items.push({
      id: "does-not-cover",
      kind: "does-not-cover",
      title: `不覆盖范围已修改（旧 ${oldDoesNot.length} 条 → 新 ${newDoesNot.length} 条）`,
      detail: listDelta(oldDoesNot, newDoesNot),
    });
  }
  if ((base.whyChange ?? "") !== (draft.whyChange ?? "")) {
    items.push({
      id: "why-change",
      kind: "why-change",
      title: `变更理由已修改（旧 ${(base.whyChange ?? "").length} 字 → 新 ${(draft.whyChange ?? "").length} 字）`,
      detail: `新理由：${draft.whyChange || "（空）"}`,
    });
  }
  if ((base.prediction ?? "") !== (draft.prediction ?? "")) {
    items.push({
      id: "prediction",
      kind: "prediction",
      title: `预期效果已修改（旧 ${(base.prediction ?? "").length} 字 → 新 ${(draft.prediction ?? "").length} 字）`,
      detail: `新预期：${draft.prediction || "（空）"}`,
    });
  }
  const baseTests = new Map(base.tests.map((test) => [test.id, test]));
  const draftTestIds = new Set(draft.tests.map((test) => test.id));
  draft.tests.forEach((test) => {
    const old = baseTests.get(test.id);
    if (!old) {
      items.push({
        id: `test-added-${test.id}`,
        kind: "tests",
        title: `新增测试用例「${test.name}」`,
        detail: `${test.kind === "golden" ? "正例" : "反例"} · ${test.input}`,
      });
    } else if (old.input !== test.input || old.output !== test.output || old.name !== test.name || old.kind !== test.kind) {
      items.push({
        id: `test-changed-${test.id}`,
        kind: "tests",
        title: `测试用例「${test.name}」内容修改`,
        detail: "测试输入或产出记录发生变化。",
      });
    }
  });
  base.tests.forEach((test) => {
    if (!draftTestIds.has(test.id)) {
      items.push({
        id: `test-removed-${test.id}`,
        kind: "tests",
        title: `删除测试用例「${test.name}」`,
        detail: "该测试用例不在当前草稿中。",
      });
    }
  });
  return items;
}

export const REQUIRED_REFERENCE = "你的原话期望";

const ALL_REFERENCE_POOL: readonly string[] = [
  "你的原话期望",
  "参考作品图",
  "海雾色卡",
  "往期定稿样张",
  "现场委托单",
  "验收清单",
];

export function referencePool(): readonly string[] {
  return ALL_REFERENCE_POOL;
}

export function partnerById(partners: readonly PartnerDef[], id: PartnerId): PartnerDef {
  return partners.find((item) => item.id === id) ?? partners[0]!;
}

export function functionsOfPartner(functions: readonly FunctionDef[], partnerId: PartnerId): readonly FunctionDef[] {
  return functions.filter((item) => item.partnerId === partnerId);
}

export function representativeFunction(functions: readonly FunctionDef[], partnerId: PartnerId): FunctionDef | undefined {
  const list = functionsOfPartner(functions, partnerId);
  return list.find((item) => item.status === "published" && item.draftVersion > item.publishedVersion)
    ?? list.find((item) => item.status === "published")
    ?? list[0];
}

export function functionStatusTag(item: FunctionDef): string {
  if (item.approvedPreview === true) {
    const hasDraft = item.draftVersion > item.publishedVersion;
    return hasDraft
      ? `已发布 v${item.publishedVersion} · 草稿 v${item.draftVersion}`
      : `已发布 v${item.publishedVersion}`;
  }
  if (item.status === "published") {
    const hasDraft = item.draftVersion > item.publishedVersion;
    return hasDraft ? `已发布 v${item.publishedVersion} · 草稿 v${item.draftVersion}` : `已发布 v${item.publishedVersion}`;
  }
  if (item.status === "review") return `审阅中 v${item.draftVersion}`;
  return `草稿 v${item.draftVersion}`;
}

export function scorecardFor(
  goldenBefore: number,
  goldenAfter: number,
  negativeBefore: number,
  negativeAfter: number,
  timeBefore: number,
  timeAfter: number,
): readonly ScoreRow[] {
  return [
    { label: "正例通过率", before: `${goldenBefore}%`, after: `${goldenAfter}%`, trend: "up" },
    { label: "反例拦截率", before: `${negativeBefore}%`, after: `${negativeAfter}%`, trend: "up" },
    { label: "平均耗时", before: `${timeBefore}s`, after: `${timeAfter}s`, trend: "up" },
  ];
}

export const REGRESSION_ROW: ScoreRow = {
  label: "细节保留度",
  before: "90%",
  after: "84%",
  trend: "down",
};

const VISUAL_LIGHT_STEPS: readonly FunctionStep[] = [
  {
    id: "vl-s1",
    name: "读懂你的原话要求",
    type: "理解与提取",
    prompt:
      "先把委托原话里的情绪与画面关键词逐条摘出来：\n· 「清晨的海雾、冷一点的蓝灰」\n" +
        "· 「灯塔那一盏暖光要留住」\n· 「不要甜腻，像旧书扉页」\n" +
        "再把它们改写成三条可执行的画面约束，" +
        "并标出哪一条属于必须保留的硬要求。",
    references: ["你的原话期望", "现场委托单"],
    criteria: "原话关键词覆盖率 100%，硬要求单独标注且不少于 1 条",
    evidenceRequired: false,
  },
  {
    id: "vl-s2",
    name: "确定主光源与色温",
    type: "画面生成",
    prompt:
      "根据原话确定画面的主光源方向与色温：\n" +
        "1. 主光从左上斜入，色温取 5200K 左右的晨光冷白；\n" +
        "2. 海雾与远山以青灰为底，明度层层退远；\n" +
        "3. 暖色只保留给灯塔、窗灯与少数水面反光，不扩散成大片橙黄。\n" +
        "输出主光方向、色温数值与暖色面积上限，供下一步铺色时直接引用。",
    references: ["你的原话期望", "参考作品图"],
    criteria: "海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%",
    evidenceRequired: false,
  },
  {
    id: "vl-s3",
    name: "铺陈海雾底色与远景",
    type: "画面生成",
    prompt:
      "按上一步给出的色温与明度关系铺陈底色：\n· 近景海雾明度 82%，中景 74%，远山收到 66%；\n" +
        "· 海雾边缘用水彩自然晕开，不能出现硬边框；\n" +
        "· 纸面保留 6% 的暖黄底，让冷调不至于发青发脏。",
    references: ["参考作品图", "海雾色卡"],
    criteria: "远景与海雾过渡自然，画面四角无脏灰",
    evidenceRequired: false,
  },
  {
    id: "vl-s4",
    name: "放置冷暖点睛光",
    type: "画面生成",
    prompt:
      "在冷调基调上放置暖色点睛：\n· 灯塔顶灯与两扇窗灯使用 3100K 暖琥珀；\n" +
        "· 水面只留三处细碎反光，面积不超过画面 4%；\n" +
        "· 落位后立即复核整幅暖色面积，一旦超过 20% 就回收最外侧的反光。",
    references: ["你的原话期望", "往期定稿样张"],
    criteria: "暖色点睛光面积占比 ≤ 20%，且集中落在灯塔与窗灯",
    evidenceRequired: false,
  },
  {
    id: "vl-s5",
    name: "自检边缘与色块干净度",
    type: "检查与修正",
    prompt:
      "交付前把画面放大到 200% 逐项自检：\n· 灯塔、窗灯与海雾交界处有无溢边或杂色；\n" +
        "· 大色块边缘是否连续，是否出现水彩积色形成的硬斑；\n" +
        "· 缩到 480px 再看一次，确认「晨雾冷蓝 + 一盏暖光」的主角关系仍然一眼可见。",
    references: ["验收清单", "参考作品图"],
    criteria: "放大至 200% 无溢边与噪点，关键色块边缘连续",
    evidenceRequired: true,
  },
];

const VISUAL_LIGHT_TESTS: readonly FunctionTest[] = [
  {
    id: "vl-t1",
    kind: "golden",
    name: "冷调封面 · 海雾晨光",
    input: "参考作品图 + 原话：冷一点，但别丢掉灯塔的暖光。",
    output: "海雾底色铺至 62%，主光源定位左上 5200K，暖色点睛保留在灯塔与两扇窗灯。",
    oldResult: "pass",
    draftResult: "pass",
  },
  {
    id: "vl-t2",
    kind: "golden",
    name: "旧书扉页 · 低饱和版",
    input: "参考作品图 + 原话：像旧书扉页，不要甜腻。",
    output: "整体饱和度收至 0.58，纸面保留轻度泛黄，海雾边缘过渡连续，细节保留度 89%。",
    oldResult: "fail",
    draftResult: "pass",
  },
  {
    id: "vl-t3",
    kind: "golden",
    name: "海雾留白 · 竖版封面",
    input: "竖版 3:4 封面，主标题区需要留白。",
    output: "主标题区留白 31%，海雾在上缘自然淡出，标题叠字对比度 7.2:1。",
    oldResult: "pass",
    draftResult: "pass",
  },
  {
    id: "vl-t4",
    kind: "negative",
    name: "画面不得铺满橙黄",
    input: "反例约束：整幅画面暖色面积不得超过 20%。",
    output: "旧版方案把暖色铺到 31%，触发拦截；草稿 v4 收敛到 17%，判定通过。",
    oldResult: "fail",
    draftResult: "pass",
  },
];

const VISUAL_LIGHT_CRITERIA = "海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%";
const VISUAL_LIGHT_BODY =
  "# 封面冷暖光影调校\n" +
    "\n把委托原话里的晨雾冷蓝与灯塔暖光翻译成可执行的光色步骤；" +
    "交付前逐项自检，确保暖色只作点睛。";
const VISUAL_LIGHT_COVERS: readonly string[] = ["海光诗集封面与封底", "内页插画的光色统一"];
const VISUAL_LIGHT_DOES_NOT_COVER: readonly string[] = ["跳过你本人签字直接发布", "修改正式库历史版本或签署记录"];
const VISUAL_LIGHT_WHY_CHANGE = "补齐冷暖面积自检，避免暖色铺满画面";
const VISUAL_LIGHT_PREDICTION = "暖色面积稳定在 20% 以内，封面返工减少";
const VISUAL_LIGHT_SOURCE_MEMORY: SourceMemoryRef = {
  id: "mem-visual-tone",
  title: "踩坑教训 · 暖色面积与纸面泛黄",
  summary: "旧版把暖色铺到 31% 被反例测试拦下；饱和度压得过低时纸面会发灰，需要保留一点泛黄。",
};

/** Published v3 keeps stable step ids; v4 draft refines prompts/refs/evidence (real diff source). */
const VISUAL_LIGHT_PUBLISHED_STEPS: readonly FunctionStep[] = VISUAL_LIGHT_STEPS.map((step) => {
  if (step.id === "vl-s2") {
    return {
      ...cloneStep(step),
      prompt: "确定主光源方向与色温，海雾以青灰为底，暖色只留给灯塔与窗灯。",
      references: ["你的原话期望"],
    };
  }
  if (step.id === "vl-s4") {
    return {
      ...cloneStep(step),
      prompt: "在灯塔与窗灯处放置暖琥珀点睛光，水面留少量反光。",
      references: ["你的原话期望"],
    };
  }
  if (step.id === "vl-s5") {
    return {
      ...cloneStep(step),
      prompt: "交付前放大到 200% 自检边缘与色块干净度。",
      references: ["验收清单"],
      evidenceRequired: false,
    };
  }
  return cloneStep(step);
});

const VISUAL_LIGHT_PUBLISHED_SNAPSHOT: FunctionSnapshot = snapshotFromDraft(
  {
    steps: VISUAL_LIGHT_PUBLISHED_STEPS,
    criteria: VISUAL_LIGHT_CRITERIA,
    body: VISUAL_LIGHT_BODY,
    covers: VISUAL_LIGHT_COVERS,
    doesNotCover: VISUAL_LIGHT_DOES_NOT_COVER,
    whyChange: VISUAL_LIGHT_WHY_CHANGE,
    prediction: VISUAL_LIGHT_PREDICTION,
    tests: VISUAL_LIGHT_TESTS,
  },
  {
    version: 3,
    scorecard: scorecardFor(80, 100, 67, 100, 14, 13),
    examples: { golden: 8, negative: 3 },
  },
);

/** Legacy static fixture kept empty; live version diff is computed by computeDraftDiff. */
const VISUAL_LIGHT_DIFFS: readonly DiffItem[] = [];

interface SimpleFunctionInput {
  readonly id: string;
  readonly partnerId: PartnerId;
  readonly name: string;
  readonly status: FunctionStatus;
  readonly publishedVersion: number;
  readonly draftVersion: number;
  readonly goldenBefore: number;
  readonly goldenAfter: number;
  readonly negativeBefore: number;
  readonly negativeAfter: number;
  readonly timeBefore: number;
  readonly timeAfter: number;
  readonly examples: { readonly golden: number; readonly negative: number };
  readonly steps: readonly FunctionStep[];
  readonly criteria: string;
}

function simpleTests(id: string, subject: string): readonly FunctionTest[] {
  return [
    {
      id: `${id}-g1`,
      kind: "golden",
      name: `${subject} · 标准样例`,
      input: `把「${subject}」的标准委托原话与参考材料交给流程。`,
      output: "各步骤按顺序完成后，产出满足预设验收标准，抽检通过。",
      oldResult: "pass",
      draftResult: "pass",
    },
    {
      id: `${id}-g2`,
      kind: "golden",
      name: `${subject} · 边界样例`,
      input: "补充一条更苛刻的边界要求，观察流程是否仍能守住标准。",
      output: "边界条件下的输出仍在验收标准内，关键细节保留达标。",
      oldResult: "fail",
      draftResult: "pass",
    },
    {
      id: `${id}-n1`,
      kind: "negative",
      name: "不得越过验收红线",
      input: `反例约束：在「${subject}」中故意越过验收标准。`,
      output: "流程识别到越界并拦下，没有把不合格结果交给下一步。",
      oldResult: "fail",
      draftResult: "pass",
    },
  ];
}

function simpleDiffs(id: string, secondStepName: string): readonly DiffItem[] {
  return [
    {
      id: `${id}-d1`,
      kind: "step-prompt",
      title: `第 2 步「${secondStepName}」提示词细化`,
      detail: "把判定依据与边界条件写进提示词，减少临场自由发挥。",
      stepIndex: 1,
    },
    {
      id: `${id}-d2`,
      kind: "step-criteria",
      title: "第 3 步新增收尾自检清单",
      detail: "收尾前逐条对照验收标准，发现问题回到对应步骤修正。",
      stepIndex: 2,
    },
  ];
}

function simpleFunction(input: SimpleFunctionInput): FunctionDef {
  const steps = input.steps;
  const scorecard = scorecardFor(
    input.goldenBefore,
    input.goldenAfter,
    input.negativeBefore,
    input.negativeAfter,
    input.timeBefore,
    input.timeAfter,
  );
  const tests = simpleTests(input.id, input.name);
  const body = `# ${input.name}\n\n${steps[0]?.prompt ?? ""}\n\n执行时按步骤逐项核对，交付前对照验收标准自检。`;
  const covers = [`${input.name}相关委托`, "海光诗集 / 海滨刊物相关交付"];
  const doesNotCover = ["越过人门直接发布或覆盖线上", "修改正式库历史数据"];
  const whyChange = "统一执行口径并补齐验收边界";
  const prediction = "交付更稳定，返工减少";
  const draft: FunctionDraftState = {
    steps: cloneStepList(steps),
    criteria: input.criteria,
    body,
    covers,
    doesNotCover,
    whyChange,
    prediction,
    tests: tests.map((test) => ({ ...test })),
  };
  return {
    id: input.id,
    partnerId: input.partnerId,
    name: input.name,
    status: input.status,
    publishedVersion: input.publishedVersion,
    draftVersion: input.draftVersion,
    examples: input.examples,
    scorecard,
    steps,
    criteria: input.criteria,
    tests,
    diffs: simpleDiffs(input.id, input.steps[1]?.name ?? input.name),
    body,
    covers,
    doesNotCover,
    whyChange,
    prediction,
    publishedSnapshot:
      input.publishedVersion > 0
        ? snapshotFromDraft(draft, {
            version: input.publishedVersion,
            scorecard,
            examples: input.examples,
          })
        : null,
    sourceMemory: {
      id: `${input.id}-mem`,
      title: `来源记忆 · ${input.name}`,
      summary: "来自既往修订的踩坑记录与验收基线，供本次修订参考。",
    },
  };
}

function cloneStepList(steps: readonly FunctionStep[]): FunctionStep[] {
  return steps.map((step) => cloneStep(step));
}

function threeStepSeed(
  idPrefix: string,
  names: readonly [string, string, string],
  prompts: readonly [string, string, string],
  refs: readonly [readonly string[], readonly string[], readonly string[]],
  criteria: readonly [string, string, string],
): readonly FunctionStep[] {
  const types: readonly [StepType, StepType, StepType] = ["理解与提取", "画面生成", "检查与修正"];
  return names.map((name, index) => ({
    id: `${idPrefix}-s${index + 1}`,
    name,
    type: types[index]!,
    prompt: prompts[index]!,
    references: refs[index]!,
    criteria: criteria[index]!,
    evidenceRequired: index === 2,
  }));
}

export const INITIAL_FUNCTIONS: readonly FunctionDef[] = [
  {
    id: "fn-experience-design",
    partnerId: "designer",
    name: "交互与视觉设计",
    status: "published",
    publishedVersion: 3,
    draftVersion: 4,
    examples: { golden: 8, negative: 3 },
    scorecard: scorecardFor(80, 100, 67, 100, 14, 13),
    steps: VISUAL_LIGHT_STEPS,
    criteria: VISUAL_LIGHT_CRITERIA,
    tests: VISUAL_LIGHT_TESTS,
    diffs: VISUAL_LIGHT_DIFFS,
    body: VISUAL_LIGHT_BODY,
    covers: VISUAL_LIGHT_COVERS,
    doesNotCover: VISUAL_LIGHT_DOES_NOT_COVER,
    whyChange: VISUAL_LIGHT_WHY_CHANGE,
    prediction: VISUAL_LIGHT_PREDICTION,
    publishedSnapshot: VISUAL_LIGHT_PUBLISHED_SNAPSHOT,
    sourceMemory: VISUAL_LIGHT_SOURCE_MEMORY,
  },
  simpleFunction({
    id: "fn-prd-writing",
    partnerId: "product-manager",
    name: "需求分析与产品定义",
    status: "published",
    publishedVersion: 2,
    draftVersion: 3,
    goldenBefore: 76,
    goldenAfter: 100,
    negativeBefore: 60,
    negativeAfter: 100,
    timeBefore: 16,
    timeAfter: 14,
    examples: { golden: 7, negative: 2 },
    criteria: "目标与非目标边界清楚，验收口径可逐项核对",
    steps: threeStepSeed(
      "pw",
      ["读懂原话里的真实诉求", "界定目标、边界与验收口径", "对照反例检查需求定义"],
      [
        "先把委托原话里出现的人物、动作与硬约束逐条摘出来，" +
          "区分「必须做」与「可以后置」，再改写成一句清楚的目标。",
        "在目标之下写清非目标范围与验收口径：" +
          "每条需求都要能对应到一条可核对的验收标准，" +
          "边界之外的内容不写进本期。",
        "用超范围需求与含糊表述两类反例回看需求定义，" +
          "确认没有把偏好当标准、也没有无法验收的空话。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["你的原话期望", "验收清单"],
        ["验收清单", "往期定稿样张"],
      ],
      ["原话中的硬约束全部转写成可执行需求", "目标、非目标与验收口径同时写清", "反例检查后没有超范围或不可验收的条目"],
    ),
  }),
  simpleFunction({
    id: "fn-architecture-design",
    partnerId: "architect",
    name: "系统架构设计",
    status: "published",
    publishedVersion: 2,
    draftVersion: 3,
    goldenBefore: 74,
    goldenAfter: 100,
    negativeBefore: 50,
    negativeAfter: 100,
    timeBefore: 18,
    timeAfter: 16,
    examples: { golden: 6, negative: 2 },
    criteria: "关键接口、回退路径与风险项全部有据可查",
    steps: threeStepSeed(
      "ad",
      ["画清系统边界与依赖", "定下关键接口与回退路径", "对照约束复核架构风险"],
      [
        "先列出系统的外部依赖、信任边界与数据流向，" +
          "标出哪些职责属于本系统、哪些交给相邻系统。",
        "为每个关键接口写明输入、输出与失败时的回退路径；" +
          "能复用已有结构的地方不新增组件。",
        "对照约束清单复核容量、弱网与回退三类风险，每条风险都写明影响面与应对方案。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["参考作品图", "验收清单"],
        ["验收清单", "往期定稿样张"],
      ],
      ["系统边界与外部依赖一一列出", "关键接口失败时的回退路径写明", "每条风险都有影响面与应对方案"],
    ),
  }),
  simpleFunction({
    id: "fn-code-implementation",
    partnerId: "engineer",
    name: "实现与重构",
    status: "published",
    publishedVersion: 4,
    draftVersion: 5,
    goldenBefore: 74,
    goldenAfter: 100,
    negativeBefore: 67,
    negativeAfter: 100,
    timeBefore: 22,
    timeAfter: 18,
    examples: { golden: 6, negative: 2 },
    criteria: "长章翻页首帧 ≤ 120ms，内存增长 ≤ 15%",
    steps: threeStepSeed(
      "ep",
      ["定位翻页卡顿的真实瓶颈", "重排分页与预取策略", "回归首屏与长章性能"],
      [
        "先复现翻页卡顿，分别记录首帧耗时、长任务与内存快照，" +
          "确认瓶颈在整章渲染还是图片解码。",
        "把整章一次性渲染改为按章节分页的增量渲染，并限制预取窗口；" +
          "保底逻辑确保快速连续翻页不会丢页。",
        "用长章节与弱网两套用例回归：" +
          "对比改动前后的首帧耗时与内存增长，确认没有新增报错。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["参考作品图", "往期定稿样张"],
        ["验收清单", "你的原话期望"],
      ],
      ["瓶颈结论有可复现的性能记录支撑", "长章翻页首帧 ≤ 120ms，内存增长 ≤ 15%", "长章与弱网回归全部通过且无新增报错"],
    ),
  }),
  simpleFunction({
    id: "fn-test-and-route",
    partnerId: "qa",
    name: "验证与故障归因",
    status: "published",
    publishedVersion: 3,
    draftVersion: 4,
    goldenBefore: 76,
    goldenAfter: 100,
    negativeBefore: 60,
    negativeAfter: 100,
    timeBefore: 16,
    timeAfter: 14,
    examples: { golden: 7, negative: 2 },
    criteria: "色温差 ≤ 8%，问题定位到具体页码与色块",
    steps: threeStepSeed(
      "qc",
      ["收集全套插画与色卡基线", "逐页比对明度与色温", "输出可定位的修订清单"],
      [
        "把全套插画按页码排好，附上定稿色卡与印刷基线，确认每一页应该对齐的色温区间。",
        "逐页比对主色、海雾底色与点睛光的明度与色温，记录偏差数值并标出对应的色块位置。",
        "把偏差超标的页按严重度整理成修订清单，每条写清页码、色块与建议回调的数值。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["参考作品图", "海雾色卡"],
        ["验收清单", "往期定稿样张"],
      ],
      ["全套插画与色卡基线一一对应", "色温差 ≤ 8%，偏差数值完整记录", "修订清单每条都能定位到页码与色块"],
    ),
  }),
  simpleFunction({
    id: "fn-independent-review",
    partnerId: "reviewer",
    name: "独立评审",
    status: "published",
    publishedVersion: 5,
    draftVersion: 6,
    goldenBefore: 78,
    goldenAfter: 100,
    negativeBefore: 60,
    negativeAfter: 100,
    timeBefore: 19,
    timeAfter: 17,
    examples: { golden: 7, negative: 2 },
    criteria: "每条评审意见都能对应到具体证据",
    steps: threeStepSeed(
      "ir",
      ["读懂评审对象与适用边界", "逐条对照证据核验结论", "汇总分歧并给出放行建议"],
      [
        "先确认评审对象的版本、范围与适用边界，" +
          "把不在本次范围内的内容单独列出，避免把个人偏好当标准。",
        "逐条对照验收标准与证据核验结论；证据缺失的地方标为疑问项，不替作者补理由。",
        "把阻断项、建议项与疑问项分档汇总，写明各自依据，" +
          "并给出是否放行的建议，最终由本人拍板。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["验收清单", "往期定稿样张"],
        ["验收清单", "你的原话期望"],
      ],
      ["评审范围与版本确认无误", "每条意见都能对应到具体证据", "阻断项、建议项与疑问项分档清楚"],
    ),
  }),
  simpleFunction({
    id: "fn-security-audit",
    partnerId: "security",
    name: "安全与隐私审查",
    status: "draft",
    publishedVersion: 0,
    draftVersion: 1,
    goldenBefore: 0,
    goldenAfter: 0,
    negativeBefore: 0,
    negativeAfter: 0,
    timeBefore: 0,
    timeAfter: 0,
    examples: { golden: 5, negative: 2 },
    criteria: "高风险项 0 处，敏感字段脱敏后可复核",
    steps: threeStepSeed(
      "sa",
      ["梳理数据流与信任边界", "核对权限、脱敏与凭据约束", "复查风险项与回退方案"],
      [
        "先画出数据从哪里来、经过哪些组件、最终到哪里去，标出每一个跨越信任边界的交接点。",
        "逐项核对接口权限、日志与本地存储里的敏感字段是否脱敏，" +
          "凭据是否只保留元信息、不落到明文。",
        "把发现的风险项按严重度排序，写明位置、影响与可执行的修补建议，" +
          "并确认回退方案已经验证。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["参考作品图", "验收清单"],
        ["验收清单", "往期定稿样张"],
      ],
      ["数据流与信任边界交接点全部标出", "敏感字段脱敏、凭据不落明文", "每条风险项都有位置、影响与修补建议"],
    ),
  }),
  simpleFunction({
    id: "fn-release-canary",
    partnerId: "release",
    name: "发布验证与恢复",
    status: "review",
    publishedVersion: 0,
    draftVersion: 1,
    goldenBefore: 0,
    goldenAfter: 0,
    negativeBefore: 0,
    negativeAfter: 0,
    timeBefore: 0,
    timeAfter: 0,
    examples: { golden: 5, negative: 3 },
    criteria: "灰度验证通过，回退脚本 5 分钟内可用",
    steps: threeStepSeed(
      "rc",
      ["核对发布清单与回退点", "按灰度批次验证关键路径", "确认恢复预案与回执"],
      [
        "把本次要发布的物料与版本逐项列出，" +
          "核对名称、版本、数量与各自的截止节点，" +
          "同时确认上一个可回退版本仍然可用。",
        "按灰度批次逐批验证关键路径：核心流程可走通、没有新增报错，" +
          "异常时立即停在当前批次并保留现场记录。",
        "确认恢复预案的触发条件与执行人，" +
          "灰度通过后归档每个渠道的回执，缺失项单独记录跟进人。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["参考作品图", "往期定稿样张"],
        ["验收清单", "你的原话期望"],
      ],
      ["发布清单与回退点确认无误", "灰度批次关键路径验证通过", "恢复预案与渠道回执可追溯"],
    ),
  }),
  simpleFunction({
    id: "fn-delivery-retro",
    partnerId: "retro",
    name: "交付复盘与经验提炼",
    status: "draft",
    publishedVersion: 0,
    draftVersion: 1,
    goldenBefore: 0,
    goldenAfter: 0,
    negativeBefore: 0,
    negativeAfter: 0,
    timeBefore: 0,
    timeAfter: 0,
    examples: { golden: 5, negative: 2 },
    criteria: "每条经验有事实依据，并落到可执行改进项",
    steps: threeStepSeed(
      "dr",
      ["整理交付时间线与关键节点", "归因偏差与可复用做法", "沉淀为下一次的行动清单"],
      [
        "按时间顺序整理本次交付的关键节点、变更与结果，" +
          "标出实际耗时与计划的偏差，先还原事实不做评判。",
        "对每个偏差环节追问到具体原因，" +
          "同时记下真正起作用的可复用做法，" +
          "每条归因都引用对应的事实节点。",
        "把经验改写成带负责人与时间点的行动项，存进可检索的记录里，" +
          "下一次交付开始前先回看。",
      ],
      [
        ["你的原话期望", "现场委托单"],
        ["参考作品图", "往期定稿样张"],
        ["验收清单", "你的原话期望"],
      ],
      ["交付时间线与关键节点完整", "归因对应到具体事实节点", "每条经验都转写成可执行的行动项"],
    ),
  }),
];

export function buildFreshDraft(query: string, partnerId: PartnerId = "designer"): FunctionDef {
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const id = `fn-new-${stamp}`;
  const name = "未命名草稿职能";
  return {
    id,
    partnerId,
    name,
    status: "draft",
    publishedVersion: 0,
    draftVersion: 1,
    examples: { golden: 0, negative: 0 },
    scorecard: [],
    criteria: "请写出一条可以逐项核对的验收标准",
    steps: threeStepSeed(
      `${id}-seed`,
      ["读懂委托原话", "完成主体处理", "对照标准自检"],
      [
        "把委托原话里的目标、边界与硬要求逐条摘出来，再改写成可以执行的步骤说明。",
        `围绕「${query || name}」完成主体处理，把关键判定依据写进提示词，避免临场发挥。`,
        "收尾前逐项对照验收标准自检，发现问题回到对应步骤修正，再输出结果。",
      ],
      [
        ["你的原话期望"],
        ["你的原话期望", "参考作品图"],
        ["验收清单"],
      ],
      ["目标与硬要求全部转写成可执行说明", "主体处理结果可逐项复核", "自检覆盖全部验收标准"],
    ),
    tests: [],
    body: `# ${name}\n\n请补充职能说明、关键约束与执行要求；发布前需经你本人签字确认。`,
    covers: ["新建职能的适用范围（每行一条）"],
    doesNotCover: ["越过人门直接发布或覆盖线上", "修改正式库历史数据"],
    whyChange: "新建草稿，待补充变更理由",
    prediction: "待补充预期效果",
    publishedSnapshot: null,
    sourceMemory: null,
    diffs: [
      {
        id: `${id}-d1`,
        kind: "body",
        title: "新建草稿 · 尚未生成差异对照",
        detail: "保存草稿并完成首次测试后，这里会按步骤列出与上一版的差异。",
      },
    ],
  };
}

export interface InjectionReceipt {
  readonly id: string;
  readonly time: string;
  readonly session: string;
  readonly status: "loaded" | "skipped" | "failed";
  readonly detail: string;
}

export const RECEIPT_STATUS_LABEL: Readonly<Record<InjectionReceipt["status"], string>> = {
  loaded: "加载成功",
  skipped: "会话未触发",
  failed: "加载失败",
};

export function receiptsFor(func: FunctionDef, partner: PartnerDef): readonly InjectionReceipt[] {
  return [
    {
      id: `${func.id}-r1`,
      time: "今天 11:20",
      session: `${partner.name} · 职能生效会话`,
      status: "loaded",
      detail: `「${func.name}」已注入本次会话的职能上下文。`,
    },
    {
      id: `${func.id}-r2`,
      time: "今天 10:42",
      session: `${partner.name} · 复跑会话`,
      status: "loaded",
      detail: `按已发布的 v${func.publishedVersion || func.draftVersion} 版本成功加载。`,
    },
    {
      id: `${func.id}-r3`,
      time: "昨天 18:05",
      session: `${partner.name} · 未触发会话`,
      status: "skipped",
      detail: "本次会话未触发该职能，未产生注入。",
    },
  ];
}

export interface SignoffRecord {
  readonly id: string;
  readonly label: string;
  readonly signer: string;
  readonly time: string;
  readonly note: string;
}

export function signoffRecordsFor(func: FunctionDef, partner: PartnerDef): readonly SignoffRecord[] {
  const version = func.publishedVersion > 0 ? func.publishedVersion : func.draftVersion;
  return [
    {
      id: `${func.id}-s1`,
      label: `v${version} 发布签署（历史留痕示意）`,
      signer: "你本人",
      time: "2026-12-24 16:40",
      note: "历史记录摘要，仅用于展示签署人 / 时间留痕样式。",
    },
    {
      id: `${func.id}-s2`,
      label: `v${func.draftVersion} 草稿起草（草稿来源）`,
      signer: partner.name,
      time: "2026-12-29 11:05",
      note: "由伙伴起草步骤与提示词，等待你本人签字后才会覆盖线上。",
    },
  ];
}
