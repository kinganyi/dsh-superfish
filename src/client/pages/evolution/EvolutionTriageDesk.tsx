/**
 * 「系统进化」合并审批台（`src/client/pages/evolution/EvolutionTriageDesk.tsx`）。
 *
 * 以原「经验分诊」的 `.ev-desk` 布局为唯一骨架，吸收原「成长舞台」的互补能力：
 * - 三个真实队列：待拍板（高风险审批 + 已就绪提案）、暂缓与核对中（brewing）、高风险审批；
 * - 风险筛选补齐 high；数量按后端 LIMIT 窗口如实显示 `60+ / 40+ / 30+`；
 * - 详情内展示新旧做法对照、修订、录入说明、AI 授权、来源抽屉与关联职能测试/试用折叠工具箱；
 * - 暂缓/核对中的提案支持单条真实 `POST /preflight` 恢复；
 * - 采纳/拒绝/暂缓成功后顺序前进到下一条（不跳回第一行），失败如实报错；
 * - 深链可定位 ready / brewing / 审批，先刷新一次再报未找到，绝不假报；
 * - 快捷键 J/K/E/R/S/O/Ctrl+Enter/Esc 只在当前面板激活且无弹窗时生效。
 *
 * 全部接口原样复用，不新增后端路由、不改数据库。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import type { DecisionProposalDto, EvolutionInboxDto } from "../../api.ts";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { ErrorBanner } from "../../components/Primitives.tsx";
import { Feedback, FeedbackLayer, useFeedback } from "../../components/Feedback.tsx";
import { usePolling } from "../../hooks/usePolling.ts";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import { isImeComposing } from "../../utils/keyboard.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../../platform/surface-styles.ts";
import { HOME_COPY } from "../../home/homeModel.ts";
import {
  DecisionList,
  Approval,
  Proposal,
  RejectForm,
  DelegateForm,
  type QueueItem,
  type RiskFilter,
} from "./ReviewDesk.tsx";
import { Glyph, QuietWater } from "./Shared.tsx";
import { EVOLUTION_SF_BRIDGE_VARS, EVOLUTION_STYLES } from "./styles.ts";

export type TriageBucket = "pending" | "brewing" | "approvals";

export interface EvolutionTriageDeskProps {
  readonly isActive?: boolean;
  readonly hasOpenOverlay?: boolean;
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
  readonly requestedProposalId?: string | null;
  readonly proposalNavSeq?: number;
  readonly onProposalNavResult?: (seq: number, found: boolean) => void;
  readonly onOpenLearning?: (target: "batches" | "records", signalId?: string) => void;
  readonly onNewExperience?: () => void;
  readonly createNotice?: string | null;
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

function windowedCount(count: number, cap: number): string {
  return count >= cap ? `${cap}+` : String(count);
}

export function EvolutionTriageDesk(props: EvolutionTriageDeskProps): ReactElement {
  const isActive = props.isActive !== false;
  const { notice, setNotice, error, setError } = useFeedback();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    acquireSurfaceStyles();
    return () => {
      mountedRef.current = false;
      releaseSurfaceStyles();
    };
  }, []);

  // ── 唯一 inbox 订阅（真实接口、共享 SWR 缓存） ─────────────────────────────
  const inboxQuery = useSwrSuperfish<EvolutionInboxDto>("/evolution/inbox", {
    enabled: isActive,
    staleTimeMs: 10_000,
    timeoutMs: 12_000,
  });
  const inbox = inboxQuery.data;
  const inboxError = inboxQuery.error;
  const mutateInbox = inboxQuery.mutate;
  const refreshInbox = inboxQuery.refresh;

  const highRisk = useMemo(() => inbox?.highRiskApprovals ?? [], [inbox]);
  const readyList = useMemo(() => inbox?.ready ?? [], [inbox]);
  const brewingList = useMemo(() => inbox?.brewing ?? [], [inbox]);
  const metrics = inbox?.metrics;

  // ── 队列 / 筛选 / 选中 ─────────────────────────────────────────────────────
  const [bucket, setBucket] = useState<TriageBucket>("pending");
  const [riskFilter, setRiskFilter] = useState<RiskFilter>("all");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const bucketChosenRef = useRef(false);
  const autoBucketRef = useRef(false);
  const lastIndexRef = useRef(0);

  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [admissionNote, setAdmissionNote] = useState("");
  const [delegatingId, setDelegatingId] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [resumingSnoozed, setResumingSnoozed] = useState(false);
  const [locating, setLocating] = useState(false);
  const [navNote, setNavNote] = useState<string | null>(null);

  const filteredReady = useMemo(
    () => (riskFilter === "all" ? readyList : readyList.filter((p) => p.riskTier === riskFilter)),
    [readyList, riskFilter],
  );
  const filteredBrewing = useMemo(
    () => (riskFilter === "all" ? brewingList : brewingList.filter((p) => p.riskTier === riskFilter)),
    [brewingList, riskFilter],
  );
  const approvalVisible = riskFilter === "all" || riskFilter === "high";

  const queueItems = useMemo<readonly QueueItem[]>(() => {
    if (bucket === "brewing") {
      return filteredBrewing.map<QueueItem>((proposal) => ({
        kind: "proposal",
        key: `proposal:${proposal.proposalId}`,
        proposal,
      }));
    }
    if (bucket === "approvals") {
      if (!approvalVisible) return [];
      return highRisk.map<QueueItem>((approval) => ({
        kind: "approval",
        key: `approval:${approval.approvalId}`,
        approval,
      }));
    }
    return [
      ...(approvalVisible
        ? highRisk.map<QueueItem>((approval) => ({
            kind: "approval",
            key: `approval:${approval.approvalId}`,
            approval,
          }))
        : []),
      ...filteredReady.map<QueueItem>((proposal) => ({
        kind: "proposal",
        key: `proposal:${proposal.proposalId}`,
        proposal,
      })),
    ];
  }, [approvalVisible, bucket, filteredBrewing, filteredReady, highRisk]);

  const selected = useMemo(
    () => queueItems.find((item) => item.key === selectedKey) ?? null,
    [queueItems, selectedKey],
  );
  const focusedProposal = selected?.kind === "proposal" ? selected.proposal : null;
  const focusedApproval = selected?.kind === "approval" ? selected.approval : null;
  const aiPending = focusedProposal?.aiDelegation?.status === "pending";
  const confirmingAi = !!focusedProposal && delegatingId === focusedProposal.proposalId && !aiPending;
  const pendingDelegations = readyList.filter((p) => p.aiDelegation?.status === "pending").length;

  // Selection integrity: when the current row leaves the queue, advance to the same
  // index in the new queue (i.e. the next item) or the new last item; never jump to 0.
  useEffect(() => {
    setSelectedKey((prev) => {
      if (queueItems.length === 0) return null;
      if (prev && queueItems.some((item) => item.key === prev)) return prev;
      const index = Math.min(Math.max(lastIndexRef.current, 0), queueItems.length - 1);
      return queueItems[index]?.key ?? queueItems[0]?.key ?? null;
    });
  }, [queueItems]);

  useEffect(() => {
    if (!selectedKey) return;
    const index = queueItems.findIndex((item) => item.key === selectedKey);
    if (index >= 0) lastIndexRef.current = index;
  }, [queueItems, selectedKey]);

  // If the default pending bucket is empty but deferred/verification proposals exist,
  // open on that real queue instead of an empty page.
  useEffect(() => {
    if (autoBucketRef.current || !inbox) return;
    autoBucketRef.current = true;
    if (bucket === "pending" && queueItems.length === 0 && brewingList.length > 0) {
      setBucket("brewing");
    }
  }, [brewingList.length, bucket, inbox, queueItems.length]);

  // Authorization, notes and revisions belong to exactly one proposal.
  useEffect(() => {
    setEditing(false);
    setRejecting(false);
    setRejectReason("");
    setAdmissionNote("");
    setDelegatingId(null);
  }, [selectedKey]);

  useEffect(() => {
    if (!aiPending) return;
    setDelegatingId(null);
    setRejecting(false);
    setEditing(false);
  }, [aiPending]);

  // ── 深链：ready / brewing / 审批都能定位；新鲜缓存未命中先强制重拉一次 ────────
  const handleSelectRow = useCallback((key: string): void => {
    // 用户手动选行后，旧的「未找到」定位提示已不再对应现场，立即清除。
    setNavNote(null);
    setSelectedKey(key);
  }, []);
  const handleRiskFilter = useCallback((next: RiskFilter): void => {
    setNavNote(null);
    setRiskFilter(next);
  }, []);
  const appliedSeqRef = useRef<number | null>(null);
  const forcedSeqRef = useRef<number | null>(null);
  useEffect(() => {
    const seq = props.proposalNavSeq;
    const wanted = (props.requestedProposalId ?? "").trim();
    if (seq === undefined || !wanted) {
      // 空目标深链 / 外部清除定位：清掉过期的「未找到」提示与定位中状态。
      setNavNote(null);
      setLocating(false);
      return;
    }
    if (appliedSeqRef.current === seq) return;
    // 新一次定位开始先清旧提示；命中与否待本次定位结束后统一写入。
    setNavNote(null);
    if (inboxQuery.isLoading) return;
    if (!inbox && !inboxError) return;

    const readyMatch = readyList.some((p) => p.proposalId === wanted);
    const brewMatch = brewingList.some((p) => p.proposalId === wanted);
    const approvalMatch = highRisk.some(
      (a) => a.approvalId === wanted || `approval:${a.approvalId}` === wanted,
    );
    const match = readyMatch || brewMatch || approvalMatch;

    if (!match && !inboxError) {
      if (inboxQuery.isValidating) {
        setLocating(true);
        return;
      }
      if (forcedSeqRef.current !== seq) {
        forcedSeqRef.current = seq;
        setLocating(true);
        void refreshInbox();
        return;
      }
    }

    appliedSeqRef.current = seq;
    setLocating(false);
    if (!match) {
      if (!inboxError) {
        setNavNote(HOME_COPY.growthNavNotFound);
        if (seq >= 0) props.onProposalNavResult?.(seq, false);
      }
      return;
    }

    setNavNote(null);
    bucketChosenRef.current = true;
    let nextBucket: TriageBucket = "pending";
    let nextRisk: RiskFilter = riskFilter;
    if (brewMatch) {
      nextBucket = "brewing";
      const target = brewingList.find((p) => p.proposalId === wanted);
      if (target && riskFilter !== "all" && target.riskTier !== riskFilter) nextRisk = "all";
    } else if (approvalMatch && !readyMatch) {
      nextBucket = "approvals";
      if (!approvalVisible) nextRisk = "all";
    } else if (readyMatch) {
      const target = readyList.find((p) => p.proposalId === wanted);
      if (target && riskFilter !== "all" && target.riskTier !== riskFilter) nextRisk = "all";
    }
    setBucket(nextBucket);
    if (nextRisk !== riskFilter) setRiskFilter(nextRisk);
    if (approvalMatch && !readyMatch) {
      const hit = highRisk.find(
        (a) => a.approvalId === wanted || `approval:${a.approvalId}` === wanted,
      );
      setSelectedKey(`approval:${hit?.approvalId ?? wanted}`);
    } else {
      setSelectedKey(`proposal:${wanted}`);
    }
    if (seq >= 0) props.onProposalNavResult?.(seq, true);
  }, [
    approvalVisible,
    brewingList,
    highRisk,
    inbox,
    inboxError,
    inboxQuery.isLoading,
    inboxQuery.isValidating,
    props.proposalNavSeq,
    props.requestedProposalId,
    props.onProposalNavResult,
    readyList,
    refreshInbox,
    riskFilter,
  ]);

  usePolling(refreshInbox, { enabled: isActive && pendingDelegations > 0, intervalMs: 2000 });
  const lastPendingCount = useRef(pendingDelegations);
  useEffect(() => {
    if (isActive && pendingDelegations < lastPendingCount.current) props.onOverviewChanged?.();
    lastPendingCount.current = pendingDelegations;
  }, [pendingDelegations, isActive, props.onOverviewChanged]);

  // ── 真实动作 ───────────────────────────────────────────────────────────────
  const reloadInbox = useCallback(async (): Promise<void> => {
    await refreshInbox();
    props.onOverviewChanged?.();
  }, [props.onOverviewChanged, refreshInbox]);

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
      await reloadInbox();
    } catch (err) {
      setError({
        code: "adopt_failed",
        message: err instanceof Error ? err.message : "采纳失败，无法连接服务",
      });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const rejectProposal = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null || p.aiDelegation?.status === "pending" || !rejectReason.trim()) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<{ readonly distilledCaseId: string | null }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/reject`,
        jsonRequestInit({ reason: rejectReason.trim(), actor: "owner" }),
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
      await reloadInbox();
    } catch (err) {
      setError({
        code: "reject_failed",
        message: err instanceof Error ? err.message : "拒绝失败，无法连接服务",
      });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const snoozeProposal = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null || p.aiDelegation?.status === "pending") return;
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
      setAdmissionNote("");
      // Optimistic removal keeps double-click impossible while the refresh is in flight.
      mutateInbox((prev) => (
        prev
          ? {
              ...prev,
              ready: prev.ready.filter((item) => item.proposalId !== p.proposalId),
              metrics: {
                ...prev.metrics,
                readyCount: Math.max(0, prev.metrics.readyCount - 1),
              },
            }
          : prev
      ));
      setNotice(
        res.data.downgradeLevel >= 2
          ? "已暂缓，并已调低该领域提醒频率。"
          : "已暂缓，系统会在后台自动重新预检。",
      );
      await reloadInbox();
    } catch (err) {
      setError({
        code: "snooze_failed",
        message: err instanceof Error ? err.message : "暂缓失败，无法连接服务",
      });
    } finally {
      if (mountedRef.current) setBusyId(null);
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
      setNotice("已恢复预检，正在等待重新判定。");
      bucketChosenRef.current = true;
      setBucket("pending");
      setSelectedKey(`proposal:${p.proposalId}`);
      await reloadInbox();
    } catch (err) {
      setError({
        code: "preflight_failed",
        message: err instanceof Error ? err.message : "恢复预检失败，无法连接服务",
      });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const snoozedList = useMemo(
    () => brewingList.filter((p) => p.preflight?.snoozed === true),
    [brewingList],
  );

  const resumeSnoozedProposals = async (): Promise<void> => {
    if (resumingSnoozed || busyId !== null || snoozedList.length === 0) return;
    setResumingSnoozed(true);
    setError(null);
    setNotice(null);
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
      await reloadInbox();
    } finally {
      if (mountedRef.current) setResumingSnoozed(false);
    }
  };

  const delegateProposalToAi = async (p: DecisionProposalDto): Promise<void> => {
    if (busyId !== null || !confirmingAi || p.proposalId !== delegatingId || editing || rejecting) return;
    setBusyId(p.proposalId);
    setError(null);
    setNotice(null);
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
      const delegated = res.data.proposal;
      if (delegated?.proposalId === p.proposalId && delegated.aiDelegation?.status === "pending") {
        mutateInbox((prev) => (
          prev
            ? {
                ...prev,
                ready: prev.ready.map((item) => (
                  item.proposalId === p.proposalId ? delegated : item
                )),
              }
            : prev
        ));
      }
      setDelegatingId(null);
      setAdmissionNote("");
      setNotice("已提交 AI 判断。");
      await reloadInbox();
    } catch (err) {
      setError({ code: "delegate_ai_failed", message: err instanceof Error ? err.message : "授权失败，无法连接服务" });
    } finally {
      if (mountedRef.current) setBusyId(null);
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
      setNotice(decision === "approved" ? "已批准放行，审批已记录。" : "已驳回该请求。");
      await reloadInbox();
    } catch (err) {
      setError({
        code: "approval_failed",
        message: err instanceof Error ? err.message : "审批失败，无法连接服务",
      });
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  // ── 键盘快捷键（与旧分诊一致，增加弹窗/IME/隐藏门禁） ───────────────────────
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!isActive) return;
      if (
        document.querySelector('[role="dialog"][aria-modal="true"]')
        || props.hasOpenOverlay
        || rejecting
        || confirmingAi
        || e.defaultPrevented
        || e.repeat
      ) return;
      if (isImeComposing(e)) return;
      if (typeof document !== "undefined" && document.querySelector(".sf-select-menu")) return;

      if (e.key === "Escape") {
        if (editing && busyId === null) {
          e.preventDefault();
          discardEdit();
        }
        return;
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
        if (next) handleSelectRow(next.key);
        return;
      }
      if (!selected || (aiPending && key !== "o")) return;
      if (key === "e") {
        if (selected.kind !== "proposal" || bucket === "brewing") return;
        e.preventDefault();
        startEdit(selected.proposal);
      } else if (key === "r") {
        if (selected.kind !== "proposal" || bucket === "brewing") return;
        e.preventDefault();
        openReject();
      } else if (key === "s") {
        if (selected.kind !== "proposal" || bucket === "brewing" || busyId !== null) return;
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
    bucket,
    busyId,
    confirmingAi,
    editBody,
    editTitle,
    editing,
    focusedProposal,
    handleSelectRow,
    isActive,
    props.hasOpenOverlay,
    queueItems,
    rejecting,
    selected,
    selectedKey,
  ]);

  const alert = error && <ErrorBanner {...error} onDismiss={() => setError(null)} />;
  const selectBucket = (next: TriageBucket): void => {
    bucketChosenRef.current = true;
    setNavNote(null);
    setBucket(next);
    setSelectedKey(null);
  };
  const buckets: readonly { readonly id: TriageBucket; readonly label: string; readonly count: string }[] = [
    {
      id: "pending",
      label: "待拍板",
      count: `${windowedCount(readyList.length, 60)} 条提案 · ${windowedCount(highRisk.length, 30)} 条审批`,
    },
    {
      id: "brewing",
      label: "暂缓与核对中",
      count: windowedCount(brewingList.length, 40),
    },
    {
      id: "approvals",
      label: "高风险审批",
      count: windowedCount(highRisk.length, 30),
    },
  ];

  const openBatches = (): void => props.onOpenLearning?.("batches");
  const openRecords = (signalId?: string): void => props.onOpenLearning?.("records", signalId);

  return (
    <FeedbackLayer>
    <div
      className="sf-page sf-evolution ev-triage-desk"
      style={EVOLUTION_SF_BRIDGE_VARS}
      data-testid="m6x-triage-desk"
    >
      <style>{EVOLUTION_STYLES}</style>

      {inboxError && (
        <ErrorBanner
          inline={!inbox}
          code={inboxError.code}
          message={`待拍板读取失败，请稍后重试。${inboxError.message}`}
          onRetry={() => void refreshInbox()}
        />
      )}
      {!rejecting && !confirmingAi && alert}
      {notice && (
        <Feedback
          key={notice.id}
          tone="ok"
          message={notice.message}
          onDismiss={() => setNotice(null)}
        />
      )}

      <section className="ev-view" role="region" aria-label="系统进化">
        {!inbox && !inboxError && (
          <div className="ev-panel ev-loading" role="status">
            <Glyph name="signals" size={22} /> 正在整理提案与审批…
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => void refreshInbox()}>重新读取</button>
          </div>
        )}

        {inbox && (
          <>
            <div className="ev-triage-bar">
              <div className="ev-triage-buckets" role="tablist" aria-label="审批队列">
                {buckets.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={bucket === item.id}
                    className="ev-triage-bucket"
                    data-testid={`sf-growth-bucket-${item.id}`}
                    onClick={() => selectBucket(item.id)}
                  >
                    <strong>{item.label}</strong>
                    <span>{item.count}</span>
                  </button>
                ))}
              </div>
              <div className="ev-triage-summary">
                {metrics && (
                  <span className="ev-muted">
                    已采纳 {metrics.adoptedTotal} 条（修订 {metrics.editAdoptedTotal}）· 保留反例 {metrics.rejectedTotal} 条
                  </span>
                )}
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  data-testid="sf-growth-open-records"
                  onClick={() => openRecords()}
                >
                  成长记录
                </button>
                {props.createNotice ? (
                  <span className="ev-muted" role="status" data-testid="sf-growth-create-notice">
                    {props.createNotice}
                  </span>
                ) : null}
                {props.onNewExperience ? (
                  <button
                    type="button"
                    className="she-btn she-btn-sm she-btn-primary"
                    data-testid="sf-growth-new-experience"
                    onClick={() => props.onNewExperience?.()}
                  >
                    新建经验
                  </button>
                ) : null}
              </div>
            </div>

            {snoozedList.length > 0 && bucket !== "brewing" && (
              <div className="ev-snoozed-hint" role="status">
                <span>你有 {snoozedList.length} 条已暂缓的提案尚未恢复。</span>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  disabled={busyId !== null || resumingSnoozed}
                  onClick={() => void resumeSnoozedProposals()}
                >
                  {resumingSnoozed ? "恢复中…" : "恢复全部暂缓提案"}
                </button>
              </div>
            )}
            {locating && (
              <p className="ev-triage-note ev-muted" data-testid="sf-growth-locating">正在定位提案…</p>
            )}
            {navNote && (
              <div className="ev-triage-note ev-warning" role="alert" data-testid="sf-growth-nav-note">{navNote}</div>
            )}

            {queueItems.length === 0 ? (
              <div className="ev-triage-empty" data-testid="sf-growth-empty">
                <QuietWater
                  title={
                    bucket === "brewing"
                      ? "没有暂缓或核对中的提案"
                      : bucket === "approvals"
                        ? "没有等你确认的高风险审批"
                        : riskFilter !== "all"
                          ? "当前风险等级没有待处理项"
                          : "现在没有等你拍板的成长提案"
                  }
                  actions={
                    <>
                      {riskFilter !== "all" && (
                        <button type="button" className="sf-btn" onClick={() => setRiskFilter("all")}>
                          查看全部风险等级
                        </button>
                      )}
                      <button
                        type="button"
                        className="sf-btn"
                        data-testid="sf-growth-empty-batches"
                        onClick={openBatches}
                      >
                        去经验学习看批次
                      </button>
                      <button type="button" className="sf-btn" onClick={() => openRecords()}>
                        查看成长记录
                      </button>
                    </>
                  }
                >
                  {bucket === "pending"
                    ? "她还没有新的经验提案；去看看学习批次，或回成长记录核对已发生的判断。"
                    : "这里暂时是空的；可以切到「待拍板」继续处理。"}
                </QuietWater>
              </div>
            ) : (
              <div className="ev-desk">
                <div className="ev-pending">
                  <DecisionList
                    items={queueItems}
                    selectedKey={selectedKey}
                    onSelect={handleSelectRow}
                    riskFilter={riskFilter}
                    setRiskFilter={handleRiskFilter}
                    disabled={editing || busyId !== null}
                  />
                </div>
                {focusedApproval ? (
                  <Approval
                    key={selectedKey}
                    approval={focusedApproval}
                    onDecision={decideHighRisk}
                    busy={busyId !== null}
                  />
                ) : focusedProposal ? (
                  <Proposal
                    key={selectedKey}
                    proposal={focusedProposal}
                    locked={busyId !== null || aiPending}
                    brewing={bucket === "brewing"}
                    onPreflight={() => void preflightProposal(focusedProposal)}
                    admissionNote={admissionNote}
                    setAdmissionNote={setAdmissionNote}
                    onDelegate={() => {
                      setError(null);
                      setDelegatingId(focusedProposal.proposalId);
                    }}
                    onInspect={() => openProvenance(focusedProposal)}
                    onAdopt={() => void adoptProposal(focusedProposal, editing)}
                    onSnooze={() => void snoozeProposal(focusedProposal)}
                    onReject={openReject}
                    onEdit={() => startEdit(focusedProposal)}
                    onDiscard={discardEdit}
                    editing={editing}
                    editBody={editBody}
                    editTitle={editTitle}
                    setEditBody={setEditBody}
                    setEditTitle={setEditTitle}
                  />
                ) : (
                  <section className="ev-panel">
                    <QuietWater title="当前没有可显示的条目" />
                  </section>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {focusedProposal && confirmingAi && isActive && (
        <DelegateForm
          key={focusedProposal.proposalId}
          proposal={focusedProposal}
          busy={busyId !== null}
          hasNote={!!admissionNote.trim()}
          error={alert}
          onConfirm={() => void delegateProposalToAi(focusedProposal)}
          onCancel={() => {
            setDelegatingId(null);
            setError(null);
          }}
        />
      )}
      {focusedProposal && rejecting && isActive && !aiPending && (
        <RejectForm
          proposal={focusedProposal}
          reason={rejectReason}
          setReason={setRejectReason}
          busy={busyId !== null}
          error={alert}
          onSubmit={() => void rejectProposal(focusedProposal)}
          onCancel={() => {
            setRejecting(false);
            setError(null);
          }}
        />
      )}
    </div>
    </FeedbackLayer>
  );
}
