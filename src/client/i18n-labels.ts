/**
 * Unified 100% Natural Chinese Semantic Layer (`src/client/i18n-labels.ts`).
 *
 * Ensures every user-facing label, status badge, capability name, policy effect,
 * provenance edge, background AI task, and audit summary speaks plain natural Chinese —
 * zero raw machine codes or English jargon unless the user explicitly expands technical details.
 */

export const PROJECT_TYPE_ZH: Readonly<Record<string, string>> = {
  code: "软件研发",
  content: "内容创作",
  ops: "运营推进",
  mixed: "综合项目",
};

/** Project-manage drawer type picker (keeps the pre-dedupe wording; canonical table above unchanged). */
export const PROJECT_MANAGE_TYPE_ZH: Readonly<Record<string, string>> = {
  code: "软件研发",
  content: "内容创作",
  ops: "运营运维",
  mixed: "混合协同",
};

export const PROJECT_STATUS_ZH: Readonly<Record<string, string>> = {
  active: "推进中",
  paused: "已暂停",
  archived: "已归档",
};

export const MEMORY_KIND_ZH: Readonly<Record<string, string>> = {
  fact: "事实",
  rule: "规则",
  lesson: "教训",
  procedure: "流程",
  preference: "偏好",
  episode: "片段",
  identity: "身份",
  artifact: "产物",
};

export const MEMORY_KIND_LONG_ZH: Readonly<Record<string, string>> = {
  fact: "事实",
  rule: "长期规则",
  lesson: "实战教训",
  procedure: "标准流程",
  preference: "个人偏好",
  episode: "片段",
  identity: "身份",
  artifact: "产物",
};

export const SUBJECT_KIND_ZH: Readonly<Record<string, string>> = {
  human: "我",
  principal: "授权人",
  citizen: "协作者",
  bot: "BOT",
  worker: "后台复盘任务",
  system: "系统自动",
  plugin: "扩展插件",
  panel: "控制台面板",
};

export const SUBJECT_ID_ZH: Readonly<Record<string, string>> = {
  "*": "全部成员",
  owner: "我",
  "dsh-superfish-panel": "SuperFish 控制台",
  "panel-main": "本地预览控制台",
  "ai-task-worker": "后台任务",
};

export const EFFECT_ZH: Readonly<Record<string, string>> = {
  allow: "允许",
  deny: "拒绝",
};

export const DECISION_ZH: Readonly<Record<string, string>> = {
  allow: "放行",
  deny: "拦截",
};

export const FUNCTION_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "danger" | "neutral" }>
> = {
  published: { label: "已发布", tone: "ok" },
  review: { label: "审阅中", tone: "warn" },
  draft: { label: "草稿", tone: "neutral" },
  blocked: { label: "已暂停", tone: "danger" },
  deprecated: { label: "已弃用", tone: "neutral" },
  retired: { label: "已退役", tone: "neutral" },
};

export const FUNCTION_STATUS_ZH: Readonly<Record<string, string>> = {
  published: FUNCTION_STATUS_META.published!.label,
  review: FUNCTION_STATUS_META.review!.label,
  draft: FUNCTION_STATUS_META.draft!.label,
  blocked: FUNCTION_STATUS_META.blocked!.label,
  deprecated: FUNCTION_STATUS_META.deprecated!.label,
  retired: FUNCTION_STATUS_META.retired!.label,
};

export const FUNCTION_REVISION_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "danger" | "accent" | "neutral" }>
> = {
  draft: { label: "草稿", tone: "neutral" },
  proposed: { label: "待审阅", tone: "warn" },
  admitted: { label: "已准入", tone: "accent" },
  published: { label: "已发布", tone: "ok" },
  superseded: { label: "已被取代", tone: "neutral" },
  rolled_back: { label: "已回滚", tone: "warn" },
  rejected: { label: "已退回", tone: "danger" },
  withdrawn: { label: "已撤回", tone: "neutral" },
};

export const FUNCTION_PROPOSAL_KIND_ZH: Readonly<Record<string, string>> = {
  improve: "改进",
  deprecate: "废弃",
  merge: "合并",
  create: "新建",
};

export const MEMORY_LINK_REL_ZH: Readonly<Record<string, string>> = {
  related: "相关关联",
  supersedes: "版本取代",
  derived_from: "派生来源",
  contradicts: "观点冲突",
  part_of: "从属组成",
  caused_by: "因果归因",
  same_scope: "同域共现",
  semantic: "语义相似",
  provenance: "来源关联",
};

export const BRAIN_DEPTH_OPTIONS = [
  { value: "1", label: "1 层", hint: "直接关联的节点" },
  { value: "2", label: "2 层", hint: "二级关联的节点" },
  { value: "3", label: "3 层", hint: "三级关联的节点" },
  { value: "all", label: "全部", hint: "显示全部已加载节点" },
] as const;

export const CASE_KIND_ZH: Readonly<Record<string, string>> = {
  golden: "正例",
  negative: "反例",
  calibration: "定稿对照",
  regression: "回归用例",
};

export const CASE_SOURCE_ZH: Readonly<Record<string, string>> = {
  manual: "手动录入",
  human_tag: "会话标注",
  edit_diff: "修改后采纳",
  reject_reason: "拒绝反馈",
  replay: "后台回放",
};

export const RISK_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "warn" | "danger" }>
> = {
  low: { label: "低风险", tone: "neutral" },
  medium: { label: "中风险", tone: "warn" },
  high: { label: "高风险", tone: "danger" },
};

export const SIGNAL_KIND_LABELS: Readonly<Record<string, string>> = {
  edit_diff: "修改后采纳",
  reject_reason: "拒绝反馈",
  snooze: "暂缓提醒",
  case_tag: "对话案例标注",
  outcome_ack: "采纳确认",
};

export const ANALYSIS_GROUP_ZH: Readonly<Record<string, string>> = {
  vault_analysis: "知识库分析组",
  corpus_triage: "对话初筛",
  corpus_distill: "对话深度提炼",
  memory_consolidate: "记忆与职能整理",
};

/** Evolution / AnalysisLab group wording (pre-dedupe copy; canonical table above unchanged). */
export const EVOLUTION_ANALYSIS_GROUP_ZH: Readonly<Record<string, string>> = {
  vault_analysis: "知识库分析",
  corpus_triage: "对话初筛",
  corpus_distill: "对话深度提炼",
  memory_consolidate: "记忆与职能整理",
};

export const ANALYSIS_PHASE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "warn" | "danger" | "ok" }>
> = {
  queued: { label: "已排队", tone: "neutral" },
  running_llm: { label: "模型分析中", tone: "accent" },
  reporting: { label: "保存结果中", tone: "accent" },
  done: { label: "已完成", tone: "ok" },
  failed: { label: "执行失败", tone: "danger" },
  aborted: { label: "已中止", tone: "warn" },
};

/** Evolution / AnalysisLab phase wording (pre-dedupe copy; canonical table above unchanged). */
export const EVOLUTION_ANALYSIS_PHASE_ZH: Readonly<Record<string, string>> = {
  queued: "已排队",
  running_llm: "模型分析中",
  reporting: "汇总中",
  done: "已完成",
  failed: "执行失败",
  aborted: "已中止",
};

export const EXECUTOR_KIND_LABEL: Readonly<Record<string, string>> = {
  cli_codex: "Codex 命令行",
  cli_claude: "Claude Code 命令行",
  cli_kimi: "Kimi 命令行",
  cli_custom: "自定义本地命令行",
  channel_webhook: "对外消息通道",
};

export const EXECUTOR_PROBE_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" }>
> = {
  ready: { label: "已就绪", tone: "ok" },
  unavailable: { label: "未检出/关闭", tone: "warn" },
  unknown: { label: "尚未探测", tone: "neutral" },
};

export const EXECUTOR_CWD_POLICY_ZH: Readonly<Record<string, string>> = {
  project_root: "跟随项目目录",
  readonly: "只读隔离",
  explicit: "显式指定",
};

/** v3.2 远程驻点：最近探测状态（`lastProbeStatus`）。状态用文字表达，颜色只做辅助。 */
export const STATION_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" | "danger" | "accent" }>
> = {
  unknown: { label: "待探测", tone: "neutral" },
  needs_init: { label: "待初始化", tone: "neutral" },
  ready: { label: "就绪", tone: "ok" },
  offline: { label: "离线", tone: "warn" },
  incompatible: { label: "不兼容", tone: "danger" },
  error: { label: "异常", tone: "danger" },
};

/** v3.2 远程驻点任务状态（`StationTaskView.status`），仅用于驻点卡片里的任务摘要。 */
export const STATION_TASK_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" | "danger" | "accent" }>
> = {
  queued: { label: "待发送", tone: "neutral" },
  submitted: { label: "已发送到远端", tone: "accent" },
  accepted: { label: "远端已接收", tone: "accent" },
  running: { label: "远端执行中", tone: "accent" },
  completed: { label: "远端结果已取回", tone: "accent" },
  replied: { label: "已回复原会话", tone: "ok" },
  failed: { label: "任务失败", tone: "danger" },
};

/** v3.2 推进组消息回执：target.remoteState 的远端文案。不改本地 5 状态的既有词表。 */
export const REMOTE_TARGET_STATE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" | "danger" | "accent" }>
> = {
  queued: { label: "待远端确认", tone: "accent" },
  submitted: { label: "待远端接收", tone: "accent" },
  accepted: { label: "远端已接收", tone: "accent" },
  running: { label: "远端处理中", tone: "accent" },
  completed: { label: "远端已出结果", tone: "accent" },
  replied: { label: "远端已回复", tone: "ok" },
  failed: { label: "远端任务失败", tone: "danger" },
};

export const TIER_ZH: Readonly<Record<string, string>> = {
  fast: "轻量档",
  standard: "标准档",
  strong: "深度档",
};

export const MSG_KIND_LABEL: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "ok" | "warn" }>
> = {
  broadcast: { label: "推进讨论", tone: "neutral" },
  decision: { label: "目标确认", tone: "accent" },
  handoff: { label: "跨组交接", tone: "warn" },
  status: { label: "进度同步", tone: "ok" },
};

export const HOST_SERVICE_ZH: Readonly<Record<string, string>> = {
  agents: "智能体运行时",
  sessions: "会话生命周期钩子",
  sessionController: "会话调度控制器",
  sessionPersistence: "会话持久化存储服务",
  tools: "原生工具注册表",
  systemPrompt: "系统提示词注入器",
  skills: "技能动态注入目录",
  sessionQuery: "原生会话检索服务",
  actionCards: "对话内决策卡服务",
  userQuestions: "执行提问拦截网关",
  webServer: "内嵌控制台接口服务",
  settings: "DSH 配置存储",
  llm: "DSH 大模型推理",
  agentDefaultModel: "默认模型路由服务",
  connector: "外部渠道连接器服务",
  timelines: "时间线任务树服务",
};

export const DB_LABEL_ZH: Readonly<Record<"control" | "memory" | "corpus", string>> = {
  control: "配置与项目库",
  memory: "记忆与知识库",
  corpus: "历史对话库",
};

export const CAPABILITY_ZH: Readonly<Record<string, string>> = {
  "*": "全部能力",
  "panel.read": "查看控制台概览",
  "doctor.read": "读取系统体检状态",
  "bot.read": "查看 BOT 信息",
  "bot.write": "编辑 BOT 配置",
  "bot.avoid.freeze": "永久锁定 BOT 禁止项",
  "bot.writer.acquire": "获取 BOT 编辑权限",
  "bot.writer.transfer": "移交 BOT 编辑权限",
  "bot.writer.takeover": "接管 BOT 编辑权限",
  "function.read": "查看职能与标准流程",
  "function.write": "编辑职能与标准流程",
  "function.mount": "为 BOT 添加职能",
  "function.unmount": "从 BOT 移除职能",
  "function.status": "变更职能状态",
  "function.status.draft": "将职能设为草稿",
  "function.status.review": "将职能退回审阅",
  "function.status.published": "发布职能",
  "function.status.blocked": "暂停职能",
  "function.status.deprecated": "标记职能已弃用",
  "function.status.retired": "停用职能",
  "project.read": "查看项目与进度",
  "project.write": "编辑项目目标与内容",
  "project.root.bind": "绑定项目工作文件夹",
  "project.root.unbind": "解绑项目工作文件夹",
  "project.create": "创建新项目",
  "project.updated": "编辑项目信息",
  "project.archived": "归档项目",
  "project.restored": "恢复推进项目",
  "project.deleted": "彻底删除项目",
  "project.delete": "彻底删除项目",
  "project.governance.update": "调整项目治理配置",
  "project.role.assign": "指派项目岗位",
  "project.role.remove": "停用移除项目岗位",
  "project.goal.propose": "起草项目总目标变更草案",
  "project.goal.approve": "审批项目总目标",
  "project.goal.reject": "退回项目总目标草案",
  "project.session.spawn": "为岗位创建会话",
  "session.unclaimed": "将会话移出项目",
  "room.create": "新建项目讨论组",
  "role.read": "读取历史角色配置",
  "procedure.read": "查看标准流程定义",
  "outcome.read": "读取结果评估记录",
  "executor.dispatch": "调度本地外部执行器",
  "executor.outbound": "通过外部通道发送",
  "executor.outbound.approve": "审批通过外发动作",
  "executor.delete": "移除外部执行器",
  "channel.send": "对外发送消息",
  "publish.external": "公开发布内容",
  "credential.read": "查阅密码与凭证",
  "credential.write": "从会话收录凭据",
  "library.read": "查阅项目资料",
  "library.write": "从会话收录项目资料",
  "memory.forget": "永久删除记忆",
  "vault.ingest": "批量录入个人知识库",
  "vault.rollback": "整批回滚知识库导入",
  "vault.doc.restore": "从快照还原缺失知识库文档",
  "vault.doc.confirm_delete": "永久删除缺失文档",
  "vault.root.rebind": "重绑知识库根目录",
  "corpus.tiering.update": "调整语料分层与容量策略",
  "corpus.token.create": "签发外部语料收录令牌",
  "corpus.token.revoke": "吊销外部语料收录令牌",
  "storage.relocate.start": "开始迁移存储位置",
  "policy.create": "新增安全授权策略",
  "policy.revoke": "吊销安全授权策略",
  "budget.update": "调整后台并发上限",
  "decider.upsert": "更新决策模型路由",
  "system.backup": "创建在线备份",
  "evolution.adopt": "采纳经验",
  "evolution.edit_adopt": "修改后采纳经验",
  "evolution.reject": "拒绝经验并记录反例",
  "evolution.taste_distill": "个人偏好分析",
};

export const SCOPE_KIND_ZH: Readonly<Record<string, string>> = {
  global: "全局范围",
  general: "通用经验",
  default: "默认范围",
  project: "指定项目",
  bot: "BOT 共享",
  stream: "指定分组",
  repo: "代码仓库",
  worktree: "独立工作树",
  doc: "项目文档",
  session: "会话范围",
  memory_scope: "记忆分区",
  channel: "外发通道",
  host: "本机执行器",
};

export const SESSION_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  active: { label: "运行中", tone: "ok" },
  opening: { label: "启动中", tone: "accent" },
  idle: { label: "空闲", tone: "neutral" },
  closed: { label: "已结束", tone: "neutral" },
  lost: { label: "连接中断", tone: "warn" },
};

export const KR_STATUS_META: Readonly<Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "warn" | "ok" }>> = {
  pending: { label: "未启动", tone: "neutral" },
  in_progress: { label: "推进中", tone: "accent" },
  at_risk: { label: "有风险", tone: "warn" },
  achieved: { label: "已达成", tone: "ok" },
};

export const TICKET_STATUS_META: Readonly<Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "warn" | "danger" | "ok" }>> = {
  awaiting_human: { label: "待答复", tone: "danger" },
  escalated_to_pm: { label: "已报项目经理", tone: "warn" },
  routed_to_leader: { label: "负责人处理中", tone: "accent" },
  answered: { label: "已答复", tone: "ok" },
  aborted: { label: "已取消", tone: "neutral" },
  timed_out: { label: "已超时", tone: "neutral" },
};

export const PROJECT_ROLE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "accent" | "ok" | "neutral" }>
> = {
  pm: { label: "项目经理", tone: "accent" },
  leader: { label: "负责人", tone: "ok" },
  worker: { label: "执行成员", tone: "neutral" },
};

/** Patrol panel role wording (pre-dedupe: short 「负责人」 for the leader role). */
export const PATROL_ROLE_ZH: Readonly<Record<string, string>> = {
  pm: "项目经理",
  leader: "负责人",
};

export const DELIVERY_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "ok" | "warn" | "danger" }>
> = {
  recorded: { label: "仅记录", tone: "neutral" },
  pending: { label: "发送中", tone: "accent" },
  queued: { label: "排队中", tone: "accent" },
  delivered: { label: "已送达", tone: "ok" },
  partial: { label: "部分送达", tone: "warn" },
  skipped: { label: "已暂停", tone: "warn" },
  failed: { label: "发送失败", tone: "danger" },
  unavailable: { label: "未送达", tone: "danger" },
};

/** Patrol delivery wording (pre-dedupe: keeps 「已跳过」 and leaves unknown codes untouched). */
export const PATROL_DELIVERY_STATUS_ZH: Readonly<Record<string, string>> = {
  pending: "发送中",
  queued: "排队中",
  delivered: "已送达",
  partial: "部分送达",
  recorded: "仅记录",
  skipped: "已跳过",
  failed: "发送失败",
};

export const GOAL_PROPOSAL_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "ok" | "warn" | "danger" }>
> = {
  proposed: { label: "待确认", tone: "warn" },
  approved: { label: "已生效", tone: "ok" },
  rejected: { label: "已退回", tone: "danger" },
  superseded: { label: "已由新草案替代", tone: "neutral" },
  withdrawn: { label: "已撤回", tone: "neutral" },
};

/** Patrol goal/KR wording (pre-dedupe table; proposal and KR states share one vocabulary). */
export const PATROL_GOAL_STATUS_ZH: Readonly<Record<string, string>> = {
  active: "推进中",
  achieved: "已达成",
  rework: "需返工",
  retired: "已归档",
  legacy_unreviewed: "旧版待确认",
  pending_acceptance: "待验收",
  proposed: "草案待认可",
  approved: "已认可",
  rejected: "已拒绝",
  superseded: "已替代",
  withdrawn: "已撤回",
};

/** Patrol KR badges/tones/hints (pre-dedupe: active is tone=ok and reads 「关键成果 · 推进中」). */
export const PATROL_KR_LIFECYCLE_META: Readonly<
  Record<string, { readonly badge: string; readonly tone: "neutral" | "accent" | "ok" | "warn" | "danger"; readonly hint: string }>
> = {
  active: { badge: "关键成果 · 推进中", tone: "ok", hint: "已形成正式关键成果，等待负责人提交交付证据。" },
  pending_acceptance: { badge: "关键成果 · 待验收", tone: "warn", hint: "已形成正式关键成果，已有交付证据等待你验收。" },
  achieved: { badge: "关键成果 · 已达成", tone: "ok", hint: "已形成正式关键成果并经验收达成。" },
  rework: { badge: "关键成果 · 需返工", tone: "danger", hint: "已形成正式关键成果，交付证据被退回，等待返工后重新提交。" },
  retired: { badge: "关键成果 · 已归档", tone: "neutral", hint: "该关键成果已归档，不计入进度；如需继续可由我重新开启。" },
  legacy_unreviewed: { badge: "关键成果 · 旧版待确认", tone: "warn", hint: "旧版成果待确认，请前往项目页的「关键成果」处理。" },
};

export const PRESET_LABEL_ZH: Readonly<Record<string, string>> = {
  "super-agent-pm": "项目统筹",
  standard: "一线执行",
};

export const POLICY_LAYER_ZH: Readonly<Record<string, string>> = {
  L1_identity: "身份校验",
  L2_explicit_deny: "显式拒绝规则",
  L3_grant_match: "授权规则匹配",
  L4_capability_tier: "执行权限限制",
  L5_outbound_human_gate: "需人工审批",
  L6_allowed_audited: "允许执行",
};

export const AI_TASK_KIND_ZH: Readonly<Record<string, string>> = {
  taste_distill: "偏好分析",
  distill: "经验提炼",
  extract: "知识抽取",
  review: "质量评审",
  assign: "派工研判",
  function_candidate: "职能候选发现",
  judge: "历史复盘评审",
  preflight: "提案冲突预检",
  function_draft: "职能修订起草",
  memory_consolidate: "记忆与职能整理",
};

export const AI_TASK_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "danger" | "accent" | "neutral" }>
> = {
  done: { label: "已完成", tone: "ok" },
  parked: { label: "已暂停", tone: "warn" },
  running: { label: "运行中", tone: "accent" },
  queued: { label: "排队中", tone: "neutral" },
  failed: { label: "执行失败", tone: "danger" },
  expired: { label: "已超时", tone: "danger" },
  idle: { label: "空闲", tone: "neutral" },
};

export const PARK_REASON_ZH: Readonly<Record<string, string>> = {
  llm_service_unavailable: "模型服务暂不可用",
  llm_route_unavailable: "未找到可用的模型",
  budget_exhausted: "并发已满，已暂存",
  llm_timeout: "模型响应超时，已暂存",
  timeout: "执行超时，已暂存",
  rate_limited: "请求过于频繁，稍后自动重试",
  worker_disposed: "后台任务已停止，待下次恢复",
  no_model_configured: "未配置可用模型",
  stream_error: "模型响应中断",
};

/** Evolution suspended-task copy as shipped before dedupe (shorter, user-facing wording). */
export const EVOLUTION_PARK_REASON_ZH: Readonly<Record<string, string>> = {
  llm_service_unavailable: "模型服务暂不可用",
  llm_route_unavailable: "暂无可用的模型",
  budget_exhausted: "后台任务已满，稍后继续",
  llm_timeout: "模型响应超时，稍后继续",
  timeout: "任务超时，稍后继续",
  rate_limited: "请求较多，稍后继续",
  worker_disposed: "后台任务已停止",
  no_model_configured: "未配置可用模型",
  stream_error: "模型响应中断",
};

export const PROVENANCE_KIND_ZH: Readonly<Record<string, string>> = {
  admission: "进化提案",
  memory: "记忆",
  vault_doc: "知识库文档",
  corpus_segment: "历史对话",
  event: "系统事件",
  doc: "项目文档",
  function: "职能",
  session: "会话",
  project: "项目",
  bot: "BOT",
};

export const PROVENANCE_REL_ZH: Readonly<Record<string, string>> = {
  belongs_to_project: "归属项目",
  belongs_to_bot: "归属 BOT",
  source_ref: "原始出处",
  wikilink: "双向引用",
  backlink: "被文档引用",
  published_memory: "已发布为记忆",
  linked_function: "关联职能",
  proposed_by: "提案来源",
  derived_from: "派生自",
  adopted_from: "采纳自进化提案",
  mounted_on: "所属 BOT",
  has_function: "包含职能",
  active_session: "关联会话",
  case_source: "案例来源",
  related_memory: "关联记忆",
  related_doc: "关联文档",
};

export const RECORDED_BY_ZH: Readonly<Record<string, string>> = {
  "panel:http": "控制台界面",
  "l1:action-card": "对话卡片",
  "worker:ai-task": "后台复盘任务",
  "runtime:session": "会话",
  "host:executor": "外部执行器",
  "host:question-router": "提问路由",
};

export function labelCapability(cap: string): string {
  if (cap in CAPABILITY_ZH) return CAPABILITY_ZH[cap]!;
  if (cap.startsWith("function.status.")) {
    const st = cap.slice("function.status.".length);
    return `变更职能状态为「${FUNCTION_STATUS_ZH[st] ?? st}」`;
  }
  return cap;
}

export function labelSubject(kind: string, id: string): string {
  const kindText = SUBJECT_KIND_ZH[kind] ?? kind;
  const idText = SUBJECT_ID_ZH[id] ?? id;
  if (kind === "panel" && id in SUBJECT_ID_ZH) return idText;
  if (kind === "human" && id === "owner") return "我";
  return `${kindText} · ${idText}`;
}

export function labelRequestedBy(raw: string): string {
  if (!raw) return "未知发起方";
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const kind = trimmed.slice(0, colonIdx);
    const id = trimmed.slice(colonIdx + 1);
    return labelSubject(kind, id);
  }
  return SUBJECT_ID_ZH[trimmed] ?? SUBJECT_KIND_ZH[trimmed] ?? trimmed;
}

export function labelRecordedBy(raw: string): string {
  if (!raw) return "未登记";
  if (raw in RECORDED_BY_ZH) return RECORDED_BY_ZH[raw]!;
  if (raw.startsWith("tool:")) return `内置工具（${raw.slice(5)}）`;
  return raw;
}

export function labelScope(scopeKind: string, scopeId: string): string {
  const k = SCOPE_KIND_ZH[scopeKind] ?? scopeKind;
  if (scopeKind === "global" || scopeId === "*" || scopeId === "global" || scopeId === "general" || scopeId === "default") {
    return k;
  }
  return `${k}（${scopeId}）`;
}

export function labelScopeShort(scope: string): string {
  if (!scope || scope === "global" || scope === "general" || scope === "default" || scope === "*") {
    return "通用经验";
  }
  return scope;
}

export function labelAiTaskKind(kind: string): string {
  return AI_TASK_KIND_ZH[kind] ?? kind;
}

export function labelParkReason(reason: string | null | undefined): string {
  const trimmed = reason?.trim();
  if (!trimmed) return "";
  // A suffix after the reason code may contain internal diagnostics.
  const code = trimmed.split(":", 1)[0]!;
  return Object.hasOwn(PARK_REASON_ZH, code) ? PARK_REASON_ZH[code]! : "任务已暂停，稍后继续";
}

export function labelProvenanceRel(rel: string): string {
  if (!rel) return "关联";
  if (rel in MEMORY_LINK_REL_ZH) return MEMORY_LINK_REL_ZH[rel]!;
  if (rel in PROVENANCE_REL_ZH) return PROVENANCE_REL_ZH[rel]!;
  if (rel.startsWith("event:")) {
    const ev = rel.slice("event:".length);
    return `系统事件 · ${labelCapability(ev)}`;
  }
  return rel;
}

export function labelGraphEdgeRel(rel: string): string {
  if (!rel) return "关联";
  if (rel in MEMORY_LINK_REL_ZH) return MEMORY_LINK_REL_ZH[rel]!;
  const graphExtra: Readonly<Record<string, string>> = {
    vault_link: "知识双链",
    function_memory: "职能记忆联动",
    function_relation: "相关职能",
    shared_bot: "同一 BOT 使用",
    shared_scope: "同一范围",
  };
  if (rel in graphExtra) return graphExtra[rel]!;
  return labelProvenanceRel(rel);
}

export function labelAuditReason(reason: string): string {
  if (!reason) return "无附加说明";
  const trimmed = reason.trim();
  const exactMap: Readonly<Record<string, string>> = {
    owner_action: "手动操作",
    owner_policy_grant: "新增授权策略",
    owner_policy_revoke: "吊销授权策略",
    owner_revoked_from_settings: "在设置页吊销策略",
    owner_console_transition: "在控制台变更状态",
    owner_status_change: "手动调整状态",
    layer5_human_gate_approved: "人工审批已确认放行",
    inline_edit_adopt: "修改后采纳",
    direct_adopt: "采纳经验",
    owner_console_rollback: "在控制台整批回滚",
    owner_rollback: "手动回滚",
    taste_distill: "个人偏好分析",
    panel_toggle: "控制台变更启停",
    owner_panel_transfer: "控制台移交编辑权限",
    owner_panel_takeover: "控制台接管编辑权限",
    owner_updated_project: "更新项目信息",
    owner_archived_project: "归档项目",
    owner_restored_project: "恢复推进项目",
    owner_unclaimed_session: "将会话移出项目",
    "local preview browser": "本地预览界面只读访问",
  };
  if (trimmed in exactMap) return exactMap[trimmed]!;
  if (trimmed.includes("read migration versions")) return "在体检页查看数据版本";
  if (trimmed.startsWith("bound_dir:")) return `已绑定工作目录 ${trimmed.slice(10)}`;
  if (trimmed.startsWith("limit_units=")) return `后台并发上限调整为 ${trimmed.slice(12)}`;
  if (trimmed.startsWith("unclaimed_from:")) return `已从项目 ${trimmed.slice(15)} 移出会话`;
  if (trimmed.startsWith("owner_deleted_project(")) return "彻底删除项目";
  if (trimmed.startsWith("[L")) {
    const m = trimmed.match(/^\[(L\d_[a-z_]+)\]\s*(.*)$/);
    if (m) return `${POLICY_LAYER_ZH[m[1]!] ?? m[1]}：${m[2]}`;
  }
  return trimmed;
}

// ── v2.5 Corpus v3 & Managed Storage Chinese Semantic Labels ─────────────────

export const CORPUS_ADAPTER_ZH: Readonly<Record<string, string>> = {
  dsh: "DSH",
  workbuddy: "WorkBuddy",
  antigravity: "Antigravity",
  zcode: "ZCode",
  codex: "Codex CLI",
  claude: "Claude Code",
  cli_executor: "通用 CLI",
  protocol_bot: "协议接入 BOT",
  im_channel: "IM 渠道",
};

export const CORPUS_CHANNEL_KIND_ZH: Readonly<Record<string, string>> = {
  host_native: "本地对话",
  cli_executor: "外部 CLI",
  protocol_bot: "协议接入 BOT",
  im_channel: "IM 渠道",
};

export const CORPUS_ADAPTER_STATE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  watching: { label: "实时同步中", tone: "ok" },
  backfilling: { label: "历史同步中", tone: "accent" },
  idle: { label: "空闲", tone: "neutral" },
  unavailable: { label: "未探测到目录", tone: "warn" },
  error: { label: "采集异常", tone: "danger" },
};

export const CORPUS_VOLUME_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  active: { label: "活跃库", tone: "accent" },
  sealed: { label: "已归档", tone: "ok" },
  missing: { label: "磁盘缺失", tone: "warn" },
  corrupted: { label: "校验异常", tone: "danger" },
};

export const CORPUS_PRIVACY_TIER_ZH: Readonly<Record<string, string>> = {
  owner_private: "仅自己可见",
  project_shared: "项目内共享",
  external_shared: "外部协作共享",
};

export const CORPUS_ROLE_ZH: Readonly<Record<string, string>> = {
  user: "用户",
  assistant: "助手",
  system: "系统",
  tool: "工具摘要",
};

export const CORPUS_ACCESS_ACTION_ZH: Readonly<Record<string, string>> = {
  search: "搜索历史对话",
  read: "读取正文",
  triage_pull: "初筛读取",
  distill_pull: "深度提炼读取",
  inject: "写入或引用上下文",
  provenance: "查看来源",
  export: "导出历史对话",
};

export const RELOCATION_PHASE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  idle: { label: "空闲", tone: "neutral" },
  preflight: { label: "检查空间与路径", tone: "accent" },
  quiescing: { label: "准备迁移", tone: "accent" },
  copying: { label: "复制数据", tone: "accent" },
  verifying: { label: "校验文件", tone: "accent" },
  switching: { label: "切换目录", tone: "accent" },
  cleanup: { label: "清理旧路径文件", tone: "accent" },
  done: { label: "迁移完成", tone: "ok" },
  failed: { label: "迁移失败（已回滚）", tone: "danger" },
  aborted: { label: "已中止", tone: "warn" },
};

export const DISK_RECONCILE_ISSUE_ZH: Readonly<
  Record<string, { readonly title: string; readonly hint: string; readonly tone: "warn" | "danger" | "neutral" }>
> = {
  vault_file_missing: {
    title: "知识库文档缺失",
    hint: "已移出搜索，可从快照还原或永久删除。",
    tone: "warn",
  },
  vault_path_invalid: {
    title: "知识库文档路径不安全",
    hint: "该文档记录的路径已越出知识库目录，已拒绝读取并移出搜索；请核对文档路径后再处理。",
    tone: "danger",
  },
  vault_root_missing: {
    title: "知识库目录缺失",
    hint: "目录可能已被移动、改名或删除，可重新绑定目录。已保存的快照不受影响。",
    tone: "danger",
  },
  corpus_hot_missing: {
    title: "历史对话库文件缺失",
    hint: "未找到历史对话库文件，可从备份恢复或重新同步历史对话。",
    tone: "danger",
  },
  corpus_volume_missing: {
    title: "历史归档分卷缺失",
    hint: "该分卷已跳过，不影响其他历史对话的搜索；放回文件并检查本地文件后恢复。",
    tone: "warn",
  },
  corpus_source_deleted: {
    title: "源日志文件已移除",
    hint: "历史记录仍保留在本地，仅源日志已移除。",
    tone: "neutral",
  },
  corpus_blob_missing: {
    title: "历史对话附件缺失",
    hint: "相关摘要仍保留，可从备份补全文件。",
    tone: "warn",
  },
};

export function labelCorpusAdapter(adapterId: string): string {
  return CORPUS_ADAPTER_ZH[adapterId] ?? adapterId;
}

export function labelCorpusChannelKind(kind: string): string {
  return CORPUS_CHANNEL_KIND_ZH[kind] ?? kind;
}

export function labelCorpusAccessAction(action: string): string {
  return CORPUS_ACCESS_ACTION_ZH[action] ?? action;
}

export function labelRelocationPhase(phase: string): {
  readonly label: string;
  readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral";
} {
  return RELOCATION_PHASE_META[phase] ?? { label: phase, tone: "neutral" };
}

export function labelDiskReconcileIssue(code: string): {
  readonly title: string;
  readonly hint: string;
  readonly tone: "warn" | "danger" | "neutral";
} {
  return (
    DISK_RECONCILE_ISSUE_ZH[code] ?? {
      title: code,
      hint: "请检查本地文件状态。",
      tone: "warn",
    }
  );
}
