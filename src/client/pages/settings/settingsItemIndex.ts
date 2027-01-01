/**
 * 「查找设置」子项索引（纯数据，零副作用）。
 *
 * 每条记录的标题与关键词都来自真实设置组件里已有的文案；anchor 对应页面里通过
 * `data-setting-anchor` 标注的设置卡片/行。它只是页面内定位标记，不是 `data-sf-cap`。
 * group 使用设置页的 12 个原始分区 key（不改 key、不破坏旧深链）。
 */

export type SettingGovTab = "capability" | "tiers" | "truth" | "patrol";
export type SettingTierTab = "L0" | "L1" | "L2";

export interface SettingSearchItem {
  /** 索引内部唯一 id（不是 DOM id，更不是 data-sf-cap）。 */
  readonly id: string;
  /** 所属设置分区：SettingsModuleId 的 12 个原始 key 之一。 */
  readonly group: string;
  /** 界面展示的真实设置项名称。 */
  readonly title: string;
  /** 搜索关键词与常见别名（小写比较用）。 */
  readonly keywords: string;
  /** data-setting-anchor 值。 */
  readonly anchor: string;
  /** StorageCorpusSection 的子页签序号（0 目录与迁移 / 1 存储分层 / 2 接入来源 / 3 令牌与日志）。 */
  readonly storageSection?: number;
  /** GovernanceSection 的子页签。 */
  readonly govTab?: SettingGovTab;
  /** CapabilityTierPanel 的层级页签（仅指向 w3cap 时使用）。 */
  readonly tierTab?: SettingTierTab;
}

/** 设置分区 key → 中文展示名（用于搜索结果的「所属分区」副行）。 */
export const SETTING_GROUP_LABEL: Readonly<Record<string, string>> = {
  prefs: "交互偏好",
  about: "关于",
  self: "超级肥鱼",
  w3probe: "设备与 Agent",
  executors: "连接与外发",
  models: "模型路由与预算",
  w3cap: "能力开关",
  security: "权限与审计",
  storage: "存储与语料",
  w3center: "存储与备份中心",
  w24gov: "协作与存储治理",
  health: "健康检查与备份",
};

/** 6 大语义组标题（用于搜索结果的「所属组」副行）。 */
export const SETTING_GROUP_SECTION_LABEL: Readonly<Record<string, string>> = {
  prefs: "通用与外观",
  about: "通用与外观",
  self: "超级肥鱼与伙伴",
  w3probe: "模型与设备",
  executors: "模型与设备",
  models: "模型与设备",
  w3cap: "能力与权限",
  security: "能力与权限",
  storage: "资料与存储",
  w3center: "资料与存储",
  w24gov: "资料与存储",
  health: "备份与健康",
};

/**
 * 真实设置子项索引。标题逐字来自组件文案（如「界面主题」「自定义主题」「界面字号」「免打扰模式」
 * 「L0 只读快速开关」「三判据真备份与隔离恢复演练」），不编造不存在的开关。
 */
export const SETTING_SEARCH_ITEMS: readonly SettingSearchItem[] = [
  // ── 通用与外观 · prefs ──
  { id: "prefs-theme", group: "prefs", title: "界面主题", keywords: "主题 浅色 深色 跟随 dsh 外观 颜色 亮暗", anchor: "prefs-theme" },
  { id: "prefs-custom-theme", group: "prefs", title: "自定义主题", keywords: "自定义主题 创建主题 编辑主题 色板 颜色 调色 亮色 暗色 对比度 晴海 hex 取色", anchor: "prefs-custom-theme" },
  { id: "prefs-font-size", group: "prefs", title: "界面字号", keywords: "字号 字体 大小 放大 字体大小 阅读 标准 舒适 大号 特大", anchor: "prefs-font-size" },
  { id: "prefs-quiet", group: "prefs", title: "免打扰模式", keywords: "免打扰 静音 提醒 通知 角标 安静", anchor: "prefs-quiet" },
  { id: "prefs-auto-answer", group: "prefs", title: "自动代答", keywords: "自动代答 回答 提问 偏好 普通对话", anchor: "prefs-auto-answer" },
  { id: "prefs-loading-tips", group: "prefs", title: "加载提示文案", keywords: "加载 动画 提示 tips 文案 修改 编辑 增删 恢复默认 加载中", anchor: "prefs-loading-tips" },
  // ── 通用与外观 · about ──
  { id: "about-version", group: "about", title: "插件版本与构建信息", keywords: "版本 构建 git 提交 构建号 编译时间 插件", anchor: "about-version" },
  { id: "about-data-dir", group: "about", title: "数据目录与数据库状态", keywords: "数据目录 数据库 user_version 数据结构版本 路径 运行环境", anchor: "about-data-dir" },
  // ── 超级肥鱼与伙伴 · self（三块各自独立定位） ──
  { id: "self-wake", group: "self", title: "与超级肥鱼对话（唤醒）", keywords: "超级肥鱼 唤醒 本体 主页 对话 鲸鱼 标志", anchor: "self-wake" },
  { id: "self-batch-auth", group: "self", title: "批量授权（L0 / L1）", keywords: "批量授权 一键授权 l0 l1 只读开关 关闭只读 全能力授权", anchor: "self-batch-auth" },
  { id: "self-more", group: "self", title: "更多设置", keywords: "更多设置 存储与语料 存储 语料", anchor: "self-more" },
  // ── 模型与设备 · executors ──
  { id: "exec-preset", group: "executors", title: "推荐默认预设", keywords: "默认预设 预设 超级肥鱼 总控职能 预置执行器 外发通道", anchor: "exec-preset" },
  { id: "exec-list", group: "executors", title: "执行器列表与新增执行器", keywords: "执行器 codex claude kimi 命令行 新增执行器 预设 本地命令", anchor: "exec-list" },
  { id: "exec-permission", group: "executors", title: "执行器连接测试与权限模拟", keywords: "外发 审批 权限模拟 测试连接 派发 只读 模拟测试", anchor: "exec-permission" },
  { id: "station-remote", group: "executors", title: "远程驻点与新增驻点", keywords: "远程驻点 驻点 ssh 主机 工作目录 tailscale 新增驻点 远程电脑", anchor: "station-remote" },
  { id: "avatar-remote", group: "executors", title: "远端执行（远端驻点岗位）", keywords: "远端执行 远端分身 远程执行 远端岗位 持续对话 桥接问题 远端驻点", anchor: "avatar-remote" },
  // ── 模型与设备 · models ──
  { id: "model-budget", group: "models", title: "后台并发上限", keywords: "并发 上限 后台任务 排队 预算 同时运行", anchor: "model-budget" },
  { id: "model-routing", group: "models", title: "按任务选择模型", keywords: "模型 路由 默认模型 模型档位 知识库分析 语料筛选 复盘 任务模型", anchor: "model-routing" },
  // ── 模型与设备 · w3probe ──
  { id: "probe-runtime", group: "w3probe", title: "本机工具链探测结果", keywords: "探测 运行时 node python git 本机环境 工具链 npm", anchor: "probe-runtime" },
  { id: "probe-agents", group: "w3probe", title: "设备和执行器", keywords: "探测 设备 节点 执行器 可用状态 在线 运行节点", anchor: "probe-agents" },
  // ── 能力与权限 · w3cap ──
  { id: "cap-l0", group: "w3cap", title: "L0 只读快速开关", keywords: "l0 只读 快速开关 全开 全关 只读能力", anchor: "cap-l0", tierTab: "L0" },
  { id: "cap-l1", group: "w3cap", title: "L1 可写能力 AI 帮配", keywords: "l1 可写 ai帮配 策略效果 优先级 作用域 三层开关", anchor: "cap-l1", tierTab: "L1" },
  { id: "cap-l2", group: "w3cap", title: "L2 危险 / 外部执行人工确认矩阵", keywords: "l2 危险 外部执行 人工确认 审批矩阵 审批模式", anchor: "cap-l2", tierTab: "L2" },
  // ── 能力与权限 · security ──
  { id: "sec-simulate", group: "security", title: "权限模拟测试", keywords: "权限 模拟测试 放行 拒绝 技术id 显示技术 标识", anchor: "sec-simulate" },
  { id: "sec-policies", group: "security", title: "授权规则管理", keywords: "授权规则 拒绝规则 允许 吊销 规则 添加规则", anchor: "sec-policies" },
  { id: "sec-audits", group: "security", title: "安全审计日志", keywords: "审计 日志 安全审计 操作记录 授权自", anchor: "sec-audits" },
  // ── 资料与存储 · storage ──
  { id: "storage-relocate", group: "storage", title: "存储位置与整体迁移", keywords: "迁移 语料库 知识库 目录 重新绑定 目录一致性 整体迁移", anchor: "storage-relocate", storageSection: 0 },
  { id: "storage-tiering", group: "storage", title: "存储分层与容量管理", keywords: "存储分层 清理 超期日志 归档 活跃库 容量 冷热", anchor: "storage-tiering", storageSection: 1 },
  { id: "storage-adapters", group: "storage", title: "语料采集与同步", keywords: "接入来源 语料采集 同步 来源 适配器 采集", anchor: "storage-adapters", storageSection: 2 },
  { id: "storage-tokens", group: "storage", title: "外部接入令牌与访问日志", keywords: "令牌 访问日志 飞书 接入 im 渠道桥接 webhook 外部命令行 来源", anchor: "storage-tokens", storageSection: 3 },
  // ── 资料与存储 · w3center ──
  { id: "center-overview", group: "w3center", title: "存储总览与空间占用清单", keywords: "占用 磁盘 存储根 空间 目录大小 存储总览", anchor: "center-overview" },
  { id: "center-external", group: "w3center", title: "外部目录纳管", keywords: "外部目录 纳管 路径别名 外部", anchor: "center-external" },
  { id: "center-true-backup", group: "w3center", title: "三判据真备份与隔离恢复演练", keywords: "真备份 备份 恢复 隔离恢复 演练 三判据 校验 哈希链 真备份与恢复演练", anchor: "center-true-backup" },
  // ── 资料与存储 · w24gov ──
  { id: "gov-cap-desc", group: "w24gov", title: "能力参数描述", keywords: "能力治理 能力参数 描述 目录 参数说明", anchor: "gov-cap-desc", govTab: "capability" },
  { id: "gov-budget-reserve", group: "w24gov", title: "预算预留情况", keywords: "预算预留 预算池 预留 探测 释放", anchor: "gov-budget-reserve", govTab: "capability" },
  { id: "gov-provision-receipt", group: "w24gov", title: "伙伴建档进度与异步转发回执", keywords: "建档 幂等 伙伴建档 转发回执 请求编号 回执", anchor: "gov-provision-receipt", govTab: "capability" },
  { id: "gov-truth-search", group: "w24gov", title: "统一真相投影统计", keywords: "统一真相 真相投影 检索 真相", anchor: "gov-truth-search", govTab: "truth" },
  { id: "gov-path-roots", group: "w24gov", title: "sf:// 路径根注册表", keywords: "路径根 注册表 sf:// 路径 根目录", anchor: "gov-path-roots", govTab: "truth" },
  { id: "gov-cold-migration", group: "w24gov", title: "冷迁移预演", keywords: "冷迁移 预演 迁移计划 源目录 目标目录 迁移", anchor: "gov-cold-migration", govTab: "truth" },
  { id: "gov-patrol", group: "w24gov", title: "主动资料巡检", keywords: "巡检 资料巡检 查重 巡检建议 现有资料摘要", anchor: "gov-patrol", govTab: "patrol" },
  // ── 备份与健康 · health ──
  { id: "health-integrity", group: "health", title: "数据完整性检查", keywords: "健康检查 完整性 哈希 诊断 技术详情 状态 校验 数据目录", anchor: "health-integrity" },
  { id: "health-backup-legacy", group: "health", title: "旧版快速备份与全量备份", keywords: "快速备份 全量备份 在线备份 快照 旧版备份 兼容入口", anchor: "health-backup-legacy" },
  { id: "health-dsh-status", group: "health", title: "DSH 连接状态", keywords: "dsh 连接 工具 服务 宿主 状态 可用工具", anchor: "health-dsh-status" },
];

/** 把查询串拆成空白分隔的词组（全小写）。 */
export function queryTerms(raw: string): string[] {
  return raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** 所有词都必须在 haystack 里出现（AND 语义，与资料搜索一致）。 */
function matchesAll(haystack: string, terms: readonly string[]): boolean {
  return terms.every((term) => haystack.includes(term));
}

/** 按关键词检索设置子项（标题 · 关键词 · 所属组名 · 分区名）。 */
export function searchSettingItems(query: string, options?: { readonly includeSelf?: boolean }): readonly SettingSearchItem[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [];
  return SETTING_SEARCH_ITEMS.filter((item) => {
    if (item.group === "self" && options?.includeSelf === false) return false;
    const haystack = [
      item.title,
      item.keywords,
      SETTING_GROUP_LABEL[item.group] ?? "",
      SETTING_GROUP_SECTION_LABEL[item.group] ?? "",
    ].join(" ").toLowerCase();
    return matchesAll(haystack, terms);
  });
}

/** 按 anchor 反查索引子项（供 requestedAnchor 深链解析目标分组与二级 tab）。 */
export function findSettingItemByAnchor(anchor: string): SettingSearchItem | undefined {
  return SETTING_SEARCH_ITEMS.find((item) => item.anchor === anchor);
}

/** 常见但不在设置里的词（立绘/头像）需要诚实引导，不能错误映射到「远端执行」。 */
export const SETTING_PARTNER_GUIDE_RE = /立绘|头像|伙伴形象|肖像/;

export function isPartnerGuideQuery(query: string): boolean {
  return SETTING_PARTNER_GUIDE_RE.test(query.trim().toLowerCase());
}
