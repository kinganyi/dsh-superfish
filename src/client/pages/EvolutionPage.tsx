import { BusyLabel } from "../components/BusyLabel.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
/**
 * The inbox is the sole critical read. Tasks, corpus counts and diagnostics wait for
 * the analysis view. A keep-alive page stays silent while hidden.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  fetchSuperfish,
  jsonRequestInit,
  superfishApi,
  type AiTaskDto,
  type AnalysisAutoRunGroupKindDto,
  type AnalysisAutoRunListDto,
  type AnalysisAutoRunStateDto,
  type AnalysisGroupKindDto,
  type AnalysisOverviewDto,
  type CorpusStorageOverviewDto,
  type DecisionProposalDto,
  type EvolutionInboxDto,
  type OverviewDto,
} from "../api.ts";

import { ErrorBanner } from "../components/Primitives.tsx";
import { Seascape } from "../components/Seascape.tsx";
import { CorpusBackfillBanner } from "../components/managed-storage/CorpusBackfillBanner.tsx";
import { usePolling } from "../hooks/usePolling.ts";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { AI_TASK_STATUS_META, ANALYSIS_GROUP_ZH, labelParkReason } from "../i18n-labels.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { Composer, Brewing, Signals, distilledSignalsTotal } from "./evolution/Activity.tsx";
import { AnalysisLab, isBatchLive } from "./evolution/AnalysisLab.tsx";
import { DecisionList, Approval, Proposal, RejectForm, DelegateForm, type QueueItem, type RiskFilter } from "./evolution/ReviewDesk.tsx";
import { Glyph, QuietWater } from "./evolution/Shared.tsx";
import { EVOLUTION_STYLES } from "./evolution/styles.ts";

type ProposalKind = DecisionProposalDto["kind"];
type EvolutionView = "triage" | "brewing" | "engine" | "signals";

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/** Two-hop provenance anchor; admission cards are the fallback whenever the id looks like `adm_…`. */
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
  // ── Action feedback (remote data itself is owned by the shared SWR cache) ──
  const { notice, setNotice, error, setError } = useFeedback();
  const [resultId, setResultId] = useState<string | null>(null);

  // ── Workbench state ───────────────────────────────────────────────────────
  const [view, setView] = useState<EvolutionView>("triage");
  const [riskFilter, setRiskFilter] = useState<RiskFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [admissionNote, setAdmissionNote] = useState("");
  const [delegatingId, setDelegatingId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [ticking, setTicking] = useState(false);
  const [autoRuns, setAutoRuns] = useState<readonly AnalysisAutoRunStateDto[]>([]);
  const [autoPending, setAutoPending] = useState<AnalysisAutoRunGroupKindDto | null>(null);
  const [signalsRefreshSeq, setSignalsRefreshSeq] = useState(0);
  const autoSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const hasActiveAutoRun = autoRuns.some(
    (run) => run.status === "running" || run.status === "stopping",
  );

  // ── Corpus pipeline inputs ────────────────────────────────────────────────
  const [corpusOrder, setCorpusOrder] = useState<"newest" | "oldest">("newest");
  const [includeSubagents, setIncludeSubagents] = useState<boolean>(false);

  // ── Manual composer ───────────────────────────────────────────────────────
  const [showComposer, setShowComposer] = useState(false);
  const [newKind, setNewKind] = useState<ProposalKind>("lesson");
  const [newScope, setNewScope] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      autoSeqRef.current += 1;
    };
  }, []);

  // ── Critical path: ONE request on first paint (`/evolution/inbox`) ──────────
  // Everything else (background tasks, corpus counters, global counts) is moved
  // behind the engine view or a live batch, so a slow corpus scan can never
  // freeze the page. The module cache hydrates the first frame with 0ms flash.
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
  /** Engine view or a live batch = the only reason to read tasks / corpus / system counters. */
  const analysisEnabled = view === "engine" || hasRunningBatch || hasActiveAutoRun;

  const tasksQuery = useSwrSuperfish<readonly AiTaskDto[]>("/evolution/tasks", {
    enabled: isActive && analysisEnabled,
    staleTimeMs: 15_000,
  });
  const corpusQuery = useSwrSuperfish<CorpusStorageOverviewDto>("/corpus/overview", {
    enabled: isActive && analysisEnabled,
    staleTimeMs: 15_000,
  });
  // Shares the exact `/overview` entry the shell already hydrated (0 extra cost).
  const overviewQuery = useSwrSuperfish<OverviewDto>("/overview", {
    enabled: isActive,
    staleTimeMs: 15_000,
  });

  const systemOverview = overviewQuery.data;
  const corpusOverview = corpusQuery.data;
  const corpusOverviewUpdatedAt = corpusQuery.ts || null;
  const isBackfillRunning = corpusOverview?.backfill.running === true;
  const mutateCorpus = corpusQuery.mutate;

  const refreshTasks = tasksQuery.refresh;
  const refreshCorpus = corpusQuery.refresh;
  const refreshOverview = overviewQuery.refresh;

  /** Refresh only what is actually on screen after a successful mutation. */
  const reloadAfterMutation = useCallback(async (): Promise<void> => {
    const jobs: Array<Promise<unknown>> = [refreshInbox(), refreshOverview()];
    if (analysisEnabled) jobs.push(refreshTasks(), refreshCorpus());
    // Paged 沉淀列表 stays in step with inbox/after-decision refreshes too.
    setSignalsRefreshSeq(seq => seq + 1);
    await Promise.all(jobs);
  }, [analysisEnabled, refreshCorpus, refreshInbox, refreshOverview, refreshTasks]);

  const refreshAutoRuns = useCallback(async (): Promise<void> => {
    const seq = autoSeqRef.current + 1;
    autoSeqRef.current = seq;
    try {
      const res = await fetchSuperfish<AnalysisAutoRunListDto>("/analysis/auto-run");
      if (!mountedRef.current || seq !== autoSeqRef.current) return;
      if (res.ok) setAutoRuns(res.data.runs);
    } catch {
      // Status is an in-memory convenience read; a transient poll failure keeps the last state.
    }
  }, []);

  const applyAutoRunState = useCallback((state: AnalysisAutoRunStateDto): void => {
    // Invalidate any status GET already in flight so it cannot overwrite the fresh POST answer.
    autoSeqRef.current += 1;
    setAutoRuns((prev) => (
      prev.some((run) => run.groupKind === state.groupKind)
        ? prev.map((run) => (run.groupKind === state.groupKind ? state : run))
        : [...prev, state]
    ));
  }, []);

  // ── Derived read models ───────────────────────────────────────────────────
  const highRisk = useMemo(() => inbox?.highRiskApprovals ?? [], [inbox]);
  const readyList = useMemo(() => inbox?.ready ?? [], [inbox]);
  const brewingList = useMemo(() => inbox?.brewing ?? [], [inbox]);
  const metrics = inbox?.metrics;
  // Owner口径: cumulative distilled signals (never the raw table count or the recent-20 preview).
  const signalsTotal = distilledSignalsTotal(inbox);
  const analysisSnapshot = inbox?.analysisOverview ?? null;
  const batches = analysisSnapshot?.recentBatches ?? [];

  const filteredReady = useMemo(
    () => (riskFilter === "all" ? readyList : readyList.filter((p) => p.riskTier === riskFilter)),
    [readyList, riskFilter],
  );

  const queueItems = useMemo<readonly QueueItem[]>(
    () => [
      ...highRisk.map<QueueItem>((approval) => ({
        kind: "approval",
        key: `approval:${approval.approvalId}`,
        approval,
      })),
      ...filteredReady.map<QueueItem>((proposal) => ({
        kind: "proposal",
        key: `proposal:${proposal.proposalId}`,
        proposal,
      })),
    ],
    [filteredReady, highRisk],
  );

  const selected = useMemo(
    () => queueItems.find((item) => item.key === selectedKey) ?? null,
    [queueItems, selectedKey],
  );
  const focusedProposal = selected?.kind === "proposal" ? selected.proposal : null;
  const focusedApproval = selected?.kind === "approval" ? selected.approval : null;
  const aiPending = focusedProposal?.aiDelegation?.status === "pending";
  const confirmingAi = !!focusedProposal && delegatingId === focusedProposal.proposalId && !aiPending;
  const pendingDelegations = readyList.filter(p => p.aiDelegation?.status === "pending").length;

  const runningBatchCount = useMemo(() => batches.filter(isBatchLive).length, [batches]);
  const triageCount = highRisk.length + readyList.length;
  // Owner-visible pending total: every undecided proposal, not the rate-limited ready window.
  const pendingDecisionCount = systemOverview?.counts.pendingDecisions ?? systemOverview?.counts.readyDecisions ?? 0;

  // Slim 1500ms poll: only the cheap `/analysis/overview`, merged in place.
  // Refresh the heavy inbox when a batch stops, or while delegated decisions are pending.
  const pollRunningRef = useRef(hasRunningBatch);
  useEffect(() => { if (hasRunningBatch) pollRunningRef.current = true; }, [hasRunningBatch]);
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
    { enabled: isActive && (hasRunningBatch || hasActiveAutoRun || isBackfillRunning), intervalMs: 1500 },
  );
  // Auto-run state is process-memory only. Poll while the engine tab is shown or a run is
  // in flight anywhere on the page; refresh immediately when returning to the engine tab.
  usePolling(refreshAutoRuns, {
    enabled: isActive && autoPending === null && (view === "engine" || hasActiveAutoRun),
    intervalMs: 1500,
  });
  useEffect(() => {
    if (isActive && autoPending === null && view === "engine") void refreshAutoRuns();
  }, [autoPending, isActive, refreshAutoRuns, view]);
  usePolling(refreshInbox, { enabled: isActive && pendingDelegations > 0, intervalMs: 2000 });
  const lastPendingCount = useRef(pendingDelegations);
  useEffect(() => {
    if (isActive && pendingDelegations < lastPendingCount.current) props.onOverviewChanged?.();
    lastPendingCount.current = pendingDelegations;
  }, [pendingDelegations, isActive, props.onOverviewChanged]);

  // ── Selection integrity (never point at a row that is no longer visible) ──
  useEffect(() => {
    setSelectedKey((prev) => {
      if (queueItems.length === 0) return null;
      if (prev && queueItems.some((item) => item.key === prev)) return prev;
      return queueItems[0]?.key ?? null;
    });
  }, [queueItems]);

  // Authorization, notes and revisions belong to exactly one proposal.
  useEffect(() => {
    setEditing(false);
    setRejecting(false);
    setRejectReason("");
    setAdmissionNote("");
    setDelegatingId(null);
  }, [selectedKey]);

  // Another window can delegate this card while a local verdict is being drafted.
  useEffect(() => {
    if (!aiPending) return;
    setDelegatingId(null);
    setRejecting(false);
    setEditing(false);
  }, [aiPending]);

  // ── Actions ───────────────────────────────────────────────────────────────
  const startEdit = (p: DecisionProposalDto): void => {
    setRejecting(false);
    setEditTitle(p.storyCard.proposedTitle);
    setEditBody(p.storyCard.proposedBody);
    setEditing(true);
  };

  const discardEdit = (): void => {
    setEditing(false);
    setEditTitle("");
    setEditBody("");
  };

  const openReject = (): void => {
    setError(null);
    setRejectReason("");
    setRejecting(true);
  };

  const openProvenance = (p: DecisionProposalDto): void => {
    const target = resolveProposalProvenance(p);
    props.onInspectProvenance(target.kind, target.id);
  };

  const adoptProposal = async (p: DecisionProposalDto, useEdits: boolean): Promise<void> => {
    if (busyId !== null || confirmingAi || p.aiDelegation?.status === "pending") return;
    const title = editTitle.trim();
    const body = editBody.trim();
    const noteText = admissionNote.trim();
    if (useEdits && (!title || !body)) {
      setError({ code: "invalid_revision", message: "修订版的标题与正文都不能为空。" });
      return;
    }
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const payload = {
        actor: "owner",
        ...(useEdits ? { title, body, note: "inline_edit_adopt" } : { note: "direct_adopt" }),
        ...(noteText ? { admissionNote: noteText } : {}),
      };
      const res = await fetchSuperfish<{
        readonly publishedEntryId: string;
        readonly wasEdited: boolean;
        readonly distilledCaseId: string | null;
      }>(`/evolution/proposals/${encodeURIComponent(p.proposalId)}/adopt`, jsonRequestInit(payload));
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      discardEdit();
      setRejecting(false);
      setAdmissionNote("");
      const message = res.data.wasEdited
        ? "已采纳修订版。原稿与定稿的差异已留档，偏好分析结果需你确认后生效。"
        : "已采纳上线，后续相关协作会自动参考这条经验。";
      setNotice(noteText ? message + " 录入说明已追加到记忆正文末尾。" : message);
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "adopt_failed",
        message: err instanceof Error ? err.message : "采纳请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const rejectProposal = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null || p.aiDelegation?.status === "pending" || !rejectReason.trim()) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<{ readonly distilledCaseId: string | null }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/reject`,
        jsonRequestInit({
          reason: rejectReason.trim(),
          actor: "owner",
        }),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setRejecting(false);
      setRejectReason("");
      setAdmissionNote("");
      discardEdit();
      setNotice("已拒绝并记为反例，同类提醒的频率已调低。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "reject_failed",
        message: err instanceof Error ? err.message : "拒绝请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const snoozeProposal = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null || p.aiDelegation?.status === "pending") return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<{ readonly downgradeLevel: number }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/snooze`,
        jsonRequestInit({ reason: "暂缓处理", actor: "owner" }),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      discardEdit();
      setRejecting(false);
      setAdmissionNote("");
      // Optimistic removal keeps double-click impossible while the refresh is in flight.
      mutateInbox((prev) =>
        prev
          ? {
              ...prev,
              ready: prev.ready.filter((item) => item.proposalId !== p.proposalId),
              metrics: {
                ...prev.metrics,
                readyCount: Math.max(0, prev.metrics.readyCount - 1),
              },
            }
          : prev,
      );
      setNotice(
        res.data.downgradeLevel >= 2
          ? "已暂缓并收起至「酝酿与暂缓」（该领域多次暂缓，已调低提醒频率），随时可恢复。"
          : "已暂缓并收起至「酝酿与暂缓」，随时可恢复。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "snooze_failed",
        message: err instanceof Error ? err.message : "暂缓请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const delegateProposalToAi = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null || !confirmingAi || p.proposalId !== delegatingId || editing || rejecting) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<{
        readonly authorizationId: string;
        readonly taskId: string;
        readonly proposal: DecisionProposalDto;
      }>(`/evolution/proposals/${encodeURIComponent(p.proposalId)}/delegate-ai`, jsonRequestInit({ actor: "owner" }));
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        if (res.code === "AI_JUDGING" || res.code === "PROPOSAL_ALREADY_DECIDED") await refreshInbox();
        return;
      }
      // Reflect the server's authorization even if the following inbox refresh times out.
      const delegated = res.data.proposal;
      if (delegated?.proposalId === p.proposalId && delegated.aiDelegation?.status === "pending") {
        mutateInbox(prev => prev ? {
          ...prev,
          ready: prev.ready.map(item => item.proposalId === p.proposalId ? delegated : item),
        } : prev);
      }
      setDelegatingId(null);
      setAdmissionNote("");
      setNotice("已授权 AI 判断本条提案。系统将自动执行结果，授权记录、模型与裁决理由可在溯源中查看。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({ code: "delegate_ai_failed", message: err instanceof Error ? err.message : "授权请求未能送达宿主" });
    } finally {
      setBusyId(null);
    }
  };

  const decideHighRisk = async (approvalId: string, decision: "approved" | "rejected"): Promise<void> => {
    if (busyId !== null) return;
    setBusyId(approvalId);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<{ readonly decision?: string }>(
        `/approvals/${encodeURIComponent(approvalId)}/decide`,
        jsonRequestInit({ decision, actor: "owner" }),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNotice(
        decision === "approved"
          ? "你已确认放行该操作，此次审批已记入不可变审计。"
          : "已驳回该高风险操作请求。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "approval_failed",
        message: err instanceof Error ? err.message : "审批结果未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const preflightProposal = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<DecisionProposalDto>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/preflight`,
        jsonRequestInit({}),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setResultId(res.data.proposalId);
      setNotice(
        res.data.readyState === "ready"
          ? `「${res.data.title}」已通过后台预检并进入待拍板队列。`
          : `「${res.data.title}」暂留后台：${res.data.preflight?.blockingReason ?? "等待整理"}`,
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "preflight_failed",
        message: err instanceof Error ? err.message : "预检请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const submitProposal = async (): Promise<void> => {
    if (!newTitle.trim() || !newBody.trim() || busyId !== null) return;
    setBusyId("__new__");
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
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
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNewTitle("");
      setNewBody("");
      setShowComposer(false);
      setResultId(res.data.proposalId);
      setNotice(
        res.data.readyState === "ready"
          ? `已提交并通过后台自动预检，「${res.data.title}」已就绪。`
          : `已进入后台酝酿区：${res.data.preflight?.blockingReason ?? "等待预检或限流排队"}`,
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "submit_failed",
        message: err instanceof Error ? err.message : "提交请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const runWorkerTick = async (): Promise<void> => {
    if (ticking) return;
    setTicking(true);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<{ readonly status: string; readonly reason?: string }>(
        "/evolution/tasks/tick",
        jsonRequestInit({}),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      const statusLabel = AI_TASK_STATUS_META[res.data.status]?.label ?? res.data.status;
      const reasonLabel = res.data.reason ? labelParkReason(res.data.reason) : "";
      setNotice(
        res.data.status === "idle"
          ? brewingList.length > 0
            ? `后台复盘队列空闲。可在「酝酿与暂缓」对 ${brewingList.length} 条提案重新预检。`
            : "后台复盘队列当前空闲，暂无待执行的异步复盘任务。"
          : `后台复盘已执行一步（${statusLabel}${reasonLabel ? ` · ${reasonLabel}` : ""}）。`,
      );
      await reloadAfterMutation();
    } catch (err) {
      setError({
        code: "tick_failed",
        message: err instanceof Error ? err.message : "后台复盘触发失败",
      });
    } finally {
      setTicking(false);
    }
  };

  const triggerBackfill = async (): Promise<void> => {
    if (busyId !== null) return;
    setBusyId("corpus:backfill");
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await superfishApi.triggerCorpusBackfill();
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNotice(
        res.data.triggered
          ? "语料补齐已在后台启动，进度会在本页实时刷新。"
          : `本次无需补齐：${res.data.skippedReason ?? "没有待补齐的会话"}`,
      );
      // The POST already invalidated the `/corpus` domain; refresh the shared
      // `/corpus/overview` entry so the banner reflects the new run immediately.
      await refreshCorpus();
    } catch (err) {
      setError({
        code: "backfill_failed",
        message: err instanceof Error ? err.message : "语料补齐触发失败",
      });
    } finally {
      setBusyId(null);
    }
  };

  const pullBatch = async (groupKind: AnalysisGroupKindDto, batchSize: number): Promise<void> => {
    const key = `pull:${groupKind}`;
    if (busyId !== null) return;
    setBusyId(key);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const isCorpusGroup = groupKind === "corpus_triage" || groupKind === "corpus_distill";
      const payload = {
        groupKind,
        batchSize,
        autoRun: true,
        ...(isCorpusGroup ? { order: corpusOrder, includeSubagents } : {}),
      };
      const res = groupKind === "memory_consolidate"
        ? await superfishApi.runAnalysisBatch(payload)
        : await superfishApi.pullAnalysisBatch(payload);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      const groupLabel = ANALYSIS_GROUP_ZH[groupKind] ?? groupKind;
      setNotice(
        res.data.items.length > 0
          ? res.data.running
            ? `已启动「${groupLabel}」后台分析（共 ${res.data.items.length} 条样本${isCorpusGroup ? ` · ${corpusOrder === "newest" ? "最新对话优先" : "历史存量续跑"}${includeSubagents ? " · 含子代理" : " · 仅主会话"}` : ""}），实时进度将在下方持续刷新。`
            : `已为「${groupLabel}」拉取新批次（共 ${res.data.items.length} 条只读样本，可断点续跑）。`
          : `「${groupLabel}」当前没有待处理的未扫描样本。`,
      );
      await reloadAfterMutation();
    } catch (err) {
      setError({
        code: "pull_failed",
        message: err instanceof Error ? err.message : "分析批次拉取失败",
      });
    } finally {
      setBusyId(null);
    }
  };

  const abortBatch = async (batchId: string): Promise<void> => {
    const key = `abort:${batchId}`;
    if (busyId !== null) return;
    setBusyId(key);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await fetchSuperfish<{ readonly ok: boolean }>(
        `/analysis/batches/${encodeURIComponent(batchId)}/abort`,
        jsonRequestInit({}),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNotice("已请求中止该批次（已产出的只读样本仍保持留档）。");
      await reloadAfterMutation();
    } catch (err) {
      setError({
        code: "abort_failed",
        message: err instanceof Error ? err.message : "中止请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const startAutoRun = async (kind: AnalysisAutoRunGroupKindDto): Promise<void> => {
    if (busyId !== null || autoPending !== null) return;
    setAutoPending(kind);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await superfishApi.startAnalysisAutoRun({
        groupKind: kind,
        ...(kind === "corpus_triage" ? { order: corpusOrder, includeSubagents } : {}),
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      applyAutoRunState(res.data);
      const groupLabel = ANALYSIS_GROUP_ZH[kind] ?? kind;
      if (res.data.status === "running" || res.data.status === "stopping") {
        setNotice(`已启动「${groupLabel}」自动运行：将逐批处理直到没有待分析样本，可随时点「停止自动运行」。`);
      } else if (res.data.status === "done") {
        setNotice(`「${groupLabel}」自动运行已完成：当前没有待处理样本。`);
      } else if (res.data.status === "failed") {
        setError({
          code: "auto_run_failed",
          message: res.data.lastError ?? `「${groupLabel}」自动运行失败`,
        });
      } else {
        setNotice(`「${groupLabel}」自动运行未在运行中（当前状态：${res.data.status}）。`);
      }
      await reloadAfterMutation();
    } catch (err) {
      if (!mountedRef.current) return;
      setError({
        code: "auto_run_failed",
        message: err instanceof Error ? err.message : "自动运行启动请求未能送达宿主",
      });
    } finally {
      if (mountedRef.current) setAutoPending(null);
    }
  };

  const stopAutoRun = async (kind: AnalysisAutoRunGroupKindDto): Promise<void> => {
    if (autoPending !== null) return;
    setAutoPending(kind);
    setError(null);
    setNotice(null);
    setResultId(null);
    try {
      const res = await superfishApi.stopAnalysisAutoRun({ groupKind: kind });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      applyAutoRunState(res.data);
      const groupLabel = ANALYSIS_GROUP_ZH[kind] ?? kind;
      if (res.data.status === "stopping") {
        setNotice(`已请求停止「${groupLabel}」自动运行：正在中止当前批次，不会再拉取下一批。`);
      } else if (res.data.status === "stopped") {
        setNotice(`已停止「${groupLabel}」自动运行（已处理 ${res.data.itemsProcessed} 条）。`);
      } else if (res.data.status === "failed") {
        setNotice(`「${groupLabel}」自动运行已结束，但已有批次失败。`);
      } else if (res.data.status === "done") {
        setNotice(`「${groupLabel}」自动运行已完成。`);
      } else {
        setNotice(`「${groupLabel}」当前没有正在运行的自动任务。`);
      }
      await reloadAfterMutation();
    } catch (err) {
      if (!mountedRef.current) return;
      setError({
        code: "auto_run_stop_failed",
        message: err instanceof Error ? err.message : "停止自动运行请求未能送达宿主",
      });
    } finally {
      if (mountedRef.current) setAutoPending(null);
    }
  };

  // ── Keyboard shortcuts (triple-muted: overlay/composer, IME, SfSelect) ────
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      // Hard gate: single-letter shortcuts must never fire while this page is
      // kept alive behind another tab (J/K/E/R/S/O would silently adopt/reject).
      if (!isActive) return;
      if (props.hasOpenOverlay || showComposer || rejecting || confirmingAi || e.defaultPrevented || e.repeat) return;
      if (isImeComposing(e)) return;
      if (typeof document !== "undefined" && document.querySelector(".sf-select-menu")) return;
      if (view !== "triage") return;

      if (e.key === "Escape") {
        if (editing && busyId === null) {
          e.preventDefault();
          discardEdit();
          return;
        }
      }

      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        const inNote = e.target instanceof HTMLTextAreaElement && e.target.id === "evo-admission-note";
        if (focusedProposal && !aiPending && busyId === null && (editing || inNote || !isTypingTarget(e.target))) {
          e.preventDefault();
          void adoptProposal(focusedProposal, editing);
        }
        return;
      }

      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (queueItems.length === 0 || busyId !== null) return;

      const key = e.key.toLowerCase();
      if (editing && key !== "o") return;
      if (key === "j" || key === "k") {
        e.preventDefault();
        const currentIndex = queueItems.findIndex((item) => item.key === selectedKey);
        const nextIndex = key === "j"
          ? Math.min(queueItems.length - 1, currentIndex + 1)
          : Math.max(0, currentIndex - 1);
        const next = queueItems[nextIndex];
        if (next) setSelectedKey(next.key);
        return;
      }

      if (!selected || (aiPending && key !== "o")) return;
      if (key === "e") {
        if (selected.kind !== "proposal") return;
        e.preventDefault();
        startEdit(selected.proposal);
      } else if (key === "r") {
        if (selected.kind !== "proposal") return;
        e.preventDefault();
        openReject();
      } else if (key === "s") {
        if (selected.kind !== "proposal" || busyId !== null) return;
        e.preventDefault();
        void snoozeProposal(selected.proposal);
      } else if (key === "o") {
        if (selected.kind !== "proposal") return;
        e.preventDefault();
        openProvenance(selected.proposal);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    admissionNote,
    aiPending,
    busyId,
    confirmingAi,
    editBody,
    editTitle,
    editing,
    focusedProposal,
    isActive,
    props.hasOpenOverlay,
    queueItems,
    rejecting,
    selected,
    selectedKey,
    showComposer,
    view,
  ]);

  const tabs: ReadonlyArray<{ id: EvolutionView; title: string; count: number }> = [
    { id: "triage", title: "待我拍板", count: pendingDecisionCount },
    { id: "brewing", title: "酝酿与暂缓", count: brewingList.length },
    { id: "engine", title: "分析引擎", count: runningBatchCount },
    { id: "signals", title: "进化信号", count: signalsTotal },
  ];
  const alert = error && <ErrorBanner {...error} onDismiss={() => setError(null)} />;
  const resultReady = resultId && readyList.some(p => p.proposalId === resultId);
  const resultPending = resultId && brewingList.some(p => p.proposalId === resultId);
  const openComposer = (): void => {
    setError(null);
    setShowComposer(true);
  };
  return (
    <div className="sf-page sf-evolution">
      <style>{EVOLUTION_STYLES}</style>
      <Seascape zone="evolution" title="进化"
        subtitle={metrics
          ? `已采纳 ${metrics.adoptedTotal} 条 · 其中修订 ${metrics.editAdoptedTotal} 条 · 反例 ${metrics.rejectedTotal} 条`
          : inboxError ? "无法读取进化记录" : "正在读取进化记录…"}
        actions={
          <button type="button" className="sf-btn sf-btn-sm sf-btn-primary"
            disabled={busyId !== null} onClick={openComposer}>
            <Glyph name="plus" />手动沉淀经验
          </button>
        }
      />
      <div className="ev-nav ev-row">
        <div className="sf-tabs" role="tablist" aria-label="进化">
          {tabs.map(({ id, title, count }) => (
            <button key={id} className="sf-tab" type="button" role="tab" id={`ev-tab-${id}`}
              aria-controls="ev-view" aria-selected={view === id} onClick={() => setView(id)}>
              <Glyph name={id} />{title}
              <span className="ev-count" title={id === "engine" ? "活跃批次" : undefined}>{inbox ? count : "–"}</span>
            </button>
          ))}
        </div>
        <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm ev-end"
          disabled={inboxQuery.isValidating} onClick={() => void reloadAfterMutation()} title="刷新进化数据">
          <Glyph name="refresh" size={14} /><BusyLabel busy={inboxQuery.isValidating} pending="刷新中…">刷新</BusyLabel>
        </button>
      </div>

      {inboxError && (
        <ErrorBanner inline={!inbox} code={inboxError.code} message={`待拍板队列读取失败，应稍后重试。${inboxError.message}`}
          onRetry={() => void refreshInbox()} />
      )}
      {!showComposer && !rejecting && !confirmingAi && alert}
      {notice && (
        <Feedback key={notice.id} tone="ok" message={notice.message} persistent={!!resultId} onDismiss={() => setNotice(null)}>
          {(resultReady || resultPending) && (
            <button type="button" className="sf-btn sf-btn-sm" disabled={editing} onClick={() => {
              if (resultReady) {
                setRiskFilter("all");
                setSelectedKey(`proposal:${resultId}`);
              }
              setView(resultReady ? "triage" : "brewing");
              setNotice(null);
            }}>{resultReady ? "查看待拍板提案" : "查看预检队列"}</button>
          )}
        </Feedback>
      )}

      <section id="ev-view" role="tabpanel" aria-labelledby={`ev-tab-${view}`} className="ev-view">
        {!inbox && !inboxError && (
          <div className="ev-panel ev-loading" role="status">
            <Glyph name="signals" size={22} /> 正在整理提案与审批…
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => void refreshInbox()}>重新读取</button>
          </div>
        )}
        {inbox && view === "triage" && (
          triageCount === 0 ? (
            <section className="ev-panel">
              <QuietWater title="待办已清空" actions={
                <button className="sf-btn" type="button" onClick={() => setView(brewingList.length ? "brewing" : "engine")}>
                  {brewingList.length ? `查看 ${brewingList.length} 条酝酿中的提案` : "前往分析引擎"}
                  <Glyph name="caret" />
                </button>
              }>这里会收集通过预检的经验提案和需要你独立确认的高风险操作。</QuietWater>
            </section>
          ) : (
            <div className="ev-desk">
              <DecisionList items={queueItems} selectedKey={selectedKey} onSelect={setSelectedKey}
                riskFilter={riskFilter} setRiskFilter={setRiskFilter} disabled={editing || busyId !== null} />
              {focusedApproval ? (
                <Approval key={selectedKey} approval={focusedApproval} onDecision={decideHighRisk} busy={busyId !== null} />
              ) : focusedProposal ? (
                <Proposal key={selectedKey} proposal={focusedProposal} locked={busyId !== null || aiPending}
                  admissionNote={admissionNote} setAdmissionNote={setAdmissionNote}
                  onDelegate={() => { setError(null); setDelegatingId(focusedProposal.proposalId); }}
                  onInspect={() => openProvenance(focusedProposal)}
                  onAdopt={() => void adoptProposal(focusedProposal, editing)}
                  onSnooze={() => void snoozeProposal(focusedProposal)} onReject={openReject}
                  onEdit={() => startEdit(focusedProposal)} onDiscard={discardEdit}
                  editing={editing} editBody={editBody} editTitle={editTitle}
                  setEditBody={setEditBody} setEditTitle={setEditTitle} />
              ) : !queueItems.length && (
                <section className="ev-panel">
                  <QuietWater title="当前风险等级没有待处理项" actions={
                    <button type="button" className="sf-btn" onClick={() => setRiskFilter("all")}>
                      查看全部
                    </button>
                  }>切换筛选条件即可查看其他等级。高风险审批会始终置顶。</QuietWater>
                </section>
              )}
            </div>
          )
        )}
        {inbox && view === "brewing" && (
          <Brewing inbox={inbox} busyId={busyId} onInspect={openProvenance}
            onPreflight={p => void preflightProposal(p)} onAnalyze={() => setView("engine")} />
        )}
        {inbox && view === "signals" && (
          <Signals inbox={inbox} refreshSeq={signalsRefreshSeq} isActive={isActive} />
        )}
        {view === "engine" && (
          <AnalysisLab analysis={analysisSnapshot} tasks={tasksQuery.data} memoryCount={systemOverview?.counts.memories}
            busyId={busyId} ticking={ticking} onTick={() => void runWorkerTick()}
            isPolling={hasRunningBatch || hasActiveAutoRun || isBackfillRunning}
            onAbort={id => void abortBatch(id)} onPull={(kind, size) => void pullBatch(kind, size)}
            corpusOrder={corpusOrder} onCorpusOrder={setCorpusOrder}
            includeSubagents={includeSubagents} onIncludeSubagents={setIncludeSubagents}
            autoRuns={autoRuns} startingAuto={autoPending}
            onAutoStart={kind => void startAutoRun(kind)} onAutoStop={kind => void stopAutoRun(kind)}
            taskError={tasksQuery.error && <ErrorBanner {...tasksQuery.error} onRetry={() => void refreshTasks()} />}
            backfill={
              <>
                {overviewQuery.error && <ErrorBanner {...overviewQuery.error} onRetry={() => void refreshOverview()} />}
                {corpusQuery.error && <ErrorBanner {...corpusQuery.error} onRetry={() => void refreshCorpus()} />}
                {corpusOverview && (
                  <CorpusBackfillBanner corpusOverview={corpusOverview} density="compact"
                    updatedAt={corpusOverviewUpdatedAt} triggerBusy={busyId === "corpus:backfill"}
                    onTriggerBackfill={triggerBackfill} pollWhenRunning={false}
                    onPolledOverview={data => mutateCorpus(data)} />
                )}
              </>
            }
          />
        )}
      </section>

      {focusedProposal && confirmingAi && isActive && (
        <DelegateForm key={focusedProposal.proposalId} proposal={focusedProposal}
          busy={busyId !== null} hasNote={!!admissionNote.trim()} error={alert}
          onConfirm={() => void delegateProposalToAi(focusedProposal)}
          onCancel={() => { setDelegatingId(null); setError(null); }} />
      )}
      {focusedProposal && rejecting && isActive && !aiPending && (
        <RejectForm proposal={focusedProposal} reason={rejectReason} setReason={setRejectReason}
          busy={busyId !== null} error={alert} onSubmit={() => void rejectProposal(focusedProposal)}
          onCancel={() => { setRejecting(false); setError(null); }} />
      )}
      <Composer open={showComposer && isActive} busy={busyId !== null} error={alert}
        kind={newKind} scope={newScope} title={newTitle} body={newBody}
        setKind={setNewKind} setScope={setNewScope} setTitle={setNewTitle} setBody={setNewBody}
        onClose={() => { setShowComposer(false); setError(null); }}
        onSubmit={() => void submitProposal()} />
    </div>
  );
}
