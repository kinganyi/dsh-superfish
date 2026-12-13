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
  superfishApi,
  type BackupManifestDto,
  type CorpusAccessLogDto,
  type CorpusAdapterIdDto,
  type CorpusIngestTokenChannelKindDto,
  type CorpusIngestTokenDto,
  type CorpusStorageOverviewDto,
  type CreatedCorpusIngestTokenDto,
  type DeciderDto,
  type DoctorDto,
  type ExecutorDispatchResultDto,
  type ExecutorDto,
  type HealthDto,
  type LlmModelsCatalogDto,
  type ManagedStorageKindDto,
  type RelocationJobDto,
  type RelocationPreflightResultDto,
  type SettingsOverviewDto,
  type StorageLocationsOverviewDto,
  type StorageReconcileOverviewDto,
  type VaultMissingDocDto,
} from "../api.ts";
import { ModelPicker, resolveModelDisplayInfo } from "../components/ModelPicker.tsx";
import { Badge, ErrorBanner, SectionHeader, StatusDot } from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import {
  CORPUS_ADAPTER_STATE_META,
  CORPUS_PRIVACY_TIER_ZH,
  CORPUS_VOLUME_STATUS_META,
  DECISION_ZH,
  EFFECT_ZH,
  labelAuditReason,
  labelCapability,
  labelCorpusAccessAction,
  labelCorpusAdapter,
  labelCorpusChannelKind,
  labelDiskReconcileIssue,
  labelRecordedBy,
  labelRelocationPhase,
  labelRequestedBy,
  labelScope,
  labelScopeShort,
  labelSubject,
  POLICY_LAYER_ZH,
} from "../i18n-labels.ts";
import type { ThemeMode } from "../theme.ts";

type SettingsGroupId = "models" | "executors" | "storage" | "prefs" | "security" | "health";

const GROUPS: ReadonlyArray<{ readonly id: SettingsGroupId; readonly label: string; readonly desc: string }> = [
  { id: "models", label: "模型与并发", desc: "后台并发上限与按供应商分组的模型路由" },
  { id: "executors", label: "对外执行器与指挥", desc: "CLI 探测、策略干跑测试、外发人工审批与主脑预设" },
  { id: "storage", label: "存储与语料", desc: "托管目录迁移、四层分层水位、多宿主采集与外部令牌" },
  { id: "prefs", label: "外观与轻触点偏好", desc: "主题、静默免打扰与偏好自动代答" },
  { id: "security", label: "权限与安全审计", desc: "6 层策略试算、中文授权管理与四格留痕审计" },
  { id: "health", label: "系统健康与备份", desc: "三库状态、全量哈希链核验与分层在线热备份" },
];

const STORAGE_KIND_OPTIONS: readonly SfSelectOption<ManagedStorageKindDto>[] = [
  { value: "corpus", label: "迁移全域语料库", hint: "包含 L1 热库、L2 只读冷分卷与语料大对象" },
  { value: "vault", label: "迁移个人知识库", hint: "包含本地 Markdown 文档目录与版本锚点" },
];

const TOKEN_CHANNEL_OPTIONS: readonly SfSelectOption<CorpusIngestTokenChannelKindDto>[] = [
  { value: "protocol_bot", label: "协议接入 Bot", hint: "适合外部 Agent / 脚本通过 HTTP 上报对话" },
  { value: "im_channel", label: "IM 渠道桥接", hint: "适合飞书 / 企微 / 微信 / QQ Webhook 桥接" },
  { value: "cli_executor", label: "外部 CLI 执行器", hint: "适合外部 CLI 代理运行完自动回传语料" },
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parseDoctorDiagnostics(doctor: DoctorDto): {
  readonly fts: { readonly ok: boolean; readonly detail: string } | null;
  readonly degradedCount: number | null;
  readonly degradedDetail: string | null;
  readonly reconcileOk: boolean | null;
  readonly reconcileDetail: string | null;
  readonly freshnessDetail: string | null;
} {
  let fts: { readonly ok: boolean; readonly detail: string } | null = null;
  let degradedCount: number | null = typeof doctor.corpusDegradedCount === "number" ? doctor.corpusDegradedCount : null;
  let degradedDetail: string | null = null;
  let reconcileOk: boolean | null = null;
  let reconcileDetail: string | null = null;
  let freshnessDetail: string | null = null;

  for (const note of doctor.notes ?? []) {
    if (note.startsWith("corpusFtsIntegrity:")) {
      const rest = note.slice("corpusFtsIntegrity:".length).trim();
      const ok = rest.startsWith("ok");
      fts = { ok, detail: rest };
    } else if (note.startsWith("corpusDegradedCount=")) {
      const m = /^corpusDegradedCount=(\d+)/.exec(note);
      if (m) degradedCount = Number(m[1]);
      degradedDetail = note.replace(/^corpusDegradedCount=\d+\s*/, "").trim() || `检测到 ${degradedCount ?? 0} 条降级记录`;
    } else if (note.startsWith("storageReconcile:")) {
      const rest = note.slice("storageReconcile:".length).trim();
      reconcileOk = rest.startsWith("ok");
      reconcileDetail = rest;
    } else if (note.startsWith("corpusFreshness:")) {
      freshnessDetail = note.slice("corpusFreshness:".length).trim();
    }
  }
  if (!fts && typeof doctor.corpusFtsOk === "boolean") {
    fts = { ok: doctor.corpusFtsOk, detail: doctor.corpusFtsOk ? "正常" : "检测到索引不一致" };
  }
  return { fts, degradedCount, degradedDetail, reconcileOk, reconcileDetail, freshnessDetail };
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

  // Storage & Corpus v3 state
  const [storageInfo, setStorageInfo] = useState<StorageLocationsOverviewDto | null>(null);
  const [corpusInfo, setCorpusInfo] = useState<CorpusStorageOverviewDto | null>(null);
  const [reconcileInfo, setReconcileInfo] = useState<StorageReconcileOverviewDto | null>(null);
  const [tokens, setTokens] = useState<readonly CorpusIngestTokenDto[]>([]);
  const [accessLogs, setAccessLogs] = useState<readonly CorpusAccessLogDto[]>([]);
  const [storageLoading, setStorageLoading] = useState<boolean>(false);

  // Relocation form & active job
  const [relocateKind, setRelocateKind] = useState<ManagedStorageKindDto>("corpus");
  const [relocateTarget, setRelocateTarget] = useState<string>("");
  const [relocateCleanup, setRelocateCleanup] = useState<boolean>(false);
  const [preflightResult, setPreflightResult] = useState<RelocationPreflightResultDto | null>(null);
  const [activeRelocationJob, setActiveRelocationJob] = useState<RelocationJobDto | null>(null);

  // Vault self-heal & rebind form
  const [confirmDeleteVaultDocId, setConfirmDeleteVaultDocId] = useState<string | null>(null);
  const [rebindFingerprint, setRebindFingerprint] = useState<string>("");
  const [rebindNewPath, setRebindNewPath] = useState<string>("");

  // Tiering config form
  const [hotRetentionDaysInput, setHotRetentionDaysInput] = useState<string>("180");
  const [hotMaxMbInput, setHotMaxMbInput] = useState<string>("1536");
  const [toolRetentionDaysInput, setToolRetentionDaysInput] = useState<string>("90");
  const [includeReasoningInput, setIncludeReasoningInput] = useState<boolean>(false);

  // Adapter custom paths editing
  const [editingAdapterId, setEditingAdapterId] = useState<CorpusAdapterIdDto | null>(null);
  const [adapterCustomPathsText, setAdapterCustomPathsText] = useState<string>("");

  // External Bot token form & access logs fold
  const [tokenName, setTokenName] = useState<string>("");
  const [tokenChannelKind, setTokenChannelKind] = useState<CorpusIngestTokenChannelKindDto>("protocol_bot");
  const [tokenBotId, setTokenBotId] = useState<string>("");
  const [tokenAllowedHosts, setTokenAllowedHosts] = useState<string>("*");
  const [createdToken, setCreatedToken] = useState<CreatedCorpusIngestTokenDto | null>(null);
  const [copiedToken, setCopiedToken] = useState<boolean>(false);
  const [showAccessLogs, setShowAccessLogs] = useState<boolean>(false);

  const { onThemeModeChange, onOverviewChanged } = props;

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

  const loadStorageAndCorpus = useCallback(async () => {
    setStorageLoading(true);
    const [locRes, corpRes, tokRes, logRes] = await Promise.all([
      superfishApi.getStorageLocations(),
      superfishApi.getCorpusOverview(),
      superfishApi.listCorpusTokens(),
      superfishApi.listCorpusAccessLogs(60),
    ]);
    if (locRes.ok) {
      setStorageInfo(locRes.data);
      if (locRes.data.activeJob) {
        setActiveRelocationJob(locRes.data.activeJob);
      }
    }
    if (corpRes.ok) {
      setCorpusInfo(corpRes.data);
      setHotRetentionDaysInput(String(corpRes.data.tieringConfig.hotRetentionDays));
      setHotMaxMbInput(String(Math.max(16, Math.round(corpRes.data.tieringConfig.hotMaxBytes / (1024 * 1024)))));
      setToolRetentionDaysInput(String(corpRes.data.tieringConfig.toolSummaryRetentionDays));
      setIncludeReasoningInput(corpRes.data.tieringConfig.includeReasoning);
    }
    if (tokRes.ok) setTokens(tokRes.data);
    if (logRes.ok) setAccessLogs(logRes.data);
    if (!locRes.ok && !corpRes.ok) {
      setError({ code: locRes.code, message: `存储与语料信息读取失败：${locRes.message}` });
    }
    setStorageLoading(false);
  }, []);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (group === "storage") {
      void loadStorageAndCorpus();
    }
  }, [group, loadStorageAndCorpus]);

  // 1-second polling while a managed-storage relocation job is running
  const activeRelocId = activeRelocationJob?.status === "running" ? activeRelocationJob.jobId : null;
  useEffect(() => {
    if (!activeRelocId) return;
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const res = await superfishApi.getStorageRelocationJob(activeRelocId);
      if (cancelled || !res.ok) return;
      setActiveRelocationJob(res.data);
      if (res.data.status !== "running") {
        if (res.data.status === "done") {
          setNotice(
            `${res.data.kind === "corpus" ? "全域语料库" : "个人知识库"}整体迁移已完成并切换至新目录：${res.data.targetPath}`,
          );
          setPreflightResult(null);
        } else {
          setError({
            code: res.data.errorCode ?? "RELOCATION_FAILED",
            message: res.data.errorMessage ?? "整体迁移未完成，原有目录已安全保持不变。",
          });
        }
        await loadStorageAndCorpus();
        onOverviewChanged?.();
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeRelocId, loadStorageAndCorpus, onOverviewChanged]);

  // 1.5-second polling while gap backfill is running on the storage tab
  const backfillRunning = group === "storage" && corpusInfo?.backfill.running === true;
  useEffect(() => {
    if (!backfillRunning) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void superfishApi.getCorpusOverview().then((res) => {
        if (!cancelled && res.ok) setCorpusInfo(res.data);
      });
    }, 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [backfillRunning]);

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

  const runHotBackup = async (includeCorpus: boolean): Promise<void> => {
    const key = includeCorpus ? "backup:full" : "backup:fast";
    setBusyKey(key);
    setNotice(null);
    setError(null);
    const res = await superfishApi.runBackup({ includeCorpus, actor: "owner" });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    const total = res.data.files.reduce((s, f) => s + f.sizeBytes, 0);
    const skippedText =
      res.data.skippedDatabases && res.data.skippedDatabases.length > 0
        ? `；已跳过大库：${res.data.skippedDatabases.join("、")}`
        : "";
    const volCount = res.data.corpusVolumesSummary?.length ?? 0;
    const volText = volCount > 0 ? `；附带 ${volCount} 个冷分卷 SHA-256 校验摘要` : "";
    setNotice(
      `${includeCorpus ? "全量热备" : "快速热备"}已完成（备份 ${res.data.files.length} 个数据库，共 ${formatBytes(total)}${skippedText}${volText}）。`,
    );
    await loadSettings();
  };

  // ── Storage & Corpus v3 Handlers ───────────────────────────────────────────

  const runPreflightRelocation = async (): Promise<void> => {
    if (!relocateTarget.trim()) {
      setError({ code: "INVALID_PATH", message: "请先输入目标目录的绝对路径。" });
      return;
    }
    setBusyKey("reloc:preflight");
    setError(null);
    setNotice(null);
    const res = await superfishApi.preflightStorageRelocation({
      kind: relocateKind,
      targetPath: relocateTarget.trim(),
    });
    setBusyKey(null);
    if (!res.ok) {
      setPreflightResult(null);
      setError({ code: res.code, message: `迁移预检失败：${res.message}` });
      return;
    }
    setPreflightResult(res.data);
    if (res.data.ok) {
      setNotice(
        `预检通过：共 ${res.data.totalFiles} 个文件（${formatBytes(res.data.totalBytes)}），目标磁盘剩余 ${formatBytes(res.data.availableBytes)}，可安全启动整体迁移。`,
      );
    } else {
      setError({
        code: "PREFLIGHT_ISSUES",
        message: `预检未通过：${res.data.issues.join("；") || "请检查目标路径与磁盘空间"}`,
      });
    }
  };

  const startRelocation = async (): Promise<void> => {
    if (!relocateTarget.trim()) return;
    setBusyKey("reloc:start");
    setError(null);
    setNotice(null);
    const res = await superfishApi.startStorageRelocation({
      kind: relocateKind,
      targetPath: relocateTarget.trim(),
      cleanupSource: relocateCleanup,
      actor: "owner",
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `启动迁移失败：${res.message}` });
      return;
    }
    setActiveRelocationJob(res.data.job);
    setNotice(
      `已启动${relocateKind === "corpus" ? "全域语料库" : "个人知识库"}整体迁移任务，下方进度条将每秒实时刷新。`,
    );
  };

  const runDiskReconcile = async (): Promise<void> => {
    setBusyKey("storage:reconcile");
    setError(null);
    const res = await superfishApi.reconcileStorage();
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `盘面对账失败：${res.message}` });
      return;
    }
    setReconcileInfo(res.data);
    const missingRoot = res.data.report.issues.find((i) => i.code === "vault_root_missing");
    if (missingRoot && !rebindFingerprint) {
      setRebindFingerprint(missingRoot.targetId);
    }
    const issueCount = res.data.report.issues.length;
    setNotice(
      issueCount === 0
        ? "盘面对账完成：托管语料库、冷分卷与知识库目录均与磁盘完全一致。"
        : `盘面对账完成：共检出 ${issueCount} 项盘面差异（缺失知识库文档 ${res.data.missingVaultDocs.length} 篇、缺失冷分卷 ${res.data.report.corpusMissingVolumesCount} 个）。`,
    );
  };

  const handleRestoreVaultDoc = async (doc: VaultMissingDocDto): Promise<void> => {
    setBusyKey(`vault:restore:${doc.docId}`);
    setError(null);
    const res = await superfishApi.restoreMissingVaultDoc(doc.docId);
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `还原「${doc.title}」失败：${res.message}` });
      return;
    }
    setConfirmDeleteVaultDocId(null);
    setNotice(`已从历史快照 v${res.data.restoredVersion} 一键还原「${doc.title}」至 ${res.data.relPath}。`);
    await runDiskReconcile();
    onOverviewChanged?.();
  };

  const handleConfirmDeleteVaultDoc = async (doc: VaultMissingDocDto): Promise<void> => {
    setBusyKey(`vault:del:${doc.docId}`);
    setError(null);
    const res = await superfishApi.confirmDeleteMissingVaultDoc(doc.docId, "owner_confirmed_delete");
    setBusyKey(null);
    setConfirmDeleteVaultDocId(null);
    if (!res.ok) {
      setError({ code: res.code, message: `永久删除「${doc.title}」失败：${res.message}` });
      return;
    }
    setNotice(`已确认永久删除「${doc.title}」并登记防复活墓碑。`);
    await runDiskReconcile();
    onOverviewChanged?.();
  };

  const handleRebindVaultRoot = async (): Promise<void> => {
    if (!rebindFingerprint.trim() || !rebindNewPath.trim()) {
      setError({ code: "INVALID_PARAMS", message: "请填写待重绑的知识库根指纹与新目录绝对路径。" });
      return;
    }
    setBusyKey("vault:rebind");
    setError(null);
    const res = await superfishApi.rebindMissingVaultRoot({
      rootFingerprint: rebindFingerprint.trim(),
      newRootPath: rebindNewPath.trim(),
      actor: "owner",
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `重绑知识库目录失败：${res.message}` });
      return;
    }
    setRebindNewPath("");
    setNotice(`已将知识库根目录重新绑定至 ${res.data.newRootPath}，并完成盘面复检。`);
    await Promise.all([loadStorageAndCorpus(), runDiskReconcile()]);
    onOverviewChanged?.();
  };

  const saveTieringConfig = async (): Promise<void> => {
    setBusyKey("tiering:save");
    setError(null);
    const hotRetentionDays = Math.max(7, Math.min(3650, Math.trunc(Number(hotRetentionDaysInput) || 180)));
    const hotMaxMb = Math.max(16, Math.trunc(Number(hotMaxMbInput) || 1536));
    const toolSummaryRetentionDays = Math.max(1, Math.min(3650, Math.trunc(Number(toolRetentionDaysInput) || 90)));
    const res = await superfishApi.updateCorpusTiering({
      action: "save",
      hotRetentionDays,
      hotMaxBytes: hotMaxMb * 1024 * 1024,
      toolSummaryRetentionDays,
      includeReasoning: includeReasoningInput,
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `保存分层参数失败：${res.message}` });
      return;
    }
    setNotice(`四层存储分层策略已保存（热库保留 ${hotRetentionDays} 天 / 上限 ${hotMaxMb} MB / 工具摘要保留 ${toolSummaryRetentionDays} 天）。`);
    await loadStorageAndCorpus();
  };

  const runTieringAction = async (action: "fold_tools" | "roll_volume"): Promise<void> => {
    setBusyKey(`tiering:${action}`);
    setError(null);
    const res =
      action === "fold_tools"
        ? await superfishApi.updateCorpusTiering({
            action: "fold_tools",
            toolSummaryRetentionDays: Math.max(1, Math.trunc(Number(toolRetentionDaysInput) || 90)),
          })
        : await superfishApi.updateCorpusTiering({ action: "roll_volume", force: false });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `分层维护执行失败：${res.message}` });
      return;
    }
    if ("action" in res.data && res.data.action === "fold_tools") {
      setNotice(
        `已完成超期工具摘要折叠：压缩 ${res.data.result.segmentsDeleted} 条超期工具记录，更新 ${res.data.result.sessionsUpdated} 个会话统计。`,
      );
    } else if ("action" in res.data && res.data.action === "roll_volume") {
      const r = res.data.result;
      setNotice(
        r.rolled
          ? `已封存新的只读冷分卷「${r.volume?.label ?? r.volume?.fileName ?? ""}」：归档 ${r.sessionsMoved} 个会话、${r.segmentsMoved} 条对话段。`
          : `当前热库未达到归档条件，无需封卷（${r.reason}）。`,
      );
    }
    await loadStorageAndCorpus();
  };

  const triggerFullBackfill = async (adapterIds?: readonly CorpusAdapterIdDto[]): Promise<void> => {
    setBusyKey(adapterIds ? `backfill:${adapterIds[0]}` : "backfill:all");
    setError(null);
    const res = await superfishApi.triggerCorpusBackfill(adapterIds, { maxAgeDays: null });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `触发补采失败：${res.message}` });
      return;
    }
    setNotice(
      res.data.triggered
        ? "已触发后台限流全量补采，进度条将实时更新。"
        : res.data.skippedReason === "already_running"
          ? "后台补采已在运行中，请稍候查看实时进度。"
          : "补采检查完成。",
    );
    await loadStorageAndCorpus();
  };

  const toggleAdapterEnabled = async (adapterId: CorpusAdapterIdDto, enabled: boolean): Promise<void> => {
    setBusyKey(`adapter:toggle:${adapterId}`);
    setError(null);
    const res = await superfishApi.updateCorpusAdapter(adapterId, { enabled });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `更新适配器状态失败：${res.message}` });
      return;
    }
    setNotice(`已${enabled ? "启用" : "停用"}「${labelCorpusAdapter(adapterId)}」语料采集。`);
    await loadStorageAndCorpus();
  };

  const saveAdapterCustomPaths = async (adapterId: CorpusAdapterIdDto): Promise<void> => {
    setBusyKey(`adapter:paths:${adapterId}`);
    setError(null);
    const customPaths = adapterCustomPathsText
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await superfishApi.updateCorpusAdapter(adapterId, { customPaths });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `保存自定义路径失败：${res.message}` });
      return;
    }
    setEditingAdapterId(null);
    setAdapterCustomPathsText("");
    setNotice(`已保存「${labelCorpusAdapter(adapterId)}」自定义目录配置（共 ${customPaths.length} 个路径）。`);
    await loadStorageAndCorpus();
  };

  const handleCreateToken = async (): Promise<void> => {
    if (!tokenName.trim()) {
      setError({ code: "INVALID_TOKEN_NAME", message: "请填写外部接入令牌名称。" });
      return;
    }
    setBusyKey("token:create");
    setError(null);
    setCopiedToken(false);
    const allowedHosts = tokenAllowedHosts
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await superfishApi.createCorpusToken({
      name: tokenName.trim(),
      channelKind: tokenChannelKind,
      botId: tokenBotId.trim() || null,
      allowedHosts: allowedHosts.length > 0 ? allowedHosts : ["*"],
    });
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `签发接入令牌失败：${res.message}` });
      return;
    }
    setCreatedToken(res.data);
    setTokenName("");
    setTokenBotId("");
    setNotice(`已签发外部接入令牌「${res.data.name}」，请立即复制保存明文令牌（仅展示这一次）。`);
    await loadStorageAndCorpus();
  };

  const handleCopyPlainToken = async (plain: string): Promise<void> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(plain);
        setCopiedToken(true);
        return;
      }
    } catch {
      // ignore clipboard errors
    }
    setNotice("请手动选中上方明文令牌并复制。");
  };

  const handleRevokeToken = async (tokenId: string, name: string): Promise<void> => {
    setBusyKey(`token:revoke:${tokenId}`);
    setError(null);
    const res = await superfishApi.revokeCorpusToken(tokenId);
    setBusyKey(null);
    if (!res.ok) {
      setError({ code: res.code, message: `吊销令牌「${name}」失败：${res.message}` });
      return;
    }
    if (createdToken?.tokenId === tokenId) setCreatedToken(null);
    setNotice(`已吊销外部接入令牌「${name}」，后续请求将立即失效。`);
    await loadStorageAndCorpus();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <SectionHeader
        title="设置"
        subtitle="集中管理模型路由与并发、对外执行器与旗舰主脑、托管存储迁移与全域语料、界面偏好、安全审计及分层在线热备份。"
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

          {/* 3. Managed Storage Locations, Relocation, Tiering, Adapters & External Tokens */}
          {group === "storage" && (
            <>
              {/* Card 1: Managed Storage Locations, Relocation & Disk Self-Healing */}
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <div>
                    <strong style={{ fontSize: 14.5 }}>托管存储位置与整体迁移（语料库 + 知识库）</strong>
                    <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                      采用「预检 → 静默刷盘 → 流式复制 → SHA-256 逐字节校验 → 原子切换」六阶段闭环，失败自动回滚不丢数据。
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={storageLoading}
                      onClick={() => void loadStorageAndCorpus()}
                    >
                      {storageLoading ? "刷新中…" : "刷新状态"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyKey === "storage:reconcile"}
                      onClick={() => void runDiskReconcile()}
                    >
                      {busyKey === "storage:reconcile" ? "对账扫描中…" : "立即盘面对账（删文件/删分卷自愈）"}
                    </button>
                  </div>
                </div>

                {/* Current Managed Paths */}
                <div className="sf-grid-2">
                  <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <strong style={{ fontSize: 12.5 }}>全域语料托管目录</strong>
                      <Badge tone="accent">L1 热库 + L2 冷分卷</Badge>
                    </div>
                    <div className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
                      {storageInfo?.locations.corpusRoot ?? corpusInfo?.corpusRoot ?? "读取中…"}
                    </div>
                  </div>
                  <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 4 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <strong style={{ fontSize: 12.5 }}>个人知识库托管目录</strong>
                      <Badge tone="ok">标准 Markdown</Badge>
                    </div>
                    <div className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
                      {storageInfo?.locations.vaultRoot ?? "读取中…"}
                    </div>
                  </div>
                </div>

                {/* Relocation Controls */}
                <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  <strong style={{ fontSize: 13 }}>整体迁移到新目录</strong>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <SfSelect
                      ariaLabel="选择迁移对象"
                      value={relocateKind}
                      options={STORAGE_KIND_OPTIONS}
                      onChange={(val) => {
                        setRelocateKind(val);
                        setPreflightResult(null);
                      }}
                      style={{ minWidth: 175 }}
                    />
                    <input
                      className="sf-input sf-mono"
                      style={{ flex: 1, minWidth: 220 }}
                      value={relocateTarget}
                      onChange={(e) => {
                        setRelocateTarget(e.target.value);
                        setPreflightResult(null);
                      }}
                      placeholder="输入目标目录绝对路径（例如 /data/superfish-storage）"
                    />
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={busyKey === "reloc:preflight" || !relocateTarget.trim() || activeRelocationJob?.status === "running"}
                      onClick={() => void runPreflightRelocation()}
                    >
                      {busyKey === "reloc:preflight" ? "预检中…" : "先做预检"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyKey === "reloc:start" || !relocateTarget.trim() || activeRelocationJob?.status === "running"}
                      onClick={() => void startRelocation()}
                    >
                      {busyKey === "reloc:start" ? "启动中…" : "开始整体迁移"}
                    </button>
                  </div>

                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--sf-ink-2)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={relocateCleanup}
                      onChange={(e) => setRelocateCleanup(e.target.checked)}
                    />
                    校验通过后自动清理源目录（默认不勾选，保留旧目录副本更安全）
                  </label>

                  {/* Preflight Summary */}
                  {preflightResult && (
                    <div
                      style={{
                        padding: "9px 12px",
                        borderRadius: 8,
                        background: preflightResult.ok ? "var(--sf-ok-soft)" : "var(--sf-danger-soft)",
                        border: `1px solid ${preflightResult.ok ? "var(--sf-ok-border)" : "var(--sf-danger-border)"}`,
                        fontSize: 12.5,
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Badge tone={preflightResult.ok ? "ok" : "danger"}>
                          {preflightResult.ok ? "预检通过" : "预检存在阻断项"}
                        </Badge>
                        <span className="sf-num">
                          文件数：{preflightResult.totalFiles} · 总大小：{formatBytes(preflightResult.totalBytes)} · 需预留空间：{formatBytes(preflightResult.requiredBytes)} · 目标盘余量：{formatBytes(preflightResult.availableBytes)}
                        </span>
                      </div>
                      {preflightResult.targetNonEmpty && (
                        <div style={{ fontSize: 12, color: "var(--sf-warn)" }}>
                          提示：目标目录非空，迁移会仅覆盖同名目标文件并保留其他文件。
                        </div>
                      )}
                      {preflightResult.issues.length > 0 && (
                        <div style={{ fontSize: 12, color: "var(--sf-danger)" }}>
                          阻断原因：{preflightResult.issues.join("；")}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Active Relocation Live Progress Bar */}
                  {activeRelocationJob && (
                    <div
                      style={{
                        padding: "10px 12px",
                        borderRadius: 9,
                        background: activeRelocationJob.status === "running" ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                        border: `1px solid ${activeRelocationJob.status === "running" ? "var(--sf-accent-border)" : activeRelocationJob.status === "failed" ? "var(--sf-danger-border)" : "var(--sf-border)"}`,
                        display: "flex",
                        flexDirection: "column",
                        gap: 7,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13 }}>
                            {activeRelocationJob.kind === "corpus" ? "全域语料库迁移" : "个人知识库迁移"}
                          </strong>
                          <Badge tone={labelRelocationPhase(activeRelocationJob.phase).tone}>
                            {labelRelocationPhase(activeRelocationJob.phase).label}
                          </Badge>
                          <span className="sf-num" style={{ fontSize: 12.5, fontWeight: 600 }}>
                            {Math.min(100, Math.max(0, Math.round(activeRelocationJob.percent)))}%
                          </span>
                        </div>
                        {activeRelocationJob.status === "running" && (
                          <Badge tone="accent">实时刷新中 · 1s</Badge>
                        )}
                      </div>

                      <div style={{ height: 7, borderRadius: 999, background: "var(--sf-border)", overflow: "hidden" }}>
                        <div
                          style={{
                            height: "100%",
                            width: `${Math.min(100, Math.max(0, Math.round(activeRelocationJob.percent)))}%`,
                            borderRadius: 999,
                            background:
                              activeRelocationJob.status === "done"
                                ? "var(--sf-ok)"
                                : activeRelocationJob.status === "failed"
                                  ? "var(--sf-danger)"
                                  : "var(--sf-accent)",
                            transition: "width 240ms ease",
                          }}
                        />
                      </div>

                      <div className="sf-num" style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 12, color: "var(--sf-ink-2)" }}>
                        <span>
                          已迁移文件：{activeRelocationJob.copiedFiles} / {activeRelocationJob.totalFiles}（已校验 {activeRelocationJob.verifiedFiles}）
                        </span>
                        <span>
                          已迁移字节：{formatBytes(activeRelocationJob.copiedBytes)} / {formatBytes(activeRelocationJob.totalBytes)}
                        </span>
                      </div>

                      {activeRelocationJob.currentFile && (
                        <div className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          当前处理文件：{activeRelocationJob.currentFile}
                        </div>
                      )}

                      {activeRelocationJob.errorMessage && (
                        <div role="alert" style={{ fontSize: 12, color: "var(--sf-danger)" }}>
                          迁移异常：{activeRelocationJob.errorMessage}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Relocation History */}
                  {(storageInfo?.history.length ?? 0) > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                      <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                        历史迁移记录 ({storageInfo!.history.length})
                      </span>
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 140 }}>
                        {storageInfo!.history.slice(0, 8).map((job) => {
                          const ph = labelRelocationPhase(job.phase);
                          return (
                            <div
                              key={job.jobId}
                              style={{
                                padding: "6px 10px",
                                borderRadius: 7,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                fontSize: 12,
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: 8,
                                flexWrap: "wrap",
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                                <Badge tone={ph.tone}>{ph.label}</Badge>
                                <strong>{job.kind === "corpus" ? "语料库" : "知识库"}</strong>
                                <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis" }}>
                                  → {job.targetPath}
                                </span>
                              </div>
                              <span className="sf-num" style={{ fontSize: 11.5, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                                {job.totalFiles} 文件 · {formatBytes(job.totalBytes)} · {job.startedAt.slice(0, 16).replace("T", " ")}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Disk Reconciliation & 5-Scenario Self-Healing Results */}
                {reconcileInfo && (
                  <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13 }}>
                        盘面对账与 5 类自愈扫描结果（{reconcileInfo.report.checkedAt.slice(0, 19).replace("T", " ")}）
                      </strong>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <Badge tone={reconcileInfo.report.corpusHotPresent ? "ok" : "danger"}>
                          L1 热库：{reconcileInfo.report.corpusHotPresent ? "在位" : "缺失"}
                        </Badge>
                        <Badge tone={reconcileInfo.report.vaultRootPresent ? "ok" : "danger"}>
                          知识库目录：{reconcileInfo.report.vaultRootPresent ? "在位" : "缺失"}
                        </Badge>
                        <Badge tone={reconcileInfo.report.vaultMissingDocsCount > 0 ? "warn" : "ok"}>
                          缺失文档：{reconcileInfo.report.vaultMissingDocsCount}
                        </Badge>
                        <Badge tone={reconcileInfo.report.corpusMissingVolumesCount > 0 ? "warn" : "ok"}>
                          缺失冷分卷：{reconcileInfo.report.corpusMissingVolumesCount}
                        </Badge>
                        <Badge tone="neutral">
                          外部源已清理：{reconcileInfo.report.corpusDeletedSourcesCount}
                        </Badge>
                      </div>
                    </div>

                    {reconcileInfo.report.issues.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--sf-ok)" }}>
                        全部 5 类自愈探针检查通过，未发现磁盘缺失或损坏。
                      </div>
                    ) : (
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 220 }}>
                        {reconcileInfo.report.issues.map((iss) => {
                          const meta = labelDiskReconcileIssue(iss.code);
                          return (
                            <div
                              key={iss.issueId}
                              style={{
                                padding: "8px 10px",
                                borderRadius: 8,
                                background: "var(--sf-surface-subtle)",
                                border: "1px solid var(--sf-border)",
                                display: "flex",
                                flexDirection: "column",
                                gap: 3,
                                fontSize: 12,
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <Badge tone={meta.tone}>{meta.title}</Badge>
                                <span style={{ color: "var(--sf-ink-2)" }}>{iss.detail || meta.hint}</span>
                              </div>
                              <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                                路径：{iss.absPath || iss.relPath}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Missing Vault Docs One-Click Restore / Confirm Delete */}
                    {reconcileInfo.missingVaultDocs.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <strong style={{ fontSize: 12.5, color: "var(--sf-warn)" }}>
                          待处置缺失知识库文档（{reconcileInfo.missingVaultDocs.length} 篇）
                        </strong>
                        {reconcileInfo.missingVaultDocs.map((doc) => {
                          const confirming = confirmDeleteVaultDocId === doc.docId;
                          return (
                            <div
                              key={doc.docId}
                              style={{
                                padding: "8px 10px",
                                borderRadius: 8,
                                background: "var(--sf-warn-soft)",
                                border: "1px solid var(--sf-warn-border)",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "center",
                                gap: 8,
                                flexWrap: "wrap",
                              }}
                            >
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ fontSize: 12.5, fontWeight: 600 }}>{doc.title}（v{doc.currentVersion}）</div>
                                <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                                  {doc.relPath}
                                  {doc.missingSince ? ` · 缺失于 ${doc.missingSince.slice(0, 19).replace("T", " ")}` : ""}
                                </div>
                              </div>
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flexShrink: 0 }}>
                                <button
                                  type="button"
                                  className="sf-btn sf-btn-primary"
                                  disabled={!doc.hasSnapshot || busyKey === `vault:restore:${doc.docId}`}
                                  onClick={() => void handleRestoreVaultDoc(doc)}
                                >
                                  {busyKey === `vault:restore:${doc.docId}` ? "还原中…" : "从快照一键还原"}
                                </button>
                                {confirming ? (
                                  <>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-danger"
                                      disabled={busyKey === `vault:del:${doc.docId}`}
                                      onClick={() => void handleConfirmDeleteVaultDoc(doc)}
                                    >
                                      {busyKey === `vault:del:${doc.docId}` ? "删除中…" : "确认写墓碑删除"}
                                    </button>
                                    <button type="button" className="sf-btn" onClick={() => setConfirmDeleteVaultDocId(null)}>
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button type="button" className="sf-btn" onClick={() => setConfirmDeleteVaultDocId(doc.docId)}>
                                    确认永久删除（防复活）
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Vault Root Rebind Form (shown when root is missing or fingerprint is prefilled) */}
                    {(!reconcileInfo.report.vaultRootPresent
                      || reconcileInfo.report.issues.some((i) => i.code === "vault_root_missing")) && (
                      <div
                        style={{
                          padding: "10px 12px",
                          borderRadius: 8,
                          background: "var(--sf-danger-soft)",
                          border: "1px solid var(--sf-danger-border)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 8,
                        }}
                      >
                        <strong style={{ fontSize: 12.5, color: "var(--sf-danger)" }}>
                          知识库整目录缺失 · 重绑新路径
                        </strong>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          <input
                            className="sf-input sf-mono"
                            style={{ width: 210 }}
                            value={rebindFingerprint}
                            onChange={(e) => setRebindFingerprint(e.target.value)}
                            placeholder="知识库根指纹 (rootFingerprint)"
                          />
                          <input
                            className="sf-input sf-mono"
                            style={{ flex: 1, minWidth: 220 }}
                            value={rebindNewPath}
                            onChange={(e) => setRebindNewPath(e.target.value)}
                            placeholder="输入已存在的新知识库目录绝对路径"
                          />
                          <button
                            type="button"
                            className="sf-btn sf-btn-primary"
                            disabled={busyKey === "vault:rebind" || !rebindFingerprint.trim() || !rebindNewPath.trim()}
                            onClick={() => void handleRebindVaultRoot()}
                          >
                            {busyKey === "vault:rebind" ? "重绑中…" : "重绑新目录"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Card 2: 4-Tier Storage Tiering & Capacity Watermark */}
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div>
                    <strong style={{ fontSize: 14.5 }}>四层存储分层与容量水位</strong>
                    <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                      L1 活跃热库承载近期高频全文检索；超期工具摘要自动折叠统计；超出时间窗或水位后封存为 L2 只读冷分卷。
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={busyKey === "tiering:fold_tools"}
                      onClick={() => void runTieringAction("fold_tools")}
                    >
                      {busyKey === "tiering:fold_tools" ? "折叠中…" : "立即折叠超期工具摘要"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={busyKey === "tiering:roll_volume"}
                      onClick={() => void runTieringAction("roll_volume")}
                    >
                      {busyKey === "tiering:roll_volume" ? "封卷中…" : "立即归档冷分卷"}
                    </button>
                  </div>
                </div>

                {/* L1 Hot Volume Watermark Progress Bar */}
                {corpusInfo && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12.5 }}>
                      <span className="sf-num">
                        <strong>L1 热库体积：</strong>
                        {formatBytes(corpusInfo.hotDbBytes)} / {formatBytes(corpusInfo.hotMaxBytes)}（
                        {Math.min(100, Math.round(corpusInfo.hotUsageRatio * 100))}%）
                      </span>
                      <span className="sf-num" style={{ color: "var(--sf-ink-2)" }}>
                        对话段 <strong>{corpusInfo.dialogueSegments}</strong> · 工具摘要段{" "}
                        <strong>{corpusInfo.toolSummarySegments}</strong> · 总会话{" "}
                        <strong>{corpusInfo.totalSessions}</strong> · 墓碑{" "}
                        <strong>{corpusInfo.tombstonesCount}</strong>
                      </span>
                    </div>
                    <div style={{ height: 8, borderRadius: 999, background: "var(--sf-border)", overflow: "hidden" }}>
                      <div
                        style={{
                          height: "100%",
                          width: `${Math.min(100, Math.max(2, Math.round(corpusInfo.hotUsageRatio * 100)))}%`,
                          borderRadius: 999,
                          background:
                            corpusInfo.hotUsageRatio >= 0.9
                              ? "var(--sf-danger)"
                              : corpusInfo.hotUsageRatio >= 0.75
                                ? "var(--sf-warn)"
                                : "var(--sf-accent)",
                          transition: "width 240ms ease",
                        }}
                      />
                    </div>
                  </div>
                )}

                {/* Editable Tiering Parameters */}
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--sf-ink-2)" }}>
                    热库保留天数（默认 180）
                    <input
                      className="sf-input sf-num"
                      type="number"
                      min={7}
                      max={3650}
                      style={{ width: 145 }}
                      value={hotRetentionDaysInput}
                      onChange={(e) => setHotRetentionDaysInput(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--sf-ink-2)" }}>
                    热库容量上限 MB（默认 1536）
                    <input
                      className="sf-input sf-num"
                      type="number"
                      min={16}
                      style={{ width: 165 }}
                      value={hotMaxMbInput}
                      onChange={(e) => setHotMaxMbInput(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, color: "var(--sf-ink-2)" }}>
                    工具摘要保留天数（默认 90）
                    <input
                      className="sf-input sf-num"
                      type="number"
                      min={1}
                      max={3650}
                      style={{ width: 160 }}
                      value={toolRetentionDaysInput}
                      onChange={(e) => setToolRetentionDaysInput(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--sf-ink-2)", paddingBottom: 7, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={includeReasoningInput}
                      onChange={(e) => setIncludeReasoningInput(e.target.checked)}
                    />
                    收录模型思考过程（默认关）
                  </label>
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "tiering:save"}
                    onClick={() => void saveTieringConfig()}
                  >
                    {busyKey === "tiering:save" ? "保存中…" : "保存分层策略"}
                  </button>
                </div>

                {/* L2 Read-Only Cold Volumes List */}
                <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>
                      L2 只读冷分卷清单（{corpusInfo?.coldVolumes.length ?? 0} 卷）
                    </strong>
                    {(corpusInfo?.missingVolumesCount ?? 0) > 0 && (
                      <Badge tone="warn">磁盘缺失 {corpusInfo!.missingVolumesCount} 卷（检索已自动降级跳过）</Badge>
                    )}
                  </div>
                  {!corpusInfo || corpusInfo.coldVolumes.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                      当前尚无已封存的 L2 只读冷分卷（所有历史对话均在 L1 热库中高速可用）。
                    </div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 190 }}>
                      {corpusInfo.coldVolumes.map((vol) => {
                        const st = CORPUS_VOLUME_STATUS_META[vol.status] ?? { label: vol.status, tone: "neutral" as const };
                        return (
                          <div
                            key={vol.volumeId}
                            style={{
                              padding: "8px 10px",
                              borderRadius: 8,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 10,
                              flexWrap: "wrap",
                              fontSize: 12,
                            }}
                          >
                            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <strong>{vol.label || vol.fileName}</strong>
                                <Badge tone={st.tone}>{st.label}</Badge>
                                <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>{vol.fileName}</span>
                              </div>
                              <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                                时间窗：{vol.minOccurredAt ? vol.minOccurredAt.slice(0, 10) : "—"} ~ {vol.maxOccurredAt ? vol.maxOccurredAt.slice(0, 10) : "—"}
                                {" · "}封卷于 {vol.sealedAt.slice(0, 16).replace("T", " ")}
                              </div>
                            </div>
                            <span className="sf-num" style={{ color: "var(--sf-ink-2)", whiteSpace: "nowrap" }}>
                              {vol.sessionCount} 会话 · {vol.segmentCount} 段 · {formatBytes(vol.sizeBytes)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {/* Card 3: 5 Active Host Adapters & Gap Backfill */}
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div>
                    <strong style={{ fontSize: 14.5 }}>多宿主实时采集与断层补采</strong>
                    <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                      统一收录 DSH、WorkBuddy、Antigravity、ZCode、Codex 与 Claude Code 对话流，独立线程批量写入不卡主进程。
                    </div>
                  </div>
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "backfill:all" || corpusInfo?.backfill.running === true}
                    onClick={() => void triggerFullBackfill()}
                  >
                    {busyKey === "backfill:all" || corpusInfo?.backfill.running ? "全量补采运行中…" : "立即全量补采"}
                  </button>
                </div>

                {/* Backfill Progress Bar */}
                {corpusInfo && (
                  <div
                    style={{
                      padding: "9px 12px",
                      borderRadius: 8,
                      background: corpusInfo.backfill.running ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                      border: `1px solid ${corpusInfo.backfill.running ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <Badge tone={corpusInfo.backfill.running ? "accent" : "ok"}>
                          {corpusInfo.backfill.running ? "后台限流补采中" : "补采调度器就绪"}
                        </Badge>
                        <span className="sf-num">
                          已扫描文件 {corpusInfo.backfill.processedFiles} / {corpusInfo.backfill.totalFiles} · 本轮新增 {corpusInfo.backfill.totalSegmentsAdded} 段
                        </span>
                      </div>
                      {corpusInfo.backfill.lastCompletedAt && (
                        <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                          上次完成：{corpusInfo.backfill.lastCompletedAt.slice(0, 19).replace("T", " ")}
                        </span>
                      )}
                    </div>
                    {corpusInfo.backfill.running && corpusInfo.backfill.totalFiles > 0 && (
                      <div style={{ height: 6, borderRadius: 999, background: "var(--sf-border)", overflow: "hidden" }}>
                        <div
                          style={{
                            height: "100%",
                            width: `${Math.min(100, Math.round((corpusInfo.backfill.processedFiles / Math.max(1, corpusInfo.backfill.totalFiles)) * 100))}%`,
                            borderRadius: 999,
                            background: "var(--sf-accent)",
                            transition: "width 240ms ease",
                          }}
                        />
                      </div>
                    )}
                    {corpusInfo.backfill.currentFile && (
                      <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {corpusInfo.backfill.currentAdapter ? `${labelCorpusAdapter(corpusInfo.backfill.currentAdapter)} · ` : ""}
                        {corpusInfo.backfill.currentFile}
                      </div>
                    )}
                    {corpusInfo.backfill.lastError && (
                      <div style={{ fontSize: 11.5, color: "var(--sf-danger)" }}>
                        最近错误：{corpusInfo.backfill.lastError}
                      </div>
                    )}
                  </div>
                )}

                {/* Adapters List */}
                {!corpusInfo || corpusInfo.adapters.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    暂未检测到已挂载的语料采集适配器。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {corpusInfo.adapters.map((a) => {
                      const st = CORPUS_ADAPTER_STATE_META[a.status] ?? { label: a.status, tone: "neutral" as const };
                      const isEditingPath = editingAdapterId === a.adapterId;
                      return (
                        <div
                          key={a.adapterId}
                          style={{
                            padding: "10px 12px",
                            borderRadius: 9,
                            background: "var(--sf-surface-subtle)",
                            border: "1px solid var(--sf-border)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                              <strong style={{ fontSize: 13 }}>{labelCorpusAdapter(a.adapterId)}</strong>
                              <Badge tone="neutral">{labelCorpusChannelKind(a.channelKind)}</Badge>
                              <Badge tone={a.enabled ? st.tone : "neutral"}>
                                {a.enabled ? st.label : "已停用"}
                              </Badge>
                              {a.degradedCount > 0 && (
                                <Badge tone="warn">降级 {a.degradedCount} 条</Badge>
                              )}
                            </div>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                              <button
                                type="button"
                                className="sf-btn"
                                style={{ fontSize: 11.5, padding: "3px 8px" }}
                                disabled={busyKey === `backfill:${a.adapterId}` || corpusInfo.backfill.running}
                                onClick={() => void triggerFullBackfill([a.adapterId])}
                              >
                                单独补采
                              </button>
                              <button
                                type="button"
                                className="sf-btn"
                                style={{ fontSize: 11.5, padding: "3px 8px" }}
                                onClick={() => {
                                  if (isEditingPath) {
                                    setEditingAdapterId(null);
                                  } else {
                                    setEditingAdapterId(a.adapterId);
                                    setAdapterCustomPathsText(a.detectedPaths.join("\n"));
                                  }
                                }}
                              >
                                {isEditingPath ? "收起路径配置" : "自定义路径"}
                              </button>
                              <button
                                type="button"
                                className={`sf-btn ${a.enabled ? "" : "sf-btn-primary"}`}
                                style={{ fontSize: 11.5, padding: "3px 8px" }}
                                disabled={busyKey === `adapter:toggle:${a.adapterId}`}
                                onClick={() => void toggleAdapterEnabled(a.adapterId, !a.enabled)}
                              >
                                {a.enabled ? "停用" : "启用"}
                              </button>
                            </div>
                          </div>

                          <div className="sf-num" style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12, color: "var(--sf-ink-2)" }}>
                            <span>已追踪会话：{a.sessionsTracked}</span>
                            <span>已入库段数：{a.segmentsIngested}</span>
                            <span>最近同步：{a.lastSyncAt ? a.lastSyncAt.slice(0, 19).replace("T", " ") : "尚未同步"}</span>
                          </div>

                          <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                            探测路径：{a.detectedPaths.length > 0 ? a.detectedPaths.join("；") : "未探测到默认日志目录"}
                          </div>

                          {a.lastError && (
                            <div style={{ fontSize: 11.5, color: "var(--sf-danger)" }}>
                              最近异常：{a.lastError}
                            </div>
                          )}

                          {isEditingPath && (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
                              <textarea
                                className="sf-textarea"
                                rows={2}
                                value={adapterCustomPathsText}
                                onChange={(e) => setAdapterCustomPathsText(e.target.value)}
                                placeholder="每行或逗号分隔一个日志目录绝对路径，留空恢复自动探测"
                              />
                              <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                                <button type="button" className="sf-btn" onClick={() => setEditingAdapterId(null)}>
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="sf-btn sf-btn-primary"
                                  disabled={busyKey === `adapter:paths:${a.adapterId}`}
                                  onClick={() => void saveAdapterCustomPaths(a.adapterId)}
                                >
                                  {busyKey === `adapter:paths:${a.adapterId}` ? "保存中…" : "保存自定义路径"}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Card 4: External Bot Tokens & Privacy Access Audit */}
              <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 14.5 }}>外部 Bot 接入令牌与隐私供数留痕</strong>
                  <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                    为外部协议 Bot、CLI 执行器或 IM 渠道签发只落盘哈希的 Bearer 收录令牌，并对所有语料供数逐笔审计留痕。
                  </div>
                </div>

                {/* New Token Composer */}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <input
                    className="sf-input"
                    style={{ flex: 1, minWidth: 150 }}
                    value={tokenName}
                    onChange={(e) => setTokenName(e.target.value)}
                    placeholder="令牌名称（如 飞书桥接 Bot）"
                  />
                  <SfSelect
                    ariaLabel="令牌通道类型"
                    value={tokenChannelKind}
                    options={TOKEN_CHANNEL_OPTIONS}
                    onChange={setTokenChannelKind}
                    style={{ minWidth: 160 }}
                  />
                  <input
                    className="sf-input"
                    style={{ width: 150 }}
                    value={tokenAllowedHosts}
                    onChange={(e) => setTokenAllowedHosts(e.target.value)}
                    placeholder="允许宿主（* 或 im:feishu）"
                  />
                  <input
                    className="sf-input"
                    style={{ width: 135 }}
                    value={tokenBotId}
                    onChange={(e) => setTokenBotId(e.target.value)}
                    placeholder="绑定 BOT ID（可选）"
                  />
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyKey === "token:create" || !tokenName.trim()}
                    onClick={() => void handleCreateToken()}
                  >
                    {busyKey === "token:create" ? "签发中…" : "新建接入令牌"}
                  </button>
                </div>

                {/* One-time Plaintext Token Display */}
                {createdToken && (
                  <div
                    style={{
                      padding: "11px 13px",
                      borderRadius: 9,
                      background: "var(--sf-ok-soft)",
                      border: "1px solid var(--sf-ok-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <strong style={{ fontSize: 13, color: "var(--sf-ok)" }}>
                        一次性明文令牌（请立即复制，刷新后不再显示）
                      </strong>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          type="button"
                          className="sf-btn sf-btn-primary"
                          style={{ fontSize: 11.5, padding: "3px 9px" }}
                          onClick={() => void handleCopyPlainToken(createdToken.plainToken)}
                        >
                          {copiedToken ? "已复制" : "一键复制令牌"}
                        </button>
                        <button
                          type="button"
                          className="sf-btn"
                          style={{ fontSize: 11.5, padding: "3px 8px" }}
                          onClick={() => setCreatedToken(null)}
                        >
                          我已保存，收起
                        </button>
                      </div>
                    </div>
                    <div
                      className="sf-mono"
                      style={{
                        padding: "7px 10px",
                        borderRadius: 6,
                        background: "var(--sf-surface)",
                        border: "1px solid var(--sf-border)",
                        wordBreak: "break-all",
                        userSelect: "all",
                      }}
                    >
                      {createdToken.plainToken}
                    </div>
                    <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-2)", lineHeight: 1.55 }}>
                      <div>协议上报：POST /superfish/api/corpus/ingest（Header: Authorization: Bearer &lt;令牌&gt;）</div>
                      <div>IM 桥接：POST /superfish/api/corpus/im-webhook/feishu（支持 feishu / wecom / weixin / qq）</div>
                    </div>
                  </div>
                )}

                {/* Issued Tokens List */}
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <strong style={{ fontSize: 13 }}>已签发令牌 ({tokens.length})</strong>
                  {tokens.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                      尚未签发任何外部 Bot / IM 接入令牌。
                    </div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 200 }}>
                      {tokens.map((tok) => {
                        const revoked = Boolean(tok.revokedAt) || !tok.enabled;
                        return (
                          <div
                            key={tok.tokenId}
                            style={{
                              padding: "8px 10px",
                              borderRadius: 8,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                              opacity: revoked ? 0.58 : 1,
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 8,
                              flexWrap: "wrap",
                              fontSize: 12,
                            }}
                          >
                            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <strong>{tok.name}</strong>
                                <Badge tone="neutral">{labelCorpusChannelKind(tok.channelKind)}</Badge>
                                <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>{tok.tokenPrefix}…</span>
                                {revoked ? <Badge tone="danger">已吊销</Badge> : <Badge tone="ok">生效中</Badge>}
                              </div>
                              <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                                允许宿主：{tok.allowedHosts.join(", ") || "*"}
                                {tok.botId ? ` · 绑定 BOT：${tok.botId}` : ""}
                                {" · "}最近使用：{tok.lastUsedAt ? tok.lastUsedAt.slice(0, 19).replace("T", " ") : "尚未使用"}
                              </div>
                            </div>
                            {!revoked && (
                              <button
                                type="button"
                                className="sf-btn"
                                disabled={busyKey === `token:revoke:${tok.tokenId}`}
                                onClick={() => void handleRevokeToken(tok.tokenId, tok.name)}
                              >
                                {busyKey === `token:revoke:${tok.tokenId}` ? "吊销中…" : "吊销"}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Collapsible Corpus Access Audit Log */}
                <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 13 }}>
                      面向 BOT 的语料供数与隐私留痕（最近 {accessLogs.length} 条）
                    </strong>
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ fontSize: 11.5, padding: "3px 9px" }}
                      onClick={() => setShowAccessLogs((v) => !v)}
                    >
                      {showAccessLogs ? "收起留痕" : "展开查看留痕"}
                    </button>
                  </div>
                  {showAccessLogs && (
                    accessLogs.length === 0 ? (
                      <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                        暂无面向 BOT 的语料读取或上报留痕记录。
                      </div>
                    ) : (
                      <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 240 }}>
                        {accessLogs.map((log) => (
                          <div
                            key={log.accessId}
                            style={{
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "var(--sf-surface-subtle)",
                              border: "1px solid var(--sf-border)",
                              fontSize: 12,
                              display: "flex",
                              flexDirection: "column",
                              gap: 2,
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <Badge tone={log.decision === "allow" ? "ok" : "danger"}>
                                  {DECISION_ZH[log.decision] ?? log.decision}
                                </Badge>
                                <Badge tone="accent">{labelCorpusAccessAction(log.action)}</Badge>
                                <Badge tone={log.privacyTier === "owner_private" ? "warn" : "neutral"}>
                                  {CORPUS_PRIVACY_TIER_ZH[log.privacyTier] ?? log.privacyTier}
                                </Badge>
                                <span>{labelSubject(log.actorKind, log.actorId)}</span>
                              </div>
                              <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                                {log.createdAt.slice(0, 19).replace("T", " ")}
                              </span>
                            </div>
                            <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                              目标：{log.targetRef}{log.reason ? ` · ${log.reason}` : ""}
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  )}
                </div>
              </div>
            </>
          )}

          {/* 4. Appearance & Light Touchpoints */}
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

          {/* 6. System Health & Tiered Online Hot Backup */}
          {group === "health" && (() => {
            const doctorDiag = props.doctor ? parseDoctorDiagnostics(props.doctor) : null;
            return (
            <>
              <div className="sf-grid-3">
                {(["control", "memory", "corpus"] as const).map((dbKey) => {
                  const info = props.health?.databases[dbKey];
                  const labelMap = {
                    control: "控制与治理库",
                    memory: "记忆与知识库",
                    corpus: "全域语料热库",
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
                      {doctorDiag?.fts && (
                        <div>
                          语料 FTS5 全文索引：{" "}
                          <Badge tone={doctorDiag.fts.ok ? "ok" : "danger"}>
                            {doctorDiag.fts.ok ? "完整性正常" : "检测到索引异常"}
                          </Badge>
                        </div>
                      )}
                      <div>
                        语料降级/截断记录：{" "}
                        <Badge tone={(doctorDiag?.degradedCount ?? 0) > 0 ? "warn" : "ok"}>
                          {(doctorDiag?.degradedCount ?? 0) > 0
                            ? `${doctorDiag!.degradedCount} 条降级记录`
                            : "零降级记录"}
                        </Badge>
                      </div>
                      {doctorDiag?.reconcileOk !== null && doctorDiag && (
                        <div>
                          托管存储盘面自愈：{" "}
                          <Badge tone={doctorDiag.reconcileOk ? "ok" : "warn"}>
                            {doctorDiag.reconcileOk ? "盘面一致" : "发现盘面差异（详见存储与语料）"}
                          </Badge>
                        </div>
                      )}
                      <div>
                        历史迁移回执：{" "}
                        <Badge tone={props.doctor.etlReceiptPresent ? "ok" : "neutral"}>
                          {props.doctor.etlReceiptPresent ? "已完整归档" : "全新数据目录"}
                        </Badge>
                      </div>
                      {doctorDiag?.reconcileDetail && !doctorDiag.reconcileOk && (
                        <div style={{ fontSize: 11.5, color: "var(--sf-warn)" }}>
                          盘面详情：{doctorDiag.reconcileDetail}
                        </div>
                      )}
                      {doctorDiag?.freshnessDetail && (
                        <div style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                          语料鲜度：{doctorDiag.freshnessDetail}
                        </div>
                      )}
                    </div>
                  )}
                  <div className="sf-mono" style={{ color: "var(--sf-ink-3)", wordBreak: "break-all", fontSize: 11.5 }}>
                    数据路径：{props.health?.dataDir ?? "—"}
                  </div>
                </div>

                <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 14 }}>分层在线热备份</strong>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        disabled={busyKey === "backup:fast" || busyKey === "backup:full"}
                        onClick={() => void runHotBackup(false)}
                      >
                        {busyKey === "backup:fast" ? "快速热备中…" : "快速热备（控制+记忆，秒级）"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={busyKey === "backup:fast" || busyKey === "backup:full"}
                        onClick={() => void runHotBackup(true)}
                      >
                        {busyKey === "backup:full" ? "全量热备中…" : "全量热备（含语料热库）"}
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                    日常推荐「快速热备」秒级保护控制库与记忆库（自动附带 L2 冷分卷 SHA-256 校验清单）；大改前可选「全量热备」连同全域语料热库一并快照。
                  </div>
                  {(data?.backups ?? []).length === 0 ? (
                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>暂无历史热备份快照。</div>
                  ) : (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 190 }}>
                      {data!.backups.slice(0, 6).map((b) => {
                        const isFast = b.mode === "fast" || b.includeCorpus === false;
                        const volCount = b.corpusVolumesSummary?.length ?? 0;
                        const missingVols = (b.corpusVolumesSummary ?? []).filter((v) => v.status === "missing").length;
                        return (
                          <div
                            key={b.backupId}
                            style={{
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "var(--sf-surface-subtle)",
                              fontSize: 12,
                              display: "flex",
                              flexDirection: "column",
                              gap: 3,
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                <Badge tone={isFast ? "accent" : "ok"}>{isFast ? "快速热备" : "全量热备"}</Badge>
                                <span>{b.createdAt.slice(0, 19).replace("T", " ")} 快照</span>
                              </div>
                              <span className="sf-num" style={{ color: "var(--sf-ink-3)" }}>
                                {b.files.length} 库 · {formatBytes(b.files.reduce((s, f) => s + f.sizeBytes, 0))}
                              </span>
                            </div>
                            {((b.skippedDatabases && b.skippedDatabases.length > 0) || volCount > 0) && (
                              <div style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                                {b.skippedDatabases && b.skippedDatabases.length > 0
                                  ? `已跳过大库：${b.skippedDatabases.join("、")}`
                                  : ""}
                                {b.skippedDatabases && b.skippedDatabases.length > 0 && volCount > 0 ? " · " : ""}
                                {volCount > 0
                                  ? `冷分卷校验摘要：${volCount} 卷${missingVols > 0 ? `（缺失 ${missingVols} 卷）` : "（全部在位）"}`
                                  : ""}
                              </div>
                            )}
                          </div>
                        );
                      })}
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
            );
          })()}

          {loading && !data && (
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在加载设置项…</div>
          )}
        </section>
      </div>
    </div>
  );
}
