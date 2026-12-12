/**
 * Unified 100% Natural Chinese Semantic Layer (`src/client/i18n-labels.ts`).
 *
 * Ensures every user-facing label, status badge, capability name, policy effect,
 * and audit summary speaks plain natural Chinese — zero raw machine codes or English jargon
 * unless the user explicitly expands technical details.
 */

export const PROJECT_TYPE_ZH: Readonly<Record<string, string>> = {
  code: "软件研发",
  content: "内容创作",
  ops: "运营推进",
  mixed: "综合项目",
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

export const SUBJECT_KIND_ZH: Readonly<Record<string, string>> = {
  human: "人类所有者",
  principal: "授权主体",
  citizen: "协作席位",
  bot: "智能体 BOT",
  worker: "后台复盘任务",
  plugin: "扩展插件",
  panel: "控制台面板",
};

export const SUBJECT_ID_ZH: Readonly<Record<string, string>> = {
  "*": "全部成员",
  owner: "您（所有者）",
  "dsh-superfish-panel": "SuperFish 控制台",
  "panel-main": "本地预览控制台",
};

export const EFFECT_ZH: Readonly<Record<string, string>> = {
  allow: "允许",
  deny: "拒绝",
};

export const DECISION_ZH: Readonly<Record<string, string>> = {
  allow: "放行",
  deny: "拦截",
};

export const CAPABILITY_ZH: Readonly<Record<string, string>> = {
  "*": "全部能力",
  "panel.read": "查看控制台概览",
  "doctor.read": "读取系统体检状态",
  "bot.read": "查看 BOT 成员信息",
  "project.read": "查看项目与进度",
  "project.write": "编辑项目目标与内容",
  "project.root.bind": "绑定项目工作文件夹",
  "project.root.unbind": "解绑项目工作文件夹",
  "project.create": "创建新项目",
  "project.governance.update": "调整项目治理配置",
  "role.read": "读取历史角色配置",
  "procedure.read": "查看标准流程定义",
  "outcome.read": "读取结果评估记录",
  "executor.dispatch": "调度本地外部执行器",
  "executor.outbound": "对外通道发送（需人工审批）",
  "executor.outbound.approve": "审批通过外发动作",
  "executor.delete": "移除外部执行器",
  "channel.send": "对外发送消息（需人工审批）",
  "publish.external": "公开发布内容（需人工审批）",
  "memory.forget": "永久遗忘记忆（需人工审批）",
  "policy.create": "新增安全授权策略",
  "policy.revoke": "吊销安全授权策略",
  "budget.update": "调整后台复盘预算",
  "decider.upsert": "更新决策模型路由",
  "system.backup": "执行三库在线热备份",
  "evolution.adopt": "采纳经验上线",
  "evolution.edit_adopt": "修订后采纳经验上线",
  "evolution.reject": "拒绝经验并沉淀反例",
};

export const SCOPE_KIND_ZH: Readonly<Record<string, string>> = {
  global: "全局范围",
  project: "指定项目",
  stream: "指定工作线",
  repo: "代码仓库",
  worktree: "独立工作树",
  doc: "项目文档",
  session: "会话范围",
  memory_scope: "记忆分区",
  channel: "外发通道",
  host: "本机执行器",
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

export const POLICY_LAYER_ZH: Readonly<Record<string, string>> = {
  L1_identity: "第 1 层 · 身份真实性校验",
  L2_explicit_deny: "第 2 层 · 显式拒绝优先拦截",
  L3_grant_match: "第 3 层 · 授权策略匹配",
  L4_capability_tier: "第 4 层 · 执行器档位限制",
  L5_outbound_human_gate: "第 5 层 · 外发与不可逆人工审批门",
  L6_allowed_audited: "第 6 层 · 校验通过并已审计留痕",
};

export function labelCapability(cap: string): string {
  return CAPABILITY_ZH[cap] ?? cap;
}

export function labelSubject(kind: string, id: string): string {
  const kindText = SUBJECT_KIND_ZH[kind] ?? kind;
  const idText = SUBJECT_ID_ZH[id] ?? id;
  if (kind === "panel" && id in SUBJECT_ID_ZH) return idText;
  if (kind === "human" && id === "owner") return "您（所有者）";
  return `${kindText} · ${idText}`;
}

export function labelScope(scopeKind: string, scopeId: string): string {
  const k = SCOPE_KIND_ZH[scopeKind] ?? scopeKind;
  if (scopeKind === "global" || scopeId === "*" || scopeId === "global") return k;
  return `${k}（${scopeId}）`;
}

export function labelAuditReason(reason: string): string {
  if (!reason) return "无附加说明";
  const trimmed = reason.trim();
  if (trimmed === "owner_action") return "所有者手动操作";
  if (trimmed === "owner_policy_grant") return "所有者手动新增策略";
  if (trimmed === "owner_policy_revoke" || trimmed === "owner_revoked_from_settings") return "所有者手动吊销策略";
  if (trimmed === "local preview browser") return "本地预览界面只读访问";
  if (trimmed.includes("read migration versions")) return "控制台体检页只读检查数据库版本";
  if (trimmed.startsWith("bound_dir:")) return `已绑定工作目录 ${trimmed.slice(10)}`;
  if (trimmed.startsWith("limit_units=")) return `预算上限调整为 ${trimmed.slice(12)} 单位`;
  if (trimmed.startsWith("[L")) {
    const m = trimmed.match(/^\[(L\d_[a-z_]+)\]\s*(.*)$/);
    if (m) return `${POLICY_LAYER_ZH[m[1]!] ?? m[1]}：${m[2]}`;
  }
  return trimmed;
}
