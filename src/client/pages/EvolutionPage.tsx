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
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { Plate, Stamp } from "../atelier/Print.tsx";
import { GrowthPlate } from "./evolution/GrowthPlate.tsx";
import { CorpusBackfillBanner } from "../components/managed-storage/CorpusBackfillBanner.tsx";
import { usePolling } from "../hooks/usePolling.ts";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { Composer, Signals } from "./evolution/Activity.tsx";
import { AnalysisLab, isBatchLive } from "./evolution/AnalysisLab.tsx";
import { DecisionList, Approval, Proposal, RejectForm, DelegateForm, type QueueItem, type RiskFilter } from "./evolution/ReviewDesk.tsx";
import { Glyph, QuietWater, analysisGroupLabel } from "./evolution/Shared.tsx";
import { EVOLUTION_SF_BRIDGE_VARS, EVOLUTION_STYLES } from "./evolution/styles.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../platform/surface-styles.ts";

type ProposalKind = DecisionProposalDto["kind"];
type EvolutionView = "triage" | "engine";

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

const AUTO_RUN_STATUS_ZH: Readonly<Record<string, string>> = {
  idle: "未运行",
  running: "运行中",
  stopping: "正在停止",
  stopped: "已停止",
  done: "已完成",
  failed: "失败",
};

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
  /** 壳层进化深链：请求选中的提案 id 与递增序号（受控、只消费一次）。 */
  readonly requestedProposalId?: string | null;
  readonly proposalNavSeq?: number;
  /** 深链消费结果：找到并选中为 true；队列数据就绪后仍未找到为 false。 */
  readonly onProposalNavResult?: (seq: number, found: boolean) => void;
  /**
   * Embedded mode used by 「超级肥鱼 · 她的成长」: hides the legacy two-tab strip and renders one
   * section (the parent page owns the four named sub-tabs). Default (omitted) keeps the full page.
   */
  readonly embeddedSection?: "triage" | "engine" | "records";
  /** Optional signal bookmark when the embedded records section is opened from a signal. */
  readonly recordSignalId?: string | null;
  /** Optional analysis deep-link source group (for example `corpus_triage`). */
  readonly requestedGroupKind?: string | null;
  /** Monotonic seq for the analysis deep link: a new seq moves the selected source group once. */
  readonly groupKindSeq?: number | null;
  /** Embedded navigation raised from the legacy desk to the parent's four real sub-tabs. */
  readonly onEmbeddedNavigate?: (target: "triage" | "engine" | "records", signalId?: string) => void;
}): ReactNode {
  const isActive = props.isActive !== false;
  const embeddedSection = props.embeddedSection;
  const isEmbedded = embeddedSection !== undefined;
  const recordsOnly = embeddedSection === "records";
  // ── Action feedback (remote data itself is owned by the shared SWR cache) ──
  const { notice, setNotice, error, setError } = useFeedback();
  const [resultId, setResultId] = useState<string | null>(null);

  // ── Workbench state ───────────────────────────────────────────────────────
  const [archiveSignal, setArchiveSignal] = useState<string | null>(null);
  // A blank bookmark opens the whole archive. A specific one locates the source.
  const archiveOpen = archiveSignal !== null;
  const [view, setView] = useState<EvolutionView>("triage");
  const activeView: EvolutionView = embeddedSection === "engine"
    ? "engine"
    : embeddedSection === "triage" || recordsOnly
      ? "triage"
      : view;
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
  const [resumingSnoozed, setResumingSnoozed] = useState(false);
  const autoSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const proposalNavAppliedRef = useRef<number | null>(null);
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

  // Ensure shared primitive base rules (.sf-btn/.sf-input/.sf-tab) exist even when EvolutionPage
  // is embedded outside .sf-root (e.g. inside SheHomePage 「她的成长」). Local --ev-* rules above
  // override their visuals with contract-15 vivid dual-theme tokens.
  useEffect(() => {
    acquireSurfaceStyles();
    return () => { releaseSurfaceStyles(); };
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
  const analysisEnabled = activeView === "engine" || hasRunningBatch || hasActiveAutoRun;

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
  const snoozedList = useMemo(
    () => brewingList.filter((p) => p.preflight?.snoozed === true),
    [brewingList],
  );
  const metrics = inbox?.metrics;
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
    enabled: isActive && autoPending === null && (activeView === "engine" || hasActiveAutoRun),
    intervalMs: 1500,
  });
  useEffect(() => {
    if (isActive && autoPending === null && activeView === "engine") void refreshAutoRuns();
  }, [autoPending, isActive, refreshAutoRuns, activeView]);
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

  // ── Shell proposal deep link: select the exact proposal once the inbox is ready ──
  useEffect(() => {
    const seq = props.proposalNavSeq;
    const wanted = (props.requestedProposalId ?? "").trim();
    if (seq === undefined || !wanted) return;
    if (proposalNavAppliedRef.current === seq) return;
    // Wait for the first inbox answer (cached data, fresh response, or a definitive error).
    if (inboxQuery.isLoading) return;
    if (!inbox && !inboxError) return;
    const match = readyList.some((p) => p.proposalId === wanted);
    // Cached payload without the target while a revalidation is in flight: wait for fresh truth.
    if (!match && inboxQuery.isValidating && !inboxError) return;
    proposalNavAppliedRef.current = seq;
    if (!match) {
      props.onProposalNavResult?.(seq, false);
      return;
    }
    if (riskFilter !== "all" && !queueItems.some((item) => item.key === `proposal:${wanted}`)) {
      setRiskFilter("all");
    }
    setSelectedKey(`proposal:${wanted}`);
    props.onProposalNavResult?.(seq, true);
  }, [
    props.proposalNavSeq,
    props.requestedProposalId,
    props.onProposalNavResult,
    inboxQuery.isLoading,
    inboxQuery.isValidating,
    inbox,
    inboxError,
    readyList,
    riskFilter,
    queueItems,
  ]);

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
      setNotice(res.data.wasEdited ? "已采纳修订版。" : "已采纳。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "adopt_failed",
        message: err instanceof Error ? err.message : "采纳失败，无法连接服务",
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
      setNotice("已拒绝。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "reject_failed",
        message: err instanceof Error ? err.message : "拒绝失败，无法连接服务",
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
          ? "已暂缓，并已调低该领域提醒频率。"
          : "已暂缓，系统会在后台自动重新预检。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "snooze_failed",
        message: err instanceof Error ? err.message : "暂缓失败，无法连接服务",
      });
    } finally {
      setBusyId(null);
    }
  };

  /** Resume every manually snoozed proposal via its original re-preflight route. */
  const resumeSnoozedProposals = async (): Promise<void> => {
    if (resumingSnoozed || busyId !== null || snoozedList.length === 0) return;
    setResumingSnoozed(true);
    setError(null);
    setNotice(null);
    setResultId(null);
    let resumed = 0;
    try {
      for (const p of snoozedList) {
        try {
          const res = await fetchSuperfish<DecisionProposalDto>(
            `/evolution/proposals/${encodeURIComponent(p.proposalId)}/preflight`,
            jsonRequestInit({}),
          );
          if (!res.ok) {
            setError({ code: res.code, message: res.message });
            break;
          }
          resumed += 1;
        } catch (err) {
          setError({
            code: "resume_snoozed_failed",
            message: err instanceof Error ? err.message : "恢复暂缓提案失败，无法连接服务",
          });
          break;
        }
      }
      if (resumed > 0) {
        setNotice(
          resumed === snoozedList.length
            ? `已恢复 ${resumed} 条暂缓提案进行预检。`
            : `已恢复 ${resumed} 条暂缓提案进行预检，其余尚未恢复。`,
        );
      }
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } finally {
      setResumingSnoozed(false);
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
      setNotice("已提交 AI 判断。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({ code: "delegate_ai_failed", message: err instanceof Error ? err.message : "授权失败，无法连接服务" });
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
          ? "已批准放行，审批已记录。"
          : "已驳回该请求。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "approval_failed",
        message: err instanceof Error ? err.message : "审批失败，无法连接服务",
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
      setResultId(res.data.readyState === "ready" ? res.data.proposalId : null);
      setNotice(
        res.data.readyState === "ready"
          ? `已提交并通过预检，「${res.data.title}」已进入「待拍板」。`
          : `已提交，系统会在后台自动预检：${res.data.preflight?.blockingReason ?? "等待预检"}`,
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "submit_failed",
        message: err instanceof Error ? err.message : "提交失败，无法连接服务",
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
      setNotice(
        res.data.status === "idle"
          ? brewingList.length > 0
            ? `暂无待复盘任务。还有 ${brewingList.length} 条提案等待后台自动预检。`
            : "暂无待处理复盘任务。"
          : "已执行一次复盘。",
      );
      await reloadAfterMutation();
    } catch (err) {
      setError({
        code: "tick_failed",
        message: err instanceof Error ? err.message : "复盘失败，请稍后重试",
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
          ? "已启动历史对话同步。"
          : `无需同步：${res.data.skippedReason ?? "暂无待同步的对话"}`,
      );
      // The POST already invalidated the `/corpus` domain; refresh the shared
      // `/corpus/overview` entry so the banner reflects the new run immediately.
      await refreshCorpus();
    } catch (err) {
      setError({
        code: "backfill_failed",
        message: err instanceof Error ? err.message : "同步历史对话失败",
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
      const groupLabel = analysisGroupLabel(groupKind);
      setNotice(
        res.data.items.length > 0
          ? res.data.running
            ? `已启动「${groupLabel}」，共 ${res.data.items.length} 条。`
            : `已为「${groupLabel}」处理 ${res.data.items.length} 条。`
          : `「${groupLabel}」暂无待处理内容。`,
      );
      await reloadAfterMutation();
    } catch (err) {
      setError({
        code: "pull_failed",
        message: err instanceof Error ? err.message : "分析失败，无法连接服务",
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
      setNotice("已请求中止该批次，已完成结果会保留。");
      await reloadAfterMutation();
    } catch (err) {
      setError({
        code: "abort_failed",
        message: err instanceof Error ? err.message : "中止失败，无法连接服务",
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
      const groupLabel = analysisGroupLabel(kind);
      if (res.data.status === "running" || res.data.status === "stopping") {
        setNotice(`已启动「${groupLabel}」自动运行。`);
      } else if (res.data.status === "done") {
        setNotice(`「${groupLabel}」自动运行已完成。`);
      } else if (res.data.status === "failed") {
        setError({
          code: "auto_run_failed",
          message: res.data.lastError ?? `「${groupLabel}」自动运行失败`,
        });
      } else {
        setNotice(`「${groupLabel}」当前未在自动运行（${AUTO_RUN_STATUS_ZH[res.data.status] ?? "未知状态"}）。`);
      }
      await reloadAfterMutation();
    } catch (err) {
      if (!mountedRef.current) return;
      setError({
        code: "auto_run_failed",
        message: err instanceof Error ? err.message : "启动失败，无法连接服务",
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
      const groupLabel = analysisGroupLabel(kind);
      if (res.data.status === "stopping") {
        setNotice(`正在停止「${groupLabel}」自动运行。`);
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
        message: err instanceof Error ? err.message : "停止失败，无法连接服务",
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
      if (archiveOpen || document.querySelector('[role="dialog"][aria-modal="true"]') || props.hasOpenOverlay || showComposer || rejecting || confirmingAi || e.defaultPrevented || e.repeat) return;
      if (isImeComposing(e)) return;
      if (typeof document !== "undefined" && document.querySelector(".sf-select-menu")) return;
      if (activeView !== "triage" || recordsOnly) return;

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
    archiveOpen,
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
    activeView,
    recordsOnly,
  ]);

  const tabs: ReadonlyArray<{ id: EvolutionView; title: string; count: number }> = [
    { id: "triage", title: "待拍板", count: pendingDecisionCount },
    { id: "engine", title: "分析引擎", count: runningBatchCount },
  ];
  const alert = error && <ErrorBanner {...error} onDismiss={() => setError(null)} />;
  const resultReady = resultId !== null && readyList.some(p => p.proposalId === resultId);
  const openComposer = (): void => {
    setError(null);
    setShowComposer(true);
  };
  const archiveBody = (bookmark?: string): ReactNode => (
    <>
      <p>{metrics && `已采纳 ${metrics.adoptedTotal} 条，其中修订 ${metrics.editAdoptedTotal} 条，保留反例 ${metrics.rejectedTotal} 条。`}</p>
      {brewingList.length > 0 && <details>
        <summary>还在核对或已暂缓 · {brewingList.length}</summary>
        {brewingList.map(p => <div key={p.proposalId} className="ev-row">
          <strong>{p.storyCard?.proposedTitle || p.title}</strong>
          <span>{p.preflight?.snoozed ? "已暂缓" : p.preflight?.blockingReason || "等待预检"}</span>
          <button className="sf-btn ev-end" type="button" onClick={() => {
            if (!isEmbedded) setArchiveSignal(null);
            openProvenance(p);
          }}>查看来源</button>
        </div>)}
      </details>}
      <Signals inbox={inbox!} isActive={isActive} bookmark={bookmark} />
    </>
  );
  return (
    <div className="sf-page sf-evolution" style={EVOLUTION_SF_BRIDGE_VARS}>
      <style>{EVOLUTION_STYLES}</style>

      {!isEmbedded && (
      <div className="ev-nav ev-row">
        <div className="sf-tabs" role="tablist" aria-label="进化" onKeyDown={(event) => {
          if (isImeComposing(event) || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          const tabEls = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
          const from = tabEls.indexOf(event.target as HTMLButtonElement);
          if (from < 0) return;
          const step = event.key === "ArrowLeft" ? -1 : 1;
          const index = event.key === "Home" ? 0 : event.key === "End" ? tabEls.length - 1
            : (from + step + tabEls.length) % tabEls.length;
          event.preventDefault();
          tabEls[index]?.focus();
          const nextTab = tabs[index];
          if (nextTab) setView(nextTab.id);
        }}>
          {tabs.map(({ id, title, count }) => (
            <button key={id} className="sf-tab" type="button" role="tab" id={`ev-tab-${id}`}
              aria-controls="ev-view" aria-selected={view === id} tabIndex={view === id ? 0 : -1}
              onClick={() => setView(id)}>
              <Stamp name={id==="triage" ? "seal" : "engine"} size={20}/>{title}
              <span className="ev-count" title={id === "engine" ? "活跃批次" : undefined}>{inbox ? count : "–"}</span>
            </button>
          ))}
        </div>
        <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={busyId !== null} onClick={openComposer}>
          <Stamp name="quill" size={19}/>新建经验
        </button>
        <button type="button" className="sf-btn sf-btn-sm" disabled={!inbox} onClick={()=>setArchiveSignal("")}>
          <Stamp name="journal" size={19}/>进化档案
        </button>
        <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm"
          disabled={inboxQuery.isValidating} onClick={() => void reloadAfterMutation()} title="刷新进化数据">
          <Glyph name="refresh" size={14} /><BusyLabel busy={inboxQuery.isValidating} pending="刷新中…">刷新</BusyLabel>
        </button>
      </div>
      )}

      {inboxError && (
        <ErrorBanner inline={!inbox} code={inboxError.code} message={`待拍板读取失败，请稍后重试。${inboxError.message}`}
          onRetry={() => void refreshInbox()} />
      )}
      {!showComposer && !rejecting && !confirmingAi && alert}
      {notice && (
        <Feedback key={notice.id} tone="ok" message={notice.message} persistent={!!resultId} onDismiss={() => setNotice(null)}>
          {resultReady && (
            <button type="button" className="sf-btn sf-btn-sm" disabled={editing} onClick={() => {
              setRiskFilter("all");
              setSelectedKey(`proposal:${resultId}`);
              if (isEmbedded) props.onEmbeddedNavigate?.("triage");
              else setView("triage");
              setNotice(null);
            }}>查看提案</button>
          )}
        </Feedback>
      )}

      <section
        id={isEmbedded ? undefined : "ev-view"}
        role={isEmbedded ? "region" : "tabpanel"}
        aria-label={isEmbedded ? (recordsOnly ? "成长记录" : embeddedSection === "engine" ? "后台批次" : "经验分诊") : undefined}
        aria-labelledby={isEmbedded ? undefined : `ev-tab-${view}`}
        className="ev-view"
      >
        {!inbox && !inboxError && (
          <div className="ev-panel ev-loading" role="status">
            <Glyph name="signals" size={22} /> 正在整理提案与审批…
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => void refreshInbox()}>重新读取</button>
          </div>
        )}
        {recordsOnly && inbox && (
          <div className="sf-evolution ev-archive ev-archive-inline" data-testid="ev-records-inline" style={EVOLUTION_SF_BRIDGE_VARS}>
            {archiveBody(props.recordSignalId || undefined)}
          </div>
        )}
        {inbox && activeView === "triage" && !recordsOnly && snoozedList.length > 0 && (
          <section className="ev-panel ev-snoozed-hint" aria-label="已暂缓提案">
            <p style={{ fontSize: 15 }}>你有 {snoozedList.length} 条已暂缓的提案尚未恢复。</p>
            <button type="button" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }}
              disabled={busyId !== null || resumingSnoozed}
              onClick={() => void resumeSnoozedProposals()}>
              <BusyLabel busy={resumingSnoozed} pending="恢复中…">恢复暂缓提案进行预检</BusyLabel>
            </button>
          </section>
        )}
        {inbox && activeView === "triage" && !recordsOnly && (
          triageCount === 0 ? (
            <GrowthPlate inbox={inbox} inspect={id=>{
              if (isEmbedded) props.onEmbeddedNavigate?.("records", id ?? undefined);
              else setArchiveSignal(id ?? "");
            }} analyze={()=>{
              if (isEmbedded) props.onEmbeddedNavigate?.("engine");
              else setView("engine");
            }}/>
          ) : (
            <div className="ev-desk">
              <div className="ev-pending">
                <button type="button" className="ev-fossil" onClick={()=>{
                  if (isEmbedded) props.onEmbeddedNavigate?.("records");
                  else setArchiveSignal("");
                }}>
                  <Plate subject="shell" size={136}/>
                  <span>回看判断 ↗</span>
                </button>
              <DecisionList items={queueItems} selectedKey={selectedKey} onSelect={setSelectedKey}
                riskFilter={riskFilter} setRiskFilter={setRiskFilter} disabled={editing || busyId !== null} />
              </div>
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
                  } />
                </section>
              )}
            </div>
          )
        )}
        {activeView === "engine" && (
          <AnalysisLab analysis={analysisSnapshot} tasks={tasksQuery.data} memoryCount={systemOverview?.counts.memories}
            initialGroupKind={props.requestedGroupKind ?? undefined}
            groupKindSeq={props.groupKindSeq ?? undefined}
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

      {archiveOpen && inbox && isActive && (
        <SfDialog layoutKind="reader" open width={860} title="进化档案" closeLabel="关闭档案" onClose={()=>setArchiveSignal(null)} dismissOnBackdrop>
          <div className="sf-evolution ev-archive" style={EVOLUTION_SF_BRIDGE_VARS}>
            {archiveBody(archiveSignal || undefined)}
          </div>
        </SfDialog>
      )}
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
