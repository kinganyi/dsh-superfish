/**
 * FunctionWorkshop — full-width revision workbench (W6 rebuild).
 *
 * Single main tab row (步骤与正文 / 测试与记录 / 发布检查); inside「步骤与正文」
 * the step prompt canvas leads, followed by 正文与边界 and 理由与预期 sections
 * in one continuous scroll (section jump links only — never a second tablist).
 * Step rail is 220px on wide viewports and collapsible; narrow viewports use a
 * compact step dropdown bar above the canvas. Secondary forms and confirmations
 * (step templates, outcome, case, rollback, publish gate, discard) use SfDialog.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { FocusCorners, InspectionPanel } from "../scenes/index.ts";
import {
  SfAlertIcon,
  SfArrowLeftIcon,
  SfBookIcon,
  SfButton,
  SfChevronDownIcon,
  SfChevronLeftIcon,
  SfChevronRightIcon,
  SfChevronUpIcon,
  SfCloseIcon,
  SfDialog,
  SfInfoIcon,
  SfInput,
  SfLockIcon,
  SfMenuIcon,
  SfMoreIcon,
  SfPlayIcon,
  SfPlusIcon,
  SfRefreshIcon,
  SfSelect,
  SfSettingsIcon,
  SfTextarea,
} from "../ui/index.ts";
import { DraftToolsDialog, type DraftToolsTab } from "./DraftToolsDialog.tsx";
import { LeaveGuardDialog } from "./LeaveGuardDialog.tsx";
import {
  BACKEND_FUNCTION_STATUS_LABEL,
  cloneDraftState,
  cloneStep,
  computeCriteriaChanges,
  computeDraftDiff,
  draftFromFunction,
  draftFromSnapshot,
  draftsEqual,
  normalizedLines,
  snapshotFromDraft,
  type CriteriaChange,
  type DiffItem,
  type FunctionDef,
  type FunctionDraftState,
  type FunctionRevisionInfo,
  type FunctionSnapshot,
  type FunctionStatus,
  type FunctionStep,
  type FunctionTest,
  type PartnerDef,
  type StepType,
  type TestResult,
} from "./model.ts";
import { apiErrorCode, apiErrorMessage } from "./livePartnersApi.ts";
import type { AiRequestInput, AiTaskState, CaseInput } from "./livePartnersTypes.ts";
import { usePartnersStyles } from "./partnersStyles.ts";

export interface PublishApproval {
  readonly functionId: string;
  readonly version: number;
  readonly criteria: string;
  readonly steps: readonly FunctionStep[];
  /** Full-field draft snapshot being approved (preferred by PartnersStudio). */
  readonly draft?: FunctionDraftState;
  readonly snapshot?: FunctionSnapshot;
}

export interface FunctionWorkshopProps {
  readonly partner: PartnerDef;
  readonly func: FunctionDef;
  readonly onBack: () => void;
  /** Short label for the context/back chip; defaults to「伙伴详情」. */
  readonly backLabel?: string;
  readonly lensTabs?: ReactNode;
  readonly onManageMount?: () => void;
  readonly onPublishApproved: (approval: PublishApproval) => Promise<void> | void;
  // ---- Controlled mode (PartnersStudio); all optional for backwards compatibility ----
  readonly draft?: FunctionDraftState;
  readonly savedDraft?: FunctionDraftState;
  readonly publishedSnapshot?: FunctionSnapshot | null;
  readonly allFunctions?: readonly FunctionDef[];
  readonly isActive?: boolean;
  readonly onDraftChange?: (next: FunctionDraftState) => void;
  readonly onSaveDraft?: (next: FunctionDraftState) => Promise<void> | void;
  readonly onRollback?: (targetRevisionId: string, reason: string) => Promise<void> | void;
  readonly onNewRevision?: (next: FunctionDraftState) => Promise<void> | void;
  readonly onSubmitReview?: (next: FunctionDraftState) => Promise<void> | void;
  readonly onRecordOutcome?: (input: { success: boolean; revisionId: string | null; note: string }) => Promise<void> | void;
  readonly onAddCase?: (input: CaseInput) => Promise<void> | void;
  readonly onDraftAi?: (input: AiRequestInput) => Promise<AiTaskState>;
  readonly onPollAiTask?: (taskId: string) => Promise<AiTaskState>;
  readonly onReloadFunction?: () => Promise<FunctionDef | null | void> | void;
  readonly onMergeFunctions?: (sourceIds: string[], whyChange: string, draft: FunctionDraftState) => Promise<void> | void;
  readonly onRequestLeave?: (action: (draftOverride?: FunctionDraftState) => void, reason?: string) => void;
  readonly onReceipt?: (message: string) => void;
}

interface RemovedStep {
  readonly step: FunctionStep;
  readonly index: number;
}

type MiddleTab = "steps" | "body" | "reasons";
/** 三段主分段页签（R4-6）：步骤与内容（默认）/ 测试与差异 / 发布前检查。 */
type MainTab = "content" | "tests" | "review";
const MAIN_TAB_ORDER: readonly MainTab[] = ["content", "tests", "review"];
type RightView = "tests" | "diff";
type TestSet = "golden" | "negative";
type VersionView = "draft" | "online";
type EvidenceTab = "records" | "signoff";
type TestDetailTab = "input" | "output";

function defaultSnapshotFor(func: FunctionDef): FunctionSnapshot | null {
  if (func.publishedSnapshot) return func.publishedSnapshot;
  if (func.publishedVersion > 0) {
    return snapshotFromDraft(draftFromFunction(func), {
      version: func.publishedVersion,
      scorecard: func.scorecard,
      examples: func.examples,
    });
  }
  return null;
}

function resultLabel(result: TestResult): string {
  if (result === "pass") return "通过";
  if (result === "fail") return "未通过";
  return "未跑";
}

function revisionStatusLabel(status: string): string {
  switch (status) {
    case "draft":
      return "草稿";
    case "proposed":
      return "审阅中";
    case "published":
      return "已发布";
    case "superseded":
      return "历史线上版";
    case "rolled_back":
      return "已回滚";
    case "rejected":
      return "已拒绝";
    case "withdrawn":
      return "已撤回";
    default:
      return status;
  }
}

function errorText(error: unknown): { readonly code: string; readonly message: string } {
  return { code: apiErrorCode(error) || "REQUEST_FAILED", message: apiErrorMessage(error) };
}

interface StatusView {
  readonly workshop: string;
  readonly tone: "warn" | "ok" | "readonly";
}

function deriveStatus(args: {
  readonly readOnly: boolean;
  readonly historicalVersion: number | null;
  readonly hasPublished: boolean;
  readonly publishedVersion: number;
  readonly draftLabelVersion: number;
  readonly lockedProposed: boolean;
  readonly isDirty: boolean;
  readonly draftMatchesPublished: boolean;
  readonly hasDraftRevision: boolean;
  readonly status: FunctionStatus;
  readonly notice: string | null;
}): StatusView {
  if (args.readOnly) {
    if (args.historicalVersion !== null) {
      return {
        workshop: `正在查看历史版本 v${args.historicalVersion}（只读对照）`,
        tone: "readonly",
      };
    }
    return {
      workshop: `正在查看已发布版本 v${args.publishedVersion}（只读对照）`,
      tone: "readonly",
    };
  }
  if (args.lockedProposed) {
    return { workshop: "审阅中 · 只读", tone: "warn" };
  }
  if (args.isDirty) {
    return { workshop: "有修改尚未保存到草稿", tone: "warn" };
  }
  if (args.notice) {
    return { workshop: args.notice, tone: "ok" };
  }
  if (args.status === "review") {
    return { workshop: `修订 v${args.draftLabelVersion} 已提交审阅（尚未发布）`, tone: "warn" };
  }
  if (args.hasDraftRevision) {
    return { workshop: `草稿 v${args.draftLabelVersion} 已保存 · 尚未发布生效`, tone: "ok" };
  }
  if (args.hasPublished && args.draftMatchesPublished) {
    return { workshop: `当前线上 v${args.publishedVersion} 已生效`, tone: "ok" };
  }
  return {
    workshop: args.hasPublished ? "草稿待保存 · 尚未发布" : "草稿待保存",
    tone: "warn",
  };
}

function readWideViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  try {
    return window.matchMedia("(min-width: 1280px)").matches;
  } catch {
    return true;
  }
}

interface StepSelectionSignature {
  readonly name: string;
  readonly prompt: string;
}

function stepSelectionSignature(step: FunctionStep): StepSelectionSignature {
  return { name: step.name.trim(), prompt: step.prompt.trim() };
}

/**
 * Resolve the selected step's index in the current draft steps. Stable id wins;
 * after a server stepId rebuild the previous selection is recovered by content
 * (title+prompt, then title, then prompt) before falling back to step 1.
 */
function resolveSelectedStepIndex(
  steps: readonly FunctionStep[],
  selectedId: string,
  previous: StepSelectionSignature | null,
): number {
  if (steps.length === 0) return -1;
  const byId = steps.findIndex((step) => step.id === selectedId);
  if (byId >= 0) return byId;
  if (previous) {
    const byKey = steps.findIndex(
      (step) => step.name.trim() === previous.name && step.prompt.trim() === previous.prompt,
    );
    if (byKey >= 0) return byKey;
    const byName = steps.findIndex((step) => step.name.trim() === previous.name);
    if (byName >= 0) return byName;
    const byPrompt = steps.findIndex((step) => step.prompt.trim() === previous.prompt);
    if (byPrompt >= 0) return byPrompt;
  }
  return 0;
}

export function FunctionWorkshop(props: FunctionWorkshopProps): ReactElement {
  usePartnersStyles();
  const { partner, func } = props;
  const isControlled = props.draft !== undefined && typeof props.onDraftChange === "function";

  // ---------- Authoritative draft (controlled from PartnersStudio, or local fallback) ----------
  const [localDraft, setLocalDraft] = useState<FunctionDraftState>(() =>
    cloneDraftState(props.draft ?? draftFromFunction(func)),
  );
  const [localSavedDraft, setLocalSavedDraft] = useState<FunctionDraftState>(() =>
    cloneDraftState(props.savedDraft ?? props.draft ?? draftFromFunction(func)),
  );
  const [localSnapshot, setLocalSnapshot] = useState<FunctionSnapshot | null>(() =>
    props.publishedSnapshot !== undefined ? props.publishedSnapshot : defaultSnapshotFor(func),
  );
  const [localPublishedVersion, setLocalPublishedVersion] = useState<number>(func.publishedVersion);
  const [localDraftVersion, setLocalDraftVersion] = useState<number>(func.draftVersion);
  const [localStatus, setLocalStatus] = useState<FunctionStatus>(func.status);

  const draft = isControlled ? props.draft! : localDraft;
  const savedDraft = isControlled ? props.savedDraft ?? props.draft! : localSavedDraft;
  const publishedSnapshot: FunctionSnapshot | null = isControlled
    ? props.publishedSnapshot !== undefined
      ? props.publishedSnapshot
      : defaultSnapshotFor(func)
    : localSnapshot;
  const publishedVersion = isControlled ? func.publishedVersion : localPublishedVersion;
  const draftVersionBase = isControlled ? func.draftVersion : localDraftVersion;
  const status = isControlled ? func.status : localStatus;
  const allFunctions = props.allFunctions ?? [];

  // ---------- UI state ----------
  const [selectedId, setSelectedId] = useState<string>(() => {
    const preferred = func.steps[0];
    return preferred ? preferred.id : "";
  });
  const [versionView, setVersionView] = useState<VersionView>("draft");
  const [middleTab, setMiddleTab] = useState<MiddleTab>("steps");
  const [mainTab, setMainTab] = useState<MainTab>("content");
  const [rightView, setRightView] = useState<RightView>("tests");
  const [testSet, setTestSet] = useState<TestSet>("golden");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [gateError, setGateError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  const [outcomeSuccess, setOutcomeSuccess] = useState(true);
  const [outcomeNote, setOutcomeNote] = useState("");
  const [caseOpen, setCaseOpen] = useState(false);
  const [caseKind, setCaseKind] = useState<"golden" | "negative">("golden");
  const [caseTitle, setCaseTitle] = useState("");
  const [caseInput, setCaseInput] = useState("");
  const [caseExpected, setCaseExpected] = useState("");
  const [caseAvoid, setCaseAvoid] = useState("");
  const [historyRevisionId, setHistoryRevisionId] = useState<string | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<FunctionRevisionInfo | null>(null);
  const [rollbackReason, setRollbackReason] = useState("回滚到历史版本");
  const [removedStack, setRemovedStack] = useState<RemovedStep[]>([]);
  const [removeHint, setRemoveHint] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [stepSettingsOpen, setStepSettingsOpen] = useState(false);
  const [gateOpen, setGateOpen] = useState(false);
  const [sweep, setSweep] = useState(0);
  const [promptFocused, setPromptFocused] = useState(false);
  const [selectedTestId, setSelectedTestId] = useState<string | null>(null);
  const [testTab, setTestTab] = useState<TestDetailTab>("input");
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidenceTab, setEvidenceTab] = useState<EvidenceTab>("records");
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [draftDialog, setDraftDialog] = useState<{ readonly open: boolean; readonly tab: DraftToolsTab }>({
    open: false,
    tab: "ai",
  });
  const [localGuard, setLocalGuard] = useState<{
    readonly action: (draftOverride?: FunctionDraftState) => void;
    readonly reason: string;
  } | null>(null);
  const [locateNonce, setLocateNonce] = useState(0);
  const [focusPredictionNonce, setFocusPredictionNonce] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [isWideViewport, setIsWideViewport] = useState<boolean>(readWideViewport);
  const [versionHistoryNonce, setVersionHistoryNonce] = useState(0);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const gateEditRef = useRef<HTMLButtonElement | null>(null);
  const stepsSectionRef = useRef<HTMLElement | null>(null);
  const bodySectionRef = useRef<HTMLElement | null>(null);
  const reasonsSectionRef = useRef<HTMLElement | null>(null);
  const versionHistoryRef = useRef<HTMLDivElement | null>(null);
  const predictionInputRef = useRef<HTMLInputElement | null>(null);
  const stepSeqRef = useRef(0);
  const pendingLocateRef = useRef<string | null>(null);
  const workshopRef = useRef<HTMLDivElement | null>(null);
  const versionDraftRef = useRef<HTMLButtonElement | null>(null);
  const canvasScrollRef = useRef<HTMLDivElement | null>(null);
  const criteriaBlockRef = useRef<HTMLDivElement | null>(null);
  const evScrollRef = useRef<HTMLDivElement | null>(null);
  const selectedFingerprintRef = useRef<{ readonly name: string; readonly prompt: string } | null>(null);

  useEffect(() => {
    if (isControlled) return;
    const base = draftFromFunction(func);
    setLocalDraft(cloneDraftState(base));
    setLocalSavedDraft(cloneDraftState(base));
    setLocalSnapshot(defaultSnapshotFor(func));
    setLocalPublishedVersion(func.publishedVersion);
    setLocalDraftVersion(func.draftVersion);
    setLocalStatus(func.status);
    setBusy(null);
    setActionError(null);
    setGateError(null);
    setOutcomeOpen(false);
    setCaseOpen(false);
    setCaseInput("");
    setHistoryRevisionId(null);
    setRollbackTarget(null);
    const preferred = func.steps[0];
    setSelectedId(preferred ? preferred.id : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only when switching function identity
  }, [func.id]);

  // ---------- Derived model ----------
  const isDirty = !draftsEqual(draft, savedDraft);
  const hasPublished = publishedSnapshot !== null && publishedVersion > 0;
  const publishedDraft = publishedSnapshot ? draftFromSnapshot(publishedSnapshot) : null;
  const draftMatchesPublished = publishedDraft !== null && draftsEqual(draft, publishedDraft);
  const lockedProposed = isControlled && func.draftRevisionStatus === "proposed" && !isDirty;
  const hasDraftRevision =
    isControlled ? func.draftRevisionStatus === "draft" : status !== "draft" || localDraftVersion > localPublishedVersion;
  const editingVersion = Math.max(draftVersionBase, publishedVersion + 1);
  const draftLabelVersion = editingVersion;
  const selectedHistory: FunctionRevisionInfo | null = historyRevisionId
    ? (func.revisions ?? []).find((rev) => rev.revisionId === historyRevisionId) ?? null
    : null;
  const readOnly = versionView === "online" || selectedHistory !== null;
  const inputsLocked = readOnly || lockedProposed;
  const viewDraft: FunctionDraftState = selectedHistory
    ? {
        steps: [...(selectedHistory.steps ?? [])],
        criteria: selectedHistory.criteria ?? "",
        body: selectedHistory.body ?? "",
        covers: [...(selectedHistory.covers ?? [])],
        doesNotCover: [...(selectedHistory.doesNotCover ?? [])],
        whyChange: selectedHistory.whyChange,
        prediction: selectedHistory.prediction ?? "",
        tests: draft.tests,
      }
    : readOnly && publishedSnapshot
      ? draftFromSnapshot(publishedSnapshot)
      : draft;

  // Resolve synchronously during render so a stepId rebuild never flashes
  // step 1 before the post-commit focus/selection sync below.
  const previousSelection = selectedFingerprintRef.current;
  const resolvedSelectedIndex = resolveSelectedStepIndex(viewDraft.steps, selectedId, previousSelection);
  const activeIndexInView = Math.max(0, resolvedSelectedIndex);
  const activeStep = viewDraft.steps[activeIndexInView] ?? viewDraft.steps[0] ?? {
    id: "empty-step",
    name: "（无步骤）",
    type: "理解与提取" as StepType,
    prompt: "",
    references: [],
    criteria: "",
    evidenceRequired: false,
  };
  const activeStepPosition = viewDraft.steps.findIndex((step) => step.id === activeStep.id);

  // Keep the selected step across server stepId rebuilds (publish / rollback /
  // reload aligns or re-creates ids). The selection is restored by content
  // fingerprint, never by keeping stale ids in the draft baseline.
  useEffect(() => {
    const steps = viewDraft.steps;
    if (steps.length === 0) return;
    const index = resolveSelectedStepIndex(steps, selectedId, selectedFingerprintRef.current);
    const next = steps[index]!;
    selectedFingerprintRef.current = stepSelectionSignature(next);
    if (next.id !== selectedId) setSelectedId(next.id);
  }, [viewDraft.steps, selectedId]);

  const diffItems = useMemo<readonly DiffItem[]>(
    () => computeDraftDiff(publishedSnapshot, draft),
    [publishedSnapshot, draft],
  );
  const criteriaChanges = useMemo<readonly CriteriaChange[]>(
    () => computeCriteriaChanges(publishedSnapshot, draft),
    [publishedSnapshot, draft],
  );
  const orderChanged = diffItems.some((item) => item.kind === "step-order");
  const activeStepCriteriaChanged =
    !inputsLocked && criteriaChanges.some((change) => change.stepId === activeStep.id);
  const functionCriteriaChanged = criteriaChanges.some((change) => change.id === "function-criteria");
  const gateHasCriteriaChanges = criteriaChanges.length > 0;

  const statusView = deriveStatus({
    readOnly,
    historicalVersion: selectedHistory?.revision ?? null,
    hasPublished,
    publishedVersion,
    draftLabelVersion,
    lockedProposed,
    isDirty,
    draftMatchesPublished,
    hasDraftRevision,
    status,
    notice,
  });

  const draftTabLabel = selectedHistory
    ? `历史版本 v${selectedHistory.revision}（只读）`
    : lockedProposed
      ? `审阅中 v${editingVersion}（只读）`
      : isDirty
        ? `草稿 v${editingVersion}（编辑中）`
        : `草稿 v${editingVersion}（已保存）`;
  const onlineTabLabel = hasPublished ? `线上 v${publishedVersion}（已发布对照）` : "线上版（尚未发布）";
  const publishLabel = busy === "publish" ? "正在发布…" : "发布";

  const viewTests: readonly FunctionTest[] =
    !selectedHistory && readOnly && publishedSnapshot ? publishedSnapshot.tests : draft.tests;
  const selectedTest: FunctionTest | null = selectedTestId
    ? viewTests.find((test) => test.id === selectedTestId) ?? null
    : null;
  const filteredTests = viewTests.filter((test) => test.kind === testSet);
  const resultFor = (test: FunctionTest): TestResult => (readOnly ? test.oldResult : test.draftResult);
  const scoreRows = func.scorecard;
  const regressionRows = scoreRows.filter((row) => row.trend === "down");
  const hasRegression = regressionRows.length > 0;
  const rollbackCandidates = (func.revisions ?? []).filter((rev) => rev.canRollback && !rev.isCurrentLive);
  const improvedCount = scoreRows.filter((row) => row.trend === "up").length;
  const snapshotScoreRows = publishedSnapshot ? publishedSnapshot.scorecard : [];
  const scoreSubtitle = `线上 v${hasPublished ? publishedVersion : "—"} → 草稿 v${editingVersion}`;
  const canSubmitReview = !readOnly && !lockedProposed && status !== "review";
  const hasSourceMemory = Boolean(func.sourceMemory);
  const revisionHistory = useMemo(() => {
    const entries: Array<{
      readonly id: string;
      readonly version: number;
      readonly label: string;
      readonly state: "draft" | "published" | "review";
      readonly note: string;
      readonly clickable: "draft" | "published" | "history";
      readonly revisionId?: string;
    }> = [];
    entries.push({
      id: "draft",
      version: editingVersion,
      label: lockedProposed ? `v${editingVersion} 审阅中` : `v${editingVersion} 草稿`,
      state: "draft",
      note: isDirty ? "未保存修改" : lockedProposed ? "审阅中（只读查看）" : status === "review" ? "审阅中" : "已保存",
      clickable: "draft",
    });
    if (hasPublished) {
      entries.push({
        id: "published",
        version: publishedVersion,
        label: `v${publishedVersion} 已发布`,
        state: "published",
        note: "生效中",
        clickable: "published",
      });
    }
    for (const rev of func.revisions ?? []) {
      if (rev.isCurrentLive) continue;
      if (rev.revisionId === func.draftRevisionId) continue;
      entries.push({
        id: `rev-${rev.revisionId}`,
        revisionId: rev.revisionId,
        version: rev.revision,
        label: `v${rev.revision} ${revisionStatusLabel(rev.status)}`,
        state: rev.status === "published" || rev.status === "superseded" ? "published" : "draft",
        note: rev.publishedAt ? `发布于 ${rev.publishedAt.slice(0, 16).replace("T", " ")}` : revisionStatusLabel(rev.status),
        clickable: "history",
      });
    }
    return entries;
  }, [editingVersion, func.draftRevisionId, func.revisions, hasPublished, isDirty, lockedProposed, publishedVersion, status]);

  // ---------- Write helpers ----------
  const applyDraft = useCallback(
    (next: FunctionDraftState): void => {
      if (isControlled) {
        props.onDraftChange?.(cloneDraftState(next));
      } else {
        setLocalDraft(cloneDraftState(next));
      }
    },
    [isControlled, props],
  );

  const markEdited = useCallback((): void => {
    setNotice(null);
    setGateOpen(false);
    setDiscardOpen(false);
  }, []);

  const updateActive = useCallback(
    (patch: Partial<Pick<FunctionStep, "name" | "type" | "prompt" | "references" | "criteria" | "evidenceRequired">>): void => {
      if (inputsLocked) return;
      markEdited();
      setActionError(null);
      const targetId = activeStep.id;
      applyDraft({
        ...cloneDraftState(draft),
        steps: draft.steps.map((step) => (step.id === targetId ? { ...cloneStep(step), ...patch } : cloneStep(step))),
      });
    },
    [activeStep.id, applyDraft, draft, inputsLocked, markEdited],
  );

  const updateDraftField = useCallback(
    (patch: Partial<Pick<FunctionDraftState, "criteria" | "body" | "covers" | "doesNotCover" | "whyChange" | "prediction">>): void => {
      if (inputsLocked) return;
      markEdited();
      setActionError(null);
      applyDraft({ ...cloneDraftState(draft), ...patch });
    },
    [applyDraft, draft, inputsLocked, markEdited],
  );

  const addStep = (): void => {
    if (inputsLocked) return;
    markEdited();
    stepSeqRef.current += 1;
    let id = `sfp-new-step-${stepSeqRef.current}`;
    while (draft.steps.some((step) => step.id === id)) {
      stepSeqRef.current += 1;
      id = `sfp-new-step-${stepSeqRef.current}`;
    }
    const newStep: FunctionStep = {
      id,
      name: "新步骤 · 待命名",
      type: "理解与提取",
      prompt: "写下这一步要完成的指令，把判定依据与边界条件写清楚。",
      references: [],
      criteria: "写出一条可以逐项核对的完成标准",
      evidenceRequired: false,
    };
    applyDraft({ ...cloneDraftState(draft), steps: [...draft.steps.map(cloneStep), newStep] });
    setSelectedId(id);
    setRemoveHint(null);
    setMiddleTab("steps");
  };

  const removeStep = (id: string): void => {
    if (inputsLocked) return;
    if (draft.steps.length <= 1) {
      setRemoveHint("至少保留 1 个步骤，当前步骤不可移除");
      return;
    }
    const index = draft.steps.findIndex((step) => step.id === id);
    if (index < 0) return;
    markEdited();
    const removed = draft.steps[index]!;
    const nextSteps = draft.steps.filter((step) => step.id !== id).map(cloneStep);
    applyDraft({ ...cloneDraftState(draft), steps: nextSteps });
    setRemovedStack((prev) => [...prev, { step: cloneStep(removed), index }]);
    setRemoveHint(null);
    if (selectedId === id) {
      const fallback = nextSteps[Math.min(index, nextSteps.length - 1)] ?? nextSteps[0]!;
      setSelectedId(fallback.id);
    }
  };

  const undoRemove = (): void => {
    if (inputsLocked || removedStack.length === 0) return;
    markEdited();
    const top = removedStack[removedStack.length - 1]!;
    const nextSteps = draft.steps.map(cloneStep);
    const at = Math.min(top.index, nextSteps.length);
    nextSteps.splice(at, 0, cloneStep(top.step));
    applyDraft({ ...cloneDraftState(draft), steps: nextSteps });
    setRemovedStack((prev) => prev.slice(0, -1));
    setSelectedId(top.step.id);
    setRemoveHint(null);
  };

  const moveStep = (index: number, dir: -1 | 1): void => {
    if (inputsLocked) return;
    const target = index + dir;
    if (index < 0 || target < 0 || target >= draft.steps.length) return;
    markEdited();
    const next = draft.steps.map(cloneStep);
    const a = next[index]!;
    const b = next[target]!;
    next[index] = b;
    next[target] = a;
    applyDraft({ ...cloneDraftState(draft), steps: next });
    setRemoveHint(null);
  };

  // ---------- Version / dialogs / leave ----------
  const switchVersion = (next: VersionView): void => {
    if (next === "online" && !hasPublished) return;
    if (next === versionView && selectedHistory === null) return;
    setHistoryRevisionId(null);
    setVersionView(next);
    setGateOpen(false);
    setDiscardOpen(false);
  };

  const selectHistoryRevision = (revisionId: string): void => {
    const target = (func.revisions ?? []).find((rev) => rev.revisionId === revisionId);
    if (!target) return;
    setHistoryRevisionId(revisionId);
    setGateOpen(false);
    setDiscardOpen(false);
  };

  const saveDraft = async (): Promise<void> => {
    if (inputsLocked || busy) return;
    setBusy("save");
    setActionError(null);
    const copy = cloneDraftState(draft);
    try {
      if (!props.onSaveDraft) throw new Error("未连接真实保存接口，无法保存草稿");
      await props.onSaveDraft(copy);
      if (!isControlled) {
        setLocalDraft(cloneDraftState(copy));
        setLocalSavedDraft(cloneDraftState(copy));
      }
      setGateOpen(false);
      setDiscardOpen(false);
      const message = "草稿已保存（尚未发布，不影响线上）";
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleDiscardClick = (): void => {
    if (inputsLocked || busy) return;
    setGateOpen(false);
    if (!isDirty) {
      setDiscardOpen(false);
      const message = "当前没有未保存的修改";
      setNotice(message);
      props.onReceipt?.(message);
      return;
    }
    setDiscardOpen(true);
  };

  const confirmDiscard = (): void => {
    const base = cloneDraftState(savedDraft);
    applyDraft(base);
    setRemovedStack([]);
    setRemoveHint(null);
    setDiscardOpen(false);
    setGateOpen(false);
    if (!base.steps.some((step) => step.id === selectedId)) {
      const fallback = base.steps[Math.min(1, base.steps.length - 1)] ?? base.steps[0];
      if (fallback) setSelectedId(fallback.id);
    }
    const message = "已放弃未保存的修改";
    setNotice(message);
    props.onReceipt?.(message);
  };

  const executeRollback = async (): Promise<void> => {
    const target = rollbackTarget;
    if (!target || busy) return;
    const reason = rollbackReason.trim() || `回滚线上到 v${target.revision}`;
    setBusy("rollback");
    setActionError(null);
    setGateError(null);
    try {
      if (!props.onRollback) throw new Error("未连接真实回滚接口，无法回滚线上版本");
      await props.onRollback(target.revisionId, reason);
      setRemovedStack([]);
      setRemoveHint(null);
      setDiscardOpen(false);
      setRollbackTarget(null);
      setGateOpen(false);
      setVersionView("draft");
      setHistoryRevisionId(null);
      const message = `已回滚线上到 v${target.revision}`;
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const confirmRollback = (): void => {
    const target = rollbackTarget;
    if (!target || busy) return;
    if (isDirty) {
      // Never silently discard unsaved local edits: go through the single
      // leave guard (save draft / discard / keep editing) before rolling back.
      requestLeaveOrRun(() => {
        void executeRollback();
      }, "回滚线上版本");
      return;
    }
    void executeRollback();
  };

  const performNewRevision = async (draftOverride?: FunctionDraftState): Promise<void> => {
    if (busy) return;
    setBusy("new-revision");
    setActionError(null);
    try {
      if (!props.onNewRevision) throw new Error("未连接真实创建修订接口，无法新建修订");
      await props.onNewRevision(cloneDraftState(draftOverride ?? draft));
      setRemovedStack([]);
      setRemoveHint(null);
      setDiscardOpen(false);
      setGateOpen(false);
      setVersionView("draft");
      setMiddleTab("steps");
      const message = "已新建草稿修订（尚未发布，不影响线上）";
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const requestLeaveOrRun = (action: (draftOverride?: FunctionDraftState) => void, reason: string): void => {
    if (props.onRequestLeave) {
      props.onRequestLeave(action, reason);
      return;
    }
    if (isDirty) {
      setLocalGuard({ action, reason });
      return;
    }
    action();
  };

  const handleNewRevisionClick = (): void => {
    if (readOnly || busy) return;
    const run = (draftOverride?: FunctionDraftState): void => {
      void performNewRevision(draftOverride);
    };
    if (isDirty) {
      requestLeaveOrRun(run, "新建修订");
      return;
    }
    run();
  };

  const handleBackClick = (): void => {
    if (props.onRequestLeave) {
      props.onBack();
      return;
    }
    requestLeaveOrRun(props.onBack, "返回伙伴详情");
  };

  const handleSubmitReview = async (): Promise<void> => {
    if (!canSubmitReview || busy) return;
    setBusy("submit-review");
    setActionError(null);
    const copy = cloneDraftState(draft);
    try {
      if (!props.onSubmitReview) throw new Error("未连接真实提交审阅接口");
      await props.onSubmitReview(copy);
      if (!isControlled) {
        setLocalDraft(cloneDraftState(copy));
        setLocalSavedDraft(cloneDraftState(copy));
        setLocalStatus("review");
      }
      setGateOpen(false);
      setDiscardOpen(false);
      const message = "已提交审阅（等待审阅结果，尚未发布生效）";
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const openDraftDialog = (tab: DraftToolsTab): void => {
    if (readOnly || lockedProposed || busy) return;
    if (isDirty) {
      setNotice("有未保存的修改：请先点「保存草稿」，再使用 AI 起草或合并职能。");
      return;
    }
    setDraftDialog({ open: true, tab });
  };

  // ---------- Publish / human gate ----------
  const confirmApprove = useCallback(async (): Promise<void> => {
    if (readOnly || lockedProposed || busy === "publish") return;
    const version = editingVersion;
    const nextDraft = cloneDraftState(draft);
    setBusy("publish");
    setGateError(null);
    setActionError(null);
    try {
      if (!isControlled) throw new Error("未连接真实发布接口，无法发布");
      await props.onPublishApproved({
        functionId: func.id,
        version,
        criteria: nextDraft.criteria,
        steps: nextDraft.steps.map(cloneStep),
        draft: nextDraft,
      });
      setRemovedStack([]);
      setRemoveHint(null);
      setGateOpen(false);
      setDiscardOpen(false);
      setNotice(null);
      setSweep((prev) => prev + 1);
      setVersionView("draft");
      const message = `已发布 v${version}`;
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setGateError(errorText(error));
    } finally {
      setBusy(null);
    }
  }, [busy, draft, editingVersion, func.id, isControlled, lockedProposed, props, readOnly]);

  const handlePublishClick = (): void => {
    if (readOnly || lockedProposed || busy) return;
    setGateError(null);
    setDiscardOpen(false);
    setGateOpen(true);
  };

  const closeGate = (): void => {
    setGateError(null);
    setGateOpen(false);
  };

  const wasGateOpenRef = useRef(false);
  useEffect(() => {
    if (gateOpen) {
      wasGateOpenRef.current = true;
      queueMicrotask(() => {
        gateEditRef.current?.focus();
      });
      return;
    }
    if (!wasGateOpenRef.current) return;
    wasGateOpenRef.current = false;
    queueMicrotask(() => {
      if (!document.activeElement || document.activeElement === document.body) {
        document.querySelector<HTMLButtonElement>('[data-testid="submit-publish-btn"]:not([disabled])')?.focus();
      }
    });
  }, [gateOpen]);

  // M5: ensure the active step's criteria block stays fully visible inside the canvas viewport.
  const ensureCriteriaVisible = useCallback((): void => {
    const scroller = canvasScrollRef.current;
    const target = criteriaBlockRef.current;
    if (!scroller || !target) return;
    const sRect = scroller.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    if (sRect.height <= 0) return;
    if (tRect.bottom > sRect.bottom - 6) {
      scroller.scrollTop += tRect.bottom - sRect.bottom + 6;
    } else if (tRect.top < sRect.top + 6) {
      scroller.scrollTop -= sRect.top + 6 - tRect.top;
    }
  }, []);

  // Reset to the top on mount or when the active step changes.
  useEffect(() => {
    if (mainTab !== "content") return;
    const scroller = canvasScrollRef.current;
    if (!scroller) return;
    if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: 0 });
    else scroller.scrollTop = 0;
  }, [func.id, mainTab, activeStep.id]);

  // When a real regression row exists under an open gate, scroll evidence so it is reachable.
  useEffect(() => {
    if (!gateOpen || !hasRegression || rightView !== "tests") return;
    const scroller = evScrollRef.current;
    if (!scroller) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [gateOpen, hasRegression, rightView, middleTab, viewDraft.steps.length]);

  // H3: locate by stable step id in the live draft, then scroll the editor head into view.
  const locateStepById = (targetStepId: string | undefined): void => {
    if (!targetStepId) return;
    const index = draft.steps.findIndex((step) => step.id === targetStepId);
    if (index < 0) return;
    if (readOnly) setVersionView("draft");
    setMainTab("content");
    setSelectedId(targetStepId);
    setMiddleTab("steps");
    pendingLocateRef.current = targetStepId;
    setLocateNonce((prev) => prev + 1);
  };

  useEffect(() => {
    const pending = pendingLocateRef.current;
    if (!pending) return;
    if (activeStep.id !== pending) return;
    pendingLocateRef.current = null;
    const scroller = canvasScrollRef.current;
    if (scroller) {
      if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: 0 });
      else scroller.scrollTop = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run when a locate request lands
  }, [locateNonce, activeStep.id]);

  const openEvidence = (): void => {
    setSelectedTestId(null);
    setMemoryOpen(false);
    setEvidenceTab("records");
    setEvidenceOpen(true);
  };

  const openTest = (testId: string): void => {
    setEvidenceOpen(false);
    setMemoryOpen(false);
    setSelectedTestId(testId);
    setTestTab("input");
  };

  const openMemory = (): void => {
    if (!hasSourceMemory) return;
    setSelectedTestId(null);
    setEvidenceOpen(false);
    setMemoryOpen(true);
  };

  const onMainTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, current: MainTab): void => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = MAIN_TAB_ORDER.indexOf(current);
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? MAIN_TAB_ORDER.length - 1
          : (index + delta + MAIN_TAB_ORDER.length) % MAIN_TAB_ORDER.length;
    const target = MAIN_TAB_ORDER[nextIndex]!;
    setMainTab(target);
    workshopRef.current?.querySelector<HTMLButtonElement>(`[data-testid="main-tab-${target}"]`)?.focus();
  };

  const goFixPrediction = (): void => {
    setGateOpen(false);
    setGateError(null);
    setVersionView("draft");
    setMainTab("content");
    setMiddleTab("reasons");
    setFocusPredictionNonce((prev) => prev + 1);
  };

  useEffect(() => {
    if (focusPredictionNonce === 0 || mainTab !== "content") return;
    const sectionEl = reasonsSectionRef.current;
    if (sectionEl && typeof sectionEl.scrollIntoView === "function") {
      sectionEl.scrollIntoView({ block: "start" });
    }
    predictionInputRef.current?.focus();
  }, [focusPredictionNonce, mainTab]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    let mql: MediaQueryList;
    try {
      mql = window.matchMedia("(min-width: 1280px)");
    } catch {
      return undefined;
    }
    setIsWideViewport(mql.matches);
    const onChange = (event: MediaQueryListEvent): void => setIsWideViewport(event.matches);
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const onDown = (event: Event): void => {
      const wrap = moreMenuRef.current;
      const target = event.target instanceof Node ? event.target : null;
      if (wrap && target && !wrap.contains(target)) setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [moreOpen]);

  useEffect(() => {
    if (versionHistoryNonce === 0 || mainTab !== "tests") return;
    const el = versionHistoryRef.current;
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "start" });
  }, [versionHistoryNonce, mainTab]);

  const submitOutcome = async (): Promise<void> => {
    if (busy) return;
    setBusy("outcome");
    setActionError(null);
    try {
      if (!props.onRecordOutcome) throw new Error("未连接真实试用登记接口");
      const revisionId =
        func.draftRevisionStatus === "draft" || func.draftRevisionStatus === "proposed"
          ? func.draftRevisionId ?? null
          : func.currentRevisionId ?? null;
      await props.onRecordOutcome({ success: outcomeSuccess, revisionId, note: outcomeNote.trim() });
      setOutcomeOpen(false);
      setOutcomeNote("");
      const message = "已登记这次试用结果（仅记录，不触发自动模型评分）";
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const submitCase = async (): Promise<void> => {
    if (busy) return;
    if (!caseTitle.trim()) {
      setActionError({ code: "CASE_TITLE_REQUIRED", message: "请填写测试题标题。" });
      return;
    }
    setBusy("case");
    setActionError(null);
    try {
      if (!props.onAddCase) throw new Error("未连接真实测试题接口");
      const input: CaseInput = {
        kind: caseKind,
        title: caseTitle.trim(),
        input: caseInput,
        expectedBehavior: caseExpected.trim(),
        avoidBehavior: caseAvoid.trim(),
      };
      await props.onAddCase(input);
      setCaseOpen(false);
      setCaseTitle("");
      setCaseInput("");
      setCaseExpected("");
      setCaseAvoid("");
      const message = "测试题已保存到职能用例库";
      setNotice(message);
      props.onReceipt?.(message);
    } catch (error) {
      setNotice(null);
      setActionError(errorText(error));
    } finally {
      setBusy(null);
    }
  };


  const criteriaChangesForGate: readonly CriteriaChange[] = useMemo(() => {
    const functionLevel = criteriaChanges.find((change) => change.id === "function-criteria");
    return functionLevel
      ? [functionLevel, ...criteriaChanges.filter((change) => change.id !== "function-criteria")]
      : criteriaChanges;
  }, [criteriaChanges]);

  const showRail = isWideViewport && !railCollapsed;
  const stepOptions = viewDraft.steps.map((step, index) => ({
    value: step.id,
    label: `${String(index + 1).padStart(2, "0")} · ${step.name}`,
  }));
  const fnBackendStatus = func.backendStatus ?? func.status;
  const functionStatusLabel = BACKEND_FUNCTION_STATUS_LABEL[fnBackendStatus] ?? fnBackendStatus;

  const selectStepById = (stepId: string): void => {
    if (!stepId) return;
    setSelectedId(stepId);
    setMiddleTab("steps");
  };

  const jumpToSection = (section: MiddleTab): void => {
    setMiddleTab(section);
    const target =
      section === "steps"
        ? stepsSectionRef.current
        : section === "body"
          ? bodySectionRef.current
          : reasonsSectionRef.current;
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  };

  const goVersionHistory = (): void => {
    setMoreOpen(false);
    setMainTab("tests");
    setVersionHistoryNonce((prev) => prev + 1);
  };

  const insertPromptTemplate = (suffix: string): void => {
    if (inputsLocked) return;
    updateActive({ prompt: `${activeStep.prompt.trimEnd()}\n\n${suffix}`.trim() });
    setStepSettingsOpen(false);
    const message = "已插入写法提示";
    setNotice(message);
    props.onReceipt?.(message);
  };

  const renderActionError = (): ReactElement | null =>
    actionError ? (
      <div className="sfp-inline-error" role="alert" data-testid="workshop-error">
        <SfAlertIcon size={15} strokeWidth={1.7} />
        <span>
          {actionError.code}：{actionError.message}
        </span>
      </div>
    ) : null;

  const formErrorInDialog = outcomeOpen || caseOpen || rollbackTarget !== null;

  return (
    <div
      ref={workshopRef}
      className="sfp-workshop"
      data-testid="revision-workshop"
      data-version={versionView}
      data-gate-open={gateOpen ? "true" : undefined}
      data-active-step-id={activeStep.id}
      data-middle-tab={middleTab}
      data-main-tab={mainTab}
      data-dirty={isDirty ? "true" : "false"}
    >
      <div className="sfp-ws-versionbar sfp-ws-toolbar" role="toolbar" aria-label="修订工具条">
        <div className="sfp-ws-context">
          <SfButton
            size="sm"
            variant="ghost"
            icon={<SfArrowLeftIcon size={15} strokeWidth={1.6} />}
            data-testid="back-to-detail"
            onClick={handleBackClick}
          >
            {props.backLabel ?? "返回职能"}
          </SfButton>
          {props.lensTabs ? <div className="sfp-ws-lens-slot">{props.lensTabs}</div> : null}
          <span className="sfp-ws-context-name">{partner.name}</span>
          <span className="sfp-crumb-sep" aria-hidden="true">
            /
          </span>
          <span className="sfp-crumb-current">{func.name}</span>
          <span className="sfp-status-tag" data-status={func.status} data-testid="function-detail-status">
            {functionStatusLabel}
          </span>
        </div>

        <div className="sfp-version-tabs" role="tablist" aria-label="版本切换">
          <button
            key={`draft-${sweep}`}
            ref={versionDraftRef}
            type="button"
            role="tab"
            aria-selected={!selectedHistory && versionView === "draft"}
            className={`sfp-version-tab${sweep > 0 ? " is-sweep" : ""}`}
            data-active={!selectedHistory && versionView === "draft" ? "true" : "false"}
            data-testid="version-draft"
            onClick={() => switchVersion("draft")}
          >
            {draftTabLabel}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!selectedHistory && versionView === "online"}
            disabled={!hasPublished}
            className="sfp-version-tab sfp-version-tab-online"
            data-active={!selectedHistory && versionView === "online" ? "true" : "false"}
            data-testid="version-online"
            onClick={() => switchVersion("online")}
          >
            {onlineTabLabel}
          </button>
        </div>

        <span className="sfp-ws-status" data-state={statusView.tone} data-testid="workshop-status">
          <span className="sfp-status-dot" aria-hidden="true" />
          <span>{statusView.workshop}</span>
        </span>

        {lockedProposed ? (
          <div className="sfp-ws-inline-chip" role="status" data-testid="proposed-banner">
            <span>正在审阅中</span>
            <SfButton
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              data-testid="proposed-new-draft-btn"
              onClick={handleNewRevisionClick}
            >
              新建草稿
            </SfButton>
          </div>
        ) : null}

        {selectedHistory ? (
          <div className="sfp-ws-inline-chip" role="status" data-testid="history-view-banner">
            <span>正在查看历史版本 v{selectedHistory.revision}（只读对照）</span>
            <SfButton
              size="sm"
              variant="secondary"
              data-testid="history-back-to-draft-btn"
              onClick={() => {
                setHistoryRevisionId(null);
                setVersionView("draft");
              }}
            >
              切回草稿
            </SfButton>
          </div>
        ) : null}

        <div className="sfp-ws-primary-actions" role="group" aria-label="草稿操作">
          <SfButton
            size="sm"
            variant="secondary"
            disabled={inputsLocked || busy !== null}
            data-testid="save-draft-btn"
            data-sf-cap="fn.revision.edit"
            onClick={() => {
              void saveDraft();
            }}
          >
            {busy === "save" ? "正在保存…" : "保存草稿"}
          </SfButton>
          {canSubmitReview ? (
            <SfButton
              size="sm"
              variant="secondary"
              disabled={busy !== null || gateOpen}
              data-testid="submit-review-btn"
              onClick={() => {
                void handleSubmitReview();
              }}
            >
              {busy === "submit-review" ? "正在提交…" : "提交审阅"}
            </SfButton>
          ) : null}
          <SfButton
            size="sm"
            variant="primary"
            disabled={readOnly || lockedProposed || busy !== null || gateOpen}
            data-testid="submit-publish-btn"
            data-sf-cap="fn.publish"
            onClick={handlePublishClick}
          >
            {publishLabel}
          </SfButton>
        </div>

        <div className="sfp-ws-more" ref={moreMenuRef}>
          <SfButton
            size="sm"
            variant="ghost"
            icon={<SfMoreIcon size={15} strokeWidth={1.8} />}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            data-testid="ws-more-btn"
            onClick={() => setMoreOpen((prev) => !prev)}
          >
            更多
          </SfButton>
          <div className="sfp-ws-more-menu" role="menu" aria-label="更多修订操作" hidden={!moreOpen}>
            {!lockedProposed ? (
              <SfButton
                size="sm"
                variant="ghost"
                className="sfp-ws-menu-item"
                role="menuitem"
                data-testid="new-revision-btn"
                disabled={readOnly || busy !== null}
                onClick={() => {
                  setMoreOpen(false);
                  handleNewRevisionClick();
                }}
              >
                新建修订
              </SfButton>
            ) : null}
            <SfButton
              size="sm"
              variant="ghost"
              className="sfp-ws-menu-item"
              role="menuitem"
              data-testid="ai-draft-btn"
              disabled={readOnly || lockedProposed || busy !== null}
              onClick={() => {
                setMoreOpen(false);
                openDraftDialog("ai");
              }}
            >
              AI 起草
            </SfButton>
            <SfButton
              size="sm"
              variant="ghost"
              className="sfp-ws-menu-item"
              role="menuitem"
              data-testid="merge-fn-btn"
              disabled={readOnly || lockedProposed || busy !== null}
              onClick={() => {
                setMoreOpen(false);
                openDraftDialog("merge");
              }}
            >
              合并职能
            </SfButton>
            <SfButton
              size="sm"
              variant="ghost"
              className="sfp-ws-menu-item"
              role="menuitem"
              data-testid="version-history-menu-btn"
              onClick={goVersionHistory}
            >
              版本历史
            </SfButton>
            {props.onManageMount ? (
              <SfButton
                size="sm"
                variant="ghost"
                className="sfp-ws-menu-item"
                role="menuitem"
                data-testid="fn-manage-mount-btn"
                onClick={() => {
                  setMoreOpen(false);
                  props.onManageMount?.();
                }}
              >
                去伙伴详情管理挂载
              </SfButton>
            ) : null}
            <SfButton
              size="sm"
              variant="ghost"
              className="sfp-ws-menu-item"
              role="menuitem"
              data-testid="discard-btn"
              disabled={inputsLocked || busy !== null}
              onClick={() => {
                setMoreOpen(false);
                handleDiscardClick();
              }}
            >
              放弃草稿修改
            </SfButton>
          </div>
        </div>
      </div>

      {notice ? (
        <div className="sfp-ws-feedback sfp-ws-toast" role="status" data-testid="workshop-feedback">
          <SfInfoIcon size={15} strokeWidth={1.6} />
          <span>{notice}</span>
        </div>
      ) : null}
      {actionError && !formErrorInDialog ? (
        <div className="sfp-inline-error sfp-ws-toast sfp-ws-toast-error" role="alert" data-testid="workshop-error">
          <SfAlertIcon size={15} strokeWidth={1.7} />
          <span>
            {actionError.code}：{actionError.message}
          </span>
        </div>
      ) : null}

      <div className="sfp-ws-tabs" role="tablist" aria-label="职能修订页面">
        <button
          type="button"
          role="tab"
          id="sfp-main-tab-content"
          aria-selected={mainTab === "content"}
          aria-controls="sfp-main-panel-content"
          tabIndex={mainTab === "content" ? 0 : -1}
          className="sfp-ws-tab"
          data-active={mainTab === "content" ? "true" : "false"}
          data-testid="main-tab-content"
          onClick={() => setMainTab("content")}
          onKeyDown={(event) => onMainTabKeyDown(event, "content")}
        >
          步骤与正文
        </button>
        <button
          type="button"
          role="tab"
          id="sfp-main-tab-tests"
          aria-selected={mainTab === "tests"}
          aria-controls="sfp-main-panel-tests"
          tabIndex={mainTab === "tests" ? 0 : -1}
          className="sfp-ws-tab"
          data-active={mainTab === "tests" ? "true" : "false"}
          data-testid="main-tab-tests"
          onClick={() => setMainTab("tests")}
          onKeyDown={(event) => onMainTabKeyDown(event, "tests")}
        >
          测试与记录
          <span className="sfp-ws-tab-count" aria-label={`${diffItems.length} 项差异`}>
            {diffItems.length}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          id="sfp-main-tab-review"
          aria-selected={mainTab === "review"}
          aria-controls="sfp-main-panel-review"
          tabIndex={mainTab === "review" ? 0 : -1}
          className="sfp-ws-tab"
          data-active={mainTab === "review" ? "true" : "false"}
          data-testid="main-tab-review"
          onClick={() => setMainTab("review")}
          onKeyDown={(event) => onMainTabKeyDown(event, "review")}
        >
          发布检查
          {criteriaChanges.length > 0 ? (
            <span className="sfp-ws-tab-alert" aria-label={`${criteriaChanges.length} 处标准变更`}>
              {criteriaChanges.length}
            </span>
          ) : null}
        </button>
      </div>

      {mainTab === "content" ? (
        <div
          className={`sfp-ws-body sfp-ws-body-content${showRail ? " sfp-ws-has-rail" : ""}`}
          data-mode="content"
          id="sfp-main-panel-content"
          role="tabpanel"
          aria-labelledby="sfp-main-tab-content"
        >
          {showRail ? (
            <aside className={`sfp-ws-rail sfp-panel sfp-part-${partner.id}`} data-testid="steps-rail" aria-label="执行步骤轨道">
              <div className="sfp-rail-head">
                <div className="sfp-rail-head-top">
                  <div className="sfp-rail-title-wrap">
                    <span className="sfp-rail-title">执行步骤</span>
                    <span className="sfp-rail-count" data-testid="steps-count">
                      共 {viewDraft.steps.length} 步
                    </span>
                  </div>
                  <button
                    type="button"
                    className="sfp-icon-btn"
                    aria-label="收起步骤栏"
                    title="收起步骤栏"
                    data-testid="rail-collapse-btn"
                    onClick={() => setRailCollapsed(true)}
                  >
                    <SfChevronLeftIcon size={15} strokeWidth={1.8} />
                  </button>
                </div>
                <SfButton
                  size="sm"
                  variant="secondary"
                  className="sfp-rail-add-btn"
                  icon={<SfPlusIcon size={15} strokeWidth={1.7} />}
                  disabled={inputsLocked}
                  data-testid="step-add"
                  onClick={addStep}
                >
                  加一步
                </SfButton>
              </div>
              <div className="sfp-step-list" role="list" aria-label="执行步骤">
                {viewDraft.steps.map((step, index) => {
                  const isActive = step.id === activeStep.id;
                  return (
                    <div
                      key={step.id}
                      role="listitem"
                      className={`sfp-step${isActive ? " is-active" : ""}`}
                      data-active={isActive ? "true" : "false"}
                      data-step-id={step.id}
                      data-testid={`step-row-${index}`}
                    >
                      <button
                        type="button"
                        className="sfp-step-hit"
                        data-testid={`step-select-${index}`}
                        aria-current={isActive ? "true" : undefined}
                        onClick={() => selectStepById(step.id)}
                      >
                        <span className="sfp-step-dot" aria-hidden="true">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <span className="sfp-step-text" data-testid={`step-title-${index}`}>
                          {step.name}
                        </span>
                      </button>
                      <div className="sfp-step-actions">
                        <button
                          type="button"
                          className="sfp-icon-btn"
                          aria-label={`上移 ${step.name}`}
                          title="上移"
                          data-testid={`step-up-${index}`}
                          disabled={inputsLocked || busy !== null || index === 0}
                          onClick={() => moveStep(index, -1)}
                        >
                          <SfChevronUpIcon size={13} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className="sfp-icon-btn"
                          aria-label={`下移 ${step.name}`}
                          title="下移"
                          data-testid={`step-down-${index}`}
                          disabled={inputsLocked || busy !== null || index === viewDraft.steps.length - 1}
                          onClick={() => moveStep(index, 1)}
                        >
                          <SfChevronDownIcon size={13} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className="sfp-icon-btn"
                          aria-label={`移除 ${step.name}`}
                          title="移除"
                          data-testid={`step-remove-${index}`}
                          disabled={inputsLocked}
                          onClick={() => removeStep(step.id)}
                        >
                          <SfCloseIcon size={13} strokeWidth={1.9} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </aside>
          ) : (
            <div className="sfp-step-bar" role="region" aria-label="步骤选择">
              <div className="sfp-step-bar-select">
                <SfSelect
                  id="sfp-step-select"
                  ariaLabel="选择步骤"
                  value={activeStep.id}
                  options={stepOptions}
                  onChange={(nextId) => selectStepById(nextId)}
                />
              </div>
              <span className="sfp-rail-count" data-testid="steps-count">
                共 {viewDraft.steps.length} 步
              </span>
              <div className="sfp-step-bar-actions">
                {isWideViewport ? (
                  <button
                    type="button"
                    className="sfp-icon-btn"
                    aria-label="展开步骤栏"
                    title="展开步骤栏"
                    data-testid="rail-expand-btn"
                    onClick={() => setRailCollapsed(false)}
                  >
                    <SfMenuIcon size={15} strokeWidth={1.8} />
                  </button>
                ) : null}
                <SfButton
                  size="sm"
                  variant="secondary"
                  icon={<SfPlusIcon size={15} strokeWidth={1.7} />}
                  disabled={inputsLocked}
                  data-testid="step-add"
                  onClick={addStep}
                >
                  加一步
                </SfButton>
                <button
                  type="button"
                  className="sfp-icon-btn"
                  aria-label="上移当前步骤"
                  title="上移"
                  data-testid={`step-up-${activeIndexInView}`}
                  disabled={inputsLocked || busy !== null || activeIndexInView <= 0}
                  onClick={() => moveStep(activeIndexInView, -1)}
                >
                  <SfChevronUpIcon size={15} strokeWidth={1.9} />
                </button>
                <button
                  type="button"
                  className="sfp-icon-btn"
                  aria-label="下移当前步骤"
                  title="下移"
                  data-testid={`step-down-${activeIndexInView}`}
                  disabled={inputsLocked || busy !== null || activeIndexInView >= viewDraft.steps.length - 1}
                  onClick={() => moveStep(activeIndexInView, 1)}
                >
                  <SfChevronDownIcon size={15} strokeWidth={1.9} />
                </button>
                <button
                  type="button"
                  className="sfp-icon-btn"
                  aria-label="移除当前步骤"
                  title="移除"
                  data-testid={`step-remove-${activeIndexInView}`}
                  disabled={inputsLocked}
                  onClick={() => removeStep(activeStep.id)}
                >
                  <SfCloseIcon size={15} strokeWidth={1.8} />
                </button>
              </div>
            </div>
          )}

          <section
            className={`sfp-ws-canvas sfp-panel sfp-part-${partner.id}`}
            data-testid="edit-canvas"
            aria-label="职能正文编辑画布"
          >
            {removeHint || (removedStack.length > 0 && !readOnly) ? (
              <div className="sfp-step-alerts">
                {removeHint ? (
                  <div className="sfp-undo-bar is-hint" role="status" data-testid="remove-hint">
                    <SfAlertIcon size={15} strokeWidth={1.7} />
                    <span>{removeHint}</span>
                  </div>
                ) : null}
                {removedStack.length > 0 && !readOnly ? (
                  <div className="sfp-undo-bar" role="status" data-testid="undo-bar">
                    <span className="sfp-undo-text">
                      {removedStack.length === 1
                        ? `已移除「${removedStack[removedStack.length - 1]!.step.name}」`
                        : `已移除 ${removedStack.length} 步`}
                    </span>
                    <button
                      type="button"
                      className="sfp-link-btn"
                      data-testid="undo-remove-btn"
                      disabled={inputsLocked}
                      onClick={undoRemove}
                    >
                      撤销
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="sfp-canvas-jumpbar">
              <div className="sfp-section-jumps" role="group" aria-label="正文分段定位">
                <button
                  type="button"
                  className="sfp-section-jump"
                  data-active={middleTab === "steps" ? "true" : "false"}
                  aria-pressed={middleTab === "steps"}
                  data-testid="mid-tab-steps"
                  onClick={() => jumpToSection("steps")}
                >
                  当前步骤
                </button>
                <button
                  type="button"
                  className="sfp-section-jump"
                  data-active={middleTab === "body" ? "true" : "false"}
                  aria-pressed={middleTab === "body"}
                  data-testid="mid-tab-body"
                  onClick={() => jumpToSection("body")}
                >
                  正文与边界
                </button>
                <button
                  type="button"
                  className="sfp-section-jump"
                  data-active={middleTab === "reasons" ? "true" : "false"}
                  aria-pressed={middleTab === "reasons"}
                  data-testid="mid-tab-reasons"
                  onClick={() => jumpToSection("reasons")}
                >
                  理由与预期
                </button>
              </div>
            </div>

            <div ref={canvasScrollRef} className="sfp-canvas-scroll" data-testid="canvas-scroll">
              <section ref={stepsSectionRef} className="sfp-canvas-section" data-section="steps" aria-label="当前步骤指令">
                <div className="sfp-step-editor-head">
                  <span className="sfp-step-no" data-testid="active-step-no">
                    {String(activeIndexInView + 1).padStart(2, "0")}
                  </span>
                  <SfInput
                    className="sfp-step-name-input"
                    data-testid="step-name-input"
                    aria-label="步骤名称"
                    value={activeStep.name}
                    disabled={inputsLocked}
                    onChange={(event) => updateActive({ name: event.target.value })}
                  />
                  <label className="sfp-evidence-check">
                    <input
                      type="checkbox"
                      data-testid="evidence-required-checkbox"
                      checked={activeStep.evidenceRequired}
                      disabled={inputsLocked}
                      onChange={(event) => updateActive({ evidenceRequired: event.target.checked })}
                    />
                    <span>需保留记录</span>
                  </label>
                  <SfButton
                    size="sm"
                    variant="ghost"
                    icon={<SfSettingsIcon size={15} strokeWidth={1.7} />}
                    data-testid="step-settings-btn"
                    onClick={() => setStepSettingsOpen(true)}
                  >
                    步骤设置
                  </SfButton>
                </div>

                <div className="sfp-field-block">
                  <div className="sfp-field-label-row">
                    <label className="sfp-field-label" htmlFor="sfp-prompt-input">
                      指令与提示词
                    </label>
                    <span className="sfp-field-hint">
                      {lockedProposed ? "审阅中只读" : readOnly ? "线上只读对照" : isDirty ? "未保存" : "已保存"}
                    </span>
                  </div>
                  <div className={`sfp-prompt-canvas${promptFocused ? " is-focused" : ""}`}>
                    <FocusCorners active={promptFocused} inset={8} />
                    <SfTextarea
                      id="sfp-prompt-input"
                      className="sfp-prompt-input"
                      data-testid="step-prompt-input"
                      value={activeStep.prompt}
                      disabled={inputsLocked}
                      rows={8}
                      maxAutoHeight={360}
                      placeholder="写下这一步的执行指令与边界…"
                      onChange={(event) => updateActive({ prompt: event.target.value })}
                      onFocus={() => setPromptFocused(true)}
                      onBlur={() => setPromptFocused(false)}
                    />
                    <span className="sfp-prompt-sea" aria-hidden="true" />
                  </div>
                </div>

                <div ref={criteriaBlockRef} className="sfp-criteria-block">
                  <div className="sfp-criteria-head">
                    <label className="sfp-field-label" htmlFor="sfp-criteria-input">
                      本步完成标准
                    </label>
                    {activeStepCriteriaChanged ? (
                      <span className="sfp-gate-badge" role="status" data-testid="criteria-gate-badge">
                        <SfLockIcon size={14} strokeWidth={1.8} />
                        验收标准变更需你签字确认
                      </span>
                    ) : (
                      <span className="sfp-criteria-same" data-testid="criteria-same-hint">
                        {lockedProposed ? "审阅中只读" : readOnly ? "线上只读" : "与基线一致"}
                      </span>
                    )}
                  </div>
                  <SfTextarea
                    id="sfp-criteria-input"
                    className="sfp-criteria-input"
                    data-testid="criteria-input"
                    aria-label="本步完成标准"
                    value={activeStep.criteria}
                    disabled={inputsLocked}
                    rows={2}
                    maxAutoHeight={140}
                    onFocus={() => {
                      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
                        window.requestAnimationFrame(() => ensureCriteriaVisible());
                      } else {
                        ensureCriteriaVisible();
                      }
                    }}
                    onChange={(event) => {
                      if (inputsLocked) return;
                      updateActive({ criteria: event.target.value });
                      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
                        window.requestAnimationFrame(() => ensureCriteriaVisible());
                      }
                    }}
                  />
                </div>
              </section>

              <section
                ref={bodySectionRef}
                className="sfp-canvas-section"
                data-testid="body-panel"
                data-section="body"
                aria-label="职能正文与边界"
              >
                <div className="sfp-section-title-row">
                  <h3 className="sfp-section-heading">职能正文与边界</h3>
                </div>
                <div className="sfp-field-block">
                  <div className="sfp-field-label-row">
                    <label className="sfp-field-label" htmlFor="sfp-body-input">
                      职能正文（Markdown）
                    </label>
                    <span className="sfp-field-hint">{readOnly ? "只读对照" : isDirty ? "未保存" : "已保存"}</span>
                  </div>
                  <SfTextarea
                    id="sfp-body-input"
                    className="sfp-body-input"
                    data-testid="body-input"
                    aria-label="职能正文（Markdown）"
                    value={viewDraft.body}
                    disabled={inputsLocked}
                    rows={6}
                    maxAutoHeight={280}
                    placeholder="填写职能说明与执行要求…"
                    onChange={(event) => updateDraftField({ body: event.target.value })}
                  />
                </div>
                <div className="sfp-boundary-grid">
                  <div className="sfp-field-block">
                    <label className="sfp-field-label" htmlFor="sfp-covers-input">
                      覆盖范围（每行一条）
                    </label>
                    <SfTextarea
                      id="sfp-covers-input"
                      className="sfp-boundary-input"
                      data-testid="covers-input"
                      aria-label="覆盖范围"
                      value={viewDraft.covers.join("\n")}
                      disabled={inputsLocked}
                      rows={4}
                      maxAutoHeight={180}
                      placeholder={"每行一个，例如：\n项目需求拆解\n架构边界评审"}
                      onChange={(event) => updateDraftField({ covers: event.target.value.split("\n") })}
                    />
                  </div>
                  <div className="sfp-field-block">
                    <label className="sfp-field-label" htmlFor="sfp-does-not-cover-input">
                      不覆盖范围（每行一条）
                    </label>
                    <SfTextarea
                      id="sfp-does-not-cover-input"
                      className="sfp-boundary-input"
                      data-testid="does-not-cover-input"
                      aria-label="不覆盖范围"
                      value={viewDraft.doesNotCover.join("\n")}
                      disabled={inputsLocked}
                      rows={4}
                      maxAutoHeight={180}
                      placeholder={"每行一个，例如：\n跳过人工确认直接外发\n修改生产库历史数据"}
                      onChange={(event) => updateDraftField({ doesNotCover: event.target.value.split("\n") })}
                    />
                  </div>
                </div>
              </section>

              <section
                ref={reasonsSectionRef}
                className="sfp-canvas-section"
                data-testid="reasons-panel"
                data-section="reasons"
                aria-label="理由与预期"
              >
                <div className="sfp-section-title-row">
                  <h3 className="sfp-section-heading">理由与预期</h3>
                </div>
                <div className="sfp-boundary-grid">
                  <div className="sfp-field-block">
                    <label className="sfp-field-label" htmlFor="sfp-why-change-input">
                      变更理由
                    </label>
                    <SfInput
                      id="sfp-why-change-input"
                      data-testid="why-change-input"
                      aria-label="变更理由"
                      value={viewDraft.whyChange}
                      disabled={inputsLocked}
                      placeholder="本次修订的原因与目标"
                      onChange={(event) => updateDraftField({ whyChange: event.target.value })}
                    />
                  </div>
                  <div className="sfp-field-block">
                    <label className="sfp-field-label" htmlFor="sfp-prediction-input">
                      预期效果
                    </label>
                    <SfInput
                      ref={predictionInputRef}
                      id="sfp-prediction-input"
                      data-testid="prediction-input"
                      aria-label="预期效果"
                      value={viewDraft.prediction}
                      disabled={inputsLocked}
                      placeholder="如：返工率降到 5%"
                      onChange={(event) => updateDraftField({ prediction: event.target.value })}
                    />
                  </div>
                </div>

                <div className="sfp-field-block">
                  <div className="sfp-criteria-head">
                    <label className="sfp-field-label" htmlFor="sfp-function-criteria-input">
                      职能总体标准（与步骤标准独立）
                    </label>
                    {functionCriteriaChanged ? (
                      <span className="sfp-gate-badge" role="status" data-testid="function-criteria-gate-badge">
                        <SfLockIcon size={14} strokeWidth={1.8} />
                        验收标准变更需你签字确认
                      </span>
                    ) : (
                      <span className="sfp-criteria-same">
                        与{hasPublished ? `线上 v${publishedVersion}` : "基线"}一致
                      </span>
                    )}
                  </div>
                  <SfTextarea
                    id="sfp-function-criteria-input"
                    className="sfp-criteria-input"
                    data-testid="function-criteria-input"
                    aria-label="职能总体发布验收标准"
                    value={viewDraft.criteria}
                    disabled={inputsLocked}
                    rows={2}
                    maxAutoHeight={140}
                    onChange={(event) => updateDraftField({ criteria: event.target.value })}
                  />
                </div>

                <div className="sfp-reasons-tools">
                  <SfButton
                    size="sm"
                    variant="secondary"
                    icon={<SfBookIcon size={15} strokeWidth={1.6} />}
                    disabled={!hasSourceMemory}
                    data-testid="view-source-memory-btn"
                    onClick={openMemory}
                  >
                    查看来源记忆
                  </SfButton>
                  <span className="sfp-muted-hint">
                    {hasSourceMemory ? func.sourceMemory?.title : "暂无来源记忆"}
                  </span>
                </div>

                <div className="sfp-revision-history" data-testid="revision-history" aria-label="修订历史版本选择">
                  <span className="sfp-revision-history-label">修订历史</span>
                  {revisionHistory.map((item) => {
                    const active =
                      (item.clickable === "history" && selectedHistory?.revisionId === item.revisionId)
                      || (!selectedHistory && item.clickable === "draft" && versionView === "draft")
                      || (!selectedHistory && item.clickable === "published" && versionView === "online");
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="sfp-history-chip"
                        data-active={active ? "true" : "false"}
                        data-testid={`revision-history-${item.id}`}
                        disabled={item.id === "published" && !hasPublished}
                        data-revision-id={item.revisionId}
                        onClick={() => {
                          if (item.clickable === "history" && item.revisionId) selectHistoryRevision(item.revisionId);
                          else if (item.clickable === "published") switchVersion("online");
                          else switchVersion("draft");
                        }}
                      >
                        <strong>{item.label}</strong>
                        <span>{item.note}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          </section>
        </div>
      ) : null}

      {mainTab === "tests" ? (
        <div
          className="sfp-ws-body sfp-ws-body-tests"
          data-mode="tests"
          id="sfp-main-panel-tests"
          role="tabpanel"
          aria-labelledby="sfp-main-tab-tests"
        >
          <section
            className={`sfp-ws-evidence sfp-panel sfp-part-${partner.id}`}
            data-testid="evidence-column"
            aria-label="测试记录与版本差异"
          >
            <div className="sfp-ev-head">
              <div className="sfp-right-tabs" role="group" aria-label="测试与差异切换">
                <button
                  type="button"
                  className="sfp-right-tab"
                  data-active={rightView === "tests" ? "true" : "false"}
                  aria-pressed={rightView === "tests"}
                  data-testid="right-tab-tests"
                  onClick={() => setRightView("tests")}
                >
                  测试记录
                </button>
                <button
                  type="button"
                  className="sfp-right-tab"
                  data-active={rightView === "diff" ? "true" : "false"}
                  aria-pressed={rightView === "diff"}
                  data-testid="right-tab-diff"
                  onClick={() => setRightView("diff")}
                >
                  版本差异（{diffItems.length}）
                </button>
              </div>
              <div className="sfp-ev-head-actions">
                <SfButton
                  size="sm"
                  variant="secondary"
                  icon={<SfBookIcon size={15} strokeWidth={1.6} />}
                  data-testid="open-evidence-btn"
                  onClick={openEvidence}
                >
                  查看修订证据
                </SfButton>
                <SfButton
                  size="sm"
                  variant="secondary"
                  icon={<SfPlayIcon size={15} strokeWidth={1.7} />}
                  disabled={readOnly || busy !== null}
                  data-testid="submit-test-btn"
                  onClick={() => {
                    setOutcomeOpen(true);
                    setCaseOpen(false);
                    setActionError(null);
                  }}
                >
                  登记试用结果
                </SfButton>
                <SfButton
                  size="sm"
                  variant="ghost"
                  icon={<SfPlusIcon size={15} strokeWidth={1.7} />}
                  disabled={readOnly || busy !== null}
                  data-testid="add-case-btn"
                  onClick={() => {
                    setCaseOpen(true);
                    setOutcomeOpen(false);
                    setActionError(null);
                  }}
                >
                  添加测试题
                </SfButton>
              </div>
            </div>

            {hasRegression && !readOnly ? (
              <div className="sfp-regression-warn" role="status" data-testid="regression-warn">
                <SfAlertIcon size={15} strokeWidth={1.8} />
                <span>
                  有 {regressionRows.length} 项退化：
                  {regressionRows.map((row) => `${row.label} ${row.before} → ${row.after}`).join("；")}，不建议直接发布
                </span>
              </div>
            ) : null}

            <div ref={evScrollRef} className="sfp-ev-scroll">
              {orderChanged && rightView === "tests" ? (
                <div className="sfp-order-note" role="status" data-testid="order-changed-note">
                  <span className="sfp-order-dot" aria-hidden="true" />
                  <span>步骤顺序已调整</span>
                </div>
              ) : null}

              {rightView === "tests" ? (
                <>
                  <div className="sfp-test-submit-row">
                    <div className="sfp-test-set" role="group" aria-label="测试集切换">
                      <button
                        type="button"
                        className="sfp-mat-chip"
                        data-active={testSet === "golden" ? "true" : "false"}
                        aria-pressed={testSet === "golden"}
                        data-testid="test-set-golden"
                        onClick={() => setTestSet("golden")}
                      >
                        正例测试
                      </button>
                      <button
                        type="button"
                        className="sfp-mat-chip"
                        data-active={testSet === "negative" ? "true" : "false"}
                        aria-pressed={testSet === "negative"}
                        data-testid="test-set-negative"
                        onClick={() => setTestSet("negative")}
                      >
                        反例测试
                      </button>
                    </div>
                    <span className="sfp-test-count">
                      {testSet === "golden" ? "正例" : "反例"} · {filteredTests.length} 条
                    </span>
                  </div>
                  <p className="sfp-honest-line" data-testid="honest-line">
                    <SfInfoIcon size={15} strokeWidth={1.6} />
                    <span>{readOnly ? `线上 v${publishedVersion} · 手动登记记录` : "手动登记试用结果，不自动跑分"}</span>
                  </p>
                  <div className="sfp-test-list">
                    {filteredTests.map((test) => {
                      const result = resultFor(test);
                      return (
                        <button
                          key={test.id}
                          type="button"
                          className="sfp-test-row"
                          data-active={selectedTestId === test.id ? "true" : "false"}
                          data-testid={`test-case-${test.id}`}
                          onClick={() => openTest(test.id)}
                        >
                          <span className="sfp-result-tag" data-result={result}>
                            {resultLabel(result)}
                          </span>
                          <span className="sfp-test-name">{test.name}</span>
                          <SfChevronRightIcon size={14} strokeWidth={1.6} />
                        </button>
                      );
                    })}
                    {filteredTests.length === 0 ? (
                      <div className="sfp-empty sfp-empty-compact" data-testid="test-empty">
                        {testSet === "golden" ? "还没有正例测试题" : "还没有反例测试题"}
                      </div>
                    ) : null}
                  </div>

                  {readOnly ? (
                    <div className="sfp-scorecard" data-testid="scorecard" data-snapshot="true">
                      <div className="sfp-score-head">
                        <span className="sfp-score-title">线上 v{publishedVersion} 存档记分卡</span>
                      </div>
                      {snapshotScoreRows.length > 0 ? (
                        snapshotScoreRows.map((row) => (
                          <div key={row.label} className="sfp-score-row" data-trend="snapshot" data-testid={`score-row-${row.label}`}>
                            <span className="sfp-score-label">{row.label}</span>
                            <span className="sfp-score-after">{row.before}</span>
                          </div>
                        ))
                      ) : (
                        <p className="sfp-muted-hint">暂无记分卡数据</p>
                      )}
                    </div>
                  ) : (
                    <div className="sfp-scorecard" data-testid="scorecard">
                      <div className="sfp-score-head">
                        <span className="sfp-score-title">记分卡对账</span>
                        <span className="sfp-score-sub">{scoreSubtitle}</span>
                      </div>
                      {scoreRows.length > 0 ? (
                        scoreRows.map((row) => (
                          <div key={row.label} className="sfp-score-row" data-trend={row.trend} data-testid={`score-row-${row.label}`}>
                            <span className="sfp-score-label">{row.label}</span>
                            <span className="sfp-score-values">
                              <span className="sfp-score-before">{row.before}</span>
                              <span className="sfp-arrow" aria-hidden="true">
                                →
                              </span>
                              <span className="sfp-score-after">{row.after}</span>
                            </span>
                            <span className="sfp-delta" data-trend={row.trend}>
                              {row.trend === "up" ? "变好 ↑" : "退化 ↓"}
                            </span>
                          </div>
                        ))
                      ) : (
                        <p className="sfp-muted-hint">暂无记分卡数据</p>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="sfp-diff-list" data-testid="diff-list">
                  {diffItems.length === 0 ? (
                    <div className="sfp-diff-empty" data-testid="diff-empty">
                      当前草稿与基线无差异
                    </div>
                  ) : (
                    diffItems.map((item, index) => {
                      const canLocate = Boolean(item.targetStepId && draft.steps.some((step) => step.id === item.targetStepId));
                      return (
                        <article key={item.id} className="sfp-diff-card" data-kind={item.kind}>
                          <div className="sfp-diff-title">{item.title}</div>
                          <p className="sfp-diff-detail">{item.detail}</p>
                          {item.targetStepId ? (
                            <SfButton
                              size="sm"
                              variant="ghost"
                              className="sfp-diff-locate"
                              disabled={!canLocate}
                              data-testid={`diff-locate-${index}`}
                              onClick={() => locateStepById(item.targetStepId)}
                            >
                              {canLocate ? "定位到该步" : "步骤已移除"}
                            </SfButton>
                          ) : null}
                        </article>
                      );
                    })
                  )}
                  <div className="sfp-diff-summary">
                    较线上 {hasPublished ? `v${publishedVersion}` : "基线"}：{improvedCount} 项变好 · {regressionRows.length} 项退化 ·{" "}
                    {diffItems.length} 项差异
                  </div>
                </div>
              )}
            </div>

            <div
              ref={versionHistoryRef}
              className="sfp-ws-version-history"
              data-testid="version-history"
              aria-label="线上版本历史与回滚"
            >
              <div className="sfp-version-history-head">
                <strong>版本历史</strong>
                <span className="sfp-muted-hint">仅切换线上版本，不改草稿</span>
              </div>
              {(func.revisions ?? []).length === 0 ? (
                <p className="sfp-muted-hint">暂无修订历史</p>
              ) : (
                <div className="sfp-version-history-list">
                  {(func.revisions ?? []).map((rev) => {
                    const eligible = rev.canRollback && !rev.isCurrentLive;
                    return (
                      <div key={rev.revisionId} className="sfp-version-history-row" data-testid={`version-row-${rev.revisionId}`}>
                        <span className="sfp-version-history-version">
                          v{rev.revision} · {rev.status === "superseded" ? "历史线上版" : revisionStatusLabel(rev.status)}
                          {rev.isCurrentLive ? "（当前生效）" : ""}
                        </span>
                        <span className="sfp-muted-hint">
                          {rev.publishedAt ? rev.publishedAt.slice(0, 16).replace("T", " ") : rev.whyChange || "—"}
                        </span>
                        {eligible ? (
                          <SfButton
                            size="sm"
                            variant="ghost"
                            icon={<SfRefreshIcon size={15} strokeWidth={1.6} />}
                            disabled={busy !== null}
                            data-testid={`rollback-btn${
                              rollbackCandidates[0]?.revisionId === rev.revisionId ? "" : `-${rev.revisionId}`
                            }`}
                            onClick={() => {
                              setGateOpen(false);
                              setActionError(null);
                              setRollbackTarget(rev);
                              setRollbackReason(`回滚线上到 v${rev.revision}`);
                            }}
                          >
                            回滚线上到 v{rev.revision}
                          </SfButton>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      ) : null}

      {mainTab === "review" ? (
        <div
          className="sfp-ws-body sfp-ws-body-review"
          data-mode="review"
          id="sfp-main-panel-review"
          role="tabpanel"
          aria-labelledby="sfp-main-tab-review"
        >
          <section
            className={`sfp-ws-review sfp-panel sfp-part-${partner.id}`}
            data-testid="preflight-panel"
            aria-label="发布检查"
          >
            <div className="sfp-review-head">
              <div>
                <h3 className="sfp-review-title">发布检查</h3>
                <p className="sfp-muted-hint">
                  草稿 v{editingVersion} 对照线上 {hasPublished ? `v${publishedVersion}` : "（尚未发布）"}
                </p>
              </div>
              <span
                className="sfp-review-state"
                data-state={criteriaChanges.length > 0 ? "warn" : "ok"}
                data-testid="preflight-state"
              >
                {criteriaChanges.length > 0 ? `验收标准变更 ${criteriaChanges.length} 处` : "验收标准与基线一致"}
              </span>
            </div>

            <div className="sfp-review-metrics" data-testid="preflight-metrics">
              <div className="sfp-review-metric">
                <span>步骤</span>
                <strong>{draft.steps.length} 步</strong>
              </div>
              <div className="sfp-review-metric">
                <span>职能正文</span>
                <strong>{draft.body.trim().length} 字</strong>
              </div>
              <div className="sfp-review-metric">
                <span>标准变更</span>
                <strong>{criteriaChanges.length} 处</strong>
              </div>
              <div className="sfp-review-metric">
                <span>实际差异</span>
                <strong>{diffItems.length} 项</strong>
              </div>
              <div className="sfp-review-metric">
                <span>已保存测试</span>
                <strong>{draft.tests.length} 条</strong>
              </div>
            </div>

            <div className="sfp-review-block">
              <h4 className="sfp-review-subtitle">验收标准对照</h4>
              {criteriaChangesForGate.length === 0 ? (
                <p className="sfp-review-same" data-testid="preflight-criteria-same">
                  验收标准未变更
                </p>
              ) : (
                <div className="sfp-review-criteria-list" data-testid="preflight-criteria-list">
                  {criteriaChangesForGate.map((change, index) => (
                    <div key={change.id} className="sfp-review-criteria" data-testid={`preflight-criteria-${index}`}>
                      <span className="sfp-criteria-scope">{change.scope}</span>
                      <div className="sfp-review-criteria-pair">
                        <span className="sfp-criteria-label">旧标准</span>
                        <span className="sfp-review-old" data-testid={`preflight-criteria-old-${index}`}>
                          {change.oldValue}
                        </span>
                      </div>
                      <div className="sfp-review-criteria-pair">
                        <span className="sfp-criteria-label is-new">新标准</span>
                        <span className="sfp-review-new" data-testid={`preflight-criteria-new-${index}`}>
                          {change.newValue}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="sfp-review-block">
              <h4 className="sfp-review-subtitle">变更摘要（{diffItems.length} 项）</h4>
              {diffItems.length === 0 ? (
                <p className="sfp-muted-hint">当前草稿与基线无差异</p>
              ) : (
                <ul className="sfp-review-diff-list" data-testid="preflight-diff-summary">
                  {diffItems.map((item) => (
                    <li key={item.id}>{item.title}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="sfp-review-block">
              <h4 className="sfp-review-subtitle">风险与测试</h4>
              <ul className="sfp-review-hints" data-testid="preflight-hints">
                {hasRegression ? (
                  <li className="is-warn">
                    {regressionRows.length} 项退化：
                    {regressionRows.map((row) => `${row.label} ${row.before}→${row.after}`).join("；")}
                  </li>
                ) : (
                  <li>未发现退化项；样本不足时仍需登记试用。</li>
                )}
                <li>
                  {draft.tests.length === 0
                    ? "还没有测试题，发布前请先补充。"
                    : `已有 ${draft.tests.length} 条测试题，结果手动登记。`}
                </li>
                <li>{isDirty ? "有未保存修改，发布前将先保存草稿。" : "当前修改已保存。"}</li>
                {!draft.body.trim() ? <li className="is-warn">职能正文为空：保存与发布时会用线上正文兜底。</li> : null}
              </ul>
            </div>
          </section>
        </div>
      ) : null}

      <SfDialog
        open={gateOpen}
        layoutKind="editor"
        width={680}
        title={`确认发布 v${editingVersion}`}
        data-testid="publish-gate"
        className="sfp-scope"
        onClose={() => {
          if (busy !== "publish") closeGate();
        }}
        footer={
          <>
            <SfButton
              ref={gateEditRef}
              size="sm"
              variant="secondary"
              disabled={busy === "publish"}
              data-testid="gate-edit-more"
              onClick={() => {
                setNotice(null);
                closeGate();
              }}
            >
              再改改
            </SfButton>
            <SfButton
              size="sm"
              variant="primary"
              disabled={busy === "publish"}
              data-testid="gate-approve"
              data-sf-cap="fn.publish"
              onClick={() => {
                void confirmApprove();
              }}
            >
              {busy === "publish" ? "正在发布…" : "确认签字发布"}
            </SfButton>
          </>
        }
      >
        <div className="sfp-dialog-stack">
          {gateError ? (
            <div className="sfp-inline-error sfp-gate-error" role="alert" data-testid="publish-error">
              <SfAlertIcon size={15} strokeWidth={1.7} />
              <div>
                <strong data-testid="publish-error-code">{gateError.code}</strong>
                <span data-testid="publish-error-message">：{gateError.message}</span>
                {gateError.code === "PREDICTION_REQUIRED" ? (
                  <div className="sfp-gate-error-actions">
                    <SfButton
                      size="sm"
                      variant="secondary"
                      data-testid="publish-error-fix-prediction"
                      onClick={goFixPrediction}
                    >
                      去填写预期效果
                    </SfButton>
                  </div>
                ) : null}
                {gateError.code === "ADMISSION_GATE_FAILED" ? (
                  <p className="sfp-gate-error-hint" data-testid="publish-error-hint">
                    发布检查未通过，请查看上方错误信息。
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="sfp-gate-summary-wrap">
            <span className="sfp-gate-summary-title">变更摘要（{diffItems.length} 项）</span>
            {diffItems.length === 0 ? (
              <p className="sfp-gate-summary" data-testid="gate-summary">
                当前草稿与基线无差异
              </p>
            ) : (
              <ul className="sfp-gate-diff-list" data-testid="gate-summary">
                {diffItems.map((item) => (
                  <li key={item.id}>{item.title}</li>
                ))}
              </ul>
            )}
          </div>

          {gateHasCriteriaChanges && criteriaChangesForGate.length > 0 ? (
            <div className={`sfp-criteria-compare${criteriaChangesForGate.length > 1 ? " is-multi" : ""}`} data-testid="criteria-compare">
              <div className="sfp-criteria-compare-title">
                <SfAlertIcon size={15} strokeWidth={1.8} />
                验收标准变更 · 需你签字确认
              </div>
              <div className="sfp-criteria-lines-scroll" data-testid="criteria-lines">
                {criteriaChangesForGate.map((change, index) => {
                  const isFirst = index === 0;
                  return (
                    <div
                      key={change.id}
                      className={`sfp-criteria-line${isFirst ? "" : " is-extra"}`}
                      data-testid={isFirst ? "criteria-line" : `criteria-line-extra-${index}`}
                    >
                      <span className="sfp-criteria-scope">{change.scope}</span>
                      <span className="sfp-criteria-label">旧标准</span>
                      <span className="sfp-criteria-old" data-testid={isFirst ? "criteria-old" : `criteria-old-extra-${index}`}>
                        {change.oldValue}
                      </span>
                      <span className="sfp-criteria-arrow" aria-hidden="true">
                        →
                      </span>
                      <span className="sfp-criteria-label is-new">新标准</span>
                      <span className="sfp-criteria-new" data-testid={isFirst ? "criteria-new" : `criteria-new-extra-${index}`}>
                        {change.newValue}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <p className="sfp-gate-criteria-same">验收标准未变更</p>
          )}

          <p className="sfp-gate-note">发布后覆盖线上版本，需你本人签字（AI 不能代你签字）。</p>
          {hasRegression ? (
            <p className="sfp-gate-warn">当前草稿有 {regressionRows.length} 项退化，请确认后再发布。</p>
          ) : null}
        </div>
      </SfDialog>

      <SfDialog
        open={rollbackTarget !== null}
        layoutKind="confirm"
        width={520}
        title={rollbackTarget ? `回滚线上到 v${rollbackTarget.revision}` : "回滚线上版本"}
        data-testid="rollback-dialog"
        className="sfp-scope"
        onClose={() => {
          if (busy !== null) return;
          setRollbackTarget(null);
          setActionError(null);
        }}
        footer={
          rollbackTarget ? (
            <>
              <SfButton
                size="sm"
                variant="secondary"
                disabled={busy !== null}
                data-testid="rollback-cancel"
                onClick={() => {
                  setRollbackTarget(null);
                  setActionError(null);
                }}
              >
                取消
              </SfButton>
              <SfButton
                size="sm"
                variant="primary"
                disabled={busy !== null || !rollbackReason.trim()}
                data-testid="rollback-confirm"
                data-sf-cap="fn.rollback"
                onClick={() => {
                  void confirmRollback();
                }}
              >
                {busy === "rollback" ? "正在回滚…" : "确认回滚"}
              </SfButton>
            </>
          ) : null
        }
      >
        {rollbackTarget ? (
          <div className="sfp-dialog-stack" data-testid="rollback-strip">
            <p className="sfp-mount-confirm-line">确认将线上职能回退到 v{rollbackTarget.revision}？</p>
            <p className="sfp-muted-hint">回滚只切换线上生效版本，不修改草稿。</p>
            {isDirty ? <p className="sfp-muted-hint">当前有未保存的编辑，确认后会先请你处理。</p> : null}
            <SfInput
              className="sfp-rollback-reason"
              data-testid="rollback-reason-input"
              aria-label="回滚理由"
              value={rollbackReason}
              maxLength={500}
              disabled={busy !== null}
              placeholder="回滚理由（必填）"
              onChange={(event) => setRollbackReason(event.target.value)}
            />
            {rollbackTarget ? renderActionError() : null}
          </div>
        ) : null}
      </SfDialog>

      <SfDialog
        open={discardOpen}
        layoutKind="confirm"
        width={460}
        title="放弃未保存的修改？"
        data-testid="discard-dialog"
        className="sfp-scope"
        onClose={() => setDiscardOpen(false)}
        footer={
          <>
            <SfButton size="sm" variant="secondary" data-testid="discard-cancel" onClick={() => setDiscardOpen(false)}>
              继续编辑
            </SfButton>
            <SfButton size="sm" variant="danger" data-testid="discard-confirm" onClick={confirmDiscard}>
              放弃修改
            </SfButton>
          </>
        }
      >
        <div className="sfp-dialog-stack" data-testid="discard-strip">
          <p className="sfp-mount-confirm-line">放弃未保存的修改？</p>
          <p className="sfp-muted-hint">将恢复到最近保存的草稿内容。</p>
        </div>
      </SfDialog>

      <SfDialog
        open={outcomeOpen && !readOnly}
        layoutKind="editor"
        width={560}
        title="登记试用结果"
        data-testid="outcome-dialog"
        className="sfp-scope"
        onClose={() => {
          if (busy === "outcome") return;
          setOutcomeOpen(false);
          setActionError(null);
        }}
        footer={
          <>
            <SfButton
              size="sm"
              variant="primary"
              disabled={busy !== null}
              data-testid="outcome-submit-btn"
              onClick={() => {
                void submitOutcome();
              }}
            >
              {busy === "outcome" ? "正在登记…" : "登记结果"}
            </SfButton>
            <SfButton
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              data-testid="outcome-cancel-btn"
              onClick={() => {
                setOutcomeOpen(false);
                setActionError(null);
              }}
            >
              取消
            </SfButton>
          </>
        }
      >
        <div className="sfp-outcome-form" data-testid="outcome-form">
          <div className="sfp-outcome-kinds" role="radiogroup" aria-label="试用表现">
            <button
              type="button"
              role="radio"
              aria-checked={outcomeSuccess}
              className="sfp-mat-chip"
              data-active={outcomeSuccess ? "true" : "false"}
              data-testid="outcome-success"
              onClick={() => setOutcomeSuccess(true)}
            >
              表现符合预期
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={!outcomeSuccess}
              className="sfp-mat-chip"
              data-active={!outcomeSuccess ? "true" : "false"}
              data-testid="outcome-fail"
              onClick={() => setOutcomeSuccess(false)}
            >
              不符合预期
            </button>
          </div>
          <div className="sfp-form-field">
            <label className="sfp-field-label" htmlFor="sfp-outcome-note-input">
              情况说明（选填）
            </label>
            <SfTextarea
              id="sfp-outcome-note-input"
              className="sfp-outcome-note"
              data-testid="outcome-note-input"
              aria-label="这次试用的情况说明"
              value={outcomeNote}
              rows={3}
              maxAutoHeight={140}
              maxLength={200}
              placeholder="这次试用发生了什么"
              onChange={(event) => setOutcomeNote(event.target.value)}
            />
          </div>
          {!rollbackTarget && outcomeOpen ? renderActionError() : null}
        </div>
      </SfDialog>

      <SfDialog
        open={caseOpen && !readOnly}
        layoutKind="editor"
        width={600}
        title="添加测试题"
        data-testid="case-dialog"
        className="sfp-scope"
        onClose={() => {
          if (busy === "case") return;
          setCaseOpen(false);
          setActionError(null);
        }}
        footer={
          <>
            <SfButton
              size="sm"
              variant="primary"
              disabled={busy !== null}
              data-testid="case-submit-btn"
              onClick={() => {
                void submitCase();
              }}
            >
              {busy === "case" ? "正在保存…" : "保存测试题"}
            </SfButton>
            <SfButton
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              data-testid="case-cancel-btn"
              onClick={() => {
                setCaseOpen(false);
                setActionError(null);
              }}
            >
              取消
            </SfButton>
          </>
        }
      >
        <div className="sfp-outcome-form" data-testid="add-case-form">
          <div className="sfp-outcome-kinds" role="radiogroup" aria-label="测试题类型">
            <button
              type="button"
              role="radio"
              aria-checked={caseKind === "golden"}
              className="sfp-mat-chip"
              data-active={caseKind === "golden" ? "true" : "false"}
              data-testid="case-kind-golden"
              onClick={() => setCaseKind("golden")}
            >
              正例
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={caseKind === "negative"}
              className="sfp-mat-chip"
              data-active={caseKind === "negative" ? "true" : "false"}
              data-testid="case-kind-negative"
              onClick={() => setCaseKind("negative")}
            >
              反例
            </button>
          </div>
          <div className="sfp-form-field">
            <label className="sfp-field-label" htmlFor="sfp-case-title-input">
              测试题标题
            </label>
            <SfInput
              id="sfp-case-title-input"
              data-testid="case-title-input"
              aria-label="测试题标题"
              value={caseTitle}
              placeholder="测试题标题（必填）"
              onChange={(event) => setCaseTitle(event.target.value)}
            />
          </div>
          <div className="sfp-form-field">
            <label className="sfp-field-label" htmlFor="sfp-case-input-input">
              测试输入
            </label>
            <SfTextarea
              id="sfp-case-input-input"
              data-testid="case-input-input"
              aria-label="测试输入"
              value={caseInput}
              rows={2}
              maxAutoHeight={120}
              placeholder="这道题给伙伴的实际输入"
              onChange={(event) => setCaseInput(event.target.value)}
            />
          </div>
          <div className="sfp-form-field">
            <label className="sfp-field-label" htmlFor="sfp-case-expected-input">
              期望表现
            </label>
            <SfTextarea
              id="sfp-case-expected-input"
              data-testid="case-expected-input"
              aria-label="期望表现"
              value={caseExpected}
              rows={2}
              maxAutoHeight={120}
              placeholder="期望伙伴做到的表现"
              onChange={(event) => setCaseExpected(event.target.value)}
            />
          </div>
          <div className="sfp-form-field">
            <label className="sfp-field-label" htmlFor="sfp-case-avoid-input">
              要避免的行为
            </label>
            <SfTextarea
              id="sfp-case-avoid-input"
              data-testid="case-avoid-input"
              aria-label="要避免的行为"
              value={caseAvoid}
              rows={2}
              maxAutoHeight={120}
              placeholder="要避免的行为"
              onChange={(event) => setCaseAvoid(event.target.value)}
            />
          </div>
          {!rollbackTarget && !outcomeOpen && caseOpen ? renderActionError() : null}
        </div>
      </SfDialog>

      <SfDialog
        open={stepSettingsOpen}
        layoutKind="editor"
        width={560}
        title={`步骤设置 · 第 ${activeIndexInView + 1} 步`}
        data-testid="step-settings-dialog"
        className="sfp-scope"
        onClose={() => setStepSettingsOpen(false)}
        footer={
          <SfButton size="sm" variant="secondary" data-testid="step-settings-close-btn" onClick={() => setStepSettingsOpen(false)}>
            完成
          </SfButton>
        }
      >
        <div className="sfp-step-settings-body">
          <div className="sfp-field-label-row">
            <span className="sfp-field-label">写法模板</span>
            <span className="sfp-field-hint">追加到本步指令末尾</span>
          </div>
          <div className="sfp-template-list">
            <button
              type="button"
              className="sfp-template-card"
              disabled={inputsLocked}
              data-testid="template-understand"
              onClick={() =>
                insertPromptTemplate(
                  "写法提示（理解提炼）：先复述原话里的目标、交付对象与硬约束，" +
                    "再列出明确不做什么。",
                )
              }
            >
              <span className="sfp-template-title">理解提炼模板</span>
              <span className="sfp-template-desc">先抓目标、对象与硬约束，再列明确不做什么</span>
            </button>
            <button
              type="button"
              className="sfp-template-card"
              disabled={inputsLocked}
              data-testid="template-generate"
              onClick={() =>
                insertPromptTemplate(
                  "写法提示（生成执行）：按输入、处理、产出分点写清做什么、" +
                    "依据什么与边界处理。",
                )
              }
            >
              <span className="sfp-template-title">生成执行模板</span>
              <span className="sfp-template-desc">按输入、处理与产出分点写清执行步骤</span>
            </button>
            <button
              type="button"
              className="sfp-template-card"
              disabled={inputsLocked}
              data-testid="template-check"
              onClick={() =>
                insertPromptTemplate(
                  "写法提示（检查修正）：列出自检清单，对照本步完成标准检查，" +
                    "发现偏差先修正再输出。",
                )
              }
            >
              <span className="sfp-template-title">检查修正模板</span>
              <span className="sfp-template-desc">对照完成标准逐项自检并修正偏差</span>
            </button>
          </div>
        </div>
      </SfDialog>

      <DraftToolsDialog
        open={draftDialog.open}
        initialTab={draftDialog.tab}
        func={func}
        draft={draft}
        allFunctions={allFunctions}
        activeStepId={activeStep.id}
        isActive={props.isActive}
        onClose={() => setDraftDialog((prev) => ({ ...prev, open: false }))}
        onDraftAi={props.onDraftAi}
        onPollAiTask={props.onPollAiTask}
        onReloadFunction={props.onReloadFunction}
        onMergeFunctions={
          props.onMergeFunctions
            ? async (sourceIds, whyChange) => {
                await props.onMergeFunctions?.(sourceIds, whyChange, draft);
              }
            : undefined
        }
        onNotice={(message) => {
          setNotice(message);
          if (message) props.onReceipt?.(message);
        }}
      />

      <InspectionPanel
        open={selectedTest !== null}
        onClose={() => setSelectedTestId(null)}
        title="测试记录"
        subtitle={
          selectedTest
            ? `${selectedTest.name} · ${readOnly ? `线上 v${publishedVersion}` : `草稿 v${editingVersion}`}`
            : undefined
        }
        tabs={[
          { id: "input", label: "测试输入" },
          { id: "output", label: "期望表现" },
        ]}
        activeTab={testTab}
        onTabChange={(id) => setTestTab(id === "output" ? "output" : "input")}
        footer={<span className="sfp-panel-foot-note">来自职能用例库</span>}
      >
        {selectedTest ? (
          <div className="sfp-test-detail" data-testid="test-detail">
            <div className="sfp-test-detail-meta">
              <span className="sfp-result-tag" data-result={resultFor(selectedTest)}>
                {resultLabel(resultFor(selectedTest))}
              </span>
              <span className="sfp-test-detail-kind">{selectedTest.kind === "golden" ? "正例测试" : "反例测试"}</span>
            </div>
            {testTab === "input" ? (
              <>
                <h4 className="sfp-detail-h4">测试输入</h4>
                {selectedTest.input.trim() ? (
                  <p className="sfp-detail-text">{selectedTest.input}</p>
                ) : (
                  <p className="sfp-muted-hint" data-testid="test-input-empty-hint">
                    该测试题未保存输入文本
                  </p>
                )}
              </>
            ) : (
              <>
                <h4 className="sfp-detail-h4">期望表现</h4>
                <p className="sfp-detail-text">{selectedTest.output}</p>
              </>
            )}
          </div>
        ) : null}
      </InspectionPanel>

      <InspectionPanel
        open={evidenceOpen}
        onClose={() => setEvidenceOpen(false)}
        title="修订证据"
        subtitle={`${partner.name} · ${func.name}`}
        tabs={[
          { id: "records", label: "测试记录", count: viewTests.length },
          { id: "signoff", label: "签署留痕", count: (func.revisions ?? []).length * 2 },
        ]}
        activeTab={evidenceTab}
        onTabChange={(id) => setEvidenceTab(id === "signoff" ? "signoff" : "records")}
        footer={<span className="sfp-panel-foot-note">修订签署与四门记录</span>}
      >
        {evidenceTab === "records" ? (
          <div className="sfp-evidence-list" data-testid="evidence-records">
            <p className="sfp-panel-note">
              共 {viewTests.length} 条 · {readOnly ? `线上 v${publishedVersion}` : `草稿 v${editingVersion}`}
            </p>
            {viewTests.map((test) => {
              const result = resultFor(test);
              return (
                <article key={test.id} className="sfp-evidence-row">
                  <div className="sfp-evidence-head">
                    <span className="sfp-evidence-name">{test.name}</span>
                    <span className="sfp-result-tag" data-result={result}>
                      {resultLabel(result)}
                    </span>
                  </div>
                  <p className="sfp-evidence-line">
                    <span className="sfp-evidence-label">输入</span>
                    {test.input}
                  </p>
                  <p className="sfp-evidence-line">
                    <span className="sfp-evidence-label">期望</span>
                    {test.output}
                  </p>
                </article>
              );
            })}
            {viewTests.length === 0 ? <p className="sfp-muted-hint">暂无测试记录</p> : null}
          </div>
        ) : (
          <div className="sfp-evidence-list" data-testid="evidence-signoff">
            {(func.revisions ?? []).length === 0 ? (
              <p className="sfp-muted-hint">暂无修订记录</p>
            ) : (
              (func.revisions ?? []).map((rev) => (
                <article key={rev.revisionId} className="sfp-signoff-row">
                  <div className="sfp-signoff-head">
                    <span className="sfp-signoff-label">
                      v{rev.revision} · {revisionStatusLabel(rev.status)}
                    </span>
                    <span className="sfp-signoff-time">
                      {rev.publishedAt ? rev.publishedAt.slice(0, 16).replace("T", " ") : rev.decidedAt ?? "—"}
                    </span>
                  </div>
                  <div className="sfp-signoff-signer">签署人：{rev.decidedBy ?? "尚未签署"}</div>
                  <p className="sfp-signoff-note">
                    {rev.whyChange || "（未填写变更理由）"}
                    {rev.approvalId ? ` · 审批单：${rev.approvalId}` : ""}
                  </p>
                </article>
              ))
            )}
            {(func.revisions ?? []).map((rev) => (
              <article key={`gates-${rev.revisionId}`} className="sfp-signoff-row">
                <div className="sfp-signoff-head">
                  <span className="sfp-signoff-label">v{rev.revision} 四门快照</span>
                </div>
                <p className="sfp-signoff-note">
                  {["structure", "size", "replay", "no_regression"]
                    .map((gate) => {
                      const entry = rev.gates?.[gate] as { status?: string } | undefined;
                      return `${gate}: ${entry?.status ?? "未记录"}`;
                    })
                    .join(" · ")}
                </p>
              </article>
            ))}
          </div>
        )}
      </InspectionPanel>

      <InspectionPanel
        open={memoryOpen}
        onClose={() => setMemoryOpen(false)}
        title="来源记忆"
        subtitle={func.name}
        tabs={[{ id: "memory", label: "记忆摘要" }]}
        activeTab="memory"
        onTabChange={() => undefined}
      >
        {func.sourceMemory ? (
          <div className="sfp-test-detail" data-testid="source-memory-detail">
            <h4 className="sfp-detail-h4">{func.sourceMemory.title}</h4>
            <p className="sfp-detail-text">{func.sourceMemory.summary}</p>
            <p className="sfp-panel-note">来源记忆指针（memEntryId）：{func.sourceMemory.id}</p>
          </div>
        ) : (
          <p className="sfp-muted-hint">暂无来源记忆</p>
        )}
      </InspectionPanel>

      {localGuard ? (
        <LeaveGuardDialog
          open
          reason={localGuard.reason}
          partnerName={partner.name}
          functionName={func.name}
          onCancel={() => setLocalGuard(null)}
          busy={busy === "local-save"}
          error={busy === "local-save" || actionError ? actionError?.message ?? null : null}
          onSaveAndLeave={() => {
            const run = async (): Promise<void> => {
              const pending = localGuard;
              if (!pending || busy) return;
              setBusy("local-save");
              setActionError(null);
              try {
                const copy = cloneDraftState(draft);
                if (!props.onSaveDraft) throw new Error("未连接真实保存接口，无法保存草稿");
                await props.onSaveDraft(copy);
                if (!isControlled) {
                  setLocalDraft(cloneDraftState(copy));
                  setLocalSavedDraft(cloneDraftState(copy));
                }
                setLocalGuard(null);
                pending.action();
              } catch (error) {
                setActionError(errorText(error));
              } finally {
                setBusy(null);
              }
            };
            void run();
          }}
          onDiscardAndLeave={() => {
            applyDraft(cloneDraftState(savedDraft));
            const pending = localGuard;
            setLocalGuard(null);
            pending.action();
          }}
        />
      ) : null}
    </div>
  );
}

export function normalizedDraftLinesForTest(lines: readonly string[]): readonly string[] {
  return normalizedLines(lines);
}
