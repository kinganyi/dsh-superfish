/**
 * SuperFish v2.3 `进化` Tab — Focused DecisionHub, Risk-Tiered Queues & Resumable Analysis Engine.
 *
 * v2.3 Hardening Upgrades:
 *  - Zero native dropdown controls (100% `<SfSelect>`).
 *  - Accurate `admission` 2-hop provenance routing (eliminates 404 on unpublished proposals).
 *  - Overlay / `<SfSelect>` / IME composition guards on all global single-key shortcuts.
 *  - Complete Chinese background task status (`done`/`parked`/`running`/`queued`/`failed`/`expired`),
 *    task kinds (including `taste_distill`), park reasons, and requester labels — zero raw tool names.
 *  - Zero silent error swallowing on worker tick and all proposal actions.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  superfishApi,
  type AiTaskDto,
  type AnalysisBatchDto,
  type AnalysisGroupKindDto,
  type AnalysisOverviewDto,
  type CorpusStorageOverviewDto,
  type DecisionProposalDto,
  type EvolutionInboxDto,
  type OverviewDto,
} from "../api.ts";
import {
  Badge,
  ErrorBanner,
  LinearProgressBar,
  MetricCard,
  NoticeBanner,
  SectionHeader,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { CorpusBackfillBanner } from "../components/managed-storage/CorpusBackfillBanner.tsx";
import { usePolling } from "../hooks/usePolling.ts";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import {
  AI_TASK_STATUS_META,
  ANALYSIS_GROUP_ZH,
  ANALYSIS_PHASE_META,
  labelAiTaskKind,
  labelParkReason,
  labelRequestedBy,
  labelScopeShort,
  MEMORY_KIND_LONG_ZH,
  RISK_META,
  SIGNAL_KIND_LABELS,
} from "../i18n-labels.ts";
import { formatIso } from "../utils/format.ts";
import { createEnterHandler, isImeComposing } from "../utils/keyboard.ts";

const KIND_OPTIONS: readonly SfSelectOption<"rule" | "lesson" | "procedure" | "preference">[] = [
  { value: "lesson", label: `${MEMORY_KIND_LONG_ZH.lesson}（低风险）` },
  { value: "preference", label: `${MEMORY_KIND_LONG_ZH.preference}（低风险）` },
  { value: "rule", label: `${MEMORY_KIND_LONG_ZH.rule}（中风险）` },
  { value: "procedure", label: `${MEMORY_KIND_LONG_ZH.procedure}（中风险）` },
];

const CORPUS_ORDER_OPTIONS: readonly SfSelectOption<"newest" | "oldest">[] = [
  { value: "newest", label: "最新对话优先（默认）", hint: "优先筛查刚收录的近期对话" },
  { value: "oldest", label: "历史存量续跑", hint: "从较早未筛查的历史对话续跑" },
];

const REJECT_PRESETS = [
  "表述过于宽泛，缺乏具体边界",
  "与我当前的个人工作习惯不符",
  "仅属一次性个案，不适合固化为长期经验",
  "与现有经验重复或已过时",
];

function countChangedUnits(origTitle: string, origBody: string, nextTitle: string, nextBody: string): number {
  let count = origTitle.trim() !== nextTitle.trim() ? 1 : 0;
  const a = origBody.replace(/\r\n/g, "\n").split("\n");
  const b = nextBody.replace(/\r\n/g, "\n").split("\n");
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    if ((a[i] ?? "").trim() !== (b[i] ?? "").trim()) count += 1;
  }
  return count;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function resolveProposalProvenance(p: DecisionProposalDto): { readonly kind: string; readonly id: string } {
  const rawKind = p.storyCard.provenanceKind;
  const rawId = p.storyCard.provenanceId || p.proposalId;
  if (rawKind === "admission" || rawId.startsWith("adm_")) {
    return { kind: "admission", id: rawId };
  }
  if (rawKind === "memory" && !p.publishedEntryId) {
    return { kind: "admission", id: p.proposalId };
  }
  return { kind: rawKind, id: rawId };
}

export function EvolutionPage(props: {
  /** Keep-Alive gate: while hidden no polling / shortcut / hidden fetch runs. */
  readonly isActive?: boolean;
  readonly hasOpenOverlay?: boolean;
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const isActive = props.isActive !== false;
  const [corpusOrder, setCorpusOrder] = useState<"newest" | "oldest">("newest");
  const [includeSubagents, setIncludeSubagents] = useState<boolean>(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Risk filter & focus
  const [riskFilter, setRiskFilter] = useState<"all" | "medium" | "low">("all");
  const [focusIdx, setFocusIdx] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  // Folded drawers
  const [showBrewing, setShowBrewing] = useState(false);
  const [showSignals, setShowSignals] = useState(false);
  const [showComposer, setShowComposer] = useState(false);
  const [newScope, setNewScope] = useState("");
  const [newKind, setNewKind] = useState<"rule" | "lesson" | "procedure" | "preference">("lesson");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [ticking, setTicking] = useState(false);
  const [lastPulledBatch, setLastPulledBatch] = useState<{
    readonly batch: AnalysisBatchDto;
    readonly items: ReadonlyArray<Record<string, unknown>>;
    readonly running?: boolean;
  } | null>(null);

  // ── Critical path: ONE request on first paint (`/evolution/inbox`) ──────────
  // Everything else (background tasks, corpus counters, global counts) is moved
  // behind the folded drawer, so a slow corpus scan can never freeze the page.
  const inboxQuery = useSwrSuperfish<EvolutionInboxDto>("/evolution/inbox", {
    enabled: isActive,
    staleTimeMs: 10_000,
    timeoutMs: 12_000,
  });
  const inbox = inboxQuery.data;
  const inboxError = inboxQuery.error;
  const mutateInbox = inboxQuery.mutate;
  const refreshInbox = inboxQuery.refresh;

  const analysis = inbox?.analysisOverview;
  const hasRunningBatch = useMemo(
    () => (analysis?.recentBatches ?? []).some((b) => b.status === "running"),
    [analysis],
  );
  /** Drawer state = the only reason to read tasks / corpus / system counters. */
  const drawerOpen = showBrewing || hasRunningBatch;

  const tasksQuery = useSwrSuperfish<readonly AiTaskDto[]>("/evolution/tasks", {
    enabled: isActive && drawerOpen,
    staleTimeMs: 15_000,
  });
  const corpusQuery = useSwrSuperfish<CorpusStorageOverviewDto>("/corpus/overview", {
    enabled: isActive && drawerOpen,
    staleTimeMs: 15_000,
  });
  // Shares the exact `/overview` entry the shell already hydrated (0 extra cost).
  const overviewQuery = useSwrSuperfish<OverviewDto>("/overview", {
    enabled: isActive && drawerOpen,
    staleTimeMs: 15_000,
  });

  const tasks = tasksQuery.data ?? [];
  const systemOverview = overviewQuery.data;
  const corpusOverview = corpusQuery.data;
  const corpusOverviewUpdatedAt = corpusQuery.ts || null;
  const isBackfillRunning = corpusOverview?.backfill.running === true;

  const refreshTasks = tasksQuery.refresh;
  const refreshCorpus = corpusQuery.refresh;
  const refreshOverview = overviewQuery.refresh;

  /** Refresh only what is actually on screen after a successful mutation. */
  const reloadAfterMutation = useCallback(async (): Promise<void> => {
    const jobs: Array<Promise<unknown>> = [refreshInbox()];
    if (drawerOpen) jobs.push(refreshTasks(), refreshCorpus(), refreshOverview());
    await Promise.all(jobs);
  }, [drawerOpen, refreshCorpus, refreshInbox, refreshOverview, refreshTasks]);

  // Keep the keyboard focus index inside the current ready list.
  useEffect(() => {
    const len = inbox?.ready.length ?? 0;
    setFocusIdx((prev) => (len === 0 ? 0 : Math.min(prev, len - 1)));
  }, [inbox?.ready.length]);

  const readyList = useMemo(() => {
    const all = inbox?.ready ?? [];
    if (riskFilter === "all") return all;
    return all.filter((p) => p.riskTier === riskFilter);
  }, [inbox?.ready, riskFilter]);

  const brewingList = inbox?.brewing ?? [];
  const highRiskApprovals = inbox?.highRiskApprovals ?? [];
  const focused: DecisionProposalDto | undefined = readyList[focusIdx];

  // Slim 1500ms poll: only the cheap `/analysis/overview`, merged in place.
  // The heavy `/evolution/inbox` is refreshed exactly once, when a batch stops.
  const pollRunningRef = useRef<boolean>(false);
  usePolling(
    async () => {
      if (!isActive) return;
      const ovRes = await fetchSuperfish<AnalysisOverviewDto>("/analysis/overview");
      if (ovRes.ok) {
        mutateInbox((prev) => (prev ? { ...prev, analysisOverview: ovRes.data } : prev));
        const runningNow = (ovRes.data.recentBatches ?? []).some((b) => b.status === "running");
        if (pollRunningRef.current && !runningNow) void refreshInbox();
        pollRunningRef.current = runningNow;
      }
      if (isBackfillRunning) void refreshCorpus();
    },
    { enabled: isActive && (hasRunningBatch || isBackfillRunning), intervalMs: 1500 },
  );

  const startEdit = useCallback((p: DecisionProposalDto) => {
    setRejectingId(null);
    setEditingId(p.proposalId);
    setEditTitle(p.title);
    setEditBody(p.body);
  }, []);

  const adoptCard = useCallback(
    async (p: DecisionProposalDto, useEdits: boolean) => {
      setBusyId(p.proposalId);
      setNotice(null);
      setError(null);
      const payload = useEdits
        ? { title: editTitle, body: editBody, note: "inline_edit_adopt", actor: "owner" }
        : { note: "direct_adopt", actor: "owner" };
      const res = await fetchSuperfish<{
        readonly publishedEntryId: string;
        readonly wasEdited: boolean;
        readonly distilledCaseId: string | null;
      }>(`/evolution/proposals/${encodeURIComponent(p.proposalId)}/adopt`, jsonRequestInit(payload));
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setEditingId(null);
      setRejectingId(null);
      setNotice(
        res.data.wasEdited
          ? "已按您的修订版采纳上线：原稿与定稿差异已客观留档，并已异步排队后台品味偏好剖析（剖析草稿需您确认后生效）。"
          : "已采纳上线，后续相关协作会自动参考这条经验。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    },
    [editBody, editTitle, props, reloadAfterMutation],
  );

  const rejectCard = useCallback(
    async (p: DecisionProposalDto, reasonText: string) => {
      setBusyId(p.proposalId);
      setNotice(null);
      setError(null);
      const res = await fetchSuperfish<{ readonly distilledCaseId: string | null }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/reject`,
        jsonRequestInit({ reason: reasonText.trim() || "不符合当前工作偏好", actor: "owner" }),
      );
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setRejectingId(null);
      setRejectReason("");
      setNotice("已拒绝，您的原因已静默沉淀为反例并调低同类提醒频率。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    },
    [props, reloadAfterMutation],
  );

  const snoozeCard = useCallback(
    async (p: DecisionProposalDto) => {
      setBusyId(p.proposalId);
      setNotice(null);
      setError(null);
      const res = await fetchSuperfish<{ readonly downgradeLevel: number }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/snooze`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "暂缓处理", actor: "owner" }),
        },
      );
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setEditingId(null);
      setRejectingId(null);
      // Immediately remove from Ready stream so double-click is impossible while refresh runs
      mutateInbox((prev) =>
        prev
          ? {
              ...prev,
              ready: prev.ready.filter((item) => item.proposalId !== p.proposalId),
              metrics: { ...prev.metrics, readyCount: Math.max(0, prev.metrics.readyCount - 1) },
            }
          : prev,
      );
      setNotice(
        res.data.downgradeLevel >= 2
          ? "已暂缓并收起至「后台酝酿与分析组」（该领域多次暂缓，已调低提醒频率），随时可恢复。"
          : "已暂缓并收起至「后台酝酿与分析组」，随时可恢复。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    },
    [props, reloadAfterMutation],
  );

  const decideHighRisk = async (approvalId: string, decision: "approved" | "rejected"): Promise<void> => {
    setBusyId(approvalId);
    setError(null);
    const res = await fetchSuperfish(`/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision, actor: "owner" }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNotice(decision === "approved" ? "高风险操作已由您独立确认放行并记入不可变审计。" : "已驳回该高风险操作请求。");
    await reloadAfterMutation();
    props.onOverviewChanged?.();
  };

  const pullAnalysisBatch = async (
    groupKind: AnalysisGroupKindDto,
    batchSize: number,
  ): Promise<void> => {
    setBusyId(`pull:${groupKind}`);
    setError(null);
    const isCorpusGroup = groupKind === "corpus_triage" || groupKind === "corpus_distill";
    const payload = {
      groupKind,
      batchSize,
      autoRun: true,
      ...(isCorpusGroup ? { order: corpusOrder, includeSubagents } : {}),
    };
    const res =
      groupKind === "memory_consolidate"
        ? await superfishApi.runAnalysisBatch(payload)
        : await superfishApi.pullAnalysisBatch(payload);
    setBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setLastPulledBatch(res.data);
    setNotice(
      res.data.items.length > 0
        ? res.data.running
          ? `已启动「${ANALYSIS_GROUP_ZH[groupKind]}」后台分析（共 ${res.data.items.length} 条样本${isCorpusGroup ? ` · ${corpusOrder === "newest" ? "最新对话优先" : "历史存量续跑"}${includeSubagents ? " · 含子代理" : " · 仅主会话"}` : ""}），实时进度将在下方持续刷新。`
          : `已为「${ANALYSIS_GROUP_ZH[groupKind]}」拉取新批次（共 ${res.data.items.length} 条只读样本，可断点续跑）。`
        : `「${ANALYSIS_GROUP_ZH[groupKind]}」当前没有待处理的未扫描样本。`,
    );
    await reloadAfterMutation();
  };

  const triggerQuickBackfill = async (): Promise<void> => {
    setBusyId("corpus:backfill");
    setError(null);
    const res = await superfishApi.triggerCorpusBackfill();
    setBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: `触发全域语料补采失败：${res.message}` });
      return;
    }
    if (res.data.triggered) {
      setNotice("已触发后台限流断层补采，新收录的对话段将自动汇入全域语料库。");
    } else if (res.data.skippedReason === "already_running") {
      setNotice("后台断层补采已在运行中，实时进度会自动刷新。");
    } else {
      setNotice("已完成补采状态检查。");
    }
    // The POST already invalidated the `/corpus` domain; refresh the shared
    // `/corpus/overview` entry so the banner reflects the new run immediately.
    await refreshCorpus();
  };

  const abortAnalysisBatch = async (batchId: string): Promise<void> => {
    setBusyId(`abort:${batchId}`);
    setError(null);
    const res = await fetchSuperfish<{ readonly ok: boolean }>(
      `/analysis/batches/${encodeURIComponent(batchId)}/abort`,
      jsonRequestInit({}),
    );
    setBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: `中止分析批次失败：${res.message}` });
      return;
    }
    setNotice("已中止该分析批次，已完成的条目结果已安全保留。");
    await reloadAfterMutation();
  };

  const preflightBrewing = useCallback(
    async (proposalId: string) => {
      setBusyId(proposalId);
      setNotice(null);
      setError(null);
      const res = await fetchSuperfish<DecisionProposalDto>(
        `/evolution/proposals/${encodeURIComponent(proposalId)}/preflight`,
        jsonRequestInit({}),
      );
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNotice(
        res.data.readyState === "ready"
          ? `「${res.data.title}」已通过后台预检并进入待拍板队列。`
          : `「${res.data.title}」暂留后台：${res.data.preflight?.blockingReason ?? "等待整理"}`,
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    },
    [props, reloadAfterMutation],
  );

  const submitProposal = useCallback(async () => {
    if (!newTitle.trim() || !newBody.trim()) return;
    setBusyId("__new__");
    setNotice(null);
    setError(null);
    const res = await fetchSuperfish<DecisionProposalDto>(
      "/evolution/proposals",
      jsonRequestInit({
        scopeId: newScope.trim() || "通用经验",
        kind: newKind,
        title: newTitle.trim(),
        body: newBody.trim(),
        autoPreflight: true,
        actor: "owner",
      }),
    );
    setBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNewTitle("");
    setNewBody("");
    setShowComposer(false);
    setNotice(
      res.data.readyState === "ready"
        ? `已提交并通过后台自动预检，「${res.data.title}」已就绪。`
        : `已进入后台酝酿区：${res.data.preflight?.blockingReason ?? "等待预检或限流排队"}`,
    );
    await reloadAfterMutation();
    props.onOverviewChanged?.();
  }, [newBody, newKind, newScope, newTitle, props, reloadAfterMutation]);

  const runWorkerTick = useCallback(async () => {
    setTicking(true);
    setError(null);
    const res = await fetchSuperfish<{ readonly status: string; readonly reason?: string }>(
      "/evolution/tasks/tick",
      jsonRequestInit({}),
    );
    setTicking(false);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    const statusLabel = AI_TASK_STATUS_META[res.data.status]?.label ?? res.data.status;
    const reasonLabel = res.data.reason ? labelParkReason(res.data.reason) : "";
    setNotice(
      res.data.status === "idle"
        ? brewingList.length > 0
          ? `后台复盘队列当前空闲（待处理模型任务 0 条）；下方另有 ${brewingList.length} 条酝酿/限流提案，可点「重新预检」刷新状态。`
          : "后台复盘队列当前空闲，暂无待执行的异步复盘任务。"
        : `后台复盘已执行一步（${statusLabel}${reasonLabel ? ` · ${reasonLabel}` : ""}）。`,
    );
    await reloadAfterMutation();
  }, [brewingList.length, reloadAfterMutation]);

  // Superhuman-style keyboard shortcuts (strictly muted when overlays, dropdowns, or IME are active)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      // Hard gate: single-letter shortcuts must never fire while this page is
      // kept alive behind another tab (J/K/E/R/S/O would silently adopt/reject).
      if (!isActive) return;
      if (props.hasOpenOverlay) return;
      if (isImeComposing(e)) return;
      if (typeof document !== "undefined" && document.querySelector(".sf-select-menu")) return;
      if (!focused) return;

      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (editingId === focused.proposalId) {
          e.preventDefault();
          void adoptCard(focused, true);
        } else if (!isTypingTarget(e.target)) {
          e.preventDefault();
          void adoptCard(focused, false);
        }
        return;
      }
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "j") {
        e.preventDefault();
        setFocusIdx((i) => Math.min(readyList.length - 1, i + 1));
      } else if (k === "k") {
        e.preventDefault();
        setFocusIdx((i) => Math.max(0, i - 1));
      } else if (k === "e") {
        e.preventDefault();
        startEdit(focused);
      } else if (k === "r") {
        e.preventDefault();
        setEditingId(null);
        setRejectingId(focused.proposalId);
      } else if (k === "s") {
        e.preventDefault();
        void snoozeCard(focused);
      } else if (k === "o") {
        e.preventDefault();
        const target = resolveProposalProvenance(focused);
        props.onInspectProvenance(target.kind, target.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [adoptCard, editingId, focused, isActive, props, readyList.length, snoozeCard, startEdit]);

  const metrics = inbox?.metrics;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <SectionHeader
        title="进化"
        subtitle={`所有前置冲突核查与历史案例回放均已在后台自动完成；每领域同屏限流 ${inbox?.maxReadyPerScope ?? 3} 条，避免积压疲劳，且您的每次修订与拒绝都会客观沉淀。`}
        actions={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="sf-btn" onClick={() => setShowComposer((v) => !v)}>
              {showComposer ? "收起录入" : "+ 手动沉淀经验"}
            </button>
            <button
              type="button"
              className={`sf-btn ${showBrewing ? "sf-btn-primary" : ""}`}
              onClick={() => setShowBrewing((v) => !v)}
            >
              后台酝酿与分析组 ({brewingList.length}){hasRunningBatch ? " · 分析中" : ""}
            </button>
            <button
              type="button"
              className={`sf-btn ${showSignals ? "sf-btn-primary" : ""}`}
              onClick={() => setShowSignals((v) => !v)}
            >
              进化信号 ({inbox?.recentSignals.length ?? 0})
            </button>
          </div>
        }
      />

      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void refreshInbox()} />}

      {notice && (
        <NoticeBanner message={notice} onDismiss={() => setNotice(null)} dismissLabel="知道了" />
      )}

      {/* Optional manual proposal composer */}
      {showComposer && (
        <div
          className="sf-card"
          style={{ maxWidth: 780, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}
        >
          <strong style={{ fontSize: 14 }}>手动沉淀新经验（提交后自动执行冲突检查与历史案例对照）</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <SfSelect
              ariaLabel="经验类型"
              value={newKind}
              options={KIND_OPTIONS}
              onChange={setNewKind}
              style={{ minWidth: 185 }}
            />
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: 160 }}
              value={newScope}
              onChange={(e) => setNewScope(e.target.value)}
              placeholder="适用领域或职能名称（留空默认通用经验）"
            />
          </div>
          <input
            className="sf-input"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="一句话标题（如：发布前必须执行全量双运行时验证）"
          />
          <textarea
            className="sf-textarea"
            rows={4}
            value={newBody}
            onChange={(e) => setNewBody(e.target.value)}
            placeholder="用自然语言说明具体做法、边界或希望系统避开的坑…"
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="sf-btn" onClick={() => setShowComposer(false)}>取消</button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={busyId === "__new__" || !newTitle.trim() || !newBody.trim()}
              onClick={() => void submitProposal()}
            >
              {busyId === "__new__" ? "后台预检中…" : "提交并自动预检"}
            </button>
          </div>
        </div>
      )}

      {/* Main Single-Column Risk-Tiered Decision Stream */}
      <div style={{ maxWidth: 780, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 12 }}>
        {/* Tier 1: High-Risk Standalone Approvals (NEVER Batchable) */}
        {highRiskApprovals.length > 0 && (
          <section
            className="sf-card"
            style={{
              borderColor: "var(--sf-danger-border)",
              background: "var(--sf-danger-soft)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 14, color: "var(--sf-danger)" }}>
                高风险 · 需逐条独立确认（{highRiskApprovals.length} 条 · 禁止批量通过）
              </strong>
              <Badge tone="danger">外发 / 不可逆动作</Badge>
            </div>
            {highRiskApprovals.map((ap) => (
              <div
                key={ap.approvalId}
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  background: "var(--sf-surface)",
                  border: "1px solid var(--sf-danger-border)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5 }}>{ap.headline}</div>
                  <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                    发起方：{labelRequestedBy(ap.requestedBy)} · {formatIso(ap.requestedAt, "minute")}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="sf-btn sf-btn-danger"
                    disabled={busyId === ap.approvalId}
                    onClick={() => void decideHighRisk(ap.approvalId, "rejected")}
                  >
                    驳回
                  </button>
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    disabled={busyId === ap.approvalId}
                    onClick={() => void decideHighRisk(ap.approvalId, "approved")}
                  >
                    逐条确认放行
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {/* Risk Filter Bar + Keyboard Hints */}
        {(inbox?.ready.length ?? 0) > 0 && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div className="sf-subtabs" role="tablist" aria-label="按风险等级筛选待拍板提案">
              {(["all", "medium", "low"] as const).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  role="tab"
                  aria-selected={riskFilter === tier}
                  className="sf-subtab"
                  data-active={riskFilter === tier}
                  onClick={() => {
                    setRiskFilter(tier);
                    setFocusIdx(0);
                  }}
                >
                  {tier === "all"
                    ? `全部就绪 (${inbox?.ready.length ?? 0})`
                    : tier === "medium"
                      ? `中风险 · 规则/流程 (${inbox?.ready.filter((x) => x.riskTier === "medium").length ?? 0})`
                      : `低风险 · 经验/偏好 (${inbox?.ready.filter((x) => x.riskTier === "low").length ?? 0})`}
                </button>
              ))}
            </div>
            <span className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
              J/K 切换 · E 编辑 · ⌘↵ 采纳 · R 拒绝 · S 暂缓 · O 溯源
            </span>
          </div>
        )}

        {!inbox && inboxError ? (
          <div
            className="sf-card"
            role="alert"
            style={{
              textAlign: "center",
              padding: 30,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 10,
              borderColor: "var(--sf-danger-border)",
            }}
          >
            <Badge tone="danger">待拍板故事卡读取未完成</Badge>
            <div style={{ fontSize: 13.5, color: "var(--sf-ink)" }}>{inboxError.message}</div>
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", maxWidth: 520 }}>
              首屏只请求「待拍板收件箱」一个接口，通常一两秒内完成；若宿主正忙可稍后重试，后台分析不会因此中断。
            </div>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              onClick={() => void refreshInbox()}
            >
              重新读取故事卡
            </button>
          </div>
        ) : !inbox ? (
          <div className="sf-card" style={{ textAlign: "center", padding: 36, color: "var(--sf-ink-3)" }}>
            <div>正在整理待拍板故事卡…</div>
            <button
              type="button"
              className="sf-btn"
              style={{ marginTop: 10, fontSize: 12 }}
              onClick={() => void refreshInbox()}
            >
              没反应？点此重试
            </button>
          </div>
        ) : readyList.length === 0 ? (
          <div
            className="sf-card"
            style={{
              padding: "28px 24px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 12,
              textAlign: "center",
            }}
          >
            <Badge tone="ok">全部就绪决策已清空</Badge>
            <div style={{ fontSize: 16.5, fontWeight: 600, color: "var(--sf-ink)" }}>
              此刻没有需要您操心的事项
            </div>
            <div style={{ fontSize: 13, color: "var(--sf-ink-2)", maxWidth: 540, lineHeight: 1.6 }}>
              后台复盘与知识/语料分析组会在不影响您的前提下整理经验、排查冲突并对照历史案例；只有准备充分、仅缺您拍板的内容才会出现在这里。
              {brewingList.length > 0 && `（当前另有 ${brewingList.length} 条在后台酝酿区。）`}
            </div>
            <div className="sf-grid-4" style={{ width: "100%", marginTop: 4, textAlign: "left" }}>
              <MetricCard label="累计采纳" value={metrics?.adoptedTotal ?? 0} tone="ok" hint="已正式生效的经验" />
              <MetricCard label="改后采纳" value={metrics?.editAdoptedTotal ?? 0} tone="accent" hint="留档对照并异步剖析偏好" />
              <MetricCard label="已拒绝" value={metrics?.rejectedTotal ?? 0} hint="已转为反例并降权" />
              <MetricCard label="进化信号" value={metrics?.signalsDistilled ?? 0} tone="ok" hint={`活跃对照案例 ${metrics?.activeCases ?? 0} 条`} />
            </div>
          </div>
        ) : (
          readyList.map((p, idx) => {
            const isFocused = idx === focusIdx;
            const isEditing = editingId === p.proposalId;
            const isRejecting = rejectingId === p.proposalId;
            const isBusy = busyId === p.proposalId;
            const changedCount = isEditing ? countChangedUnits(p.title, p.body, editTitle, editBody) : 0;
            const riskMeta = RISK_META[p.riskTier] ?? RISK_META.low!;

            return (
              <article
                key={p.proposalId}
                className="sf-card"
                onClick={() => setFocusIdx(idx)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  borderColor: isFocused ? "var(--sf-accent)" : "var(--sf-border)",
                  boxShadow: isFocused ? "0 0 0 1px var(--sf-accent)" : "none",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Badge tone={riskMeta.tone}>{riskMeta.label}</Badge>
                    <Badge tone="accent">{MEMORY_KIND_LONG_ZH[p.kind] ?? "新经验"}</Badge>
                    <Badge tone={p.coldStart ? "warn" : "ok"}>{p.storyCard.safetyBadge}</Badge>
                    {p.editCount > 0 && <Badge tone="neutral">已修订 {p.editCount} 次</Badge>}
                    {p.supersedesEntryId && (
                      <Badge tone="warn">将取代旧记忆</Badge>
                    )}
                  </div>
                  <button
                    type="button"
                    className="sf-btn"
                    style={{ fontSize: 12, padding: "4px 9px" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      const target = resolveProposalProvenance(p);
                      props.onInspectProvenance(target.kind, target.id);
                    }}
                  >
                    查看来龙去脉 (O)
                  </button>
                </div>

                {/* Origin story + explicit "Why does AI say this?" evidence basis */}
                <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  <div style={{ fontSize: 13, color: "var(--sf-ink-2)", lineHeight: 1.55 }}>{p.storyCard.originStory}</div>
                  {p.storyCard.evidenceBasis && (
                    <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{p.storyCard.evidenceBasis}</div>
                  )}
                </div>

                {((p.tags && p.tags.length > 0) || p.supersedesEntryId) && (
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {p.supersedesEntryId && (
                      <button
                        type="button"
                        className="sf-btn"
                        style={{
                          padding: "2px 8px",
                          fontSize: 11.5,
                          background: "var(--sf-warn-soft)",
                          borderColor: "var(--sf-warn-border)",
                          color: "var(--sf-warn)",
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onInspectProvenance("memory", p.supersedesEntryId!);
                        }}
                        title={`点击溯源被取代的旧记忆 ${p.supersedesEntryId}`}
                      >
                        将取代旧记忆 {p.supersedesEntryId.slice(0, 14)}
                      </button>
                    )}
                    {(p.tags ?? []).map((tag) => (
                      <Badge key={tag} tone="neutral">#{tag}</Badge>
                    ))}
                  </div>
                )}

                {p.storyCard.coldStartNote && (
                  <div
                    style={{
                      fontSize: 12.5,
                      padding: "7px 11px",
                      borderRadius: 8,
                      background: "var(--sf-warn-soft)",
                      border: "1px solid var(--sf-warn-border)",
                      color: "var(--sf-ink)",
                    }}
                  >
                    {p.storyCard.coldStartNote}
                  </div>
                )}

                {isEditing ? (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      padding: 12,
                      borderRadius: 10,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-accent)",
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ fontSize: 12, color: "var(--sf-accent)", fontWeight: 600 }}>
                      就地修订（采纳后将客观留档原稿与定稿对照，并在后台异步剖析您的偏好草稿供后续确认）
                    </div>
                    <input className="sf-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} placeholder="经验标题" />
                    <textarea className="sf-textarea" rows={5} value={editBody} onChange={(e) => setEditBody(e.target.value)} placeholder="按您希望的方式直接修改正文…" />
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                        {changedCount > 0 ? `已检测到 ${changedCount} 处修订，采纳后将客观留档并排队后台偏好剖析` : "当前内容与原稿一致"}
                      </span>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="sf-btn" onClick={() => setEditingId(null)}>取消编辑</button>
                        <button
                          type="button"
                          className="sf-btn sf-btn-primary"
                          disabled={isBusy || !editTitle.trim() || !editBody.trim()}
                          onClick={() => void adoptCard(p, true)}
                        >
                          {isBusy
                            ? "保存中…"
                            : changedCount > 0
                              ? `保存修订并采纳（已改 ${changedCount} 处）`
                              : "直接采纳 (⌘↵)"}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      padding: "11px 13px",
                      borderRadius: 10,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                    }}
                  >
                    <div style={{ fontSize: 14.5, fontWeight: 600, color: "var(--sf-ink)" }}>{p.storyCard.proposedTitle}</div>
                    <div style={{ fontSize: 13.5, color: "var(--sf-ink)", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>
                      {p.storyCard.proposedBody}
                    </div>
                  </div>
                )}

                <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>采纳效果：{p.storyCard.impactSummary}</div>

                {isRejecting && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      padding: 12,
                      borderRadius: 10,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-danger)",
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ fontSize: 12.5, fontWeight: 600 }}>告诉系统为什么不合适（将自动记为反例并降低同类推荐）：</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {REJECT_PRESETS.map((preset) => (
                        <button key={preset} type="button" className="sf-btn" style={{ fontSize: 12, padding: "4px 9px" }} onClick={() => setRejectReason(preset)}>
                          {preset}
                        </button>
                      ))}
                    </div>
                    <input
                      className="sf-input"
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      onKeyDown={createEnterHandler(
                        () => void rejectCard(p, rejectReason),
                        { guard: () => !isBusy },
                      )}
                      placeholder="或输入自定义原因…"
                    />
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button type="button" className="sf-btn" onClick={() => setRejectingId(null)}>取消</button>
                      <button type="button" className="sf-btn sf-btn-danger" disabled={isBusy} onClick={() => void rejectCard(p, rejectReason)}>
                        {isBusy ? "提交中…" : "确认拒绝并记为反例"}
                      </button>
                    </div>
                  </div>
                )}

                {!isEditing && !isRejecting && (
                  <div
                    style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, paddingTop: 2, flexWrap: "wrap" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" className="sf-btn sf-btn-primary" disabled={isBusy} onClick={() => void adoptCard(p, false)}>
                        {isBusy ? "处理中…" : "采纳上线"}
                      </button>
                      <button type="button" className="sf-btn" disabled={isBusy} onClick={() => startEdit(p)}>
                        改几句再采纳 (E)
                      </button>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" className="sf-btn" disabled={isBusy} onClick={() => void snoozeCard(p)}>先放着 (S)</button>
                      <button type="button" className="sf-btn" disabled={isBusy} onClick={() => setRejectingId(p.proposalId)}>不采纳 (R)</button>
                    </div>
                  </div>
                )}
              </article>
            );
          })
        )}

        {readyList.length > 0 && metrics && (
          <div className="sf-grid-4" style={{ marginTop: 2 }}>
            <MetricCard label="累计采纳" value={metrics.adoptedTotal} tone="ok" />
            <MetricCard label="改后采纳" value={metrics.editAdoptedTotal} tone="accent" />
            <MetricCard label="已拒绝" value={metrics.rejectedTotal} />
            <MetricCard label="进化信号" value={metrics.signalsDistilled} tone="ok" />
          </div>
        )}
      </div>

      {/* Folded Background Brewing + Externalized Resumable Vault & Corpus Analysis Engine */}
      {showBrewing && (
        <div
          className="sf-card"
          style={{ maxWidth: 780, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div>
              <strong style={{ fontSize: 14.5 }}>后台酝酿与分析引擎（零打扰离线提炼）</strong>
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                知识库分析组与语料分析组通过断点可续批次运行，所有判断写在档案外侧账本，绝不修改原始语料库；候选经验统一进入就绪态审核箱。
              </div>
            </div>
            <button type="button" className="sf-btn" disabled={ticking} onClick={() => void runWorkerTick()}>
              {ticking ? "复盘执行中…" : "触发一次后台复盘"}
            </button>
          </div>

          {/* Resumable Analysis Groups: Vault Analysis + Corpus Analysis */}
          {analysis && (
            <div className="sf-grid-2">
              <div style={{ padding: 12, borderRadius: 9, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ fontSize: 13.5 }}>知识库分析组</strong>
                  <Badge tone="accent">
                    已分析 {analysis.vaultAnalyzedDocs} / {analysis.vaultTotalDocs} 篇
                  </Badge>
                </div>
                <div style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>
                  按批扫描个人知识库文档，自动写回主题分类（直接呈现到「记忆与知识」筛选条），并提炼可复用方法论候选。
                </div>
                <button
                  type="button"
                  className="sf-btn sf-btn-primary"
                  disabled={busyId === "pull:vault_analysis"}
                  onClick={() => void pullAnalysisBatch("vault_analysis", 10)}
                >
                  {busyId === "pull:vault_analysis" ? "启动中…" : "拉取并分析知识库 (10 篇)"}
                </button>
              </div>

              <div style={{ padding: 12, borderRadius: 9, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 9 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <strong style={{ fontSize: 13.5 }}>全域语料分析组</strong>
                    <Badge tone="neutral">纯手工触发 · 零自动消耗</Badge>
                  </div>
                  <Badge tone="accent">
                    已粗筛 {analysis.corpusTriagedSegments} / {analysis.corpusTotalSegments} 段
                  </Badge>
                </div>

                {/* Live Realtime Corpus Ingestion Overview */}
                {corpusOverview && (
                  <CorpusBackfillBanner
                    corpusOverview={corpusOverview}
                    density="compact"
                    updatedAt={corpusOverviewUpdatedAt}
                    triggerBusy={busyId === "corpus:backfill"}
                    onTriggerBackfill={triggerQuickBackfill}
                  />
                )}

                {/* Exact Triage Breakdown Counters */}
                <div style={{ fontSize: 12, color: "var(--sf-ink-2)", lineHeight: 1.5 }}>
                  高价值 <strong>{analysis.corpusHighValueSegments}</strong> 段 · 跳过噪音{" "}
                  <strong>{analysis.corpusJunkSegments}</strong> 段 · 普通略过{" "}
                  <strong>
                    {Math.max(
                      0,
                      analysis.corpusTriagedSegments - analysis.corpusHighValueSegments - analysis.corpusJunkSegments,
                    )}
                  </strong>{" "}
                  段 · 防递归排除 <strong>{analysis.analystSessionsExcluded}</strong> 个分析会话（绝不污染原库）。
                </div>

                {/* Manual-Only Analysis Controls (Order SfSelect + Subagent Toggle) */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <SfSelect
                      ariaLabel="语料分析排序策略"
                      value={corpusOrder}
                      options={CORPUS_ORDER_OPTIONS}
                      onChange={setCorpusOrder}
                      style={{ minWidth: 190 }}
                    />
                    <label
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        fontSize: 12,
                        color: "var(--sf-ink-2)",
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={includeSubagents}
                        onChange={(e) => setIncludeSubagents(e.target.checked)}
                      />
                      纳入子代理对话（默认仅筛主会话）
                    </label>
                  </div>

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      disabled={busyId === "pull:corpus_triage"}
                      onClick={() => void pullAnalysisBatch("corpus_triage", 50)}
                    >
                      {busyId === "pull:corpus_triage" ? "启动中…" : "一阶粗筛 (50 段)"}
                    </button>
                    <button
                      type="button"
                      className="sf-btn"
                      disabled={busyId === "pull:corpus_distill" || analysis.corpusHighValueSegments === 0}
                      onClick={() => void pullAnalysisBatch("corpus_distill", 20)}
                    >
                      {busyId === "pull:corpus_distill" ? "启动中…" : "二阶深炼 (20 段)"}
                    </button>
                  </div>
                </div>
              </div>

              {/* 4th Analysis Group: Memory Consolidation & Function Polishing */}
              {(() => {
                const latestConsolidate =
                  (analysis.recentBatches ?? []).find((b) => b.groupKind === "memory_consolidate") ?? null;
                const cTotal = latestConsolidate ? Math.max(0, latestConsolidate.itemCount) : 0;
                const cProcessed = latestConsolidate
                  ? Math.min(cTotal > 0 ? cTotal : latestConsolidate.processedCount, Math.max(0, latestConsolidate.processedCount))
                  : 0;
                const cPct =
                  cTotal > 0
                    ? Math.min(100, Math.round((cProcessed / cTotal) * 100))
                    : latestConsolidate?.status === "done"
                      ? 100
                      : 0;
                const cPhaseMeta = latestConsolidate
                  ? ANALYSIS_PHASE_META[latestConsolidate.phase]
                    ?? ANALYSIS_PHASE_META[latestConsolidate.status]
                    ?? { label: latestConsolidate.status, tone: "neutral" as const }
                  : null;
                const activeMemoryCount = systemOverview?.counts.memories ?? 0;
                const activeFunctionCount = systemOverview?.counts.functions ?? 0;
                return (
                  <div
                    style={{
                      gridColumn: "1 / -1",
                      padding: 12,
                      borderRadius: 9,
                      background: "var(--sf-surface-subtle)",
                      border: `1px solid ${latestConsolidate?.status === "running" ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 13.5 }}>{ANALYSIS_GROUP_ZH.memory_consolidate}</strong>
                        <Badge tone="accent">
                          活跃记忆 {activeMemoryCount} 条 · 职能 {activeFunctionCount} 项
                        </Badge>
                        {cPhaseMeta && <Badge tone={cPhaseMeta.tone}>最近批次：{cPhaseMeta.label}</Badge>}
                      </div>
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        disabled={busyId === "pull:memory_consolidate" || latestConsolidate?.status === "running"}
                        onClick={() => void pullAnalysisBatch("memory_consolidate", 20)}
                      >
                        {busyId === "pull:memory_consolidate"
                          ? "启动中…"
                          : latestConsolidate?.status === "running"
                            ? "整理打磨运行中…"
                            : "运行记忆整理与职能打磨"}
                      </button>
                    </div>

                    <div style={{ fontSize: 12, color: "var(--sf-ink-2)", lineHeight: 1.5 }}>
                      离线整理零散记忆（去重归并、标注取代关系与主题标签），并自动为需要迭代的职能起草修订草案或提炼提案，全部产出均需您审核拍板后生效。
                    </div>

                    {latestConsolidate && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                        <LinearProgressBar
                          percent={cPct}
                          height={6}
                          tone={
                            latestConsolidate.status === "done"
                              ? "ok"
                              : latestConsolidate.status === "failed"
                                ? "danger"
                                : "accent"
                          }
                        />
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                          <span>
                            进度 {cProcessed} / {cTotal}（{cPct}%）· 产出候选提案 {latestConsolidate.proposalsCreated} 条
                            {latestConsolidate.currentLabel ? ` · ${latestConsolidate.currentLabel}` : ""}
                          </span>
                          <span className="sf-mono">{formatIso(latestConsolidate.updatedAt, "datetime").slice(5)}</span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}

          {lastPulledBatch && (
            <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-accent-soft)", border: "1px solid var(--sf-accent-border)", fontSize: 12.5 }}>
              <strong>最新触发批次：</strong>
              {ANALYSIS_GROUP_ZH[lastPulledBatch.batch.groupKind]} · 含 {lastPulledBatch.items.length} 条样本
              {lastPulledBatch.running ? "（后台已自动调用 DSH 模型推进，进度每秒实时更新）" : "（已完成检查）"}
            </div>
          )}

          {/* Real-Time Analysis Batch Progress Section */}
          {analysis && analysis.recentBatches.length > 0 && (
            <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>实时分析任务进度 ({analysis.recentBatches.length})</strong>
                {hasRunningBatch && <Badge tone="accent">自动刷新中 · 1.5s</Badge>}
              </div>
              <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 280 }}>
                {analysis.recentBatches.slice(0, 6).map((b) => {
                  const total = Math.max(0, b.itemCount);
                  const processed = Math.min(total > 0 ? total : b.processedCount, Math.max(0, b.processedCount));
                  const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : b.status === "done" ? 100 : 0;
                  const phaseMeta = ANALYSIS_PHASE_META[b.phase] ?? ANALYSIS_PHASE_META[b.status] ?? { label: b.status, tone: "neutral" as const };
                  const isRunning = b.status === "running";
                  const isFailed = b.status === "failed";
                  const retrySize =
                    b.groupKind === "vault_analysis"
                      ? 10
                      : b.groupKind === "corpus_triage"
                        ? 50
                        : 20;
                  return (
                    <div
                      key={b.batchId}
                      style={{
                        padding: "10px 12px",
                        borderRadius: 9,
                        border: `1px solid ${isRunning ? "var(--sf-accent-border)" : isFailed ? "var(--sf-danger-border)" : "var(--sf-border)"}`,
                        background: isRunning ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 12.5 }}>{ANALYSIS_GROUP_ZH[b.groupKind] ?? b.groupKind}</strong>
                          <Badge tone={phaseMeta.tone}>{phaseMeta.label}</Badge>
                          <span className="sf-num" style={{ fontSize: 12, color: "var(--sf-ink-2)", fontWeight: 600 }}>
                            已处理 {processed} / {total}（{pct}%）
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          {isRunning && (
                            <button
                              type="button"
                              className="sf-btn sf-btn-danger"
                              style={{ padding: "3px 9px", fontSize: 11.5 }}
                              disabled={busyId === `abort:${b.batchId}`}
                              onClick={() => void abortAnalysisBatch(b.batchId)}
                            >
                              {busyId === `abort:${b.batchId}` ? "中止中…" : "中止"}
                            </button>
                          )}
                          {isFailed && (
                            <button
                              type="button"
                              className="sf-btn"
                              style={{ padding: "3px 9px", fontSize: 11.5 }}
                              disabled={busyId === `pull:${b.groupKind}`}
                              onClick={() => void pullAnalysisBatch(b.groupKind, retrySize)}
                            >
                              重试一批
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Progress Bar */}
                      <LinearProgressBar
                        percent={pct}
                        height={6}
                        tone={b.status === "done" ? "ok" : isFailed ? "danger" : "accent"}
                      />

                      {/* Current item + Model info + Live counters */}
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11.5, color: "var(--sf-ink-2)" }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "65%" }}>
                          {b.currentLabel || (b.status === "done" ? "批次已完成" : "准备中…")}
                        </span>
                        {b.modelUsed && (
                          <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                            模型：{b.modelUsed}
                          </span>
                        )}
                      </div>

                      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                        {b.groupKind === "vault_analysis" && (
                          <span>已归类：{b.classificationsSaved ?? processed} 篇</span>
                        )}
                        {b.groupKind === "corpus_triage" && (
                          <>
                            <span>高价值：{b.keptCount} 段</span>
                            <span>跳过噪音：{b.junkCount} 段</span>
                          </>
                        )}
                        <span>产出候选提案：{b.proposalsCreated} 条</span>
                        <span className="sf-mono" style={{ marginLeft: "auto" }}>
                          {formatIso(b.updatedAt, "datetime").slice(5)}
                        </span>
                      </div>

                      {b.errorMessage && (
                        <div
                          role="alert"
                          style={{
                            fontSize: 12,
                            padding: "6px 9px",
                            borderRadius: 6,
                            background: "var(--sf-danger-soft)",
                            border: "1px solid var(--sf-danger-border)",
                            color: "var(--sf-danger)",
                          }}
                        >
                          {b.errorMessage}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Brewing / Rate-Limited Proposals */}
          <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 7 }}>
            <strong style={{ fontSize: 13 }}>后台酝酿 / 限流排队提案 ({brewingList.length})</strong>
            {brewingList.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>后台酝酿区目前为空。</div>
            ) : (
              <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 7, maxHeight: 220 }}>
                {brewingList.map((b) => {
                  const isSnoozed = b.preflight?.snoozed === true;
                  return (
                    <div
                      key={b.proposalId}
                      style={{
                        padding: "9px 11px",
                        borderRadius: 8,
                        border: "1px solid var(--sf-border)",
                        background: "var(--sf-surface-subtle)",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: 10,
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 13 }}>{b.title}</strong>
                          <Badge tone="neutral">{MEMORY_KIND_LONG_ZH[b.kind] ?? b.kind}</Badge>
                          {isSnoozed && <Badge tone="neutral">已暂缓</Badge>}
                          {!isSnoozed && b.preflight?.rateLimited && <Badge tone="warn">同领域限流排队中</Badge>}
                          {b.supersedesEntryId && (
                            <Badge tone="warn">将取代旧记忆 {b.supersedesEntryId.slice(0, 12)}</Badge>
                          )}
                          {(b.tags ?? []).slice(0, 4).map((tag) => (
                            <Badge key={tag} tone="neutral">#{tag}</Badge>
                          ))}
                        </div>
                        <div style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>
                          {b.preflight?.blockingReason ?? b.storyCard.safetyBadge}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={busyId === b.proposalId}
                        onClick={() => void preflightBrewing(b.proposalId)}
                      >
                        {busyId === b.proposalId ? "处理中…" : isSnoozed ? "重新呈批" : "重新预检"}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {tasks.length > 0 && (
            <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 5 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>最近后台复盘任务 ({tasks.length})</div>
              {tasks.slice(0, 6).map((t) => {
                const statusMeta = AI_TASK_STATUS_META[t.status] ?? { label: t.status, tone: "neutral" as const };
                const reasonText = labelParkReason(t.parkReason);
                return (
                  <div key={t.taskId} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 12, color: "var(--sf-ink-2)" }}>
                    <span style={{ minWidth: 0 }}>
                      {labelAiTaskKind(t.kind)} · {labelScopeShort(t.scope)}
                      {reasonText ? `（说明：${reasonText}）` : ""}
                    </span>
                    <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Folded HumanSignalBus Feed */}
      {showSignals && (
        <div
          className="sf-card"
          style={{ maxWidth: 780, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 8 }}
        >
          <strong style={{ fontSize: 14 }}>近期进化闭环记录（您每次交互带来的真实沉淀）</strong>
          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260 }}>
            {!inbox || inbox.recentSignals.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                尚未记录进化信号。当您改后采纳、拒绝卡片或在对话中标注案例时，系统会客观记录于此。
              </div>
            ) : (
              inbox.recentSignals.map((sig) => (
                <div
                  key={sig.signalId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 10px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <Badge tone={sig.distilledStatus === "distilled" ? "ok" : "neutral"}>
                      {SIGNAL_KIND_LABELS[sig.kind] ?? sig.kind}
                    </Badge>
                    <span style={{ color: "var(--sf-ink)", wordBreak: "break-word" }}>{sig.summary}</span>
                  </div>
                  <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", whiteSpace: "nowrap", flexShrink: 0 }}>
                    {formatIso(sig.createdAt, "minute")}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
