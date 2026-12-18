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
  human: "人类所有者",
  principal: "授权主体",
  citizen: "协作席位",
  bot: "智能体 BOT",
  worker: "后台复盘任务",
  system: "系统自动",
  plugin: "扩展插件",
  panel: "控制台面板",
};

export const SUBJECT_ID_ZH: Readonly<Record<string, string>> = {
  "*": "全部成员",
  owner: "您（所有者）",
  "dsh-superfish-panel": "SuperFish 控制台",
  "panel-main": "本地预览控制台",
  "ai-task-worker": "后台复盘调度器",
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
  published: { label: "已上线 · 可调用技能", tone: "ok" },
  review: { label: "审阅中", tone: "warn" },
  draft: { label: "草稿", tone: "neutral" },
  blocked: { label: "已熔断", tone: "danger" },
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
  published: { label: "已上线", tone: "ok" },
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
  provenance: "血缘溯源",
};

export const BRAIN_DEPTH_OPTIONS = [
  { value: "1", label: "1 跳", hint: "核心与直接相邻节点" },
  { value: "2", label: "2 跳", hint: "扩展至二级关联脉络" },
  { value: "3", label: "3 跳", hint: "展开三级知识网络" },
  { value: "all", label: "全图", hint: "展示全部已加载节点" },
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
  edit_diff: "改后采纳留档",
  reject_reason: "拒绝负反馈",
  replay: "后台回放",
};

export const RISK_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "warn" | "danger" }>
> = {
  low: { label: "低风险 · 经验/偏好", tone: "neutral" },
  medium: { label: "中风险 · 规则/流程", tone: "warn" },
  high: { label: "高风险 · 独立确认", tone: "danger" },
};

export const SIGNAL_KIND_LABELS: Readonly<Record<string, string>> = {
  edit_diff: "改后定稿留档",
  reject_reason: "拒绝负反馈",
  snooze: "注意力降温",
  case_tag: "对话案例标注",
  outcome_ack: "采纳确认",
};

export const ANALYSIS_GROUP_ZH: Readonly<Record<string, string>> = {
  vault_analysis: "知识库分析组",
  corpus_triage: "全域语料一阶粗筛",
  corpus_distill: "全域语料二阶深炼",
  memory_consolidate: "记忆整理与职能打磨组",
};

export const ANALYSIS_PHASE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "warn" | "danger" | "ok" }>
> = {
  queued: { label: "已排队", tone: "neutral" },
  running_llm: { label: "模型分析中", tone: "accent" },
  reporting: { label: "汇总落库中", tone: "accent" },
  done: { label: "已完成", tone: "ok" },
  failed: { label: "执行失败", tone: "danger" },
  aborted: { label: "已中止", tone: "warn" },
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
  queued: { label: "待投递", tone: "neutral" },
  submitted: { label: "已投递远端", tone: "accent" },
  accepted: { label: "远端已认领", tone: "accent" },
  running: { label: "远端执行中", tone: "accent" },
  completed: { label: "远端结果已取回", tone: "accent" },
  replied: { label: "已回复原线程", tone: "ok" },
  failed: { label: "任务失败", tone: "danger" },
};

/** v3.2 推进组消息回执：target.remoteState 的远端文案。不改本地 5 状态的既有词表。 */
export const REMOTE_TARGET_STATE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" | "danger" | "accent" }>
> = {
  queued: { label: "待远端回执", tone: "accent" },
  submitted: { label: "待远端认领", tone: "accent" },
  accepted: { label: "远端已认领", tone: "accent" },
  running: { label: "远端处理中", tone: "accent" },
  completed: { label: "远端已出结果", tone: "accent" },
  replied: { label: "远端已回执", tone: "ok" },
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
  decision: { label: "目标拍板", tone: "accent" },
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
  settings: "宿主配置存储服务",
  llm: "宿主大模型推理服务",
  agentDefaultModel: "默认模型路由服务",
  connector: "外部渠道连接器服务",
  timelines: "时间线任务树服务",
};

export const DB_LABEL_ZH: Readonly<Record<"control" | "memory" | "corpus", string>> = {
  control: "控制与治理库",
  memory: "记忆与知识库",
  corpus: "全域语料热库",
};

export const CAPABILITY_ZH: Readonly<Record<string, string>> = {
  "*": "全部能力",
  "panel.read": "查看控制台概览",
  "doctor.read": "读取系统体检状态",
  "bot.read": "查看 BOT 成员信息",
  "bot.write": "编辑 BOT 成员配置",
  "bot.avoid.freeze": "永久冻结 BOT 红线禁忌",
  "bot.writer.acquire": "获取 BOT 单写者写权",
  "bot.writer.transfer": "移交 BOT 单写者写权",
  "bot.writer.takeover": "接管 BOT 单写者写权",
  "function.read": "查看职能与标准流程",
  "function.write": "编辑职能与标准流程",
  "function.mount": "为 BOT 挂载职能",
  "function.unmount": "从 BOT 卸载职能",
  "function.status": "变更职能生命周期状态",
  "function.status.draft": "将职能设为草稿",
  "function.status.review": "将职能退回审阅",
  "function.status.published": "发布上线职能（人工审批）",
  "function.status.blocked": "熔断停用职能",
  "function.status.deprecated": "标记职能已弃用",
  "function.status.retired": "退役下线职能",
  "project.read": "查看项目与进度",
  "project.write": "编辑项目目标与内容",
  "project.root.bind": "绑定项目工作文件夹",
  "project.root.unbind": "解绑项目工作文件夹",
  "project.create": "创建新项目",
  "project.updated": "编辑项目信息",
  "project.archived": "归档项目",
  "project.restored": "恢复推进项目",
  "project.deleted": "彻底删除项目",
  "project.delete": "彻底删除项目（不可逆·需人工确认）",
  "project.governance.update": "调整项目治理配置",
  "project.role.assign": "指派项目岗位",
  "project.role.remove": "停用移除项目岗位",
  "project.goal.propose": "起草项目总目标变更草案",
  "project.goal.approve": "审批生效项目总目标（人工确认）",
  "project.goal.reject": "退回项目总目标草案（人工确认）",
  "project.session.spawn": "为岗位拉起原生会话",
  "session.unclaimed": "将会话移出项目",
  "room.create": "新建项目讨论组",
  "role.read": "读取历史角色配置",
  "procedure.read": "查看标准流程定义",
  "outcome.read": "读取结果评估记录",
  "executor.dispatch": "调度本地外部执行器",
  "executor.outbound": "对外通道发送（需人工审批）",
  "executor.outbound.approve": "审批通过外发动作",
  "executor.delete": "移除外部执行器",
  "channel.send": "对外发送消息（需人工审批）",
  "publish.external": "公开发布内容（需人工审批）",
  "credential.read": "查阅密码与凭证",
  "credential.write": "从会话收录凭据",
  "library.read": "查阅项目资料（含凭据）",
  "library.write": "从会话收录资料（含凭据）",
  "memory.forget": "永久遗忘记忆（需人工审批）",
  "vault.ingest": "批量录入个人知识库",
  "vault.rollback": "整批回滚知识库导入",
  "vault.doc.restore": "从快照还原缺失知识库文档",
  "vault.doc.confirm_delete": "确认永久删除缺失知识库文档",
  "vault.root.rebind": "重绑知识库根目录",
  "corpus.tiering.update": "调整语料分层与容量策略",
  "corpus.token.create": "签发外部语料收录令牌",
  "corpus.token.revoke": "吊销外部语料收录令牌",
  "storage.relocate.start": "启动托管存储整体迁移",
  "policy.create": "新增安全授权策略",
  "policy.revoke": "吊销安全授权策略",
  "budget.update": "调整后台并发上限",
  "decider.upsert": "更新决策模型路由",
  "system.backup": "执行三库在线热备份",
  "evolution.adopt": "采纳经验上线",
  "evolution.edit_adopt": "修订后采纳经验上线",
  "evolution.reject": "拒绝经验并沉淀反例",
  "evolution.taste_distill": "后台品味偏好剖析",
};

export const SCOPE_KIND_ZH: Readonly<Record<string, string>> = {
  global: "全局范围",
  general: "通用经验",
  default: "默认范围",
  project: "指定项目",
  bot: "BOT 共享",
  stream: "指定工作线",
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
  idle: { label: "空闲待命", tone: "neutral" },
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
  awaiting_human: { label: "待您必答（执行已暂停）", tone: "danger" },
  escalated_to_pm: { label: "已报项目经理", tone: "warn" },
  routed_to_leader: { label: "负责人处理中", tone: "accent" },
  answered: { label: "已答复恢复", tone: "ok" },
  aborted: { label: "已取消", tone: "neutral" },
  timed_out: { label: "已超时", tone: "neutral" },
};

export const PROJECT_ROLE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "accent" | "ok" | "neutral" }>
> = {
  pm: { label: "项目经理", tone: "accent" },
  leader: { label: "工作线负责人", tone: "ok" },
  worker: { label: "执行成员", tone: "neutral" },
};

export const DELIVERY_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "ok" | "warn" | "danger" }>
> = {
  recorded: { label: "仅留痕", tone: "neutral" },
  pending: { label: "投递中", tone: "accent" },
  queued: { label: "已入队（待目标处理）", tone: "accent" },
  delivered: { label: "已送达", tone: "ok" },
  partial: { label: "部分入队 / 部分未送达", tone: "warn" },
  skipped: { label: "已熔断/未唤醒", tone: "warn" },
  failed: { label: "投递失败", tone: "danger" },
  unavailable: { label: "未送达（目标不可回复）", tone: "danger" },
};

export const GOAL_PROPOSAL_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "neutral" | "accent" | "ok" | "warn" | "danger" }>
> = {
  proposed: { label: "待您确认", tone: "warn" },
  approved: { label: "已生效", tone: "ok" },
  rejected: { label: "已退回", tone: "danger" },
  superseded: { label: "已由新草案替代", tone: "neutral" },
  withdrawn: { label: "已撤回", tone: "neutral" },
};

export const PRESET_LABEL_ZH: Readonly<Record<string, string>> = {
  "super-agent-pm": "项目统筹预设 super-agent-pm",
  standard: "一线执行预设 standard",
};

export const POLICY_LAYER_ZH: Readonly<Record<string, string>> = {
  L1_identity: "第 1 层 · 身份真实性校验",
  L2_explicit_deny: "第 2 层 · 显式拒绝优先拦截",
  L3_grant_match: "第 3 层 · 授权策略匹配",
  L4_capability_tier: "第 4 层 · 执行器档位限制",
  L5_outbound_human_gate: "第 5 层 · 外发与不可逆人工审批门",
  L6_allowed_audited: "第 6 层 · 校验通过并已审计留痕",
};

export const AI_TASK_KIND_ZH: Readonly<Record<string, string>> = {
  taste_distill: "品味偏好剖析",
  distill: "经验提炼",
  extract: "知识抽取",
  review: "质量评审",
  assign: "派工研判",
  function_candidate: "职能候选发现",
  judge: "历史复盘评审",
  preflight: "提案冲突预检",
  function_draft: "职能修订起草",
  memory_consolidate: "记忆整理与职能打磨",
};

export const AI_TASK_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "danger" | "accent" | "neutral" }>
> = {
  done: { label: "已完成", tone: "ok" },
  parked: { label: "已暂存待命", tone: "warn" },
  running: { label: "运行中", tone: "accent" },
  queued: { label: "排队中", tone: "neutral" },
  failed: { label: "执行失败", tone: "danger" },
  expired: { label: "已超时", tone: "danger" },
  idle: { label: "空闲", tone: "neutral" },
};

export const PARK_REASON_ZH: Readonly<Record<string, string>> = {
  llm_service_unavailable: "宿主大模型服务暂不可用",
  llm_route_unavailable: "尚未找到可用的模型路由",
  budget_exhausted: "后台并发上限已满，任务已安全暂存",
  llm_timeout: "大模型调用超时，已安全暂存",
  timeout: "任务执行超时，已安全暂存",
  rate_limited: "已触发限流保护，稍后自动续跑",
  worker_disposed: "后台工作线程已停止，待下次恢复",
  no_model_configured: "未配置可用模型",
  stream_error: "大模型流式响应中断",
};

export const PROVENANCE_KIND_ZH: Readonly<Record<string, string>> = {
  admission: "进化提案",
  memory: "记忆",
  vault_doc: "知识库文档",
  corpus_segment: "历史语料",
  event: "账本事件",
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
  mounted_on: "挂载于 BOT",
  has_function: "装配职能",
  active_session: "关联会话",
  case_source: "案例来源",
  related_memory: "关联记忆",
  related_doc: "关联文档",
};

export const RECORDED_BY_ZH: Readonly<Record<string, string>> = {
  "panel:http": "控制台界面",
  "l1:action-card": "对话内决策卡",
  "worker:ai-task": "后台复盘任务",
  "runtime:session": "会话运行时",
  "host:executor": "外部执行器网关",
  "host:question-router": "分级提问路由",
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
  if (kind === "human" && id === "owner") return "您（所有者）";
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
  if (!reason) return "";
  const trimmed = reason.trim();
  if (trimmed in PARK_REASON_ZH) return PARK_REASON_ZH[trimmed]!;
  for (const [k, v] of Object.entries(PARK_REASON_ZH)) {
    if (trimmed.startsWith(`${k}:`)) {
      return `${v}（${trimmed.slice(k.length + 1).trim()}）`;
    }
  }
  return trimmed;
}

export function labelProvenanceRel(rel: string): string {
  if (!rel) return "关联";
  if (rel in MEMORY_LINK_REL_ZH) return MEMORY_LINK_REL_ZH[rel]!;
  if (rel in PROVENANCE_REL_ZH) return PROVENANCE_REL_ZH[rel]!;
  if (rel.startsWith("event:")) {
    const ev = rel.slice("event:".length);
    return `账本事件 · ${labelCapability(ev)}`;
  }
  return rel;
}

export function labelGraphEdgeRel(rel: string): string {
  if (!rel) return "关联";
  if (rel in MEMORY_LINK_REL_ZH) return MEMORY_LINK_REL_ZH[rel]!;
  const graphExtra: Readonly<Record<string, string>> = {
    vault_link: "知识双链",
    function_memory: "职能记忆联动",
    function_relation: "职能协同弱边",
    shared_bot: "共挂同 BOT",
    shared_scope: "同域弱关联",
  };
  if (rel in graphExtra) return graphExtra[rel]!;
  return labelProvenanceRel(rel);
}

export function labelAuditReason(reason: string): string {
  if (!reason) return "无附加说明";
  const trimmed = reason.trim();
  const exactMap: Readonly<Record<string, string>> = {
    owner_action: "所有者手动操作",
    owner_policy_grant: "所有者手动新增策略",
    owner_policy_revoke: "所有者手动吊销策略",
    owner_revoked_from_settings: "所有者在设置页吊销策略",
    owner_console_transition: "所有者在控制台变更状态",
    owner_status_change: "所有者手动调整状态",
    layer5_human_gate_approved: "第 5 层人工审批门已确认放行",
    inline_edit_adopt: "修订后采纳上线",
    direct_adopt: "直接采纳上线",
    owner_console_rollback: "所有者在控制台整批回滚",
    owner_rollback: "所有者手动回滚",
    taste_distill: "后台品味偏好剖析",
    panel_toggle: "控制台挂载切换",
    owner_panel_transfer: "控制台移交单写者写权",
    owner_panel_takeover: "控制台强制接管单写者写权",
    owner_updated_project: "所有者更新项目信息",
    owner_archived_project: "所有者归档项目",
    owner_restored_project: "所有者恢复推进项目",
    owner_unclaimed_session: "所有者将会话移出项目",
    "local preview browser": "本地预览界面只读访问",
  };
  if (trimmed in exactMap) return exactMap[trimmed]!;
  if (trimmed.includes("read migration versions")) return "控制台体检页只读检查数据库版本";
  if (trimmed.startsWith("bound_dir:")) return `已绑定工作目录 ${trimmed.slice(10)}`;
  if (trimmed.startsWith("limit_units=")) return `后台并发上限调整为 ${trimmed.slice(12)}`;
  if (trimmed.startsWith("unclaimed_from:")) return `已从项目 ${trimmed.slice(15)} 移出会话`;
  if (trimmed.startsWith("owner_deleted_project(")) return "所有者经二次确认彻底删除项目（已解绑会话并保留记忆）";
  if (trimmed.startsWith("[L")) {
    const m = trimmed.match(/^\[(L\d_[a-z_]+)\]\s*(.*)$/);
    if (m) return `${POLICY_LAYER_ZH[m[1]!] ?? m[1]}：${m[2]}`;
  }
  return trimmed;
}

// ── v2.5 Corpus v3 & Managed Storage Chinese Semantic Labels ─────────────────

export const CORPUS_ADAPTER_ZH: Readonly<Record<string, string>> = {
  dsh: "DSH 本机宿主",
  workbuddy: "WorkBuddy 对话宿主",
  antigravity: "Antigravity 智能体宿主",
  zcode: "ZCode 编程宿主",
  codex: "Codex CLI 执行器",
  claude: "Claude Code 执行器",
  cli_executor: "通用 CLI 执行器",
  protocol_bot: "协议接入 Bot",
  im_channel: "IM 渠道桥接",
};

export const CORPUS_CHANNEL_KIND_ZH: Readonly<Record<string, string>> = {
  host_native: "本地宿主",
  cli_executor: "外部 CLI 执行器",
  protocol_bot: "协议接入 Bot",
  im_channel: "IM 渠道桥接",
};

export const CORPUS_ADAPTER_STATE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  watching: { label: "实时监听中", tone: "ok" },
  backfilling: { label: "断层补采中", tone: "accent" },
  idle: { label: "空闲待命", tone: "neutral" },
  unavailable: { label: "未探测到目录", tone: "warn" },
  error: { label: "采集异常", tone: "danger" },
};

export const CORPUS_VOLUME_STATUS_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  active: { label: "活跃热库", tone: "accent" },
  sealed: { label: "已封卷", tone: "ok" },
  missing: { label: "磁盘缺失", tone: "warn" },
  corrupted: { label: "校验异常", tone: "danger" },
};

export const CORPUS_PRIVACY_TIER_ZH: Readonly<Record<string, string>> = {
  owner_private: "仅所有者私密",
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
  search: "检索语料",
  read: "读取正文",
  triage_pull: "一阶粗筛拉取",
  distill_pull: "二阶深炼拉取",
  inject: "语料写入 / 上下文注入",
  provenance: "两跳血缘溯源",
  export: "语料导出",
};

export const RELOCATION_PHASE_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "danger" | "neutral" }>
> = {
  idle: { label: "空闲待命", tone: "neutral" },
  preflight: { label: "空间与路径预检", tone: "accent" },
  quiescing: { label: "静默刷盘让锁", tone: "accent" },
  copying: { label: "流式复制数据", tone: "accent" },
  verifying: { label: "SHA-256 逐字节校验", tone: "accent" },
  switching: { label: "原子切换托管路径", tone: "accent" },
  cleanup: { label: "清理旧路径文件", tone: "accent" },
  done: { label: "迁移完成", tone: "ok" },
  failed: { label: "迁移失败（已安全回滚）", tone: "danger" },
  aborted: { label: "已中止", tone: "warn" },
};

export const DISK_RECONCILE_ISSUE_ZH: Readonly<
  Record<string, { readonly title: string; readonly hint: string; readonly tone: "warn" | "danger" | "neutral" }>
> = {
  vault_file_missing: {
    title: "知识库文档在磁盘消失",
    hint: "已自动从全文索引移出；库内保留历史版本快照，可一键还原或确认永久删除防复活。",
    tone: "warn",
  },
  vault_root_missing: {
    title: "知识库根目录在磁盘消失",
    hint: "整目录可能被移动、改名或卸除，可前往重绑新的目录路径，已入库快照不受损。",
    tone: "danger",
  },
  corpus_hot_missing: {
    title: "L1 热语料库文件缺失",
    hint: "当前托管路径下未找到 corpus.sqlite，可从历史备份恢复或触发断层补采重建。",
    tone: "danger",
  },
  corpus_volume_missing: {
    title: "L2 只读冷分卷文件缺失",
    hint: "该历史冷分卷已自动降级跳过，不影响热库检索与其他分卷，放回文件后对账即恢复。",
    tone: "warn",
  },
  corpus_source_deleted: {
    title: "外部宿主源日志文件已移除",
    hint: "已入库的历史语料全文 100% 安全保留在 SuperFish 语料库中，仅标记源端已清理。",
    tone: "neutral",
  },
  corpus_blob_missing: {
    title: "语料外部大对象文件缺失",
    hint: "关联正文快照仍保留摘要记录，建议核对磁盘目录或从备份补齐。",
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
      hint: "请根据详情核对托管目录状态。",
      tone: "warn",
    }
  );
}
