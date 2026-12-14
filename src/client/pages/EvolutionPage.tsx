/**
 * EvolutionPage · Optical Evolution Kernel (`v2/src/client/pages/EvolutionPage.tsx`)
 *
 * 1040×780 flush single-screen workbench with two optical viewpoints:
 *   A. 待我拍板 — 310px risk-triaged decision queue + focused review pane + fixed verdict dock.
 *   B. 分析引擎与信号 — flush KPI strip + analysis pipeline controls / live batches | brewing · signals · tasks.
 *
 * Interaction contract:
 *   - `selectedKey` is derived from the *visible* queue, so deciding or filtering a card can never
 *     leave the review pane pointing at a stale / out-of-range row.
 *   - `editing` / `rejecting` belong to the current selection and reset whenever it changes.
 *   - Keyboard: J/K move, ⌘/Ctrl+Enter adopt, E edit, R reject, S snooze, O provenance.
 *     Muted for overlays & the composer, IME composition, open `SfSelect` menus and typing targets
 *     (typing targets still honour ⌘/Ctrl+Enter).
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
  type PendingApprovalCardDto,
} from "../api.ts";
import {
  Badge,
  CoordTag,
  ErrorBanner,
  LinearProgressBar,
  NoticeBanner,
  SfConfirmAction,
  SfGlassModal,
  StatusDot,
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

// ═══ Types & constants ═══════════════════════════════════════════════════════

const PROPOSAL_KINDS = ["rule", "lesson", "procedure", "preference"] as const;
type ProposalKind = (typeof PROPOSAL_KINDS)[number];
type RiskFilter = "all" | "medium" | "low";
type EvolutionView = "triage" | "engine";
type EngineChip = "brewing" | "signals" | "tasks";

interface QueueApprovalItem {
  readonly kind: "approval";
  readonly key: string;
  readonly approval: PendingApprovalCardDto;
}

interface QueueProposalItem {
  readonly kind: "proposal";
  readonly key: string;
  readonly proposal: DecisionProposalDto;
}

type QueueItem = QueueApprovalItem | QueueProposalItem;

/** Four one-tap rejection reasons; every rejection is distilled into a counter-example case. */
const REJECT_PRESETS = [
  "不符合当前工作偏好",
  "证据不足，结论下得太满",
  "规则太笼统，落地无法执行",
  "上下文已变化，暂无必要",
] as const;

const BATCH_SIZE: Readonly<Record<AnalysisGroupKindDto, number>> = {
  vault_analysis: 10,
  corpus_triage: 50,
  corpus_distill: 20,
  memory_consolidate: 10,
};

const KIND_OPTIONS: readonly SfSelectOption<ProposalKind>[] = PROPOSAL_KINDS.map((kind) => ({
  value: kind,
  label: MEMORY_KIND_LONG_ZH[kind] ?? kind,
}));

const CORPUS_ORDER_OPTIONS: readonly SfSelectOption<"newest" | "oldest">[] = [
  { value: "newest", label: "最新对话优先", hint: "从最近会话向前粗筛" },
  { value: "oldest", label: "历史存量续跑", hint: "从最早会话断点续跑" },
];

const ROW = { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } as const;
const STACK = { display: "flex", flexDirection: "column", gap: 6 } as const;
const META_LABEL = {
  fontSize: 16,
  fontWeight: 600,
  letterSpacing: "0.08em",
  color: "var(--sf-ink-3)",
} as const;
const HINT = { fontSize: 16, lineHeight: 1.6, color: "var(--sf-ink-3)" } as const;
const BODY_TEXT = {
  margin: 0,
  fontSize: 16,
  lineHeight: 1.68,
  color: "var(--sf-ink-2)",
  whiteSpace: "pre-wrap",
} as const;
const COUNT_PILL = {
  fontSize: 16,
  fontWeight: 700,
  padding: "1px 5px",
  borderRadius: "var(--sf-r-micro)",
  background: "var(--sf-zone-soft)",
  color: "var(--sf-zone-accent)",
} as const;
const FLUSH_ITEM = {
  padding: "9px 12px",
  borderBottom: "1px solid var(--sf-hairline)",
  display: "flex",
  flexDirection: "column",
  gap: 4,
} as const;

// ═══ Pure helpers ════════════════════════════════════════════════════════════

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/** Number of changed code points between the proposal and the human revision (prefix/suffix diff). */
function countChangedUnits(base: string, next: string): number {
  const a = Array.from(base);
  const b = Array.from(next);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return Math.max(a.length - prefix - suffix, b.length - prefix - suffix);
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

function riskOf(p: DecisionProposalDto): { readonly label: string; readonly tone: "neutral" | "warn" | "danger" } {
  return RISK_META[p.riskTier] ?? { label: p.riskTier, tone: "neutral" };
}

function shortRef(value: string): string {
  return value.length > 16 ? `${value.slice(0, 14)}…` : value;
}

function batchPercent(b: AnalysisBatchDto): number {
  if (b.itemCount <= 0) return b.status === "done" ? 100 : 0;
  return Math.min(100, Math.round((b.processedCount / b.itemCount) * 100));
}

function isBatchLive(b: AnalysisBatchDto): boolean {
  return b.status === "running" || b.status === "queued";
}

// ═══ Page ════════════════════════════════════════════════════════════════════

export function EvolutionPage(props: {
  /** Keep-Alive gate: while hidden no polling / shortcut / hidden fetch runs. */
  readonly isActive?: boolean;
  readonly hasOpenOverlay?: boolean;
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const isActive = props.isActive !== false;
  // ── Action feedback (remote data itself is owned by the shared SWR cache) ──
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // ── Workbench state ───────────────────────────────────────────────────────
  const [view, setView] = useState<EvolutionView>("triage");
  const [engineChip, setEngineChip] = useState<EngineChip>("brewing");
  const [riskFilter, setRiskFilter] = useState<RiskFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [admissionNote, setAdmissionNote] = useState("");
  const [confirmingAi, setConfirmingAi] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [ticking, setTicking] = useState(false);

  // ── Corpus pipeline inputs ────────────────────────────────────────────────
  const [corpusOrder, setCorpusOrder] = useState<"newest" | "oldest">("newest");
  const [includeSubagents, setIncludeSubagents] = useState<boolean>(false);

  // ── Manual composer ───────────────────────────────────────────────────────
  const [showComposer, setShowComposer] = useState(false);
  const [newKind, setNewKind] = useState<ProposalKind>("lesson");
  const [newScope, setNewScope] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");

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
  const drawerOpen = view === "engine" || hasRunningBatch;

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
  const mutateCorpus = corpusQuery.mutate;

  const refreshTasks = tasksQuery.refresh;
  const refreshCorpus = corpusQuery.refresh;
  const refreshOverview = overviewQuery.refresh;

  /** Refresh only what is actually on screen after a successful mutation. */
  const reloadAfterMutation = useCallback(async (): Promise<void> => {
    const jobs: Array<Promise<unknown>> = [refreshInbox()];
    if (drawerOpen) jobs.push(refreshTasks(), refreshCorpus(), refreshOverview());
    await Promise.all(jobs);
  }, [drawerOpen, refreshCorpus, refreshInbox, refreshOverview, refreshTasks]);

  // ── Derived read models ───────────────────────────────────────────────────
  const highRisk = useMemo(() => inbox?.highRiskApprovals ?? [], [inbox]);
  const readyList = useMemo(() => inbox?.ready ?? [], [inbox]);
  const brewingList = useMemo(() => inbox?.brewing ?? [], [inbox]);
  const metrics = inbox?.metrics;
  const signals = inbox?.recentSignals ?? [];
  const analysisSnapshot = inbox?.analysisOverview ?? null;
  const batches = analysisSnapshot?.recentBatches ?? [];

  const filteredReady = useMemo(
    () => (riskFilter === "all" ? readyList : readyList.filter((p) => p.riskTier === riskFilter)),
    [readyList, riskFilter],
  );

  const queueItems = useMemo<readonly QueueItem[]>(
    () => [
      ...highRisk.map<QueueApprovalItem>((approval) => ({
        kind: "approval",
        key: `approval:${approval.approvalId}`,
        approval,
      })),
      ...filteredReady.map<QueueProposalItem>((proposal) => ({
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

  const runningBatchCount = useMemo(() => batches.filter(isBatchLive).length, [batches]);
  const memoryBatch = useMemo(
    () => batches.find((b) => b.groupKind === "memory_consolidate") ?? null,
    [batches],
  );

  const vaultTotal = analysisSnapshot?.vaultTotalDocs ?? 0;
  const vaultAnalyzed = analysisSnapshot?.vaultAnalyzedDocs ?? 0;
  const corpusTotal = analysisSnapshot?.corpusTotalSegments ?? 0;
  const corpusTriaged = analysisSnapshot?.corpusTriagedSegments ?? 0;
  const corpusHighValue = analysisSnapshot?.corpusHighValueSegments ?? 0;
  const vaultPct = vaultTotal > 0 ? Math.round((vaultAnalyzed / vaultTotal) * 100) : 0;
  const corpusPct = corpusTotal > 0 ? Math.round((corpusTriaged / corpusTotal) * 100) : 0;
  const memoryPct = memoryBatch && memoryBatch.itemCount > 0
    ? Math.min(100, Math.round((memoryBatch.processedCount / memoryBatch.itemCount) * 100))
    : 0;

  const triageCount = highRisk.length + readyList.length;
  const engineCount = brewingList.length > 0 ? brewingList.length : runningBatchCount;
  const hasPendingAiDelegation = useMemo(
    () => readyList.some((p) => p.aiDelegation?.status === "pending"),
    [readyList],
  );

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
  // v2.9: while any ready proposal awaits the owner-authorized AI judge, poll the inbox so the card
  // unlocks/appears as soon as the background verdict settles.
  usePolling(
    async () => {
      if (!isActive) return;
      await refreshInbox();
    },
    { enabled: isActive && hasPendingAiDelegation, intervalMs: 2000 },
  );

  // ── Selection integrity (never point at a row that is no longer visible) ──
  useEffect(() => {
    setSelectedKey((prev) => {
      if (queueItems.length === 0) return null;
      if (prev && queueItems.some((item) => item.key === prev)) return prev;
      return queueItems[0]?.key ?? null;
    });
  }, [queueItems]);

  // Card-scoped editing/rejecting state must never leak across cards.
  useEffect(() => {
    setEditing(false);
    setRejecting(false);
    setRejectReason("");
    setAdmissionNote("");
    setConfirmingAi(false);
  }, [selectedKey]);

  // ── Actions ───────────────────────────────────────────────────────────────
  const startEdit = (p: DecisionProposalDto): void => {
    setRejecting(false);
    setConfirmingAi(false);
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
    setConfirmingAi(false);
    setRejecting(true);
  };

  const openProvenance = (p: DecisionProposalDto): void => {
    const target = resolveProposalProvenance(p);
    props.onInspectProvenance(target.kind, target.id);
  };

  const adoptProposal = async (p: DecisionProposalDto, useEdits: boolean): Promise<void> => {
    if (busyId !== null) return;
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
    try {
      const payload = useEdits
        ? { title, body, note: "inline_edit_adopt", actor: "owner", ...(noteText ? { admissionNote: noteText } : {}) }
        : { note: "direct_adopt", actor: "owner", ...(noteText ? { admissionNote: noteText } : {}) };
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
      setConfirmingAi(false);
      setAdmissionNote("");
      const baseNotice = res.data.wasEdited
        ? "已按您的修订版采纳上线：原稿与定稿差异已客观留档，并已异步排队品味偏好剖析（剖析草稿需您确认后生效）。"
        : "已采纳上线，后续相关协作会自动参考这条经验。";
      setNotice(
        noteText ? `${baseNotice} 录入说明已追加到已发布记忆正文末尾。` : baseNotice,
      );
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
    if (busyId !== null) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<{ readonly distilledCaseId: string | null }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/reject`,
        jsonRequestInit({
          reason: rejectReason.trim() || REJECT_PRESETS[0],
          actor: "owner",
        }),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setRejecting(false);
      setRejectReason("");
      setConfirmingAi(false);
      setAdmissionNote("");
      discardEdit();
      setNotice("已拒绝，您的原因已静默沉淀为反例并调低同类提醒频率。");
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
    if (busyId !== null) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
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
      setConfirmingAi(false);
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
          ? "已暂缓并收起至「分析引擎与信号」（该领域多次暂缓，已调低提醒频率），随时可恢复。"
          : "已暂缓并收起至「分析引擎与信号」，随时可恢复。",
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
    if (busyId !== null) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<{ readonly authorizationId: string; readonly taskId: string }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/delegate-ai`,
        jsonRequestInit({ actor: "owner" }),
      );
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setConfirmingAi(false);
      setRejecting(false);
      discardEdit();
      setNotice("已授权 AI 判断：后台将按你配置的评审模型裁决「采纳上线」或「不采纳」并自动执行；授权凭据、结论与理由会在溯源里留痕。");
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "delegate_ai_failed",
        message: err instanceof Error ? err.message : "授权 AI 判断请求未能送达宿主",
      });
    } finally {
      setBusyId(null);
    }
  };

  const decideHighRisk = async (approvalId: string, decision: "approved" | "rejected"): Promise<void> => {
    if (busyId !== null) return;
    setBusyId(approvalId);
    setError(null);
    setNotice(null);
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
          ? "高风险操作已由您独立确认放行，并记入不可变审计。"
          : "已驳回该高风险操作请求。",
      );
      await reloadAfterMutation();
      props.onOverviewChanged?.();
    } catch (err) {
      setError({
        code: "approval_failed",
        message: err instanceof Error ? err.message : "人门裁决未能送达宿主",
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
    try {
      const res = await fetchSuperfish<DecisionProposalDto>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/preflight`,
        jsonRequestInit({}),
      );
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
    if (!newTitle.trim() || !newBody.trim() || busyId === "__new__") return;
    setBusyId("__new__");
    setError(null);
    setNotice(null);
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
            ? `后台复盘队列当前空闲（待处理模型任务 0 条）；下方另有 ${brewingList.length} 条酝酿/限流提案，可点「重新预检」刷新状态。`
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
    if (busyId === "corpus:backfill") return;
    setBusyId("corpus:backfill");
    setError(null);
    setNotice(null);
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
    if (busyId === key) return;
    setBusyId(key);
    setError(null);
    setNotice(null);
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
    if (busyId === key) return;
    setBusyId(key);
    setError(null);
    setNotice(null);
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

  // ── Keyboard shortcuts (triple-muted: overlay/composer, IME, SfSelect) ────
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      // Hard gate: single-letter shortcuts must never fire while this page is
      // kept alive behind another tab (J/K/E/R/S/O would silently adopt/reject).
      if (!isActive) return;
      if (props.hasOpenOverlay || showComposer) return;
      if (isImeComposing(e)) return;
      if (typeof document !== "undefined" && document.querySelector(".sf-select-menu")) return;
      if (view !== "triage") return;

      if (e.key === "Escape") {
        if (confirmingAi) {
          e.preventDefault();
          setConfirmingAi(false);
          return;
        }
        if (rejecting) {
          e.preventDefault();
          setRejecting(false);
          return;
        }
        if (editing) {
          e.preventDefault();
          discardEdit();
          return;
        }
      }

      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (focusedProposal && busyId === null && !confirmingAi) {
          e.preventDefault();
          void adoptProposal(focusedProposal, editing);
        }
        return;
      }

      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (confirmingAi) return;
      if (queueItems.length === 0) return;

      const key = e.key.toLowerCase();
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

      if (!selected) return;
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

  // ═══ Render helpers ═══════════════════════════════════════════════════════

  const renderQueueRow = (item: QueueItem): ReactNode => {
    const active = selectedKey === item.key;
    if (item.kind === "approval") {
      const a = item.approval;
      return (
        <button
          key={item.key}
          type="button"
          className="sf-queue-row"
          data-active={active}
          data-urgent="true"
          aria-current={active}
          onClick={() => setSelectedKey(item.key)}
        >
          <div style={ROW}>
            <StatusDot tone="danger" />
            <Badge tone="danger">高风险人门</Badge>
            <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}>
              {formatIso(a.requestedAt, "minute")}
            </span>
          </div>
          <strong
            style={{
              fontSize: 16,
              fontWeight: 600,
              lineHeight: 1.45,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {a.headline}
          </strong>
          <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
            {labelRequestedBy(a.requestedBy)} · {a.subjectKind}
          </span>
        </button>
      );
    }

    const p = item.proposal;
    const risk = riskOf(p);
    return (
      <button
        key={item.key}
        type="button"
        className="sf-queue-row"
        data-active={active}
        aria-current={active}
        onClick={() => setSelectedKey(item.key)}
      >
        <div style={ROW}>
          <StatusDot tone={risk.tone} />
          <Badge tone={risk.tone}>{risk.label}</Badge>
          <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}>
            {labelScopeShort(p.scopeId)}
          </span>
        </div>
        <strong
          style={{
            fontSize: 16,
            fontWeight: 600,
            lineHeight: 1.45,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {p.title}
        </strong>
        <div style={ROW}>
          <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>{MEMORY_KIND_LONG_ZH[p.kind] ?? p.kind}</span>
          {p.coldStart && <Badge tone="warn">冷启动</Badge>}
          {p.supersedesEntryId && <Badge tone="accent">取代旧条目</Badge>}
        </div>
      </button>
    );
  };

  const renderBatchRow = (b: AnalysisBatchDto): ReactNode => {
    const pct = batchPercent(b);
    const live = isBatchLive(b);
    const failed = b.status === "failed" || b.phase === "failed";
    const phaseMeta = ANALYSIS_PHASE_META[b.phase] ?? { label: b.phase, tone: "neutral" as const };
    return (
      <div
        key={b.batchId}
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 5,
          padding: "7px 0 7px 8px",
          borderTop: "1px solid var(--sf-hairline)",
          borderLeft: live ? "2px solid var(--sf-zone-accent)" : "2px solid transparent",
        }}
      >
        <div style={ROW}>
          <strong style={{ fontSize: 16 }}>{ANALYSIS_GROUP_ZH[b.groupKind] ?? b.groupKind}</strong>
          <Badge tone={phaseMeta.tone}>{phaseMeta.label}</Badge>
          <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>{shortRef(b.batchId)}</span>
          <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-2)", marginLeft: "auto" }}>
            {b.processedCount}/{b.itemCount} · {pct}%
          </span>
        </div>
        <LinearProgressBar
          percent={pct}
          height={4}
          tone={b.status === "done" ? "ok" : failed ? "danger" : "accent"}
        />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <span
            style={{
              fontSize: 16,
              color: "var(--sf-ink-3)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              maxWidth: "68%",
            }}
          >
            {b.currentLabel || (b.status === "done" ? "批次已完成" : "准备中…")}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            {live && (
              <button
                type="button"
                className="sf-btn sf-btn-sm sf-btn-danger"
                disabled={busyId === `abort:${b.batchId}`}
                onClick={() => void abortBatch(b.batchId)}
              >
                {busyId === `abort:${b.batchId}` ? "中止中…" : "中止"}
              </button>
            )}
            {failed && (
              <button
                type="button"
                className="sf-btn sf-btn-sm"
                disabled={busyId === `pull:${b.groupKind}`}
                onClick={() => void pullBatch(b.groupKind, BATCH_SIZE[b.groupKind])}
              >
                重试一批
              </button>
            )}
          </div>
        </div>
        {b.errorMessage && (
          <span style={{ fontSize: 16, lineHeight: 1.5, color: "var(--sf-danger)" }}>{b.errorMessage}</span>
        )}
      </div>
    );
  };

  const renderProposalDetail = (p: DecisionProposalDto): ReactNode => {
    const risk = riskOf(p);
    const busy = busyId === p.proposalId;
    const aiPending = p.aiDelegation?.status === "pending";
    const aiFailed = p.aiDelegation?.status === "failed";
    const locked = busyId !== null || aiPending;
    const changedUnits = editing
      ? countChangedUnits(p.storyCard.proposedTitle, editTitle) + countChangedUnits(p.storyCard.proposedBody, editBody)
      : 0;

    return (
      <>
        <div className="sf-tech-head" style={{ flexWrap: "wrap" }}>
          <div style={ROW}>
            <Badge tone={risk.tone}>{risk.label}</Badge>
            <Badge tone="neutral">{MEMORY_KIND_LONG_ZH[p.kind] ?? p.kind}</Badge>
            <Badge tone="ok">{p.storyCard.safetyBadge}</Badge>
            {p.storyCard.preflightBadge && <Badge tone="accent">{p.storyCard.preflightBadge}</Badge>}
            {p.editCount > 0 && <Badge tone="warn">已修订 {p.editCount} 次</Badge>}
            {aiPending && <Badge tone="accent">AI 判断中…</Badge>}
            {aiFailed && <Badge tone="danger">AI 判断失败</Badge>}
            {p.supersedesEntryId && (
              <span title={p.supersedesEntryId}>
                <Badge tone="accent">取代 {shortRef(p.supersedesEntryId)}</Badge>
              </span>
            )}
          </div>
          <button
            type="button"
            className="sf-btn sf-btn-sm sf-btn-ghost"
            style={{ marginLeft: "auto" }}
            title="两跳溯源（O）"
            onClick={() => openProvenance(p)}
          >
            查看来龙去脉 (O)
          </button>
        </div>

        <div className="sf-deck-scroll sf-pane-scroll">
          {/* ── Source story & evidence ───────────────────────────────────── */}
          <section className="sf-section-band">
            <span style={META_LABEL}>来源故事</span>
            <p style={BODY_TEXT}>{p.storyCard.originStory}</p>
            <span style={{ ...META_LABEL, marginTop: 2 }}>证据依据</span>
            <p style={BODY_TEXT}>{p.storyCard.evidenceBasis}</p>
            {(p.tags?.length ?? 0) > 0 && (
              <div style={ROW}>
                <span style={META_LABEL}>标签</span>
                {p.tags?.map((tag) => (
                  <Badge key={tag} tone="neutral">{tag}</Badge>
                ))}
              </div>
            )}
            {p.storyCard.preflightSummary && (
              <span style={HINT}>预检摘要：{p.storyCard.preflightSummary}</span>
            )}
            {p.storyCard.coldStartNote && (
              <div className="sf-alert-strip" data-tone="warn">
                <strong style={{ fontSize: 16 }}>冷启动提示</strong>
                <span style={{ fontSize: 16, lineHeight: 1.6, color: "var(--sf-ink-2)" }}>
                  {p.storyCard.coldStartNote}
                </span>
              </div>
            )}
            {aiFailed && (
              <div className="sf-alert-strip" data-tone="warn">
                <strong style={{ fontSize: 16 }}>AI 判断未完成</strong>
                <span style={{ fontSize: 16, lineHeight: 1.6, color: "var(--sf-ink-2)" }}>
                  {p.aiDelegation?.error
                    ? `上次授权未产出有效结论（${p.aiDelegation.error}）。你可以再次授权 AI 判断，或自行采纳/拒绝。`
                    : "上次授权未产出有效结论。你可以再次授权 AI 判断，或自行采纳/拒绝。"}
                </span>
              </div>
            )}
          </section>

          {/* ── Proposed entry (read block ⇄ live revision) ───────────────── */}
          <section className="sf-section-band">
            <div style={ROW}>
              <span style={META_LABEL}>拟入库内容</span>
              {editing && (
                <span
                  className="sf-mono"
                  style={{
                    fontSize: 16,
                    color: changedUnits > 0 ? "var(--sf-warn)" : "var(--sf-ink-3)",
                    marginLeft: "auto",
                  }}
                >
                  改动 {changedUnits} 个字符
                </span>
              )}
            </div>
            {editing ? (
              <div style={STACK}>
                <label style={META_LABEL} htmlFor="evo-edit-title">标题</label>
                <input
                  id="evo-edit-title"
                  className="sf-input"
                  value={editTitle}
                  placeholder="这条经验入库后的标题"
                  onChange={(e) => setEditTitle(e.target.value)}
                />
                <label style={META_LABEL} htmlFor="evo-edit-body">正文</label>
                <textarea
                  id="evo-edit-body"
                  className="sf-textarea"
                  rows={8}
                  value={editBody}
                  placeholder="写清适用场景、判断依据与边界。"
                  onChange={(e) => setEditBody(e.target.value)}
                />
                <span style={HINT}>原稿与修订稿会完整留档，供后续品味剖析与对账。</span>
              </div>
            ) : (
              <div className="sf-well" style={{ padding: "11px 13px", display: "flex", flexDirection: "column", gap: 6 }}>
                <strong style={{ fontSize: 18, fontWeight: 600, lineHeight: 1.5, color: "var(--sf-ink)" }}>
                  {p.storyCard.proposedTitle}
                </strong>
                <p style={BODY_TEXT}>{p.storyCard.proposedBody}</p>
              </div>
            )}
            {/* v2.9 · 录入说明：采纳时以「录入说明：…」追加到已发布记忆正文末尾，无需重写正文 */}
            <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
              <label style={META_LABEL} htmlFor="evo-admission-note">录入说明（选填）</label>
              <textarea
                id="evo-admission-note"
                className="sf-textarea"
                rows={2}
                value={admissionNote}
                placeholder="想补充的背景、边界或用途；采纳时会追加到已发布记忆正文末尾。"
                onChange={(e) => setAdmissionNote(e.target.value)}
                disabled={locked}
              />
              <span style={HINT}>无需重写正文：采纳时以「录入说明：…」追加到已发布记忆正文末尾，原提案仍完整留档。录入说明随「采纳上线」或「保存修订并采纳」同一通道提交。</span>
            </div>
          </section>

          {/* ── Impact ───────────────────────────────────────────────────── */}
          <section className="sf-section-band" style={{ borderBottom: 0 }}>
            <span style={META_LABEL}>生效影响</span>
            <p style={BODY_TEXT}>{p.storyCard.impactSummary}</p>
            <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
              领域 {labelScopeShort(p.scopeId)} · 提出于 {formatIso(p.proposedAt, "minute")}
            </span>
          </section>
        </div>

        {/* ── Verdict dock ────────────────────────────────────────────────── */}
        <div className="sf-verdict-dock">
          {rejecting ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={ROW}>
                <span style={META_LABEL}>拒绝理由（静默沉淀为反例）</span>
                <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}>
                  ESC 取消
                </span>
              </div>
              <div className="sf-chip-bar">
                {REJECT_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="sf-chip"
                    data-active={rejectReason === preset}
                    onClick={() => setRejectReason(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <input
                  className="sf-input"
                  style={{ flex: "1 1 240px", minWidth: 0 }}
                  value={rejectReason}
                  aria-label="拒绝理由"
                  placeholder="也可以直接写一句原因…"
                  onChange={(e) => setRejectReason(e.target.value)}
                  onKeyDown={createEnterHandler((e) => {
                    if (e.metaKey || e.ctrlKey || !rejectReason.trim()) return;
                    void rejectProposal(p);
                  })}
                />
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-danger"
                  disabled={busy}
                  onClick={() => void rejectProposal(p)}
                >
                  {busy ? "提交中…" : "确认拒绝并记为反例"}
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-ghost"
                  disabled={busy}
                  onClick={() => {
                    setRejecting(false);
                    setRejectReason("");
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          ) : confirmingAi ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={ROW}>
                <span style={META_LABEL}>授权 AI 判断并直接裁决</span>
                <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}>
                  ESC 取消
                </span>
              </div>
              <span style={{ ...HINT, whiteSpace: "normal", lineHeight: 1.6 }}>
                确认后，本条将交由后台 AI（使用你在设置里配置的评审模型）裁决「采纳上线」或「不采纳」并<strong>自动执行</strong>。你的点击会作为授权凭据留痕（on_behalf_of=human:owner，delegation_ref=授权号）；AI 的结论、理由与模型可在溯源查看。适用于你看不懂的纯技术条目；已落库的裁决不可撤回。
              </span>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-ghost"
                  disabled={busy}
                  onClick={() => setConfirmingAi(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-primary"
                  disabled={busy}
                  onClick={() => void delegateProposalToAi(p)}
                >
                  {busy ? "授权中…" : "确认授权并交由 AI 裁决"}
                </button>
              </div>
            </div>
          ) : editing ? (
            <>
              <div style={ROW}>
                <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                  编辑态 · 改动 {changedUnits} 个字符 · ⌘/Ctrl+↵ 保存并采纳
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6, flexWrap: "wrap" }}>
                <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy} onClick={discardEdit}>
                  放弃修改
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-primary"
                  disabled={locked}
                  onClick={() => void adoptProposal(p, true)}
                >
                  {busy ? "采纳中…" : "保存修订并采纳"}
                </button>
              </div>
            </>
          ) : (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                {aiPending
                  ? "AI 判断中…（已获你的授权，完成后将自动采纳/拒绝并留痕）"
                  : "⌘/Ctrl+↵ 采纳 · E 改句 · S 暂缓 · R 拒绝 · O 溯源"}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-danger"
                  disabled={locked}
                  onClick={openReject}
                >
                  不采纳 (R)
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  disabled={locked}
                  onClick={() => void snoozeProposal(p)}
                >
                  先放着 (S)
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-soft"
                  disabled={locked}
                  onClick={() => startEdit(p)}
                >
                  改几句再采纳 (E)
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-soft"
                  disabled={locked}
                  title="授权 AI 代理你判断这条提案：后台 AI 将裁决采纳或拒绝并自动执行，授权凭据与理由全程留痕"
                  onClick={() => {
                    setRejecting(false);
                    setConfirmingAi(true);
                  }}
                >
                  {aiPending ? "AI 判断中…" : "授权AI判断"}
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-primary"
                  disabled={locked}
                  onClick={() => void adoptProposal(p, false)}
                >
                  {busy ? "采纳中…" : "采纳上线 (⌘↵)"}
                </button>
              </div>
            </div>
          )}
        </div>
      </>
    );
  };

  const renderApprovalDetail = (a: PendingApprovalCardDto): ReactNode => {
    const busy = busyId === a.approvalId;
    const locked = busyId !== null;
    return (
      <>
        <div className="sf-tech-head" style={{ flexWrap: "wrap" }}>
          <div style={ROW}>
            <span className="sf-tech-code">{"// HUMAN GATE"}</span>
            <Badge tone="danger">高风险 · 独立确认</Badge>
            <StatusDot tone="danger" />
          </div>
          <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>{shortRef(a.approvalId)}</span>
        </div>

        <div className="sf-deck-scroll sf-pane-scroll">
          <section className="sf-section-band">
            <span style={META_LABEL}>待批事项</span>
            <h2 style={{ margin: 0, fontSize: 22, fontWeight: 600, lineHeight: 1.5, color: "var(--sf-ink)" }}>
              {a.headline}
            </h2>
            <p style={BODY_TEXT}>{a.note}</p>
          </section>

          <section className="sf-section-band">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 9 }}>
              <div style={STACK}>
                <span style={META_LABEL}>对象类型</span>
                <span className="sf-mono" style={{ fontSize: 16 }}>{a.subjectKind}</span>
              </div>
              <div style={STACK}>
                <span style={META_LABEL}>对象标识</span>
                <span className="sf-mono" style={{ fontSize: 16, wordBreak: "break-all" }}>{a.subjectId}</span>
              </div>
              <div style={STACK}>
                <span style={META_LABEL}>请求方</span>
                <span style={{ fontSize: 16 }}>{labelRequestedBy(a.requestedBy)}</span>
              </div>
              <div style={STACK}>
                <span style={META_LABEL}>请求时间</span>
                <span className="sf-mono" style={{ fontSize: 16 }}>{formatIso(a.requestedAt, "datetime")}</span>
              </div>
            </div>
          </section>

          <section className="sf-section-band" style={{ borderBottom: 0 }}>
            <div className="sf-alert-strip" data-tone="danger" role="alert">
              <strong style={{ fontSize: 16 }}>严禁批量放行</strong>
              <span style={{ fontSize: 16, lineHeight: 1.6, color: "var(--sf-ink-2)" }}>
                这是八处不可代人门之一：BOT 是提案人，不是签字人。每次放行都必须可追溯到具体签字人并记入不可变审计。
              </span>
            </div>
          </section>
        </div>

        <div className="sf-verdict-dock">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
              逐条独立确认，不能代替他人签字。
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="sf-btn sf-btn-sm sf-btn-danger"
                disabled={locked}
                onClick={() => void decideHighRisk(a.approvalId, "rejected")}
              >
                驳回
              </button>
              <SfConfirmAction
                label="逐条确认放行"
                confirmLabel="确认独立放行"
                busyLabel="放行中…"
                busy={busy}
                disabled={locked}
                onConfirm={() => decideHighRisk(a.approvalId, "approved")}
              />
            </div>
          </div>
        </div>
      </>
    );
  };

  const renderEmptyState = (): ReactNode => (
    <>
      <div className="sf-tech-head">
        <span className="sf-tech-code">{"// EVOLUTION.CLEAR"}</span>
        <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>QUEUE 0</span>
      </div>
      <div className="sf-deck-scroll sf-pane-scroll" style={{ padding: "26px 24px" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 660 }}>
          <CoordTag tone="accent">EVO·CLEAR</CoordTag>
          <h2 style={{ margin: 0, fontSize: 28, fontWeight: 600, letterSpacing: "-0.01em", color: "var(--sf-ink)" }}>
            队列已清空，意识流保持安静
          </h2>
          <p style={{ ...BODY_TEXT, color: "var(--sf-ink-3)" }}>
            没有待您拍板的熟件，也没有被拦截的高风险操作。后台仍在把会话沉淀成经验，新的熟件会自动送到这里。
          </p>
          <div className="sf-kpi-strip" style={{ border: "1px solid var(--sf-hairline)", borderRadius: 4 }}>
            <div className="sf-kpi-cell">
              <div className="sf-kpi-label">待我拍板</div>
              <div className="sf-kpi-val">0</div>
            </div>
            <div className="sf-kpi-cell">
              <div className="sf-kpi-label">后台酝酿</div>
              <div className="sf-kpi-val">{brewingList.length}</div>
            </div>
            <div className="sf-kpi-cell">
              <div className="sf-kpi-label">已采纳</div>
              <div className="sf-kpi-val">{metrics?.adoptedTotal ?? 0}</div>
            </div>
            <div className="sf-kpi-cell">
              <div className="sf-kpi-label">反例</div>
              <div className="sf-kpi-val">{metrics?.rejectedTotal ?? 0}</div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={() => setView("engine")}>
              前往分析引擎与信号
            </button>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => setShowComposer(true)}>
              + 手动沉淀经验
            </button>
          </div>
        </div>
      </div>
    </>
  );

  // ═══ Render ══════════════════════════════════════════════════════════════

  return (
    <>
      <div className="sf-deck-shell">
        {/* ── Optical control bar ─────────────────────────────────────────── */}
        <section className="sf-glass sf-deck-bar">
          <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0, flexWrap: "wrap" }}>
            <CoordTag tone="accent">EVO·KERNEL</CoordTag>
            <div className="sf-tabs" role="tablist" aria-label="进化主工位">
              <button
                type="button"
                role="tab"
                className="sf-tab"
                aria-selected={view === "triage"}
                onClick={() => setView("triage")}
              >
                待我拍板
                <span className="sf-mono" style={COUNT_PILL}>{triageCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                className="sf-tab"
                aria-selected={view === "engine"}
                onClick={() => setView("engine")}
              >
                分析引擎与信号
                <span className="sf-mono" style={COUNT_PILL}>{engineCount}</span>
              </button>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 9, flexWrap: "wrap", marginLeft: "auto" }}>
            <span
              className="sf-mono"
              style={{ display: "inline-flex", alignItems: "center", gap: 9, fontSize: 16, color: "var(--sf-ink-3)" }}
            >
              <span>已采纳 <strong style={{ color: "var(--sf-ok)" }}>{metrics?.adoptedTotal ?? 0}</strong></span>
              <span>修订采纳 <strong style={{ color: "var(--sf-zone-accent)" }}>{metrics?.editAdoptedTotal ?? 0}</strong></span>
              <span>反例 <strong style={{ color: "var(--sf-danger)" }}>{metrics?.rejectedTotal ?? 0}</strong></span>
            </span>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => setShowComposer(true)}>
              + 手动沉淀经验
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              disabled={inboxQuery.isValidating}
              onClick={() => void reloadAfterMutation()}
            >
              {inboxQuery.isValidating ? "刷新中…" : "刷新"}
            </button>
          </div>
        </section>

        {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void refreshInbox()} />}
        {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

        {/* ═══ View A · 待我拍板 ═══════════════════════════════════════════ */}
        {view === "triage" ? (
          <section className="sf-glass sf-optic-stage sf-deck-grid">
            <aside className="sf-deck-col">
              <div className="sf-tech-head" style={{ flexWrap: "wrap" }}>
                <span className="sf-tech-code">{`// QUEUE · ${queueItems.length}`}</span>
                <div className="sf-chip-bar" role="group" aria-label="风险过滤">
                  <button
                    type="button"
                    className="sf-chip"
                    data-active={riskFilter === "all"}
                    onClick={() => setRiskFilter("all")}
                  >
                    全部
                  </button>
                  <button
                    type="button"
                    className="sf-chip"
                    data-active={riskFilter === "medium"}
                    onClick={() => setRiskFilter("medium")}
                  >
                    中风险
                  </button>
                  <button
                    type="button"
                    className="sf-chip"
                    data-active={riskFilter === "low"}
                    onClick={() => setRiskFilter("low")}
                  >
                    低风险
                  </button>
                </div>
              </div>
              <div className="sf-deck-scroll sf-pane-scroll">
                {!inbox ? (
                  <div style={{ padding: "12px 13px", fontSize: 16, color: "var(--sf-ink-3)" }}>
                    {inboxError
                      ? "决策队列暂不可用，可在右侧「重新读取故事卡」。"
                      : "正在载入决策队列…"}
                  </div>
                ) : queueItems.length === 0 ? (
                  <div style={{ padding: "16px 13px", display: "flex", flexDirection: "column", gap: 8 }}>
                    <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>当前视图没有待处理项</span>
                    <span style={HINT}>
                      {riskFilter === "all"
                        ? "熟件与被拦截的高风险操作都已清空，后台仍在正常工作。"
                        : "该风险档位暂无熟件，可切回「全部」查看其他待拍板项。"}
                    </span>
                    {riskFilter !== "all" && (
                      <button type="button" className="sf-btn sf-btn-sm" onClick={() => setRiskFilter("all")}>
                        查看全部
                      </button>
                    )}
                  </div>
                ) : (
                  queueItems.map(renderQueueRow)
                )}
              </div>
            </aside>

            <div className="sf-deck-col">
              {!inbox ? (
                inboxError ? (
                  <div className="sf-deck-scroll sf-pane-scroll" style={{ padding: "18px 20px" }}>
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
                      <div style={{ fontSize: 16, color: "var(--sf-ink)" }}>{inboxError.message}</div>
                      <div style={{ fontSize: 16, color: "var(--sf-ink-2)", maxWidth: 520 }}>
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
                  </div>
                ) : (
                  <div className="sf-deck-scroll sf-pane-scroll" style={{ padding: "26px 24px" }}>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10 }}>
                      <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                        EVO·KERNEL · 正在整理待拍板故事卡…
                      </span>
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        style={{ fontSize: 16 }}
                        onClick={() => void refreshInbox()}
                      >
                        没反应？点此重试
                      </button>
                    </div>
                  </div>
                )
              ) : focusedApproval ? (
                renderApprovalDetail(focusedApproval)
              ) : focusedProposal ? (
                renderProposalDetail(focusedProposal)
              ) : (
                renderEmptyState()
              )}
            </div>
          </section>
        ) : (
          <>
            {/* ═══ View B · 分析引擎与信号 ═════════════════════════════════ */}
            {!inbox && inboxError && (
              <div
                className="sf-glass"
                role="alert"
                style={{
                  flexShrink: 0,
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 12px",
                  flexWrap: "wrap",
                  borderColor: "var(--sf-danger-border)",
                }}
              >
                <Badge tone="danger">待拍板故事卡读取未完成</Badge>
                <span style={{ fontSize: 16, color: "var(--sf-ink)", flex: "1 1 260px", minWidth: 0 }}>
                  {inboxError.message}
                </span>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm sf-btn-primary"
                  onClick={() => void refreshInbox()}
                >
                  重新读取故事卡
                </button>
              </div>
            )}
            <div className="sf-glass sf-kpi-strip">
              <div className="sf-kpi-cell">
                <div className="sf-kpi-label">
                  知识库进度
                  <span className="sf-mono" style={{ fontSize: 16 }}>{vaultPct}%</span>
                </div>
                <div className="sf-kpi-val">
                  {vaultAnalyzed}
                  <span style={{ fontSize: 16, fontWeight: 500, color: "var(--sf-ink-3)" }}> / {vaultTotal}</span>
                </div>
                <LinearProgressBar percent={vaultPct} height={3} tone="accent" />
              </div>
              <div className="sf-kpi-cell">
                <div className="sf-kpi-label">
                  语料粗筛
                  <span className="sf-mono" style={{ fontSize: 16 }}>{corpusPct}%</span>
                </div>
                <div className="sf-kpi-val">
                  {corpusTriaged}
                  <span style={{ fontSize: 16, fontWeight: 500, color: "var(--sf-ink-3)" }}> / {corpusTotal}</span>
                </div>
                <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>高价值 {corpusHighValue} 段</span>
              </div>
              <div className="sf-kpi-cell">
                <div className="sf-kpi-label">
                  记忆整理进度
                  <span className="sf-mono" style={{ fontSize: 16 }}>{memoryPct}%</span>
                </div>
                <div className="sf-kpi-val">
                  {memoryBatch?.processedCount ?? 0}
                  <span style={{ fontSize: 16, fontWeight: 500, color: "var(--sf-ink-3)" }}>
                    {" / "}{memoryBatch?.itemCount ?? 0}
                  </span>
                </div>
                <LinearProgressBar percent={memoryPct} height={3} tone={memoryBatch?.status === "running" ? "accent" : "ok"} />
              </div>
              <div className="sf-kpi-cell">
                <div className="sf-kpi-label">
                  酝酿与信号
                  <span className="sf-mono" style={{ fontSize: 16 }}>{signals.length} 信号</span>
                </div>
                <div className="sf-kpi-val">{brewingList.length}</div>
                <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                  系统记忆 {systemOverview?.counts.memories ?? 0} 条 · 后台任务 {tasks.length}
                </span>
              </div>
            </div>

            <section className="sf-glass sf-optic-stage sf-deck-grid sf-deck-grid--equal">
              {/* ── Left · Analysis pipeline ──────────────────────────────── */}
              <aside className="sf-deck-col">
                <div className="sf-tech-head">
                  <span className="sf-tech-code">{"// ANALYSIS.PIPELINE"}</span>
                  <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                    活跃批次 {runningBatchCount} · {hasRunningBatch || isBackfillRunning ? "LIVE 1500ms" : "IDLE"}
                  </span>
                </div>
                <div className="sf-deck-scroll sf-pane-scroll">
                  <section className="sf-section-band">
                    <div style={ROW}>
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm sf-btn-primary"
                        disabled={ticking}
                        onClick={() => void runWorkerTick()}
                      >
                        {ticking ? "执行中…" : "触发一次后台复盘"}
                      </button>
                      <span style={{ ...HINT, flex: "1 1 220px" }}>
                        后台异步消费模型任务；遇配额耗尽或超时自动置 parked 并走确定性回退，绝不阻塞本页。
                      </span>
                    </div>
                  </section>

                  {corpusOverview && (
                    <div style={{ padding: "8px 10px", borderBottom: "1px solid var(--sf-hairline)" }}>
                      <CorpusBackfillBanner
                        corpusOverview={corpusOverview}
                        density="compact"
                        updatedAt={corpusOverviewUpdatedAt}
                        triggerBusy={busyId === "corpus:backfill"}
                        onTriggerBackfill={triggerBackfill}
                        pollWhenRunning={false}
                        onPolledOverview={(data) => {
                          mutateCorpus(data);
                        }}
                      />
                    </div>
                  )}

                  <section className="sf-section-band">
                    <div style={ROW}>
                      <strong style={{ fontSize: 16 }}>{ANALYSIS_GROUP_ZH.vault_analysis ?? "知识库分析组"}</strong>
                      <span style={HINT}>只读采样 · 每次 {BATCH_SIZE.vault_analysis} 篇</span>
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        style={{ marginLeft: "auto" }}
                        disabled={busyId === "pull:vault_analysis"}
                        onClick={() => void pullBatch("vault_analysis", BATCH_SIZE.vault_analysis)}
                      >
                        {busyId === "pull:vault_analysis" ? "拉取中…" : `拉取 ${BATCH_SIZE.vault_analysis} 篇`}
                      </button>
                    </div>
                    <span style={HINT}>把个人知识库文档切成只读样本，产出候选经验与待办线索。</span>
                  </section>

                  <section className="sf-section-band">
                    <div style={ROW}>
                      <strong style={{ fontSize: 16 }}>全域语料分析组</strong>
                      <span style={HINT}>一阶粗筛 · 二阶深炼</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <SfSelect<"newest" | "oldest">
                        value={corpusOrder}
                        options={CORPUS_ORDER_OPTIONS}
                        onChange={(next) => setCorpusOrder(next)}
                        ariaLabel="语料拉取排序"
                        style={{ minWidth: 152 }}
                      />
                      <button
                        type="button"
                        className="sf-chip"
                        data-active={includeSubagents}
                        aria-pressed={includeSubagents}
                        onClick={() => setIncludeSubagents((prev) => !prev)}
                      >
                        {includeSubagents ? "含子代理会话" : "仅主会话"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        style={{ marginLeft: "auto" }}
                        disabled={busyId === "pull:corpus_triage"}
                        onClick={() => void pullBatch("corpus_triage", BATCH_SIZE.corpus_triage)}
                      >
                        {busyId === "pull:corpus_triage" ? "拉取中…" : `一阶粗筛 · ${BATCH_SIZE.corpus_triage}`}
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        disabled={busyId === "pull:corpus_distill"}
                        onClick={() => void pullBatch("corpus_distill", BATCH_SIZE.corpus_distill)}
                      >
                        {busyId === "pull:corpus_distill" ? "拉取中…" : `二阶深炼 · ${BATCH_SIZE.corpus_distill}`}
                      </button>
                    </div>
                  </section>

                  <section className="sf-section-band">
                    <div style={ROW}>
                      <strong style={{ fontSize: 16 }}>
                        {ANALYSIS_GROUP_ZH.memory_consolidate ?? "记忆整理与职能打磨组"}
                      </strong>
                      <span style={HINT}>后台整理相似记忆并起草职能优化</span>
                      <button
                        type="button"
                        className="sf-btn sf-btn-sm"
                        style={{ marginLeft: "auto" }}
                        disabled={busyId === "pull:memory_consolidate"}
                        onClick={() => void pullBatch("memory_consolidate", BATCH_SIZE.memory_consolidate)}
                      >
                        {busyId === "pull:memory_consolidate" ? "启动中…" : `整理 ${BATCH_SIZE.memory_consolidate} 条`}
                      </button>
                    </div>
                    <LinearProgressBar
                      percent={memoryPct}
                      height={5}
                      tone={memoryBatch?.status === "running" ? "accent" : "ok"}
                    />
                    <div style={ROW}>
                      <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                        {memoryBatch
                          ? `${memoryBatch.processedCount} / ${memoryBatch.itemCount} 条 · ${ANALYSIS_PHASE_META[memoryBatch.phase]?.label ?? memoryBatch.phase}`
                          : "尚无记忆整理批次"}
                      </span>
                    </div>
                  </section>

                  <section className="sf-section-band" style={{ borderBottom: 0 }}>
                    <div style={ROW}>
                      <span style={META_LABEL}>实时分析批次</span>
                      <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}>
                        {batches.length} 条 · 显示前 6
                      </span>
                    </div>
                    {batches.length === 0 ? (
                      <span style={HINT}>暂无分析批次。点上方按钮拉取一批只读样本，进度会在这里实时刷新。</span>
                    ) : (
                      batches.slice(0, 6).map(renderBatchRow)
                    )}
                  </section>
                </div>
              </aside>

              {/* ── Right · Brewing / signals / tasks ─────────────────────── */}
              <div className="sf-deck-col">
                <div className="sf-tech-head" style={{ flexWrap: "wrap" }}>
                  <div className="sf-chip-bar" role="group" aria-label="后台状态切换">
                    <button
                      type="button"
                      className="sf-chip"
                      data-active={engineChip === "brewing"}
                      onClick={() => setEngineChip("brewing")}
                    >
                      酝酿与限流 ({brewingList.length})
                    </button>
                    <button
                      type="button"
                      className="sf-chip"
                      data-active={engineChip === "signals"}
                      onClick={() => setEngineChip("signals")}
                    >
                      进化信号 ({signals.length})
                    </button>
                    <button
                      type="button"
                      className="sf-chip"
                      data-active={engineChip === "tasks"}
                      onClick={() => setEngineChip("tasks")}
                    >
                      后台任务 ({tasks.length})
                    </button>
                  </div>
                  <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                    {hasRunningBatch || isBackfillRunning ? "LIVE" : "IDLE"}
                  </span>
                </div>
                <div className="sf-deck-scroll sf-pane-scroll">
                  {engineChip === "brewing" && (
                    <>
                      <div
                        style={{
                          padding: "8px 12px",
                          borderBottom: "1px solid var(--sf-hairline)",
                          fontSize: 16,
                          lineHeight: 1.6,
                          color: "var(--sf-ink-3)",
                        }}
                      >
                        每领域同屏限流 {inbox?.maxReadyPerScope ?? 3} 条，避免积压疲劳；到达限流仍在后台排队，可点「重新预检」刷新。
                      </div>
                      {brewingList.length === 0 ? (
                        <div style={{ padding: "14px 12px" }}>
                          <span style={HINT}>没有正在酝酿的提案，后台空闲。</span>
                        </div>
                      ) : (
                        brewingList.map((p) => {
                          const risk = riskOf(p);
                          const busy = busyId === p.proposalId;
                          return (
                            <div key={p.proposalId} style={FLUSH_ITEM}>
                              <div style={ROW}>
                                <Badge tone={risk.tone}>{risk.label}</Badge>
                                <Badge tone="neutral">{MEMORY_KIND_LONG_ZH[p.kind] ?? p.kind}</Badge>
                                {p.preflight?.snoozed && <Badge tone="warn">已暂缓</Badge>}
                                {p.preflight?.rateLimited && <Badge tone="warn">限流排队</Badge>}
                                <button
                                  type="button"
                                  className="sf-btn sf-btn-sm"
                                  style={{ marginLeft: "auto" }}
                                  disabled={busy}
                                  onClick={() => void preflightProposal(p)}
                                >
                                  {busy ? "预检中…" : "重新预检"}
                                </button>
                              </div>
                              <strong style={{ fontSize: 16, fontWeight: 600, lineHeight: 1.45 }}>{p.title}</strong>
                              <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                                {labelScopeShort(p.scopeId)} · {p.preflight?.blockingReason ?? "等待后台整理"}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </>
                  )}

                  {engineChip === "signals" && (
                    signals.length === 0 ? (
                      <div style={{ padding: "14px 12px" }}>
                        <span style={HINT}>还没有沉淀信号。采纳、修订、拒绝与暂缓都会在这里留下可对账的痕迹。</span>
                      </div>
                    ) : (
                      signals.map((signal) => (
                        <div key={signal.signalId} style={FLUSH_ITEM}>
                          <div style={ROW}>
                            <Badge
                              tone={
                                signal.distilledStatus === "distilled"
                                  ? "ok"
                                  : signal.distilledStatus === "pending"
                                    ? "warn"
                                    : "neutral"
                              }
                            >
                              {signal.distilledStatus === "distilled"
                                ? "已沉淀"
                                : signal.distilledStatus === "pending"
                                  ? "沉淀中"
                                  : "已跳过"}
                            </Badge>
                            <span style={{ fontSize: 16, fontWeight: 600 }}>
                              {SIGNAL_KIND_LABELS[signal.kind] ?? signal.kind}
                            </span>
                            <span
                              className="sf-mono"
                              style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}
                            >
                              {formatIso(signal.createdAt, "minute")}
                            </span>
                          </div>
                          <span style={{ fontSize: 16, lineHeight: 1.55, color: "var(--sf-ink-2)" }}>
                            {signal.summary}
                          </span>
                          <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                            {signal.targetKind} · {shortRef(signal.targetId)}
                          </span>
                        </div>
                      ))
                    )
                  )}

                  {engineChip === "tasks" && (
                    tasks.length === 0 ? (
                      <div style={{ padding: "14px 12px" }}>
                        <span style={HINT}>没有后台 AI 任务。触发一次后台复盘后，任务会队列式出现在这里。</span>
                      </div>
                    ) : (
                      tasks.slice(0, 10).map((task) => {
                        const meta = AI_TASK_STATUS_META[task.status] ?? {
                          label: task.status,
                          tone: "neutral" as const,
                        };
                        return (
                          <div key={task.taskId} style={FLUSH_ITEM}>
                            <div style={ROW}>
                              <StatusDot tone={meta.tone} />
                              <span style={{ fontSize: 16, fontWeight: 600 }}>{labelAiTaskKind(task.kind)}</span>
                              <Badge tone={meta.tone}>{meta.label}</Badge>
                              <span
                                className="sf-mono"
                                style={{ fontSize: 16, color: "var(--sf-ink-3)", marginLeft: "auto" }}
                              >
                                {formatIso(task.updatedAt, "minute")}
                              </span>
                            </div>
                            <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-2)" }}>
                              {labelScopeShort(task.scope)} · {task.estimateUnits}
                              {task.actualUnits !== null ? `/${task.actualUnits}` : ""} units
                            </span>
                            {task.parkReason && (
                              <span style={{ fontSize: 16, lineHeight: 1.5, color: "var(--sf-warn)" }}>
                                {labelParkReason(task.parkReason)}
                              </span>
                            )}
                          </div>
                        );
                      })
                    )
                  )}
                </div>
              </div>
            </section>
          </>
        )}
      </div>

      {/* ═══ Centered composer · manual experience deposition ═══════════ */}
      <SfGlassModal
        open={showComposer}
        title="手动沉淀经验"
        coord="EVO·MANUAL"
        subtitle="只录入经验本身；冲突预检、限流排队与呈批全部由后台自动完成。"
        width={560}
        onClose={() => setShowComposer(false)}
        footer={
          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6 }}>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={() => setShowComposer(false)}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-primary"
              disabled={!newTitle.trim() || !newBody.trim() || busyId === "__new__"}
              onClick={() => void submitProposal()}
            >
              {busyId === "__new__" ? "提交中…" : "提交并自动预检"}
            </button>
          </div>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 11 }}>
          <div style={STACK}>
            <span style={META_LABEL}>经验类型</span>
            <SfSelect<ProposalKind>
              value={newKind}
              options={KIND_OPTIONS}
              onChange={(next) => setNewKind(next)}
              ariaLabel="经验类型"
            />
          </div>
          <div style={STACK}>
            <label style={META_LABEL} htmlFor="evo-new-scope">适用领域</label>
            <input
              id="evo-new-scope"
              className="sf-input"
              value={newScope}
              placeholder="例：前端交付 / 提案审批 / 语料治理"
              onChange={(e) => setNewScope(e.target.value)}
            />
          </div>
          <div style={STACK}>
            <label style={META_LABEL} htmlFor="evo-new-title">标题</label>
            <input
              id="evo-new-title"
              className="sf-input"
              value={newTitle}
              placeholder="一句话说清这条经验"
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </div>
          <div style={STACK}>
            <label style={META_LABEL} htmlFor="evo-new-body">正文</label>
            <textarea
              id="evo-new-body"
              className="sf-textarea"
              rows={7}
              value={newBody}
              placeholder="写清适用场景、判断依据与边界，越具体越容易被正确复用。"
              onChange={(e) => setNewBody(e.target.value)}
            />
          </div>
          <div className="sf-alert-strip" data-tone="warn">
            <strong style={{ fontSize: 16 }}>提交不等于生效</strong>
            <span style={{ fontSize: 16, lineHeight: 1.6, color: "var(--sf-ink-2)" }}>
              系统会自动跑冲突预检与历史案例回放；只有只差您拍板的熟件才会进入左侧队列。
            </span>
          </div>
        </div>
      </SfGlassModal>
    </>
  );
}
