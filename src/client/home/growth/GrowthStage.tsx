/**
 * 「她的成长 · 成长舞台」（`src/client/home/growth/GrowthStage.tsx`）。
 *
 * 契约 09 进化奇观主屏：一屏完成「她在场 → 新旧对照试放 → 当场出题 → 对账 → 拍板」。
 * 数据全部来自真实接口，零沙箱假提案：
 * - `/evolution/inbox`（ready / brewing / highRiskApprovals 三个真实队列）；
 * - `GET /functions/:id`（线上修订 vs 候选修订的步骤、测试集、observed/utility 记分卡）；
 * - 裁决：`POST /evolution/proposals/:id/adopt`（body `{}`）、`snooze`、`reject`、`preflight`；
 *   高风险审批：`POST /approvals/:approvalId/decide`；
 * - 无实时模型试跑接口（M1）：题目区只展示真实 `cases` 标准与已保存记录，支持
 *   `POST /functions/:id/cases` 真存新题与 `POST /functions/:id/outcome` 登记试用结果；
 * - 结果留在原处：裁决成功后本地保留当前提案快照与结果签，刷新 inbox 绝不自动跳下一条。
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
import {
  type DecisionProposalDto,
  type EvolutionInboxDto,
  type FunctionDetailDto,
  type FunctionRevisionDto,
  type PendingApprovalCardDto,
} from "../../api.ts";
import { SfLoading } from "../../components/SfLoading.tsx";
import { FocusCorners } from "../../components/scenes/FocusCorners.tsx";
import { InspectionPanel } from "../../components/scenes/InspectionPanel.tsx";
import { SfInput, SfTextarea, usePrefersReducedMotion } from "../../components/ui/index.ts";
import { SfPlusIcon } from "../../components/ui/icons.ts";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import { formatIso } from "../../utils/format.ts";
import { HOME_SHE_MASTER_URL, HOME_SHE_SMILE_URL, HOME_STILL_LIFE_URL } from "../homeModel.ts";
import {
  addFunctionCase,
  adoptProposal,
  decideApproval,
  fetchProvenance,
  preflightProposal,
  recordFunctionOutcome,
  rejectProposal,
  snoozeProposal,
  type ProvenanceGraph,
  type ProvenanceNode,
} from "./growthApi.ts";
import {
  CASE_KIND_LABELS,
  PROPOSAL_KIND_LABELS,
  REVISION_STATUS_LABELS,
  formatCaseInput,
  pickLiveRevision,
  proposalLinkedFunctionId,
  readObserved,
  type HandledResult,
} from "./growthModel.ts";

export interface GrowthStageFocus {
  readonly proposalId: string;
  readonly seq: number;
}

export interface GrowthStageProps {
  readonly isActive: boolean;
  readonly inbox: EvolutionInboxDto | null;
  readonly inboxError: { readonly code?: string; readonly message?: string } | null;
  readonly inboxLoading: boolean;
  readonly inboxValidating: boolean;
  readonly refreshInbox: () => Promise<void>;
  readonly focus?: GrowthStageFocus | null;
  readonly onFocusResult?: (seq: number, found: boolean) => void;
  readonly onOpenBatches?: () => void;
}

type GrowthBucket = "ready" | "brewing" | "approvals";

interface FunctionCaseView {
  readonly caseId: string;
  readonly kind?: string;
  readonly title?: string;
  readonly input?: unknown;
  readonly expectedBehavior?: string;
  readonly avoidBehavior?: string;
  readonly status?: string;
}

type QueueItem =
  | { readonly kind: "proposal"; readonly key: string; readonly proposal: DecisionProposalDto }
  | { readonly kind: "approval"; readonly key: string; readonly approval: PendingApprovalCardDto };

interface HandledEntry {
  readonly key: string;
  readonly result: HandledResult;
  /** Result chip label shown in place (e.g. 「已采纳写入记忆库」 for memory admissions). */
  readonly label?: string;
  readonly at: string;
  readonly proposal: DecisionProposalDto | null;
  readonly approval: PendingApprovalCardDto | null;
  readonly detail: string;
}

interface PanelProvState {
  readonly status: "idle" | "loading" | "done" | "failed";
  readonly data: ProvenanceGraph | null;
  readonly error: string | null;
}

const IDLE_PROV: PanelProvState = { status: "idle", data: null, error: null };

const RISK_LABEL: Readonly<Record<string, string>> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
};

function riskTone(tier: string): "neutral" | "warn" | "danger" {
  return tier === "high" ? "danger" : tier === "medium" ? "warn" : "neutral";
}

function proposalKindLabel(kind: string): string {
  return PROPOSAL_KIND_LABELS[kind] ?? kind;
}

function caseKindLabel(kind: string | undefined): string {
  return CASE_KIND_LABELS[kind ?? ""] ?? "测试题";
}

function caseKindTone(kind: string | undefined): "green" | "coral" | "gold" | "blue" {
  if (kind === "golden") return "green";
  if (kind === "negative") return "coral";
  if (kind === "regression") return "gold";
  return "blue";
}

function proposalStatusLabel(proposal: DecisionProposalDto): string {
  if (proposal.readyState === "brewing") {
    return proposal.preflight?.snoozed ? "已暂缓，等待恢复" : "还在后台核对";
  }
  if (proposal.readyState === "decided") return "已处理";
  if (proposal.readyState === "archived") return "已归档";
  if (proposal.status === "published") return "已采用";
  if (proposal.status === "rejected") return "已不采用";
  if (proposal.status === "withdrawn") return "已撤回";
  return "待你拍板";
}

function provenanceKindLabel(kind: string | undefined): string {
  if (kind === "function") return "职能改进";
  if (kind === "memory") return "记忆沉淀";
  if (kind === "vault_doc") return "知识库文档";
  if (kind === "admission") return "你的反馈沉淀";
  return "经验沉淀";
}

/** Match the legacy EvolutionPage provenance anchor so admission cards resolve reliably. */
function resolveProposalProvenance(proposal: DecisionProposalDto): { readonly kind: string; readonly id: string } {
  const rawKind = proposal.storyCard?.provenanceKind ?? "admission";
  const rawId = proposal.storyCard?.provenanceId || proposal.proposalId;
  if (rawKind === "admission" || rawId.startsWith("adm_")) return { kind: "admission", id: rawId };
  if (rawKind === "memory" && !proposal.publishedEntryId) return { kind: "admission", id: proposal.proposalId };
  return { kind: rawKind, id: rawId };
}

function activeCases(detail: FunctionDetailDto | null): readonly FunctionCaseView[] {
  if (!detail) return [];
  const list = Array.isArray(detail.cases) ? (detail.cases as unknown as readonly FunctionCaseView[]) : [];
  return list.filter((item) => item && typeof item.caseId === "string" && item.status !== "archived");
}

function provenanceNodes(graph: ProvenanceGraph | null): readonly ProvenanceNode[] {
  if (!graph) return [];
  const nodes: ProvenanceNode[] = [];
  if (graph.root) nodes.push(graph.root);
  for (const edge of [...(graph.hop1 ?? []), ...(graph.hop2 ?? [])]) {
    if (edge?.node) nodes.push(edge.node);
  }
  return nodes;
}

function nodeText(node: ProvenanceNode | null | undefined): string {
  if (!node) return "";
  const excerpt = typeof node.excerpt === "string" ? node.excerpt.trim() : "";
  if (excerpt) return excerpt;
  const text = typeof node.text === "string" ? node.text.trim() : "";
  if (text) return text;
  return "";
}

/**
 * 完整原话：只有 corpus_segment 节点的真实 provenance meta 带 fullText
 * （`m3-memory-vault-store.ts:1128`）；memory 节点的 meta 只有 `{ scope, kind, aiVisible }`
 * （L1046）且 excerpt 只是前 220 字节选 —— 因此这里只对 corpus_segment 读 meta.fullText。
 */
function nodeFullText(node: ProvenanceNode | null | undefined): string {
  if (!node || node.kind !== "corpus_segment") return "";
  const meta = node.meta;
  if (meta && typeof meta === "object") {
    for (const key of ["fullText", "full_text", "content"]) {
      const value = (meta as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

/** 展示用文本：优先完整原话（meta.fullText），否则退回 excerpt / text。 */
function nodeDisplayText(node: ProvenanceNode | null | undefined): string {
  return nodeFullText(node) || nodeText(node);
}

/** 真实修订按钮文案：线上修订标「线上」，其余按真实修订状态标（草稿/待审/已准入…）。 */
function revisionOptionLabel(
  rev: Pick<FunctionRevisionDto, "revisionId" | "revision" | "status">,
  liveRevisionId: string,
): string {
  const base = rev.revision !== undefined ? `v${rev.revision}` : (rev.revisionId || "修订");
  if (rev.revisionId && liveRevisionId && rev.revisionId === liveRevisionId) return `${base} 线上`;
  const statusLabel = REVISION_STATUS_LABELS[String(rev.status ?? "")] ?? "修订";
  return `${base} ${statusLabel}`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    const rendered = formatIso(iso, "datetime");
    return rendered || iso;
  } catch {
    return iso;
  }
}

function localKeyOf(item: QueueItem): string {
  return item.key;
}

function handledItem(entry: HandledEntry): QueueItem | null {
  if (entry.proposal) return { kind: "proposal", key: entry.key, proposal: entry.proposal };
  if (entry.approval) return { kind: "approval", key: entry.key, approval: entry.approval };
  return null;
}

export function GrowthStage(props: GrowthStageProps): ReactElement {
  const {
    isActive,
    inbox,
    inboxError,
    inboxValidating,
    refreshInbox,
    focus,
    onFocusResult,
    onOpenBatches,
  } = props;
  const reducedMotion = usePrefersReducedMotion();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const readyList = useMemo<readonly DecisionProposalDto[]>(
    () => (Array.isArray(inbox?.ready) ? inbox.ready : []),
    [inbox],
  );
  const brewingList = useMemo<readonly DecisionProposalDto[]>(
    () => (Array.isArray(inbox?.brewing) ? inbox.brewing : []),
    [inbox],
  );
  const approvalList = useMemo<readonly PendingApprovalCardDto[]>(
    () => (Array.isArray(inbox?.highRiskApprovals) ? inbox.highRiskApprovals : []),
    [inbox],
  );
  const allEmpty = inbox !== null && readyList.length === 0 && brewingList.length === 0 && approvalList.length === 0;

  const [bucket, setBucket] = useState<GrowthBucket>("ready");
  const bucketChosenRef = useRef(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [handled, setHandled] = useState<Readonly<Record<string, HandledEntry>>>({});
  const [queueOpen, setQueueOpen] = useState(false);
  const [navNote, setNavNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [preflightSuggested, setPreflightSuggested] = useState(false);
  const [confirmReject, setConfirmReject] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [caseId, setCaseId] = useState<string | null>(null);
  const [askOpen, setAskOpen] = useState(false);
  const [askKind, setAskKind] = useState<"golden" | "negative">("golden");
  const [askTitle, setAskTitle] = useState("");
  const [askExpected, setAskExpected] = useState("");
  const [askAvoid, setAskAvoid] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [askNotice, setAskNotice] = useState<string | null>(null);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  const [outcomeRevisionId, setOutcomeRevisionId] = useState("");
  const [outcomeSuccess, setOutcomeSuccess] = useState<boolean | null>(null);
  const [outcomeNote, setOutcomeNote] = useState("");
  const [outcomeBusy, setOutcomeBusy] = useState(false);
  const [outcomeError, setOutcomeError] = useState<string | null>(null);
  const [outcomeNotice, setOutcomeNotice] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<"context" | "compare">("context");
  const [prov, setProv] = useState<PanelProvState>(IDLE_PROV);
  const provSeqRef = useRef(0);

  // Recovery (snoozed → preflight → ready) in-flight guard: keeps the current proposal selected.
  const [pendingRecovery, setPendingRecovery] = useState<{ readonly key: string; readonly proposalId: string } | null>(null);
  const [recoverySnapshot, setRecoverySnapshot] = useState<DecisionProposalDto | null>(null);
  /** 预检成功但随后 inbox 同步失败时的真实原因（可重试，不重复发 preflight）。 */
  const [recoveryError, setRecoveryError] = useState<string | null>(null);

  // Selection change resets per-item drafts/panels synchronously at the point of change — NOT in an
  // effect keyed on selectedKey (such an effect can flush after a user click and wipe e.g. the ask form).
  const resetPerSelectionState = useCallback((): void => {
    setActionError(null);
    setActionNotice(null);
    setPreflightSuggested(false);
    setConfirmReject(false);
    setRejectReason("");
    setAskOpen(false);
    setAskError(null);
    setAskNotice(null);
    setAskTitle("");
    setAskExpected("");
    setAskAvoid("");
    setOutcomeOpen(false);
    setOutcomeRevisionId("");
    setOutcomeSuccess(null);
    setOutcomeNote("");
    setOutcomeError(null);
    setOutcomeNotice(null);
    setPanelOpen(false);
    setPanelTab("context");
    setPendingRecovery(null);
    setRecoverySnapshot(null);
    setRecoveryError(null);
    provSeqRef.current += 1;
    setProv(IDLE_PROV);
  }, []);
  const selectKey = useCallback((nextKey: string | null): void => {
    resetPerSelectionState();
    setSelectedKey(nextKey);
  }, [resetPerSelectionState]);

  // ── 队列派生 ──────────────────────────────────────────────────────────────
  const queueItems = useMemo<readonly QueueItem[]>(() => {
    if (bucket === "ready") {
      return readyList.map((proposal) => ({
        kind: "proposal" as const,
        key: `proposal:${proposal.proposalId}`,
        proposal,
      }));
    }
    if (bucket === "brewing") {
      return brewingList.map((proposal) => ({
        kind: "proposal" as const,
        key: `proposal:${proposal.proposalId}`,
        proposal,
      }));
    }
    return approvalList.map((approval) => ({
      kind: "approval" as const,
      key: `approval:${approval.approvalId}`,
      approval,
    }));
  }, [approvalList, brewingList, bucket, readyList]);

  // Default bucket: first non-empty among ready → approvals → brewing, unless the user chose one.
  useEffect(() => {
    if (bucketChosenRef.current || inbox === null) return;
    if (readyList.length > 0) {
      if (bucket !== "ready") setBucket("ready");
      return;
    }
    if (approvalList.length > 0) {
      if (bucket !== "approvals") setBucket("approvals");
      return;
    }
    if (brewingList.length > 0 && bucket !== "brewing") setBucket("brewing");
  }, [approvalList.length, brewingList.length, bucket, inbox, readyList.length]);

  // Keep the selection valid: handled / recovering keys stay selected (result stays in place); else first row.
  useEffect(() => {
    if (
      selectedKey
      && (queueItems.some((item) => item.key === selectedKey) || handled[selectedKey] || pendingRecovery?.key === selectedKey)
    ) {
      return;
    }
    const nextKey = queueItems[0]?.key ?? null;
    if (nextKey === selectedKey) return;
    selectKey(nextKey);
  }, [handled, pendingRecovery, queueItems, selectKey, selectedKey]);

  const selectedInQueue = useMemo(
    () => (selectedKey ? queueItems.find((item) => item.key === selectedKey) ?? null : null),
    [queueItems, selectedKey],
  );
  const handledEntry = selectedKey ? handled[selectedKey] ?? null : null;
  const recoveryProposal = pendingRecovery && recoverySnapshot && recoverySnapshot.proposalId === pendingRecovery.proposalId
    ? recoverySnapshot
    : null;
  const selected: QueueItem | null = handledEntry
    ? handledItem(handledEntry)
    : selectedInQueue
      ?? (recoveryProposal && pendingRecovery && selectedKey === pendingRecovery.key
        ? { kind: "proposal", key: pendingRecovery.key, proposal: recoveryProposal }
        : null);
  const isHandled = handledEntry !== null;
  const selectedProposal = selected?.kind === "proposal" ? selected.proposal : null;
  const selectedApproval = selected?.kind === "approval" ? selected.approval : null;

  // Deep-link focus: find the proposal in ready OR brewing. On a fresh-cache miss, force one real
  // inbox revalidation before reporting not-found (S5-M5); latch the seq only at the final result.
  const appliedFocusSeqRef = useRef<number | null>(null);
  const focusForceSeqRef = useRef<number | null>(null);
  const [focusLocating, setFocusLocating] = useState(false);
  const focusSeqValue = focus?.seq ?? null;
  useEffect(() => {
    if (focusSeqValue === null) {
      setFocusLocating(false);
      return;
    }
    setNavNote(null);
  }, [focusSeqValue]);
  useEffect(() => {
    if (!focus || !focus.proposalId) {
      setFocusLocating(false);
      return;
    }
    if (appliedFocusSeqRef.current === focus.seq) return;
    if (!inbox && !inboxError) {
      setFocusLocating(true);
      return;
    }
    const inReady = readyList.some((proposal) => proposal.proposalId === focus.proposalId);
    const inBrewing = brewingList.some((proposal) => proposal.proposalId === focus.proposalId);
    if (inReady || inBrewing) {
      appliedFocusSeqRef.current = focus.seq;
      setFocusLocating(false);
      bucketChosenRef.current = true;
      setBucket(inReady ? "ready" : "brewing");
      selectKey(`proposal:${focus.proposalId}`);
      setNavNote(null);
      onFocusResult?.(focus.seq, true);
      return;
    }
    if (inboxError) {
      appliedFocusSeqRef.current = focus.seq;
      setFocusLocating(false);
      setNavNote("未找到该提案（可能已被处理）");
      onFocusResult?.(focus.seq, false);
      return;
    }
    if (inboxValidating) {
      setFocusLocating(true);
      return;
    }
    if (focusForceSeqRef.current !== focus.seq) {
      // Fresh SWR cache can miss a proposal that just became ready — revalidate for real first.
      focusForceSeqRef.current = focus.seq;
      setFocusLocating(true);
      void refreshInbox();
      return;
    }
    appliedFocusSeqRef.current = focus.seq;
    setFocusLocating(false);
    setNavNote("未找到该提案（可能已被处理）");
    onFocusResult?.(focus.seq, false);
  }, [brewingList, focus, inbox, inboxError, inboxValidating, onFocusResult, readyList, refreshInbox, selectKey]);

  // ── 选中项数据：关联职能（真实字段 storyCard.provenanceKind==='function' + provenanceId）/ 旧记忆 / 真实测试题 ──
  // 后端事实（m4-decision-evolution-store.ts:384-461、decision-evolution.ts:541-553）：
  // /evolution/inbox 的 DecisionProposalView 没有候选 revisionId 字段；provenanceKind==='function'
  // 且 provenanceId 指向某职能，只表示该记忆准入提案的 scopeId 命中了该职能别名。adopt 只把
  // proposal.body 写入记忆库。因此主舞台永远按「记忆准入提案」呈现，绝不摆无关草稿修订做 A/B；
  // 关联职能的真实测试题 / 存题 / 登记试用来自 GET /functions/:linkedFunctionId（独立工具区）。
  const linkedFunctionId = selectedProposal ? proposalLinkedFunctionId(selectedProposal) : "";
  const functionQuery = useSwrSuperfish<FunctionDetailDto>(
    linkedFunctionId ? `/functions/${encodeURIComponent(linkedFunctionId)}` : "",
    { enabled: isActive && !!linkedFunctionId, staleTimeMs: 15_000, timeoutMs: 12_000 },
  );
  const detail: FunctionDetailDto | null = functionQuery.data;

  const supersedesId = selectedProposal ? (selectedProposal.supersedesEntryId || "") : "";
  const oldRuleQuery = useSwrSuperfish<ProvenanceGraph>(
    supersedesId ? `/provenance/memory/${encodeURIComponent(supersedesId)}` : "",
    { enabled: isActive && !!supersedesId, staleTimeMs: 30_000 },
  );

  const cases = useMemo(() => activeCases(detail), [detail]);
  const revisions = useMemo(() => detail?.revisions ?? [], [detail]);
  const liveRev = useMemo(
    () => (detail ? pickLiveRevision(revisions, detail.currentRevisionId) : null),
    [detail, revisions],
  );
  const liveVersionLabel = liveRev?.revision !== undefined ? `v${liveRev.revision}` : "线上版本";
  const liveRevisionId = liveRev?.revisionId ?? detail?.currentRevisionId ?? "";
  // 真实可登记试用的修订：全部来自 GET /functions/:id 的 revisions[]（后端可试用状态白名单），
  // 不从提案对象上臆造任何修订 id 字段。
  const outcomeRevisions = useMemo<readonly FunctionRevisionDto[]>(() => {
    if (!detail) return [];
    const trialable = new Set(["draft", "proposed", "admitted", "published"]);
    const list = revisions.filter(
      (rev) => typeof rev.revisionId === "string" && rev.revisionId.length > 0 && trialable.has(String(rev.status)),
    );
    if (list.length > 0) return list;
    if (detail.currentRevisionId) {
      return [{
        revisionId: detail.currentRevisionId,
        functionId: detail.functionId,
        revision: detail.revision,
        status: detail.status,
      } as FunctionRevisionDto];
    }
    return [];
  }, [detail, revisions]);
  const goldenCount = cases.filter((item) => item.kind === "golden").length;
  const negativeCount = cases.filter((item) => item.kind === "negative").length;
  const selectedCase = useMemo(
    () => (caseId ? cases.find((item) => item.caseId === caseId) ?? null : null),
    [caseId, cases],
  );

  // Keep the chosen case pinned to the linked function's real case list.
  useEffect(() => {
    const list = activeCases(detail);
    setCaseId((prev) => (prev && list.some((item) => item.caseId === prev) ? prev : list[0]?.caseId ?? null));
  }, [detail]);

  // 试用结果可选修订全部来自当前关联职能的真实 revisions；切提案/切职能时重置回该职能默认修订 (S5-M2)。
  const validOutcomeRevisionIds = useMemo(() => outcomeRevisions.map((rev) => rev.revisionId), [outcomeRevisions]);
  useEffect(() => {
    setOutcomeRevisionId((prev) => {
      if (prev && validOutcomeRevisionIds.includes(prev)) return prev;
      if (liveRevisionId && validOutcomeRevisionIds.includes(liveRevisionId)) return liveRevisionId;
      return validOutcomeRevisionIds[0] ?? "";
    });
  }, [liveRevisionId, selectedKey, validOutcomeRevisionIds]);

  // ── 侧舱来源：用户点开才取（不批量 N+1） ────────────────────────────────────
  const openPanel = useCallback((tab: "context" | "compare") => {
    setPanelTab(tab);
    setPanelOpen(true);
  }, []);

  useEffect(() => {
    if (!panelOpen || panelTab !== "context" || !selectedProposal) return;
    const proposalId = selectedProposal.proposalId;
    const seq = provSeqRef.current + 1;
    provSeqRef.current = seq;
    setProv(IDLE_PROV);
    setProv({ status: "loading", data: null, error: null });
    const primary = resolveProposalProvenance(selectedProposal);
    void (async () => {
      let res = await fetchProvenance(primary.kind, primary.id);
      if (!res.ok && primary.kind !== "admission") {
        res = await fetchProvenance("admission", proposalId);
      }
      if (!mountedRef.current || seq !== provSeqRef.current) return;
      if (res.ok) setProv({ status: "done", data: res.data, error: null });
      else setProv({ status: "failed", data: null, error: res.message || "读取来源失败" });
    })();
  }, [panelOpen, panelTab, selectedProposal]);

  // ── 裁决动作（全部 await 真接口，成功才写本地结果态） ───────────────────────
  const markHandled = useCallback((entry: HandledEntry) => {
    setHandled((prev) => ({ ...prev, [entry.key]: entry }));
  }, []);

  const runAdopt = async (proposal: DecisionProposalDto): Promise<void> => {
    if (busy !== null || isHandled) return;
    setBusy(`adopt:${proposal.proposalId}`);
    setActionError(null);
    setActionNotice(null);
    setPreflightSuggested(false);
    const res = await adoptProposal(proposal.proposalId);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!res.ok) {
      setActionError(res.message || "采纳失败，请稍后重试");
      if (res.code === "PROPOSAL_NOT_READY") setPreflightSuggested(true);
      return;
    }
    const data = res.data as {
      readonly proposal?: DecisionProposalDto;
      readonly publishedEntryId?: string;
    };
    const returned = data.proposal;
    const publishedEntryId = typeof data.publishedEntryId === "string" ? data.publishedEntryId : "";
    const snapshot: DecisionProposalDto = returned && returned.proposalId === proposal.proposalId ? returned : {
      ...proposal,
      status: "published",
      readyState: "decided",
      decidedAt: new Date().toISOString(),
      ...(publishedEntryId ? { publishedEntryId } : {}),
    };
    const memoryNote = `已写入她的记忆库${publishedEntryId ? `（记忆编号 ${publishedEntryId}）` : ""}`;
    markHandled({
      key: `proposal:${proposal.proposalId}`,
      result: "adopted",
      label: "已采纳写入记忆库",
      at: new Date().toISOString(),
      proposal: snapshot,
      approval: null,
      detail: memoryNote,
    });
    setConfirmReject(false);
    await refreshInbox();
  };

  const runSnooze = async (proposal: DecisionProposalDto): Promise<void> => {
    if (busy !== null || isHandled) return;
    setBusy(`snooze:${proposal.proposalId}`);
    setActionError(null);
    setActionNotice(null);
    const res = await snoozeProposal(proposal.proposalId, "先放一放，稍后再定");
    if (!mountedRef.current) return;
    setBusy(null);
    if (!res.ok) {
      setActionError(res.message || "暂缓失败，请稍后重试");
      return;
    }
    markHandled({
      key: `proposal:${proposal.proposalId}`,
      result: "snoozed",
      at: new Date().toISOString(),
      proposal: { ...proposal, readyState: "brewing" },
      approval: null,
      detail: "已暂缓再议 · 移入稍后处理，可随时重新预检恢复",
    });
    await refreshInbox();
  };

  const runReject = async (proposal: DecisionProposalDto): Promise<void> => {
    if (busy !== null || isHandled) return;
    setBusy(`reject:${proposal.proposalId}`);
    setActionError(null);
    setActionNotice(null);
    const reason = rejectReason.trim() || "不采用这份提案，保留现有做法";
    const res = await rejectProposal(proposal.proposalId, reason);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!res.ok) {
      setActionError(res.message || "不采用失败，请稍后重试");
      return;
    }
    const data = res.data as { readonly proposal?: DecisionProposalDto; readonly distilledCaseId?: string | null };
    const snapshot: DecisionProposalDto = data.proposal && data.proposal.proposalId === proposal.proposalId
      ? data.proposal
      : { ...proposal, status: "rejected", readyState: "decided", decidedAt: new Date().toISOString() };
    setConfirmReject(false);
    markHandled({
      key: `proposal:${proposal.proposalId}`,
      result: "rejected",
      at: new Date().toISOString(),
      proposal: snapshot,
      approval: null,
      detail: data.distilledCaseId ? "已不采用并保留现状；你的理由已沉淀为一条反例，供以后参考。" : "已不采用，线上继续使用现有做法。",
    });
    await refreshInbox();
  };

  const runDecision = async (approval: PendingApprovalCardDto, decision: "approved" | "rejected"): Promise<void> => {
    if (busy !== null || isHandled) return;
    setBusy(`approval:${approval.approvalId}`);
    setActionError(null);
    setActionNotice(null);
    const res = await decideApproval(approval.approvalId, decision);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!res.ok) {
      setActionError(res.message || "审批提交失败，请稍后重试");
      return;
    }
    markHandled({
      key: `approval:${approval.approvalId}`,
      result: decision === "approved" ? "approved" : "approval-rejected",
      at: new Date().toISOString(),
      proposal: null,
      approval,
      detail: decision === "approved" ? "已批准放行，审批已记录。" : "已拒绝该请求。",
    });
    await refreshInbox();
  };

  const runPreflight = async (proposal: DecisionProposalDto): Promise<void> => {
    if (busy !== null) return;
    setBusy(`preflight:${proposal.proposalId}`);
    setActionError(null);
    setActionNotice(null);
    setRecoveryError(null);
    const res = await preflightProposal(proposal.proposalId);
    if (!mountedRef.current) return;
    setBusy(null);
    if (!res.ok) {
      setActionError(res.message || "预检失败，请稍后重试");
      return;
    }
    const updated = res.data as unknown as DecisionProposalDto;
    setPreflightSuggested(false);
    const key = `proposal:${proposal.proposalId}`;
    if (updated && updated.proposalId === proposal.proposalId && updated.readyState === "ready") {
      // S5-M1：先保持 handled 快照/恢复快照与当前选中项，等真实 inbox 刷新回来、确认该提案已在
      // ready 队列后，再由 finalize effect 原子移除 handled 并落回「待你拍板」提示——期间绝不跳项。
      bucketChosenRef.current = true;
      setRecoverySnapshot(updated);
      setPendingRecovery({ key, proposalId: proposal.proposalId });
      setRecoveryError(null);
      setActionNotice("预检通过，正在同步回「待你拍板」…");
      if (bucket !== "ready") setBucket("ready");
      try {
        await refreshInbox();
      } catch (err) {
        if (mountedRef.current) {
          setActionNotice(null);
          setRecoveryError(err instanceof Error && err.message ? err.message : "读取列表失败");
        }
      }
      return;
    } else {
      const blocking = updated?.preflight?.blockingReason;
      setActionNotice(blocking ? `已重新运行预检：${blocking}` : "已重新运行预检，仍在后台核对；通过后会进入待你拍板。");
      if (updated && updated.proposalId === proposal.proposalId) {
        setRecoverySnapshot(updated);
        setHandled((prev) => {
          const existing = prev[key];
          if (!existing) return prev;
          return { ...prev, [key]: { ...existing, proposal: updated } };
        });
      }
    }
    try {
      await refreshInbox();
    } catch {
      // 预检结果已在上方如实提示；列表刷新失败不覆盖它，用户可稍后手动刷新。
    }
  };

  // R2-NEW-2: 预检成功但随后的 inbox 刷新失败（SWR 把错误放在 inboxError、旧 data 不含该项）→
  // 进入明确的可重试错误态，不永久显示「正在同步回…」，且不自动跳走当前选中提案。
  useEffect(() => {
    if (!pendingRecovery) return;
    if (readyList.some((proposal) => proposal.proposalId === pendingRecovery.proposalId)) return;
    if (!inboxError || inboxValidating) return;
    setRecoveryError(inboxError.message || "读取列表失败");
    setActionNotice(null);
  }, [inboxError, inboxValidating, pendingRecovery, readyList]);

  /** 只重试列表同步，绝不重复发 preflight（避免重复计费/重复预检）。 */
  const retryRecoverySync = async (): Promise<void> => {
    if (busy !== null || !pendingRecovery) return;
    setBusy("sync:recovery");
    setRecoveryError(null);
    setActionError(null);
    setActionNotice("正在重新同步回「待你拍板」…");
    try {
      await refreshInbox();
    } catch (err) {
      if (mountedRef.current) {
        setActionNotice(null);
        setRecoveryError(err instanceof Error && err.message ? err.message : "读取列表失败");
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  // Finalize a ready-recovery once the refreshed inbox really lists the proposal in the ready bucket.
  useEffect(() => {
    if (!pendingRecovery) return;
    if (bucket !== "ready") return;
    if (!readyList.some((proposal) => proposal.proposalId === pendingRecovery.proposalId)) return;
    const key = pendingRecovery.key;
    if (handled[key]) {
      setHandled((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
    setRecoverySnapshot(null);
    setPendingRecovery(null);
    setRecoveryError(null);
    setActionNotice("预检通过，已回到「待你拍板」，可以继续决定。");
  }, [bucket, handled, pendingRecovery, readyList]);

  /** 「看下一条提案」/ 队列上下件：显式点击才切，绝不自动跳。 */
  const goToNextUnhandled = (): void => {
    const next = queueItems.find((item) => item.key !== selectedKey && !handled[item.key]);
    if (!next) return;
    setQueueOpen(false);
    selectKey(next.key);
  };
  const remainingCount = queueItems.filter((item) => !handled[item.key]).length;
  const hasNextUnhandled = queueItems.some((item) => item.key !== selectedKey && !handled[item.key]);
  const currentIndex = selectedKey ? queueItems.findIndex((item) => item.key === selectedKey) : -1;

  const goPrev = (): void => {
    if (queueItems.length === 0) return;
    const idx = currentIndex <= 0 ? queueItems.length - 1 : currentIndex - 1;
    selectKey(localKeyOf(queueItems[idx]!));
  };
  const goNext = (): void => {
    if (queueItems.length === 0) return;
    const idx = currentIndex < 0 ? 0 : (currentIndex + 1) % queueItems.length;
    selectKey(localKeyOf(queueItems[idx]!));
  };

  const switchBucket = (next: GrowthBucket): void => {
    bucketChosenRef.current = true;
    setQueueOpen(false);
    setBucket(next);
    selectKey(null);
  };

  // ── 自己出一题：POST /functions/:id/cases ────────────────────────────────────
  const submitAsk = async (): Promise<void> => {
    const fnId = linkedFunctionId;
    if (!fnId || askBusy) return;
    if (!askTitle.trim() || !askExpected.trim()) {
      setAskError("请填写题目标题和期望表现，再保存到测试题集。");
      return;
    }
    setAskBusy(true);
    setAskError(null);
    setAskNotice(null);
    const res = await addFunctionCase(fnId, {
      kind: askKind,
      title: askTitle,
      expectedBehavior: askExpected,
      avoidBehavior: askAvoid,
    });
    if (!mountedRef.current) return;
    setAskBusy(false);
    if (!res.ok) {
      setAskError(res.message || "保存测试题失败，请稍后重试");
      return;
    }
    const newCaseId = typeof res.data?.caseId === "string" ? res.data.caseId : "";
    setAskTitle("");
    setAskExpected("");
    setAskAvoid("");
    setAskNotice("已保存到该职能的测试题集");
    if (newCaseId) setCaseId(newCaseId);
    await functionQuery.refresh();
  };

  // ── 登记一次试用结果：POST /functions/:id/outcome ────────────────────────────
  const submitOutcome = async (): Promise<void> => {
    const fnId = linkedFunctionId;
    if (!fnId || outcomeBusy) return;
    if (outcomeSuccess === null) {
      setOutcomeError("请选择这次表现是否符合预期。");
      return;
    }
    if (!outcomeRevisionId || !validOutcomeRevisionIds.includes(outcomeRevisionId)) {
      setOutcomeError("请先选择一个当前职能的修订版本，再登记试用结果。");
      return;
    }
    setOutcomeBusy(true);
    setOutcomeError(null);
    setOutcomeNotice(null);
    const res = await recordFunctionOutcome(fnId, {
      revisionId: outcomeRevisionId,
      success: outcomeSuccess,
      note: outcomeNote,
    });
    if (!mountedRef.current) return;
    setOutcomeBusy(false);
    if (!res.ok) {
      setOutcomeError(res.message || "登记试用结果失败，请稍后重试");
      return;
    }
    setOutcomeSuccess(null);
    setOutcomeNote("");
    setOutcomeNotice("已登记这次试用结果（仅记录，不触发自动模型评分）");
    await functionQuery.refresh();
  };

  // ── 渲染辅助 ────────────────────────────────────────────────────────────────
  const bucketTabs: readonly { readonly id: GrowthBucket; readonly label: string; readonly count: number }[] = [
    { id: "ready", label: "待你拍板", count: readyList.length },
    { id: "brewing", label: "暂缓中", count: brewingList.length },
    { id: "approvals", label: "高风险审批", count: approvalList.length },
  ];
  const positionLabel = selected
    ? isHandled
      ? `这件已处理 · 其余 ${remainingCount} 件待回应`
      : currentIndex >= 0
        ? `第 ${currentIndex + 1} / 共 ${queueItems.length} 件待回应`
        : `共 ${queueItems.length} 件待回应`
    : queueItems.length > 0
      ? `共 ${queueItems.length} 件待回应`
      : "共 0 件待回应";

  const detailPending = !!linkedFunctionId && !detail && !functionQuery.error;
  const detailError = !!linkedFunctionId && !detail && functionQuery.error
    ? (functionQuery.error.message || "读取职能详情失败")
    : null;
  const oldRule = oldRuleQuery.data ?? null;
  const oldRuleText = nodeDisplayText(oldRule?.root);
  const oldRuleIsExcerpt = !!oldRule?.root && !nodeFullText(oldRule.root);
  // 记忆准入提案没有职能版本记分卡对账 → 她保持认真平和神情，不假装微笑庆祝。
  const showSmile = false;
  // A handled result stays in place even when the refreshed inbox is now completely empty.
  const mode: "empty" | "approval" | "proposal-memory" | "none" = selectedApproval
    ? "approval"
    : selectedProposal
      ? "proposal-memory"
      : allEmpty
        ? "empty"
        : "none";

  const panelProposal = selectedProposal;
  const panelApproval = selectedApproval;
  const panelNodes = provenanceNodes(prov.data);
  const panelTabs = panelProposal
    ? [
        { id: "context", label: "当时那段话与依据" },
        { id: "compare", label: "完整对照" },
      ]
    : [{ id: "context", label: "审批详情" }];
  const panelTitle = panelProposal ? "看清楚这份提案" : "这份高风险审批";
  const panelSubtitle = panelProposal
    ? panelProposal.title
    : panelApproval
      ? panelApproval.headline
      : "";

  return (
    <div
      className="growth-stage"
      data-testid="sf-growth-stage"
      data-mode={mode}
      data-reduced-motion={reducedMotion ? "true" : "false"}
    >
      <div className="growth-stage-top">
        <span className="growth-pos" data-testid="sf-growth-position">
          {positionLabel}
        </span>
        <div className="growth-buckets" role="group" aria-label="提案队列">
          {bucketTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className="growth-bucket"
              data-testid={`sf-growth-bucket-${tab.id}`}
              aria-pressed={bucket === tab.id}
              onClick={() => switchBucket(tab.id)}
            >
              {tab.label}
              <span className="growth-bucket-count">{tab.count}</span>
            </button>
          ))}
        </div>
        <div className="growth-stage-nav">
          <button
            type="button"
            className="growth-btn growth-btn-sm"
            data-testid="sf-growth-prev"
            onClick={goPrev}
            disabled={queueItems.length === 0}
          >
            上一件
          </button>
          <button
            type="button"
            className="growth-btn growth-btn-sm"
            data-testid="sf-growth-next"
            onClick={goNext}
            disabled={queueItems.length === 0}
          >
            下一件
          </button>
          <button
            type="button"
            className="growth-btn growth-btn-sm growth-btn-ghost"
            data-testid="sf-growth-queue-toggle"
            aria-expanded={queueOpen}
            onClick={() => setQueueOpen((prev) => !prev)}
            disabled={queueItems.length === 0}
          >
            提案列表 · {queueItems.length}
          </button>
        </div>
      </div>

      {queueOpen && queueItems.length > 0 ? (
        <div className="growth-queue" data-testid="sf-growth-queue">
          {queueItems.map((item) => {
            const title = item.kind === "proposal"
              ? item.proposal.title || item.proposal.storyCard?.proposedTitle || "未命名提案"
              : item.approval.headline || "未命名审批";
            const isDone = handled[item.key] !== undefined;
            return (
              <button
                key={item.key}
                type="button"
                className="growth-queue-item"
                data-testid={`sf-growth-queue-${item.key}`}
                aria-current={item.key === selectedKey}
                onClick={() => {
                  selectKey(item.key);
                  setQueueOpen(false);
                }}
              >
                <span className="growth-queue-kind">
                  {item.kind === "approval" ? "高风险审批" : item.proposal.readyState === "brewing" ? "暂缓中" : "提案"}
                </span>
                <span className="growth-queue-title">{title}</span>
                {isDone ? <span className="growth-queue-done">已处理</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {navNote ? (
        <p className="growth-note growth-note-warn" role="status" data-testid="sf-growth-nav-note">
          {navNote}
        </p>
      ) : null}
      {focusLocating ? (
        <p className="growth-note growth-note-muted" role="status" data-testid="sf-growth-locating">
          正在定位提案…
        </p>
      ) : null}
      {recoveryError ? (
        <div className="growth-alert growth-recovery-error" role="alert" data-testid="sf-growth-recovery-error">
          <span>预检已通过，但列表同步失败（{recoveryError}）。可点击重试同步。</span>
          <button
            type="button"
            className="growth-btn growth-btn-sm"
            data-testid="sf-growth-recovery-retry"
            disabled={busy !== null}
            onClick={() => void retryRecoverySync()}
          >
            {busy === "sync:recovery" ? "同步中…" : "重试同步"}
          </button>
        </div>
      ) : null}

      {!inbox && !inboxError ? (
        <div className="growth-loading" data-testid="sf-growth-loading">
          <SfLoading variant="inline" label="正在读取成长提案…" delayMs={120} />
        </div>
      ) : null}

      {!inbox && inboxError ? (
        <div className="growth-error-panel" role="alert" data-testid="sf-growth-error">
          <p>读取成长提案失败：{inboxError.message || "请稍后重试"}</p>
          <button type="button" className="growth-btn growth-btn-sm" onClick={() => void refreshInbox()}>
            重试
          </button>
        </div>
      ) : null}

      {mode === "empty" && !focusLocating ? (
        <div className="growth-empty" data-testid="sf-growth-empty">
          <div className="growth-empty-art">
            <img className="growth-empty-she" src={HOME_SHE_MASTER_URL} alt="超级肥鱼安静待命" />
            <img className="growth-empty-still" src={HOME_STILL_LIFE_URL} alt="" />
          </div>
          <div className="growth-empty-copy">
            <h2>现在没有等你拍板的成长提案</h2>
            <p>她会在后台整理值得沉淀的经验；有需要你确认的新做法时，会送到这里先试放给你看。</p>
            <button type="button" className="growth-btn growth-btn-primary" data-testid="sf-growth-empty-batches" onClick={() => onOpenBatches?.()}>
              去看看后台批次
            </button>
          </div>
        </div>
      ) : null}

      {mode === "none" && inbox !== null && !focusLocating ? (
        <div className="growth-empty growth-empty-compact" data-testid="sf-growth-bucket-empty">
          <div className="growth-empty-copy">
            <h2>这个分组里暂时没有待回应的事</h2>
            <p>其他分组里还有待你拍板或审批的事项。</p>
            <div className="growth-empty-actions">
              {bucket !== "ready" && readyList.length > 0 ? (
                <button type="button" className="growth-btn growth-btn-sm" onClick={() => switchBucket("ready")}>
                  看「待你拍板」· {readyList.length}
                </button>
              ) : null}
              {bucket !== "approvals" && approvalList.length > 0 ? (
                <button type="button" className="growth-btn growth-btn-sm" onClick={() => switchBucket("approvals")}>
                  看「高风险审批」· {approvalList.length}
                </button>
              ) : null}
              {bucket !== "brewing" && brewingList.length > 0 ? (
                <button type="button" className="growth-btn growth-btn-sm" onClick={() => switchBucket("brewing")}>
                  看「暂缓中」· {brewingList.length}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {mode !== "empty" && mode !== "none" && selected ? (
        <>
          <div className="growth-grid">
            {/* ① 人格镜头带 */}
            <aside className="growth-persona" data-testid="sf-growth-persona" data-smile={showSmile ? "true" : "false"}>
              <div className="growth-avatar-wrap" key={selected.key} data-testid="sf-growth-avatar">
                <span className="growth-avatar-glow" aria-hidden="true" />
                <img className="growth-avatar growth-avatar-master" src={HOME_SHE_MASTER_URL} alt="超级肥鱼金瞳立绘" />
                <img
                  className="growth-avatar growth-avatar-smile"
                  data-testid="sf-growth-avatar-smile"
                  data-visible={showSmile ? "true" : "false"}
                  src={HOME_SHE_SMILE_URL}
                  alt=""
                  aria-hidden="true"
                />
              </div>
              <div className="growth-persona-tags">
                {selected.kind === "approval" ? (
                  <span className="growth-tag" data-tone="coral">高风险审批</span>
                ) : (
                  <>
                    <span className="growth-tag" data-tone="blue">{proposalKindLabel(selected.proposal.kind)}</span>
                    <span className="growth-tag" data-tone="gold" data-testid="sf-growth-type-tag">记忆准入提案</span>
                    <span className="growth-tag" data-tone={riskTone(selected.proposal.riskTier)}>
                      {RISK_LABEL[selected.proposal.riskTier] ?? "待评估"}
                    </span>
                  </>
                )}
              </div>
              <h2 className="growth-persona-title" data-testid="sf-growth-title">
                {selected.kind === "approval"
                  ? selected.approval.headline || "未命名审批"
                  : selected.proposal.title || "未命名提案"}
              </h2>
              <p className="growth-persona-summary" data-testid="sf-growth-summary">
                {selected.kind === "approval"
                  ? selected.approval.note || "这项高风险操作需要你本人确认后才继续。"
                  : selected.proposal.storyCard?.impactSummary
                    || selected.proposal.storyCard?.originStory
                    || selected.proposal.storyCard?.headline
                    || "这条提案没有附带摘要，看看左右对照再决定。"}
              </p>
              {selected.kind === "proposal" ? (
                <>
                  <p className="growth-persona-source" data-testid="sf-growth-source">
                    来源：{provenanceKindLabel(selected.proposal.storyCard?.provenanceKind)}
                    {selected.proposal.storyCard?.originStory ? ` · ${selected.proposal.storyCard.originStory}` : ""}
                  </p>
                  <button
                    type="button"
                    className="growth-link-btn"
                    data-testid="sf-growth-open-context"
                    onClick={() => openPanel("context")}
                  >
                    看当时那段对话
                  </button>
                </>
              ) : (
                <>
                  <p className="growth-persona-source">
                    发起人：{selected.approval.requestedBy || "未知"} · 审批单 {selected.approval.approvalId}
                  </p>
                  <button
                    type="button"
                    className="growth-link-btn"
                    data-testid="sf-growth-open-context"
                    onClick={() => openPanel("context")}
                  >
                    看审批详情
                  </button>
                </>
              )}
            </aside>

            {/* ② 新旧对照试放舞台 */}
            <section className="growth-compare" data-testid="sf-growth-compare" aria-label="新旧做法对照">
              {mode === "approval" ? (
                <article className="growth-approval-paper" data-testid="sf-growth-approval-paper">
                  <span className="growth-tag" data-tone="coral">高风险审批</span>
                  <h3>{selectedApproval?.headline || "未命名审批"}</h3>
                  <p className="growth-approval-note">
                    {selectedApproval?.note || "这项操作需要你本人确认后才继续。"}
                  </p>
                  <dl className="growth-kv">
                    <div><dt>审批单号</dt><dd>{selectedApproval?.approvalId}</dd></div>
                    <div><dt>发起人</dt><dd>{selectedApproval?.requestedBy || "未知"}</dd></div>
                    <div><dt>操作类型</dt><dd>{selectedApproval?.subjectKind || "高风险操作"}</dd></div>
                    <div><dt>发起时间</dt><dd>{formatDateTime(selectedApproval?.requestedAt) || "—"}</dd></div>
                  </dl>
                  <p className="growth-muted">
                    这是审批单，不是「新旧做法」对照。批准后才会继续执行；拒绝则该请求不会被执行。
                  </p>
                </article>
              ) : (
                <>
                  {mode === "proposal-memory" ? (
                    <p className="growth-type-note" data-testid="sf-growth-proposal-type">
                      记忆准入提案 · 采纳后会写入她的记忆库，不会发布或修改任何职能修订。
                    </p>
                  ) : null}
                  <div className={linkedFunctionId ? "growth-frames" : "growth-frames growth-frames-tall"}>
                    <article className="growth-frame" data-testid="sf-growth-frame-old">
                      <FocusCorners active={!isHandled} pulseKey={selected.key} />
                      <header className="growth-frame-head">
                        <span className="growth-frame-tag">正在用的做法</span>
                        <span className="growth-frame-ver" data-testid="sf-growth-old-version">
                          当前现状
                        </span>
                      </header>
                      <div className="growth-frame-body">
                        {supersedesId ? (
                          oldRuleQuery.isLoading && !oldRule ? (
                            <p className="growth-muted">正在读取要被替换的旧做法…</p>
                          ) : oldRuleText ? (
                            <>
                              <h4 className="growth-rule-title">
                                {oldRule?.root?.title || "要被替换的旧做法"}
                              </h4>
                              <p className="growth-body-text" data-testid="sf-growth-old-rule">{oldRuleText}</p>
                              {oldRuleIsExcerpt ? (
                                <p className="growth-muted" data-testid="sf-growth-old-rule-excerpt">
                                  节选（前 220 字）· 完整旧记录正文未在本次来源中返回
                                </p>
                              ) : null}
                            </>
                          ) : (
                            <p className="growth-muted">
                              这条提案会替换一条已有记录（编号 {supersedesId}）；暂未读取到旧记录的正文字句，可以打开「看当时那段对话」核对依据。
                            </p>
                          )
                        ) : (
                          <>
                            <p className="growth-rule-empty">当前尚未收录这条做法</p>
                            <p className="growth-muted">现有上下文不会自动应用它；采纳后会写入她的记忆库。</p>
                          </>
                        )}
                      </div>
                    </article>

                    <article className="growth-frame growth-frame-new" data-testid="sf-growth-frame-new">
                      <FocusCorners active={!isHandled} pulseKey={`${selected.key}:${caseId ?? ""}`} />
                      <header className="growth-frame-head">
                        <span className="growth-frame-tag">她新练的做法</span>
                        <span className="growth-frame-ver" data-testid="sf-growth-new-version">
                          {`记忆准入提案 · ${proposalKindLabel(selectedProposal?.kind ?? "lesson")}`}
                        </span>
                      </header>
                      <div className="growth-frame-body">
                        <h4 className="growth-rule-title" data-testid="sf-growth-proposal-title">
                          {selectedProposal?.title || selectedProposal?.storyCard?.proposedTitle || "提案标题"}
                        </h4>
                        <p className="growth-body-text" data-testid="sf-growth-proposal-body">
                          {selectedProposal?.body || selectedProposal?.storyCard?.proposedBody || ""}
                        </p>
                      </div>
                    </article>
                  </div>

                  {linkedFunctionId ? (
                    <div className="growth-cases" data-testid="sf-growth-cases">
                      <div className="growth-cases-head">
                        <h3>关联职能的测试题与试用记录</h3>
                        <span className="growth-cases-note">
                          来自该职能已保存的真实测试数据；与本次记忆采纳相互独立（采纳不会发布或修改职能修订），不触发实时模型重跑
                        </span>
                      </div>
                      {detailPending ? (
                        <p className="growth-muted" data-testid="sf-growth-toolkit-loading">
                          正在读取关联职能「{linkedFunctionId}」的测试题…
                        </p>
                      ) : detailError ? (
                        <div className="growth-alert" role="alert" data-testid="sf-growth-toolkit-error">
                          读取关联职能信息失败：{detailError}
                          <button type="button" className="growth-btn growth-btn-sm" onClick={() => void functionQuery.refresh()}>
                            重试
                          </button>
                        </div>
                      ) : detail ? (
                        <>
                          <p className="growth-toolkit-function" data-testid="sf-growth-toolkit-function">
                            所属职能：<strong>{detail.name}</strong>（{linkedFunctionId}）· 当前线上 {liveVersionLabel}
                          </p>
                          {cases.length > 0 ? (
                            <div className="growth-case-strip" role="group" aria-label="测试题">
                              {cases.map((item) => (
                                <button
                                  key={item.caseId}
                                  type="button"
                                  className="growth-case-chip"
                                  data-kind={item.kind}
                                  data-testid={`sf-growth-case-${item.caseId}`}
                                  aria-pressed={caseId === item.caseId}
                                  onClick={() => setCaseId(item.caseId)}
                                >
                                  <span className="growth-case-dot" data-kind={item.kind} aria-hidden="true" />
                                  <span className="growth-case-title">{item.title || "未命名测试题"}</span>
                                  <span className="growth-case-kind">{caseKindLabel(item.kind)}</span>
                                </button>
                              ))}
                            </div>
                          ) : (
                            <p className="growth-muted">这个职能还没有保存测试题，可以点「自己出一题」添一道。</p>
                          )}

                      {selectedCase ? (
                        <div className="growth-case-detail" data-testid="sf-growth-case-detail">
                          <div className="growth-case-detail-head">
                            <span className="growth-tag" data-tone={caseKindTone(selectedCase.kind)}>
                              {caseKindLabel(selectedCase.kind)}
                            </span>
                            <strong>{selectedCase.title || "未命名测试题"}</strong>
                            <span className="growth-mono">题号 {selectedCase.caseId}</span>
                          </div>
                          {formatCaseInput(selectedCase.input) ? (
                            <p className="growth-case-line">
                              <span className="growth-kv-label">题目输入：</span>
                              {formatCaseInput(selectedCase.input)}
                            </p>
                          ) : null}
                          <p className="growth-case-line">
                            <span className="growth-kv-label">期望表现：</span>
                            {selectedCase.expectedBehavior || "未填写"}
                          </p>
                          <p className="growth-case-line">
                            <span className="growth-kv-label">要避免：</span>
                            {selectedCase.avoidBehavior || "未填写"}
                          </p>
                          <p className="growth-case-source" data-testid="sf-growth-case-source">
                            来自已保存的测试用例 · 题号 {selectedCase.caseId} · 未实时重跑
                          </p>
                          <div className="growth-case-observed">
                            {outcomeRevisions.length === 0 ? (
                              <p className="growth-muted">该职能暂无可用修订记录。</p>
                            ) : (
                              outcomeRevisions.map((rev) => {
                                const observed = readObserved(rev);
                                return (
                                  <p key={rev.revisionId}>
                                    {revisionOptionLabel(rev, liveRevisionId)}：{observed
                                      ? `已登记 ${observed.samples} 次（成功 ${observed.successCount}，失败 ${observed.failureCount}）`
                                      : "尚无已保存的试做记录"}
                                  </p>
                                );
                              })
                            )}
                            <p className="growth-muted">
                              每道题没有单独保存的试做产出；上面是该职能各修订真实的整体登记记录，未实时重跑。
                            </p>
                          </div>
                        </div>
                      ) : cases.length > 0 ? (
                        <p className="growth-muted">点一道题，看看期望她怎么做、要避免什么。</p>
                      ) : null}

                      <div className="growth-ask-row">
                        <button
                          type="button"
                          className="growth-link-btn"
                          data-testid="sf-growth-ask-toggle"
                          aria-expanded={askOpen}
                          onClick={() => {
                            setAskOpen((prev) => !prev);
                            setAskError(null);
                            setAskNotice(null);
                          }}
                        >
                          <SfPlusIcon size={16} />
                          {askOpen ? "收起出题" : "自己出一题"}
                        </button>
                      </div>

                      {askOpen ? (
                        <div className="growth-ask-form" data-testid="sf-growth-ask-form">
                          <div className="growth-ask-kinds" role="group" aria-label="题目类型">
                            <button
                              type="button"
                              className="growth-kind-btn"
                              aria-pressed={askKind === "golden"}
                              onClick={() => setAskKind("golden")}
                            >
                              正例 · 希望她这样做
                            </button>
                            <button
                              type="button"
                              className="growth-kind-btn"
                              aria-pressed={askKind === "negative"}
                              onClick={() => setAskKind("negative")}
                            >
                              反例 · 要避免这样做
                            </button>
                          </div>
                          <label className="growth-field">
                            <span>题目标题</span>
                            <SfInput
                              value={askTitle}
                              onChange={(event) => setAskTitle(event.target.value)}
                              placeholder="一句话概括这道题，例如：客户临时改交期时先问什么"
                              disabled={askBusy}
                              data-testid="sf-growth-ask-title"
                            />
                          </label>
                          <label className="growth-field">
                            <span>期望表现</span>
                            <SfTextarea
                              rows={2}
                              maxAutoHeight={120}
                              value={askExpected}
                              onChange={(event) => setAskExpected(event.target.value)}
                              placeholder="遇到这种情况，希望她先做什么、给出什么结果"
                              disabled={askBusy}
                              data-testid="sf-growth-ask-expected"
                            />
                          </label>
                          <label className="growth-field">
                            <span>要避免的表现（选填）</span>
                            <SfTextarea
                              rows={2}
                              maxAutoHeight={120}
                              value={askAvoid}
                              onChange={(event) => setAskAvoid(event.target.value)}
                              placeholder="哪些做法是不希望出现的"
                              disabled={askBusy}
                              data-testid="sf-growth-ask-avoid"
                            />
                          </label>
                          {askError ? (
                            <p className="growth-alert" role="alert" data-testid="sf-growth-ask-error">
                              {askError}
                            </p>
                          ) : null}
                          {askNotice ? (
                            <p className="growth-notice" role="status" data-testid="sf-growth-ask-notice">
                              {askNotice}
                            </p>
                          ) : null}
                          <div className="growth-ask-actions">
                            <button
                              type="button"
                              className="growth-btn growth-btn-primary growth-btn-sm"
                              data-testid="sf-growth-ask-save"
                              disabled={askBusy || !askTitle.trim() || !askExpected.trim()}
                              onClick={() => void submitAsk()}
                            >
                              {askBusy ? "保存中…" : "保存到测试题集"}
                            </button>
                          </div>
                          <p className="growth-muted">
                            保存会把这道题写进该职能的测试题集；这里不提供实时模型试做，不会当场编出她的回答。
                          </p>
                        </div>
                      ) : null}
                        </>
                      ) : null}
                    </div>
                  ) : (
                    <p className="growth-muted growth-cases-none" data-testid="sf-growth-no-cases">
                      这条提案未关联具体职能，暂无关联测试题与试用记录；采纳只写入她的记忆库。可以打开「看当时那段对话」核对来源依据。
                    </p>
                  )}
                </>
              )}
            </section>

            {/* ③ 对账小卡 */}
            <aside className="growth-ledger" data-testid="sf-growth-ledger">
              {selected.kind === "proposal" ? (
                <>
                  <section className="growth-card" data-testid="sf-growth-diff-card">
                    <h3>这次改了哪几步</h3>
                    <p className="growth-muted">
                      {selected.proposal.supersedesEntryId
                        ? "这是一条替换已有做法的记忆准入提案（非步骤型修订）。"
                        : "这是一条全新的记忆准入提案（非步骤型修订）。"}
                    </p>
                    <button
                      type="button"
                      className="growth-link-btn"
                      data-testid="sf-growth-open-compare"
                      onClick={() => openPanel("compare")}
                    >
                      看完整对照
                    </button>
                  </section>

                  <section className="growth-card" data-testid="sf-growth-evidence-card">
                    <h3>测试证据</h3>
                    {!linkedFunctionId ? (
                      <p className="growth-muted" data-testid="sf-growth-no-evidence">
                        这条提案未关联具体职能，暂无关联测试记录；采纳只写入她的记忆库。
                      </p>
                    ) : 
                      detail ? (
                        <>
                          <p className="growth-evidence-line">
                            关联职能「{detail.name}」已保存测试题 {cases.length} 道（正例 {goldenCount} · 反例 {negativeCount}）
                          </p>
                          {outcomeRevisions.map((rev) => {
                            const observed = readObserved(rev);
                            return (
                              <p key={rev.revisionId} className="growth-evidence-line" data-testid={`sf-growth-evidence-${rev.revisionId}`}>
                                {revisionOptionLabel(rev, liveRevisionId)}：{observed
                                  ? `已登记 ${observed.samples} 次（成功 ${observed.successCount}，失败 ${observed.failureCount}）`
                                  : "还没有跑测试记录"}
                              </p>
                            );
                          })}
                          {outcomeRevisions.some((rev) => readObserved(rev)?.lastOutcomes.some((outcome) => !outcome.success)) ? (
                            <details className="growth-failures">
                              <summary>查看未通过的登记记录</summary>
                              <ul>
                                {outcomeRevisions
                                  .flatMap((rev) => (readObserved(rev)?.lastOutcomes ?? [])
                                    .filter((outcome) => !outcome.success)
                                    .map((outcome) => ({ label: revisionOptionLabel(rev, liveRevisionId), ...outcome })))
                                  .map((outcome, index) => (
                                    <li key={index}>
                                      {outcome.label} · {formatDateTime(outcome.at) || "时间未记录"}：{outcome.note || "未填写原因"}
                                    </li>
                                  ))}
                              </ul>
                            </details>
                          ) : null}

                          <div className="growth-outcome">
                            <button
                              type="button"
                              className="growth-link-btn"
                              data-testid="sf-growth-outcome-toggle"
                              aria-expanded={outcomeOpen}
                              onClick={() => {
                                setOutcomeOpen((prev) => !prev);
                                setOutcomeError(null);
                                setOutcomeNotice(null);
                              }}
                            >
                              {outcomeOpen ? "收起登记" : "登记一次试用结果"}
                            </button>
                            {outcomeOpen ? (
                              <div className="growth-outcome-form" data-testid="sf-growth-outcome-form">
                                <p className="growth-muted">
                                  只登记人工看到的试用结果（不触发模型自动执行，也不替代真实测试）。
                                </p>
                                <div className="growth-outcome-revs" role="group" aria-label="被试用的版本">
                                  {outcomeRevisions.length === 0 ? (
                                    <p className="growth-muted">该职能暂无可用于登记试用的修订。</p>
                                  ) : outcomeRevisions.map((rev) => (
                                    <button
                                      key={rev.revisionId}
                                      type="button"
                                      className="growth-kind-btn"
                                      aria-pressed={outcomeRevisionId === rev.revisionId}
                                      onClick={() => setOutcomeRevisionId(rev.revisionId)}
                                    >
                                      {revisionOptionLabel(rev, liveRevisionId)}
                                    </button>
                                  ))}
                                </div>
                                <div className="growth-outcome-revs" role="group" aria-label="试用结果">
                                  <button
                                    type="button"
                                    className="growth-kind-btn"
                                    aria-pressed={outcomeSuccess === true}
                                    onClick={() => setOutcomeSuccess(true)}
                                  >
                                    表现符合预期
                                  </button>
                                  <button
                                    type="button"
                                    className="growth-kind-btn"
                                    aria-pressed={outcomeSuccess === false}
                                    onClick={() => setOutcomeSuccess(false)}
                                  >
                                    表现不符合预期
                                  </button>
                                </div>
                                <SfInput
                                  value={outcomeNote}
                                  onChange={(event) => setOutcomeNote(event.target.value)}
                                  placeholder="一句实际情况说明（选填）"
                                  disabled={outcomeBusy}
                                  data-testid="sf-growth-outcome-note"
                                />
                                {outcomeError ? (
                                  <p className="growth-alert" role="alert" data-testid="sf-growth-outcome-error">
                                    {outcomeError}
                                  </p>
                                ) : null}
                                {outcomeNotice ? (
                                  <p className="growth-notice" role="status" data-testid="sf-growth-outcome-notice">
                                    {outcomeNotice}
                                  </p>
                                ) : null}
                                <button
                                  type="button"
                                  className="growth-btn growth-btn-primary growth-btn-sm"
                                  data-testid="sf-growth-outcome-save"
                                  disabled={outcomeBusy || outcomeSuccess === null || !outcomeRevisionId || !validOutcomeRevisionIds.includes(outcomeRevisionId)}
                                  onClick={() => void submitOutcome()}
                                >
                                  {outcomeBusy ? "登记中…" : "登记试用结果"}
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </>
                    ) : detailError ? (
                      <p className="growth-alert" role="alert">读取测试记录失败：{detailError}</p>
                    ) : (
                      <p className="growth-muted">正在读取关联职能的测试记录…</p>
                    )}
                  </section>

                  <section className="growth-card" data-testid="sf-growth-scorecard-card">
                    <h3>记分卡对账</h3>
                    <p className="growth-muted" data-testid="sf-growth-score-none">
                      记忆准入提案没有职能版本记分卡；采纳只写入她的记忆库。
                    </p>
                  </section>
                </>
              ) : (
                <section className="growth-card" data-testid="sf-growth-approval-info">
                  <h3>审批信息</h3>
                  <dl className="growth-kv">
                    <div><dt>审批单号</dt><dd>{selectedApproval?.approvalId}</dd></div>
                    <div><dt>发起人</dt><dd>{selectedApproval?.requestedBy || "未知"}</dd></div>
                    <div><dt>操作类型</dt><dd>{selectedApproval?.subjectKind || "高风险操作"}</dd></div>
                    <div><dt>对象编号</dt><dd>{selectedApproval?.subjectId || "—"}</dd></div>
                    <div><dt>发起时间</dt><dd>{formatDateTime(selectedApproval?.requestedAt) || "—"}</dd></div>
                  </dl>
                  <p className="growth-muted">
                    {selectedApproval?.note || "这项高风险操作需要你本人确认后才继续。"}
                  </p>
                </section>
              )}
            </aside>
          </div>

          {/* ④ 底部固定决策坞 */}
          <div className="growth-dock" data-testid="sf-growth-dock" data-handled={isHandled ? "true" : "false"}>
            {isHandled && handledEntry ? (
              <div className="growth-dock-result">
                <span className="growth-result-chip" data-result={handledEntry.result} data-testid="sf-growth-result">
                  {handledEntry.label ?? (
                    handledEntry.result === "adopted"
                      ? "已采纳写入记忆库"
                      : handledEntry.result === "snoozed"
                        ? "已暂缓再议"
                        : handledEntry.result === "rejected"
                          ? "已不采用，保留现状"
                          : handledEntry.result === "approved"
                            ? "已批准放行"
                            : "已拒绝"
                  )}
                </span>
                <span className="growth-result-detail" data-testid="sf-growth-result-detail">{handledEntry.detail}</span>
                {handledEntry.result === "snoozed" && selectedProposal ? (
                  <button
                    type="button"
                    className="growth-btn growth-btn-sm"
                    data-testid="sf-growth-restore-preflight"
                    disabled={busy !== null}
                    onClick={() => void runPreflight(selectedProposal)}
                  >
                    {busy !== null ? "处理中…" : "重新预检恢复"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="growth-btn growth-btn-primary growth-dock-next"
                  data-testid="sf-growth-next-proposal"
                  disabled={!hasNextUnhandled}
                  onClick={goToNextUnhandled}
                >
                  {hasNextUnhandled ? "看下一条提案" : "这是最后一条待处理提案"}
                </button>
              </div>
            ) : selected.kind === "approval" && selectedApproval ? (
              <>
                <div className="growth-dock-info">
                  <strong>高风险审批</strong>
                  <span>批准后才会继续执行，拒绝则不会执行；审批单 {selectedApproval.approvalId}</span>
                </div>
                <button
                  type="button"
                  className="growth-btn growth-btn-danger"
                  data-testid="sf-growth-approval-reject"
                  disabled={busy !== null}
                  onClick={() => void runDecision(selectedApproval, "rejected")}
                >
                  {busy === `approval:${selectedApproval.approvalId}` ? "处理中…" : "拒绝"}
                </button>
                <button
                  type="button"
                  className="growth-btn growth-btn-primary"
                  data-testid="sf-growth-approval-approve"
                  disabled={busy !== null}
                  onClick={() => void runDecision(selectedApproval, "approved")}
                >
                  {busy === `approval:${selectedApproval.approvalId}` ? "处理中…" : "批准"}
                </button>
              </>
            ) : selectedProposal ? (
              <>
                <div className="growth-dock-info">
                  {confirmReject ? (
                    <div className="growth-reject-confirm" data-testid="sf-growth-reject-confirm">
                      <span>确认不采纳这条经验提案？现有做法保持不变。</span>
                      <SfInput
                        value={rejectReason}
                        onChange={(event) => setRejectReason(event.target.value)}
                        placeholder="可以写一句理由（选填）"
                        disabled={busy !== null}
                        data-testid="sf-growth-reject-reason"
                      />
                      <button
                        type="button"
                        className="growth-btn growth-btn-sm"
                        disabled={busy !== null}
                        onClick={() => {
                          setConfirmReject(false);
                          setRejectReason("");
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="growth-btn growth-btn-danger growth-btn-sm"
                        data-testid="sf-growth-reject-confirm-btn"
                        disabled={busy !== null}
                        onClick={() => void runReject(selectedProposal)}
                      >
                        {busy === `reject:${selectedProposal.proposalId}` ? "处理中…" : "确认不采用"}
                      </button>
                    </div>
                  ) : selectedProposal.readyState === "ready" && selectedProposal.status === "proposed" ? (
                    <>
                      <span className="growth-dock-hint">
                        采纳后写入她的记忆库；暂缓后移入稍后处理，可再恢复，不会误采纳。
                      </span>
                      <button
                        type="button"
                        className="growth-btn"
                        data-testid="sf-growth-snooze"
                        disabled={busy !== null}
                        title="暂缓后移入稍后处理，可再恢复，不会误采纳"
                        onClick={() => void runSnooze(selectedProposal)}
                      >
                        {busy === `snooze:${selectedProposal.proposalId}` ? "处理中…" : "暂缓再议"}
                      </button>
                      <button
                        type="button"
                        className="growth-btn"
                        data-testid="sf-growth-reject"
                        disabled={busy !== null}
                        onClick={() => {
                          setConfirmReject(true);
                          setActionError(null);
                        }}
                      >
                        不采用（保留现状）
                      </button>
                      <button
                        type="button"
                        className="growth-btn growth-btn-primary"
                        data-testid="sf-growth-adopt"
                        disabled={busy !== null}
                        onClick={() => void runAdopt(selectedProposal)}
                      >
                        {busy === `adopt:${selectedProposal.proposalId}` ? "处理中…" : "采纳这条经验"}
                      </button>
                    </>
                  ) : (
                    <>
                      <div className="growth-dock-info">
                        <strong>{proposalStatusLabel(selectedProposal)}</strong>
                        <span>
                          {selectedProposal.preflight?.blockingReason
                            || (selectedProposal.readyState === "brewing"
                              ? "预检通过后会进入「待你拍板」，再由你决定是否采用。"
                              : "这条提案已经处理过，不能再重复裁决。")}
                        </span>
                      </div>
                      {selectedProposal.readyState === "brewing" ? (
                        <button
                          type="button"
                          className="growth-btn growth-btn-primary"
                          data-testid="sf-growth-preflight"
                          disabled={busy !== null}
                          onClick={() => void runPreflight(selectedProposal)}
                        >
                          {busy === `preflight:${selectedProposal.proposalId}` ? "预检中…" : "重新预检"}
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
                {preflightSuggested ? (
                  <div className="growth-dock-notice" role="status">
                    <button
                      type="button"
                      className="growth-btn growth-btn-sm"
                      data-testid="sf-growth-preflight-retry"
                      disabled={busy !== null}
                      onClick={() => void runPreflight(selectedProposal)}
                    >
                      先运行预检
                    </button>
                  </div>
                ) : null}
              </>
            ) : null}

            {actionError ? (
              <p className="growth-dock-error" role="alert" data-testid="sf-growth-action-error">
                {actionError}
              </p>
            ) : null}
            {actionNotice ? (
              <p className="growth-dock-notice" role="status" data-testid="sf-growth-action-notice">
                {actionNotice}
              </p>
            ) : null}
          </div>
        </>
      ) : null}

      <InspectionPanel
        open={panelOpen && isActive}
        onClose={() => setPanelOpen(false)}
        title={panelTitle}
        subtitle={panelSubtitle}
        tabs={panelTabs}
        activeTab={panelTab}
        onTabChange={(id) => setPanelTab(id === "compare" ? "compare" : "context")}
        width={panelTab === "compare" ? "wide" : "normal"}
      >
        <div className="growth-panel-body" data-testid="sf-growth-panel">
          {panelTab === "context" && panelProposal ? (
            <>
              <section className="growth-panel-section">
                <h3>当时那段对话</h3>
                {prov.status === "loading" ? <p className="growth-muted">正在读取来源…</p> : null}
                {prov.status === "failed" ? (
                  <p className="growth-alert" role="alert">读取来源失败：{prov.error || "请稍后重试"}</p>
                ) : null}
                {prov.status === "done" ? (
                  panelNodes.some((node) => nodeDisplayText(node)) ? (
                    <div className="growth-prov-list">
                      {panelNodes.map((node, index) => {
                        const excerpt = nodeText(node);
                        const full = nodeFullText(node);
                        const display = full || excerpt;
                        if (!display) return null;
                        const hasMore = full !== "" && excerpt !== "" && full !== excerpt;
                        return (
                          <blockquote key={index} className="growth-prov-quote">
                            <p>{hasMore ? excerpt : display}</p>
                            {hasMore ? (
                              <details className="growth-prov-expand" data-testid="sf-growth-prov-expand">
                                <summary>展开完整原话</summary>
                                <p>{full}</p>
                              </details>
                            ) : null}
                            <footer>
                              {node.title ? <strong>{node.title}</strong> : null}
                              {node.kind ? ` · ${provenanceKindLabel(node.kind)}` : ""}
                              {node.timestamp ? ` · ${formatDateTime(node.timestamp)}` : ""}
                              {hasMore ? " · 当前为节选" : ""}
                              {!full && (node.kind === "corpus_segment" || node.kind === "memory") ? " · 节选" : ""}
                            </footer>
                          </blockquote>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="growth-muted">未检索到逐字原话记录，下面是提案里记录的来源与依据说明。</p>
                  )
                ) : null}
              </section>
              <section className="growth-panel-section">
                <h3>提案里的依据说明</h3>
                <dl className="growth-kv">
                  <div><dt>提案标题</dt><dd>{panelProposal.title}</dd></div>
                  <div><dt>来源</dt><dd>{provenanceKindLabel(panelProposal.storyCard?.provenanceKind)}</dd></div>
                  {panelProposal.storyCard?.originStory ? (
                    <div><dt>来历</dt><dd>{panelProposal.storyCard.originStory}</dd></div>
                  ) : null}
                  {panelProposal.storyCard?.evidenceBasis ? (
                    <div><dt>依据</dt><dd>{panelProposal.storyCard.evidenceBasis}</dd></div>
                  ) : null}
                  {panelProposal.storyCard?.impactSummary ? (
                    <div><dt>影响</dt><dd>{panelProposal.storyCard.impactSummary}</dd></div>
                  ) : null}
                  {panelProposal.storyCard?.safetyBadge ? (
                    <div><dt>安全级别</dt><dd>{panelProposal.storyCard.safetyBadge}</dd></div>
                  ) : null}
                </dl>
                <p className="growth-muted">
                  说明里的来历与依据是提案生成时记录的说明文字，不是逐字原话引用。
                </p>
              </section>
            </>
          ) : null}

          {panelTab === "context" && !panelProposal ? (
            panelApproval ? (
              <>
                <section className="growth-panel-section">
                  <h3>审批详情</h3>
                  <dl className="growth-kv">
                    <div><dt>事项</dt><dd>{panelApproval.headline}</dd></div>
                    <div><dt>说明</dt><dd>{panelApproval.note || "未附说明"}</dd></div>
                    <div><dt>审批单号</dt><dd>{panelApproval.approvalId}</dd></div>
                    <div><dt>发起人</dt><dd>{panelApproval.requestedBy || "未知"}</dd></div>
                    <div><dt>操作类型</dt><dd>{panelApproval.subjectKind || "高风险操作"}</dd></div>
                    <div><dt>对象编号</dt><dd>{panelApproval.subjectId || "—"}</dd></div>
                    <div><dt>发起时间</dt><dd>{formatDateTime(panelApproval.requestedAt) || "—"}</dd></div>
                  </dl>
                  <p className="growth-muted">高风险操作必须由你本人确认；批准后才会继续执行。</p>
                </section>
              </>
            ) : null
          ) : null}

          {panelTab === "compare" && panelProposal ? (
            <>
              <p className="growth-type-note">
                记忆准入提案 · 采纳后会写入她的记忆库，不会发布或修改任何职能修订。
              </p>
              <section className="growth-panel-section">
                <h3>正在用的做法</h3>
                {panelProposal.supersedesEntryId ? (
                  oldRuleText ? (
                    <>
                      <h4 className="growth-rule-title">{oldRule?.root?.title || "要被替换的旧做法"}</h4>
                      <p className="growth-body-text" data-testid="sf-growth-panel-old-rule">{oldRuleText}</p>
                      {oldRuleIsExcerpt ? (
                        <p className="growth-muted" data-testid="sf-growth-panel-old-rule-excerpt">
                          节选（前 220 字）· 完整旧记录正文未在本次来源中返回
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <p className="growth-muted">
                      会替换一条已有记录（编号 {panelProposal.supersedesEntryId}）；暂未读取到旧记录正文。
                    </p>
                  )
                ) : (
                  <p className="growth-muted">当前尚未收录这条做法，现有上下文不会自动应用它。</p>
                )}
              </section>
              <section className="growth-panel-section">
                <h3>她新练的做法（这条提案）</h3>
                <h4 className="growth-rule-title">
                  {panelProposal.title || panelProposal.storyCard?.proposedTitle}
                </h4>
                <p className="growth-body-text" data-testid="sf-growth-panel-proposal-body">
                  {panelProposal.body || panelProposal.storyCard?.proposedBody}
                </p>
              </section>
            </>
          ) : null}
        </div>
      </InspectionPanel>
    </div>
  );
}
