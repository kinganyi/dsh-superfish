/**
 * SuperFish v2.3 `设置` Tab — 100% Natural Chinese 5-Group Unified Settings Console.
 *
 * v2.3 Hardening Upgrades:
 *  - Zero native dropdown controls (100% custom theme-aware `<SfSelect>`).
 *  - Syncs persisted `prefs.themeMode` back to `App` on load.
 *  - Covers ALL 12 backend `DIAGNOSTIC_SERVICES` in `HOST_SERVICE_ZH` with zero raw English.
 *  - Adds External Executor 「策略干跑测试」 (`POST /executors/:id/dispatch` with `dryRun: true`)
 *    and 「删除」 (`DELETE /executors/:id` with 2-step inline confirmation).
 *  - Displays 4-field attribution (`onBehalfOf`, `recordedBy`, `delegationRef`) in security audit log.
 *  - Zero silent error swallowing on policy evaluation, policy revocation, or executor actions.
 *  - Honest doctor rendering: never shows「检测到偏差」when `/doctor` failed or is loading.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BackupManifestDto,
  type DeciderDto,
  type DoctorDto,
  type ExecutorDispatchResultDto,
  type ExecutorDto,
  type HealthDto,
  type LlmModelsCatalogDto,
  type SettingsOverviewDto,
} from "../api.ts";
import { ModelPicker, resolveModelDisplayInfo } from "../components/ModelPicker.tsx";
import { Badge, ErrorBanner, SectionHeader, StatusDot } from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import {
  DECISION_ZH,
  EFFECT_ZH,
  labelAuditReason,
  labelCapability,
  labelRecordedBy,
  labelRequestedBy,
  labelScope,
  labelScopeShort,
  labelSubject,
  POLICY_LAYER_ZH,
} from "../i18n-labels.ts";
import type { ThemeMode } from "../theme.ts";

type SettingsGroupId = "models" | "executors" | "prefs" | "security" | "health";

const GROUPS: ReadonlyArray<{ readonly id: SettingsGroupId; readonly label: string; readonly desc: string }> = [
  { id: "models", label: "模型与并发", desc: "后台并发上限与按供应商分组的模型路由" },
  { id: "executors", label: "对外执行器与指挥", desc: "CLI 探测、策略干跑测试、外发人工审批与主脑预设" },
  { id: "prefs", label: "外观与轻触点偏好", desc: "主题、静默免打扰与偏好自动代答" },
  { id: "security", label: "权限与安全审计", desc: "6 层策略试算、中文授权管理与四格留痕审计" },
  { id: "health", label: "系统健康与备份", desc: "三库状态、全量哈希链核验与在线热备份" },
];

const EXECUTOR_KIND_OPTIONS: readonly SfSelectOption<ExecutorDto["kind"]>[] = [
  { value: "cli_codex", label: "Codex 命令行执行器" },
  { value: "cli_claude", label: "Claude Code 命令行执行器" },
  { value: "cli_kimi", label: "Kimi 命令行执行器" },
  { value: "cli_custom", label: "自定义本地命令执行器" },
  { value: "channel_webhook", label: "对外消息通道（需人工审批）" },
];

const EXECUTOR_KIND_LABEL: Readonly<Record<string, string>> = {
  cli_codex: "Codex 命令行",
  cli_claude: "Claude Code 命令行",
  cli_kimi: "Kimi 命令行",
  cli_custom: "自定义本地命令行",
  channel_webhook: "对外消息通道",
};

const DECIDER_KIND_OPTIONS: readonly SfSelectOption[] = [
  { value: "distill", label: "经验提炼", hint: "从历史协作与语料中沉淀候选经验" },
  { value: "extract", label: "知识抽取", hint: "对知识库文档分类与提炼摘要" },
  { value: "review", label: "质量评审", hint: "后台复盘与回归核查" },
  { value: "assign", label: "派工研判", hint: "评估任务与 BOT 职能匹配" },
  { value: "function_candidate", label: "职能候选发现", hint: "识别可沉淀为标准技能的重复套路" },
  { value: "taste_distill", label: "品味偏好剖析", hint: "异步分析改后采纳中的写作与协作偏好" },
];

const DECIDER_KIND_ZH: Readonly<Record<string, string>> = {
  distill: "经验提炼",
  extract: "知识抽取",
  review: "质量评审",
  assign: "派工研判",
  function_candidate: "职能候选发现",
  taste_distill: "品味偏好剖析",
  judge: "历史复盘评审",
};

const TIER_OPTIONS: readonly SfSelectOption[] = [
  { value: "fast", label: "轻量档（快速/低成本）" },
  { value: "standard", label: "标准档（日常均衡）" },
  { value: "strong", label: "深度档（复杂研判）" },
];

const TIER_ZH: Readonly<Record<string, string>> = {
  fast: "轻量档",
  standard: "标准档",
  strong: "深度档",
};

const ACTOR_KIND_OPTIONS: readonly SfSelectOption<"bot" | "worker" | "panel" | "human">[] = [
  { value: "bot", label: "智能体 BOT" },
  { value: "worker", label: "后台复盘任务" },
  { value: "panel", label: "控制台面板" },
  { value: "human", label: "人类所有者" },
];

const SUBJECT_KIND_OPTIONS: readonly SfSelectOption<"bot" | "worker" | "panel" | "plugin">[] = [
  { value: "bot", label: "智能体 BOT" },
  { value: "worker", label: "后台复盘任务" },
  { value: "panel", label: "控制台面板" },
  { value: "plugin", label: "扩展插件" },
];

const EFFECT_OPTIONS: readonly SfSelectOption<"allow" | "deny">[] = [
  { value: "allow", label: "允许" },
  { value: "deny", label: "拒绝（优先级最高）" },
];

const CAPABILITY_OPTIONS: readonly SfSelectOption[] = [
  { value: "project.root.bind", label: "绑定项目工作文件夹", hint: "允许 PM / Leader BOT 自动挂载项目目录" },
  { value: "project.write", label: "编辑项目目标与内容" },
  { value: "project.read", label: "查看项目与进度" },
  { value: "executor.dispatch", label: "调度本地外部执行器" },
  { value: "executor.outbound", label: "对外通道发送（需人工审批）" },
  { value: "channel.send", label: "对外发送消息（需人工审批）" },
  { value: "memory.forget", label: "永久遗忘记忆（需人工审批）" },
  { value: "outcome.read", label: "读取结果评估记录" },
];

const HOST_SERVICE_ZH: Readonly<Record<string, string>> = {
  agents: "智能体运行时",
  sessions: "会话生命周期钩子",
  sessionController: "会话调度控制器",
  tools: "原生工具注册表",
  systemPrompt: "系统提示词注入器",
  skills: "技能动态注入目录",
  sessionQuery: "原生会话检索服务",
  actionCards: "对话内决策卡服务",
  userQuestions: "执行提问拦截网关",
  webServer: "内嵌控制台接口服务",
  settings: "宿主配置存储服务",
  llm: "宿主大模型推理服务",
  timelines: "时间线任务树服务",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SettingsPage(props: {
  readonly health: HealthDto | null;
  readonly doctor: DoctorDto | null;
  readonly doctorError?: string | null;
  readonly themeMode: ThemeMode;
  readonly onThemeModeChange: (mode: ThemeMode) => void;
  readonly verifyingChain: boolean;
  readonly onVerifyChain: () => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [group, setGroup] = useState<SettingsGroupId>("executors");
  const [data, setData] = useState<SettingsOverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showTechIds, setShowTechIds] = useState<boolean>(false);

  // Budget form
  const [budgetScope, setBudgetScope] = useState("");
  const [budgetLimit, setBudgetLimit] = useState("8");

  // New decider form
  const [decKind, setDecKind] = useState("review");
  const [decTier, setDecTier] = useState("standard");
  const [decRef, setDecRef] = useState("model:dsh-default");
  const [llmCatalog, setLlmCatalog] = useState<LlmModelsCatalogDto | null>(null);
  const [loadingModels, setLoadingModels] = useState<boolean>(false);

  // New executor form + dry-run / delete state
  const [execName, setExecName] = useState("");
  const [execKind, setExecKind] = useState<ExecutorDto["kind"]>("cli_custom");
  const [execCmd, setExecCmd] = useState("");
  const [confirmDeleteExecId, setConfirmDeleteExecId] = useState<string | null>(null);
  const [dryRunResultByExec, setDryRunResultByExec] = useState<
    Readonly<Record<string, { readonly ok: boolean; readonly text: string }>>
  >({});

  // Policy tester form
  const [testActorKind, setTestActorKind] = useState<"human" | "bot" | "worker" | "panel">("bot");
  const [testActorId, setTestActorId] = useState("测试智能体");
  const [testCap, setTestCap] = useState("executor.outbound");
  const [testResult, setTestResult] = useState<{
    readonly allowed: boolean;
    readonly layer: string;
    readonly reason: string;
  } | null>(null);

  // New policy form
  const [polSubjectKind, setPolSubjectKind] = useState<"bot" | "worker" | "panel" | "plugin">("bot");
  const [polSubjectId, setPolSubjectId] = useState("*");
  const [polCap, setPolCap] = useState("project.root.bind");
  const [polEffect, setPolEffect] = useState<"allow" | "deny">("allow");
  const [polReason, setPolReason] = useState("");

  const { onThemeModeChange } = props;

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadingModels(true);
    setError(null);
    const [res, modelsRes] = await Promise.all([
      fetchSuperfish<SettingsOverviewDto>("/settings/overview"),
      fetchSuperfish<LlmModelsCatalogDto>("/llm/models"),
    ]);
    setLoadingModels(false);
    if (modelsRes.ok) {
      setLlmCatalog(modelsRes.data);
    }
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      setLoading(false);
      return;
    }
    setData(res.data);
    if (
      res.data.prefs.themeMode === "auto"
      || res.data.prefs.themeMode === "light"
      || res.data.prefs.themeMode === "dark"
    ) {
      onThemeModeChange(res.data.prefs.themeMode);
    }
    const globalBudget = res.data.budgets.find((b) => b.scope === "global");
    if (globalBudget) setBudgetLimit(String(globalBudget.limitUnits));
    setLoading(false);
  }, [onThemeModeChange]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const savePrefs = async (patch: Partial<SettingsOverviewDto["prefs"]>): Promise<void> => {
    setBusyKey("prefs");
    setError(null);
    const res = await fetchSuperfish<{ readonly saved: boolean }>("/settings/prefs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...patch, actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    if (patch.themeMode) props.onThemeModeChange(patch.themeMode);
    setNotice("偏好设置已保存到本地控制库。");
    await loadSettings();
  };

  const saveBudget = async (): Promise<void> => {
    setBusyKey("budget");
    setError(null);
    const normalizedScope = budgetScope.trim() || "global";
    const res = await fetchSuperfish("/settings/budget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scope: normalizedScope, limitUnits: Number(budgetLimit) || 0, actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`「${labelScopeShort(normalizedScope)}」后台并发上限已更新为 ${Number(budgetLimit) || 0}。`);
    await loadSettings();
  };

  const addDecider = async (): Promise<void> => {
    if (!decRef.trim()) return;
    setBusyKey("decider");
    setError(null);
    const res = await fetchSuperfish("/settings/deciders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: decKind,
        tierTag: decTier,
        targetKind: decRef.startsWith("impl:") ? "impl" : "model",
        targetRef: decRef.trim(),
        enabled: true,
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    const disp = resolveModelDisplayInfo(decRef.trim(), llmCatalog);
    setNotice(`已保存「${DECIDER_KIND_ZH[decKind] ?? decKind}」模型路由 → ${disp.label}。`);
    await loadSettings();
  };

  const toggleDeciderEnabled = async (d: DeciderDto): Promise<void> => {
    setBusyKey(`dec:${d.deciderId}`);
    setError(null);
    const res = await fetchSuperfish("/settings/deciders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        deciderId: d.deciderId,
        kind: d.kind,
        tierTag: d.tierTag,
        targetKind: d.targetKind,
        targetRef: d.targetRef,
        enabled: !d.enabled,
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`已${d.enabled ? "停用" : "启用"}「${DECIDER_KIND_ZH[d.kind] ?? d.kind}」模型路由。`);
    await loadSettings();
  };

  const applyFlagshipPreset = async (): Promise<void> => {
    setBusyKey("preset");
    setNotice(null);
    setError(null);
    const res = await fetchSuperfish<{
      readonly botName: string;
      readonly functionId: string;
      readonly executorsSeeded: number;
    }>("/flagship/apply-preset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(
      `旗舰主脑预设已应用：「${res.data.botName}」已挂载并上线 Super Agent PM 职能，新增预置执行器 ${res.data.executorsSeeded} 项。`,
    );
    await loadSettings();
    props.onOverviewChanged?.();
  };

  const probeExecutor = async (executorId: string): Promise<void> => {
    setBusyKey(`probe:${executorId}`);
    setError(null);
    const res = await fetchSuperfish<{ readonly status: string; readonly detail: string }>(
      `/executors/${encodeURIComponent(executorId)}/probe`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`探测结果（${res.data.status === "ready" ? "已就绪" : "不可用"}）：${res.data.detail}`);
    await loadSettings();
  };

  const dryRunExecutor = async (ex: ExecutorDto): Promise<void> => {
    setBusyKey(`dryrun:${ex.executorId}`);
    setError(null);
    const res = await fetchSuperfish<ExecutorDispatchResultDto>(
      `/executors/${encodeURIComponent(ex.executorId)}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dryRun: true,
          actorKind: "human",
          actor: "owner",
          summary: `控制台策略干跑测试：${ex.name}`,
        }),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      const msg = res.data.message || "干跑校验通过，当前策略允许调度";
      setDryRunResultByExec((prev) => ({ ...prev, [ex.executorId]: { ok: true, text: `通过：${msg}` } }));
      setNotice(`「${ex.name}」策略干跑通过：${msg}`);
      await loadSettings();
      return;
    }
    const detail = res.detailData as ExecutorDispatchResultDto | undefined;
    const approvalHint = detail?.approvalId ? `（已生成待审批单，可在「进化」页高风险区独立确认）` : "";
    const text = `拦截（${res.code}）：${res.message}${approvalHint}`;
    setDryRunResultByExec((prev) => ({ ...prev, [ex.executorId]: { ok: false, text } }));
    setError({ code: res.code, message: `「${ex.name}」策略干跑未放行：${res.message}${approvalHint}` });
    await loadSettings();
  };

  const deleteExecutor = async (ex: ExecutorDto): Promise<void> => {
    setBusyKey(`delExec:${ex.executorId}`);
    setError(null);
    const res = await fetchSuperfish(`/executors/${encodeURIComponent(ex.executorId)}`, {
      method: "DELETE",
    });
    setBusyKey(null);
    setConfirmDeleteExecId(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(`已删除外部执行器「${ex.name}」并记录审计。`);
    await loadSettings();
    props.onOverviewChanged?.();
  };

  const addExecutor = async (): Promise<void> => {
    if (!execName.trim()) return;
    setBusyKey("addExec");
    setError(null);
    const res = await fetchSuperfish("/executors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: execKind,
        name: execName.trim(),
        command: execCmd.trim(),
        cwdPolicy: execKind === "channel_webhook" ? "readonly" : "project_root",
        capabilityTier: execKind === "channel_webhook" ? "remote" : "local",
        enabled: execKind !== "channel_webhook",
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setExecName("");
    setExecCmd("");
    setNotice("执行器配置已保存。");
    await loadSettings();
    props.onOverviewChanged?.();
  };

  const evaluatePolicyTest = async (): Promise<void> => {
    setBusyKey("evalPol");
    setError(null);
    const res = await fetchSuperfish<{ readonly allowed: boolean; readonly layer: string; readonly reason: string }>(
      "/policies/evaluate",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          actorKind: testActorKind,
          actorId: testActorId,
          capability: testCap,
          scopeKind: "global",
          scopeId: "*",
          writeAudit: true,
        }),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setTestResult(res.data);
    await loadSettings();
  };

  const addPolicy = async (): Promise<void> => {
    if (!polSubjectId.trim() || !polCap.trim()) return;
    setBusyKey("addPol");
    setError(null);
    const res = await fetchSuperfish("/policies", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subjectKind: polSubjectKind,
        subjectId: polSubjectId.trim(),
        capability: polCap.trim(),
        scopeKind: "global",
        scopeId: "*",
        effect: polEffect,
        reason: polReason.trim() || "设置页手动授权",
        actor: "owner",
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setPolReason("");
    setNotice("安全策略已生效并写入不可变审计日志。");
    await loadSettings();
  };

  const revokePolicy = async (policyId: string): Promise<void> => {
    setBusyKey(`rev:${policyId}`);
    setError(null);
    const res = await fetchSuperfish(`/policies/${encodeURIComponent(policyId)}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "owner_revoked_from_settings", actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice("策略已吊销并留痕。");
    await loadSettings();
  };

  const runHotBackup = async (): Promise<void> => {
    setBusyKey("backup");
    setNotice(null);
    setError(null);
    const res = await fetchSuperfish<BackupManifestDto>("/backup/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "owner" }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    const total = res.data.files.reduce((s, f) => s + f.sizeBytes, 0);
    setNotice(`三库在线热备份已完成（共 ${res.data.files.length} 个数据库，${formatBytes(total)}，已生成完整性校验清单）。`);
    await loadSettings();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <SectionHeader
        title="设置"
        subtitle="集中管理后台并发上限与模型路由、对外执行器与旗舰主脑预设、界面偏好、中文安全策略审计及三库在线热备份。"
      />

      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadSettings()} />}
      {notice && (
        <div
          className="sf-card"
          style={{
            padding: "9px 13px",
            borderColor: "var(--sf-ok)",
            background: "var(--sf-ok-soft)",
            fontSize: 13,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>关闭</button>
        </div>
      )}

      <div className="sf-split">
        {/* Left Navigation Groups */}
        <aside
          className="sf-card"
          role="tablist"
          aria-label="设置分组导航"
          style={{ padding: 10, display: "flex", flexDirection: "column", gap: 4 }}
        >
          {GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              role="tab"
              aria-selected={group === g.id}
              className="sf-list-item"
              data-active={group === g.id ? "true" : "false"}
              onClick={() => setGroup(g.id)}
            >
              <strong style={{ fontSize: 13.5 }}>{g.label}</strong>
              <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{g.desc}</span>
            </button>
          ))}
        </aside>

        {/* Right Detail Workspace */}
        <section style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {/* 1. Models & Budget */}
          {group === "models" && (
            <>
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <strong style={{ fontSize: 14.5 }}>后台并发上限</strong>
                <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                  控制后台同时运行的分析与复盘任务上限，满额自动暂存。
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <input
                    className="sf-input"
                    style={{ width: 195 }}
                    value={budgetScope}
                    onChange={(e) => setBudgetScope(e.target.value)}
                    placeholder="作用范围（留空默认全局）"
                  />
                  <input
                    className="sf-input sf-num"
                    type="number"
                    min={0}
                    style={{ width: 120 }}
                    value={budgetLimit}
                    onChange={(e) => setBudgetLimit(e.target.value)}
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "budget"}
                    onClick={() => void saveBudget()}
                  >
                    保存上限
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  {(data?.budgets ?? []).map((b) => (
                    <Badge key={b.scope} tone="accent">
                      {labelScopeShort(b.scope)}：{b.limitUnits}
                    </Badge>
                  ))}
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 14.5 }}>后台决策模型路由（受控用途枚举）</strong>
                  <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                    按供应商菜单式选择 DSH 已配置模型，为后台知识库分析、语料筛选与复盘任务指定默认路由。
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <SfSelect
                    ariaLabel="决策器用途"
                    value={decKind}
                    options={DECIDER_KIND_OPTIONS}
                    onChange={setDecKind}
                    style={{ minWidth: 160 }}
                  />
                  <SfSelect
                    ariaLabel="模型档位"
                    value={decTier}
                    options={TIER_OPTIONS}
                    onChange={setDecTier}
                    style={{ minWidth: 185 }}
                  />
                  <ModelPicker
                    ariaLabel="选择后台决策模型"
                    value={decRef}
                    catalog={llmCatalog}
                    loading={loadingModels}
                    onChange={setDecRef}
                    style={{ flex: 1, minWidth: 230 }}
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "decider"}
                    onClick={() => void addDecider()}
                  >
                    添加 / 更新
                  </button>
                </div>
                {(data?.deciders ?? []).length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    当前未指定自定义模型，后台复盘默认跟随 DSH 宿主当前主模型。
                  </div>
                ) : (
                  <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220 }}>
                    {data!.deciders.map((d) => {
                      const disp = resolveModelDisplayInfo(d.targetRef, llmCatalog);
                      return (
                        <div
                          key={d.deciderId}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: 10,
                            padding: "8px 10px",
                            borderRadius: 8,
                            background: "var(--sf-surface-subtle)",
                            border: "1px solid var(--sf-border)",
                            fontSize: 12.5,
                            opacity: d.enabled ? 1 : 0.65,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                            <strong>{DECIDER_KIND_ZH[d.kind] ?? d.kind}</strong>
                            <span style={{ color: "var(--sf-ink-3)" }}>· {TIER_ZH[d.tierTag] ?? d.tierTag} →</span>
                            {disp.providerBadge && <Badge tone="accent">{disp.providerBadge}</Badge>}
                            <span style={{ fontWeight: 500 }}>{disp.label}</span>
                            {disp.subLabel && (
                              <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                                ({disp.subLabel})
                              </span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                            <Badge tone={d.enabled ? "ok" : "neutral"}>{d.enabled ? "已启用" : "已停用"}</Badge>
                            <button
                              type="button"
                              className="sf-btn"
                              style={{ padding: "3px 8px", fontSize: 11.5 }}
                              disabled={busyKey === `dec:${d.deciderId}`}
                              onClick={() => void toggleDeciderEnabled(d)}
                            >
                              {d.enabled ? "停用" : "启用"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}

          {/* 2. External Executors & Flagship Preset */}
          {group === "executors" && (
            <>
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <div>
                    <strong style={{ fontSize: 14.5 }}>旗舰默认主脑预设（超级肥鱼 × Super Agent PM）</strong>
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", marginTop: 2 }}>
                      一键将「Super Agent PM」总控职能发布并挂载到旗舰主脑「超级肥鱼」，同时预置 Codex / Claude Code / Kimi 执行器与外发审批通道。
                    </div>
                  </div>
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "preset"}
                    onClick={() => void applyFlagshipPreset()}
                  >
                    {busyKey === "preset" ? "应用中…" : "应用旗舰主脑预设"}
                  </button>
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <strong style={{ fontSize: 14.5 }}>对外执行器与指挥列表</strong>
                {(data?.executors ?? []).length === 0 ? (
                  <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                    尚未配置外部执行器；可点击上方「应用旗舰主脑预设」一键初始化，或在下方手动新增。
                  </div>
                ) : (
                  <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 320 }}>
                    {data!.executors.map((ex) => {
                      const dryRes = dryRunResultByExec[ex.executorId];
                      const confirmingDel = confirmDeleteExecId === ex.executorId;
                      return (
                        <div
                          key={ex.executorId}
                          style={{
                            padding: "10px 12px",
                            borderRadius: 9,
                            border: "1px solid var(--sf-border)",
                            background: "var(--sf-surface-subtle)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                            <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <strong style={{ fontSize: 13.5 }}>{ex.name}</strong>
                                <Badge tone="neutral">{EXECUTOR_KIND_LABEL[ex.kind] ?? ex.kind}</Badge>
                                <Badge
                                  tone={
                                    ex.lastProbeStatus === "ready"
                                      ? "ok"
                                      : ex.lastProbeStatus === "unavailable"
                                        ? "warn"
                                        : "neutral"
                                  }
                                >
                                  {ex.lastProbeStatus === "ready"
                                    ? "已就绪"
                                    : ex.lastProbeStatus === "unavailable"
                                      ? "未检出/关闭"
                                      : "尚未探测"}
                                </Badge>
                                {(ex.kind === "channel_webhook" || ex.capabilityTier === "remote") && (
                                  <Badge tone="warn">外发人工审批保护</Badge>
                                )}
                              </div>
                              <div style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>
                                命令：{ex.command || "（未配置）"} · 工作目录策略：
                                {ex.cwdPolicy === "project_root" ? "跟随项目目录" : ex.cwdPolicy === "readonly" ? "只读隔离" : "显式指定"}
                              </div>
                              {ex.lastProbeDetail && (
                                <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{ex.lastProbeDetail}</div>
                              )}
                            </div>

                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
                              <button
                                type="button"
                                className="sf-btn"
                                disabled={busyKey === `probe:${ex.executorId}`}
                                onClick={() => void probeExecutor(ex.executorId)}
                              >
                                {busyKey === `probe:${ex.executorId}` ? "探测中…" : "探测可用性"}
                              </button>
                              <button
                                type="button"
                                className="sf-btn"
                                disabled={busyKey === `dryrun:${ex.executorId}`}
                                onClick={() => void dryRunExecutor(ex)}
                                title="不实际执行命令，仅演练 6 层权限与人工审批门"
                              >
                                {busyKey === `dryrun:${ex.executorId}` ? "测试中…" : "策略干跑测试"}
                              </button>
                              {confirmingDel ? (
                                <>
                                  <button
                                    type="button"
                                    className="sf-btn sf-btn-danger"
                                    disabled={busyKey === `delExec:${ex.executorId}`}
                                    onClick={() => void deleteExecutor(ex)}
                                  >
                                    {busyKey === `delExec:${ex.executorId}` ? "删除中…" : "确认删除"}
                                  </button>
                                  <button
                                    type="button"
                                    className="sf-btn"
                                    onClick={() => setConfirmDeleteExecId(null)}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="sf-btn"
                                  onClick={() => setConfirmDeleteExecId(ex.executorId)}
                                >
                                  删除
                                </button>
                              )}
                            </div>
                          </div>

                          {dryRes && (
                            <div
                              style={{
                                fontSize: 12,
                                padding: "5px 9px",
                                borderRadius: 6,
                                background: dryRes.ok ? "var(--sf-ok-soft)" : "var(--sf-warn-soft)",
                                border: `1px solid ${dryRes.ok ? "var(--sf-ok-border)" : "var(--sf-warn-border)"}`,
                                color: dryRes.ok ? "var(--sf-ok)" : "var(--sf-warn)",
                              }}
                            >
                              策略干跑结果：{dryRes.text}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>新增执行器</strong>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <SfSelect
                      ariaLabel="执行器类型"
                      value={execKind}
                      options={EXECUTOR_KIND_OPTIONS}
                      onChange={setExecKind}
                      style={{ minWidth: 200 }}
                    />
                    <input
                      className="sf-input"
                      style={{ flex: 1, minWidth: 130 }}
                      value={execName}
                      onChange={(e) => setExecName(e.target.value)}
                      placeholder="显示名称"
                    />
                    <input
                      className="sf-input"
                      style={{ flex: 1, minWidth: 160 }}
                      value={execCmd}
                      onChange={(e) => setExecCmd(e.target.value)}
                      placeholder={execKind === "channel_webhook" ? "外部 Webhook 地址 (https://...)" : "本地可执行文件名（如 codex）"}
                    />
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyKey === "addExec" || !execName.trim()}
                      onClick={() => void addExecutor()}
                    >
                      新增
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* 3. Appearance & Light Touchpoints */}
          {group === "prefs" && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>界面主题</strong>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    默认实时同步 DSH 宿主的浅色与深色模式切换（自动持久化）。
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  {(["auto", "light", "dark"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`sf-btn ${props.themeMode === m ? "sf-btn-primary" : ""}`}
                      disabled={busyKey === "prefs"}
                      onClick={() => void savePrefs({ themeMode: m })}
                    >
                      {m === "auto" ? "跟随宿主" : m === "light" ? "浅色" : "深色"}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>静默免打扰模式</strong>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    开启后仅保留导航角标提示，减少工作过程中的主动打断。
                  </div>
                </div>
                <button
                  type="button"
                  className={`sf-btn ${data?.prefs.quietMode ? "sf-btn-primary" : ""}`}
                  disabled={busyKey === "prefs"}
                  onClick={() => void savePrefs({ quietMode: !data?.prefs.quietMode })}
                >
                  {data?.prefs.quietMode ? "已开启" : "已关闭"}
                </button>
              </div>

              <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>基于个人偏好的自动代答（非工作线通用会话）</strong>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    默认关闭。开启后，仅当存在您已采纳且对 AI 可见的「个人偏好/长期规则」明确命中时才透明代答；项目工作线内的执行 BOT 提问则优先走各项目的「负责人现场代答」机制。
                  </div>
                </div>
                <button
                  type="button"
                  className={`sf-btn ${data?.prefs.autoAnswerQuestions ? "sf-btn-primary" : ""}`}
                  disabled={busyKey === "prefs"}
                  onClick={() => void savePrefs({ autoAnswerQuestions: !data?.prefs.autoAnswerQuestions })}
                >
                  {data?.prefs.autoAnswerQuestions ? "已开启" : "默认关闭"}
                </button>
              </div>
            </div>
          )}

          {/* 4. 100% Natural Chinese Security Policies & Immutable Audit */}
          {group === "security" && (
            <>
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div>
                    <strong style={{ fontSize: 14.5 }}>权限安全校验试算</strong>
                    <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                      实时验证某个成员尝试执行某项操作时，6 层安全策略会放行还是拦截（含外发人工审批门与身份防伪造校验）。
                    </div>
                  </div>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--sf-ink-2)", cursor: "pointer" }}>
                    <input type="checkbox" checked={showTechIds} onChange={(e) => setShowTechIds(e.target.checked)} />
                    显示底层技术编码
                  </label>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <SfSelect
                    ariaLabel="发起方身份类型"
                    value={testActorKind}
                    options={ACTOR_KIND_OPTIONS}
                    onChange={setTestActorKind}
                    style={{ minWidth: 145 }}
                  />
                  <input
                    className="sf-input"
                    style={{ width: 150 }}
                    value={testActorId}
                    onChange={(e) => setTestActorId(e.target.value)}
                    placeholder="成员名称或标识"
                  />
                  <SfSelect
                    ariaLabel="要校验的操作权限"
                    value={testCap}
                    options={CAPABILITY_OPTIONS}
                    onChange={setTestCap}
                    style={{ flex: 1, minWidth: 210 }}
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "evalPol"}
                    onClick={() => void evaluatePolicyTest()}
                  >
                    立即试算
                  </button>
                </div>
                {testResult && (
                  <div
                    style={{
                      padding: "8px 12px",
                      borderRadius: 8,
                      background: testResult.allowed ? "var(--sf-ok-soft)" : "var(--sf-danger-soft)",
                      border: `1px solid ${testResult.allowed ? "var(--sf-ok-border)" : "var(--sf-danger-border)"}`,
                      fontSize: 12.5,
                    }}
                  >
                    <strong>{testResult.allowed ? "允许放行" : "拦截拒绝"}</strong> ·{" "}
                    {POLICY_LAYER_ZH[testResult.layer] ?? testResult.layer}：{testResult.reason}
                  </div>
                )}
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <strong style={{ fontSize: 14.5 }}>现役权限授权规则（{data?.policies.length ?? 0} 条）</strong>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  <SfSelect
                    ariaLabel="授权对象类型"
                    value={polSubjectKind}
                    options={SUBJECT_KIND_OPTIONS}
                    onChange={setPolSubjectKind}
                    style={{ minWidth: 138 }}
                  />
                  <input
                    className="sf-input"
                    style={{ width: 115 }}
                    value={polSubjectId}
                    onChange={(e) => setPolSubjectId(e.target.value)}
                    placeholder="对象（* 表示全部）"
                  />
                  <SfSelect
                    ariaLabel="操作权限"
                    value={polCap}
                    options={CAPABILITY_OPTIONS}
                    onChange={setPolCap}
                    style={{ minWidth: 195 }}
                  />
                  <SfSelect
                    ariaLabel="允许或拒绝"
                    value={polEffect}
                    options={EFFECT_OPTIONS}
                    onChange={setPolEffect}
                    style={{ minWidth: 110 }}
                  />
                  <input
                    className="sf-input"
                    style={{ flex: 1, minWidth: 120 }}
                    value={polReason}
                    onChange={(e) => setPolReason(e.target.value)}
                    placeholder="备注原因（方便日后核查）"
                  />
                  <button type="button" className="sf-btn sf-btn-primary" disabled={busyKey === "addPol"} onClick={() => void addPolicy()}>
                    添加规则
                  </button>
                </div>

                <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240 }}>
                  {(data?.policies ?? []).map((p) => (
                    <div
                      key={p.policyId}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: 7,
                        background: "var(--sf-surface-subtle)",
                        border: "1px solid var(--sf-border)",
                        opacity: p.revokedAt ? 0.55 : 1,
                        fontSize: 12.5,
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <Badge tone={p.effect === "allow" ? "ok" : "danger"}>{EFFECT_ZH[p.effect] ?? p.effect}</Badge>
                          <span>{labelSubject(p.subjectKind, p.subjectId)}</span>
                          <span style={{ color: "var(--sf-ink-3)" }}>执行</span>
                          <strong>{labelCapability(p.capability)}</strong>
                          <span style={{ color: "var(--sf-ink-3)" }}>（{labelScope(p.scopeKind, p.scopeId)}）</span>
                        </div>
                        {p.reason && (
                          <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                            说明：{labelAuditReason(p.reason)}
                          </span>
                        )}
                        {showTechIds && (
                          <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                            {p.subjectKind}:{p.subjectId} → {p.capability} ({p.scopeKind}/{p.scopeId})
                          </span>
                        )}
                      </div>
                      {p.revokedAt ? (
                        <Badge tone="neutral">已吊销</Badge>
                      ) : (
                        <button
                          type="button"
                          className="sf-btn"
                          disabled={busyKey === `rev:${p.policyId}`}
                          onClick={() => void revokePolicy(p.policyId)}
                        >
                          吊销
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <strong style={{ fontSize: 14.5 }}>最近安全审计轨迹（不可篡改 · 四格留痕 · {data?.audits.length ?? 0} 条）</strong>
                <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 260 }}>
                  {(data?.audits ?? []).slice(0, 30).map((a) => (
                    <div
                      key={a.auditId}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                        fontSize: 12,
                        padding: "7px 10px",
                        borderRadius: 6,
                        background: "var(--sf-surface-subtle)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                          <Badge tone={a.decision === "allow" ? "ok" : "danger"}>{DECISION_ZH[a.decision] ?? a.decision}</Badge>
                          <span>执行者：{labelSubject(a.actorKind, a.actorId)}</span>
                          <strong>{labelCapability(a.action)}</strong>
                          <span style={{ color: "var(--sf-ink-3)" }}>· {labelAuditReason(a.reason)}</span>
                        </div>
                        <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", whiteSpace: "nowrap", flexShrink: 0 }}>
                          {a.ts.slice(0, 19).replace("T", " ")}
                        </span>
                      </div>
                      {(a.onBehalfOf || a.recordedBy || a.delegationRef || showTechIds) && (
                        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 11, color: "var(--sf-ink-3)" }}>
                          {a.onBehalfOf && <span>代签授权：{labelRequestedBy(a.onBehalfOf)}</span>}
                          {a.recordedBy && <span>留痕通道：{labelRecordedBy(a.recordedBy)}</span>}
                          {a.delegationRef && <span>授权凭据：{a.delegationRef}</span>}
                          {showTechIds && (
                            <span className="sf-mono">
                              [{a.actorKind}:{a.actorId} / {a.action}]
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}

          {/* 5. System Health & Online 3-DB Hot Backup */}
          {group === "health" && (
            <>
              <div className="sf-grid-3">
                {(["control", "memory", "corpus"] as const).map((dbKey) => {
                  const info = props.health?.databases[dbKey];
                  const labelMap = {
                    control: "控制与治理库",
                    memory: "记忆与知识库",
                    corpus: "历史语料档案库",
                  };
                  return (
                    <div key={dbKey} className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <strong style={{ fontSize: 13.5 }}>{labelMap[dbKey]}</strong>
                        <Badge tone={!info ? "neutral" : info.ok ? "ok" : "danger"}>
                          {!info ? "检测中" : info.ok ? "健康" : "异常"}
                        </Badge>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>
                        架构版本 v{info?.version ?? "?"} · 并发模式 {info?.journalMode?.toUpperCase() ?? "?"} ·{" "}
                        {info?.foreignKeys ? "外键约束已启用" : "外键未启用"}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{info?.detail ?? "等待读取…"}</div>
                    </div>
                  );
                })}
              </div>

              <div className="sf-grid-2">
                <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>数据完整性与防篡改核验</strong>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      onClick={props.onVerifyChain}
                      disabled={props.verifyingChain}
                    >
                      {props.verifyingChain ? "核验全量事件链…" : "全量哈希链核验"}
                    </button>
                  </div>
                  {props.doctorError ? (
                    <div
                      role="alert"
                      style={{
                        padding: "8px 10px",
                        borderRadius: 7,
                        background: "var(--sf-warn-soft)",
                        border: "1px solid var(--sf-warn-border)",
                        color: "var(--sf-warn)",
                        fontSize: 12.5,
                      }}
                    >
                      体检数据暂未就绪（{props.doctorError}），请点击右侧按钮重新核验。
                    </div>
                  ) : !props.doctor ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在读取数据完整性校验状态…</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
                      <div>
                        内容哈希校准：{" "}
                        <Badge tone={props.doctor.hashCaliber.ok ? "ok" : "danger"}>
                          {props.doctor.hashCaliber.ok ? "全部一致通过" : "检测到偏差"}
                        </Badge>
                      </div>
                      <div>
                        事件哈希链：{" "}
                        <Badge tone={props.doctor.eventChain.ok ? "ok" : "danger"}>
                          {props.doctor.eventChain.verified
                            ? `${props.doctor.eventChain.verified}/${props.doctor.eventChain.total} 全部通过`
                            : `共 ${props.doctor.eventChain.total} 条（点击右侧执行全量校验）`}
                        </Badge>
                      </div>
                      <div>
                        历史迁移回执：{" "}
                        <Badge tone={props.doctor.etlReceiptPresent ? "ok" : "neutral"}>
                          {props.doctor.etlReceiptPresent ? "已完整归档" : "全新数据目录"}
                        </Badge>
                      </div>
                    </div>
                  )}
                  <div className="sf-mono" style={{ color: "var(--sf-ink-3)", wordBreak: "break-all", fontSize: 11.5 }}>
                    数据路径：{props.health?.dataDir ?? "—"}
                  </div>
                </div>

                <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>三库在线热备份</strong>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyKey === "backup"}
                      onClick={() => void runHotBackup()}
                    >
                      {busyKey === "backup" ? "热备份中…" : "立即执行在线热备份"}
                    </button>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                    不停机原子快照三座数据库，并自动生成 SHA-256 完整性校验清单。
                  </div>
                  {(data?.backups ?? []).length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>暂无历史热备份快照。</div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 150 }}>
                      {data!.backups.slice(0, 6).map((b) => (
                        <div
                          key={b.backupId}
                          style={{
                            padding: "6px 9px",
                            borderRadius: 7,
                            background: "var(--sf-surface-subtle)",
                            fontSize: 12,
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <span>{b.createdAt.slice(0, 19).replace("T", " ")} 快照</span>
                          <span style={{ color: "var(--sf-ink-3)" }}>
                            {b.files.length} 库 · {formatBytes(b.files.reduce((s, f) => s + f.sizeBytes, 0))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ fontSize: 14 }}>DSH 宿主能力连通状态</strong>
                  <Badge tone={props.health?.toolsProbe.state === "ok" ? "ok" : "warn"}>
                    工具注册表：{props.health?.toolsProbe.state === "ok" ? `${props.health.toolsProbe.count} 个工具` : "独立预览模式"}
                  </Badge>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {(props.health?.hostServices ?? []).map((svc) => (
                    <Badge key={svc.name} tone={svc.present ? "ok" : "neutral"}>
                      <StatusDot tone={svc.present ? "ok" : "neutral"} />
                      <span>{HOST_SERVICE_ZH[svc.name] ?? svc.name}</span>
                    </Badge>
                  ))}
                </div>
              </div>
            </>
          )}

          {loading && !data && (
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在加载设置项…</div>
          )}
        </section>
      </div>
    </div>
  );
}
