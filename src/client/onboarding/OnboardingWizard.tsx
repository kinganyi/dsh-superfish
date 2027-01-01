/**
 * `<OnboardingWizard>` — Sample 3B cold-start A four-screen wizard.
 * 1. Plain-language authorization (real local free pre-scan vs synthetic demo).
 * 2. Live growing theme bubbles polled from `/onboarding/scan/progress`.
 * 3. Editable draft card wall (rename inline, goal, worklines, bots, session checkboxes -> unassigned pool, merge, overlap hint).
 * 4. Single confirm dialog + commit + rollback report protecting owner-edited items.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { apiGet, apiPost } from "../agent/api.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../platform/navigator.ts";
import { ONBOARDING_CSS } from "./styles.ts";
import type {
  CommitCreatedProject,
  CommitResponseData,
  DraftBot,
  DraftSession,
  DraftWorkline,
  ModelBudgetInfo,
  OnboardingPendingFollowUp,
  ProjectDraft,
  RollbackResponseData,
  RollbackSkippedItem,
  ScanBubble,
  ScanMode,
  ScanProgressData,
  ScanStartResponse,
} from "./types.ts";

export interface OnboardingWizardProps {
  readonly apiBase?: string;
  readonly pollIntervalMs?: number;
  readonly onOpenProject?: (projectKey: string) => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onViewBubbleSource?: (bubble: ScanBubble) => void;
  readonly initialStep?: 1 | 2 | 3 | 4;
  readonly initialRunId?: string;
  readonly initialDrafts?: readonly ProjectDraft[];
  /** 可选第 1 屏引导插图 URL（不传时不渲染，保持组件独立使用原样）。 */
  readonly illustrationUrl?: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function normalizeBubble(raw: unknown, idx: number): ScanBubble | null {
  const r = asRecord(raw);
  if (!r) return null;
  const clusterId = typeof r["clusterId"] === "string" ? r["clusterId"] : `c-${String(idx)}`;
  const label = typeof r["label"] === "string" ? r["label"] : clusterId;
  const titlesRaw = Array.isArray(r["sampleSessionTitles"]) ? r["sampleSessionTitles"] : [];
  const titles = titlesRaw.filter((t): t is string => typeof t === "string" && t.length > 0);
  const idsRaw = Array.isArray(r["sampleSessionIds"]) ? r["sampleSessionIds"] : undefined;
  return {
    clusterId,
    label,
    conversationCount: Math.max(0, Math.round(num(r["conversationCount"], titles.length))),
    folderCount: Math.max(0, Math.round(num(r["folderCount"], 1))),
    sampleSessionTitles: titles,
    sampleSessionIds: idsRaw ? idsRaw.filter((t): t is string => typeof t === "string") : undefined,
  };
}

function normalizeProgress(raw: unknown, runId: string): ScanProgressData {
  const r = asRecord(raw) ?? {};
  const stRaw = r["state"];
  const state: ScanProgressData["state"] = stRaw === "done" || stRaw === "cancelled" ? stRaw : "running";
  const bubblesRaw = Array.isArray(r["bubbles"]) ? r["bubbles"] : [];
  const bubbles: ScanBubble[] = [];
  bubblesRaw.forEach((b, i) => {
    const nb = normalizeBubble(b, i);
    if (nb) bubbles.push(nb);
  });
  const mb = asRecord(r["modelBudget"]);
  const modelBudget: ModelBudgetInfo | undefined = mb
    ? {
        estimatedTokens: num(mb["estimatedTokens"], 0),
        maxCostYuan: mb["maxCostYuan"] !== undefined ? num(mb["maxCostYuan"], 0) : undefined,
        modelLabel: typeof mb["modelLabel"] === "string" ? mb["modelLabel"] : undefined,
      }
    : undefined;
  return {
    runId: typeof r["runId"] === "string" ? r["runId"] : runId,
    state,
    scannedMainCount: Math.max(0, Math.round(num(r["scannedMainCount"], 0))),
    totalMainCount: Math.max(0, Math.round(num(r["totalMainCount"], 0))),
    skippedSubagentCount: Math.max(0, Math.round(num(r["skippedSubagentCount"], 0))),
    skippedLoopCount: Math.max(0, Math.round(num(r["skippedLoopCount"], 0))),
    filteredPercentText: typeof r["filteredPercentText"] === "string" && r["filteredPercentText"]
      ? r["filteredPercentText"]
      : "92%",
    bubbles,
    modelBudget,
    skippedUnreadableCount: Math.max(0, Math.round(num(r["skippedUnreadableCount"], 0))),
    skippedTooLargeCount: Math.max(0, Math.round(num(r["skippedTooLargeCount"], 0))),
    failedDirectoryCount: Math.max(0, Math.round(num(r["failedDirectoryCount"], 0))),
    truncatedFileCount: Math.max(0, Math.round(num(r["truncatedFileCount"], 0))),
    walkTruncated: r["walkTruncated"] === true,
    invalidIdCount: Math.max(0, Math.round(num(r["invalidIdCount"], 0))),
    partial: r["partial"] === true,
    ...(typeof r["warning"] === "string" ? { warning: r["warning"] } : {}),
    ...(typeof r["completionNote"] === "string" ? { completionNote: r["completionNote"] } : {}),
  };
}

function normalizeDraft(raw: unknown, idx: number): ProjectDraft | null {
  const r = asRecord(raw);
  if (!r) return null;
  const draftId = typeof r["draftId"] === "string" && r["draftId"] ? r["draftId"] : `draft-${String(idx)}`;
  const worklines: DraftWorkline[] = [];
  if (Array.isArray(r["worklines"])) {
    (r["worklines"] as unknown[]).forEach((w, wi) => {
      if (typeof w === "string") {
        worklines.push({ id: `${draftId}-wl-${String(wi)}`, name: w });
      } else {
        const wr = asRecord(w);
        if (wr && typeof wr["name"] === "string") {
          worklines.push({
            id: typeof wr["id"] === "string" ? wr["id"] : `${draftId}-wl-${String(wi)}`,
            name: wr["name"],
          });
        }
      }
    });
  }
  const bots: DraftBot[] = [];
  if (Array.isArray(r["recommendedBots"])) {
    (r["recommendedBots"] as unknown[]).forEach((b) => {
      const br = asRecord(b);
      if (!br || typeof br["name"] !== "string") return;
      bots.push({
        botId: typeof br["botId"] === "string" ? br["botId"] : undefined,
        name: br["name"],
        existing: Boolean(br["existing"]),
        selected: br["selected"] !== false,
      });
    });
  }
  const sessions: DraftSession[] = [];
  if (Array.isArray(r["sessions"])) {
    (r["sessions"] as unknown[]).forEach((s, si) => {
      if (typeof s === "string") {
        sessions.push({ sessionId: `${draftId}-s-${String(si)}`, title: s, selected: true });
      } else {
        const sr = asRecord(s);
        if (sr) {
          sessions.push({
            sessionId: typeof sr["sessionId"] === "string" ? sr["sessionId"] : `${draftId}-s-${String(si)}`,
            title: typeof sr["title"] === "string" ? sr["title"] : "未命名会话",
            selected: sr["selected"] !== false,
          });
        }
      }
    });
  }
  return {
    draftId,
    name: typeof r["name"] === "string" && r["name"] ? r["name"] : `项目草案 ${String(idx + 1)}`,
    goalText: typeof r["goalText"] === "string" ? r["goalText"] : "",
    selected: r["selected"] !== false,
    worklines,
    recommendedBots: bots,
    sessions,
    overlapHint: typeof r["overlapHint"] === "string" && r["overlapHint"] ? r["overlapHint"] : undefined,
    mergeIntoExisting: typeof r["mergeIntoExisting"] === "boolean" ? r["mergeIntoExisting"] : false,
  };
}

function extractDrafts(raw: unknown): ProjectDraft[] {
  const r = asRecord(raw);
  const arr = Array.isArray(raw)
    ? raw
    : r && Array.isArray(r["drafts"])
      ? r["drafts"]
      : r && Array.isArray(r["items"])
        ? r["items"]
        : r && Array.isArray(r["cards"])
          ? r["cards"]
          : r && Array.isArray(r["projects"])
            ? r["projects"]
            : null;
  if (!arr) return [];
  const out: ProjectDraft[] = [];
  arr.forEach((item, idx) => {
    const d = normalizeDraft(item, idx);
    if (d) out.push(d);
  });
  return out;
}

function mergeTwoDrafts(drafts: readonly ProjectDraft[], firstId: string, secondId: string): ProjectDraft[] {
  const first = drafts.find((d) => d.draftId === firstId);
  const second = drafts.find((d) => d.draftId === secondId);
  if (!first || !second) return [...drafts];
  const wlMap = new Map<string, DraftWorkline>();
  for (const w of [...first.worklines, ...second.worklines]) {
    if (![...wlMap.values()].some((x) => x.name === w.name)) wlMap.set(w.id, w);
  }
  const botMap = new Map<string, DraftBot>();
  for (const b of [...first.recommendedBots, ...second.recommendedBots]) {
    const prev = botMap.get(b.name);
    if (!prev || (!prev.existing && b.existing) || (prev.selected !== b.selected && b.selected)) {
      botMap.set(b.name, b);
    }
  }
  const sessMap = new Map<string, DraftSession>();
  for (const s of [...first.sessions, ...second.sessions]) {
    const prev = sessMap.get(s.sessionId);
    if (!prev) sessMap.set(s.sessionId, s);
    else if (s.selected && !prev.selected) sessMap.set(s.sessionId, { ...prev, selected: true });
  }
  const merged: ProjectDraft = {
    ...first,
    selected: first.selected || second.selected,
    worklines: [...wlMap.values()],
    recommendedBots: [...botMap.values()],
    sessions: [...sessMap.values()],
    overlapHint: first.overlapHint ?? second.overlapHint,
  };
  return drafts
    .filter((d) => d.draftId !== secondId)
    .map((d) => (d.draftId === firstId ? merged : d));
}

const STEP_TITLES = ["授权说明", "本地预扫", "项目草案", "创建结果"] as const;
const CHECKBOX_STYLE = { width: 16, height: 16, accentColor: "var(--sf-btn-primary-bg, #075c63)" } as const;

export function OnboardingWizard(props: OnboardingWizardProps): ReactElement {
  const apiBase = props.apiBase;
  const navigator = useSuperfishNavigator();

  const [step, setStep] = useState<1 | 2 | 3 | 4>(props.initialStep ?? 1);
  const [runId, setRunId] = useState(props.initialRunId ?? "");
  const [scanMode, setScanMode] = useState<ScanMode>("synthetic");
  const [startingScan, setStartingScan] = useState(false);
  const [progress, setProgress] = useState<ScanProgressData | null>(null);
  const [selectedBubbleId, setSelectedBubbleId] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [showBudgetBar, setShowBudgetBar] = useState(false);

  const [drafts, setDrafts] = useState<ProjectDraft[]>(() =>
    (props.initialDrafts ?? []).map((d, i) => normalizeDraft(d, i)).filter((d): d is ProjectDraft => d !== null),
  );
  const draftsRef = useRef<ProjectDraft[]>(drafts);
  const [editingNameId, setEditingNameId] = useState<string | null>(null);
  const [editingNameValue, setEditingNameValue] = useState("");
  const editingRef = useRef<string | null>(null);
  const [mergePickedIds, setMergePickedIds] = useState<readonly string[]>([]);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [committing, setCommitting] = useState(false);
  type CommitResult = CommitResponseData & { readonly skippedStaleIds?: readonly string[] };
  const [commitResult, setCommitResult] = useState<CommitResult | null>(null);
  const [rollbackResult, setRollbackResult] = useState<RollbackResponseData | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [actionError, setActionError] = useState("");

  const updateDrafts = useCallback((next: readonly ProjectDraft[]): ProjectDraft[] => {
    const list = [...next];
    draftsRef.current = list;
    setDrafts(list);
    return list;
  }, []);

  const persistDrafts = useCallback((next: readonly ProjectDraft[]): void => {
    void apiPost(apiBase, "/onboarding/drafts/update", { drafts: next }).catch(() => {
      // Local draft state already updated; server save best-effort for preview sandbox.
    });
  }, [apiBase]);

  const startScan = async (mode: ScanMode): Promise<void> => {
    if (startingScan) return;
    setStartingScan(true);
    setActionError("");
    try {
      const res = await apiPost<ScanStartResponse>(apiBase, "/onboarding/scan/start", {
        mode,
        localRulesOnly: true,
      });
      const id = typeof res?.runId === "string" && res.runId ? res.runId : `run-${Date.now()}`;
      setRunId(id);
      setScanMode(mode);
      setProgress(null);
      setSelectedBubbleId(null);
      setStep(2);
    } catch {
      setActionError("没能启动本地预扫，请确认本地服务已启动后再试一次。");
    } finally {
      setStartingScan(false);
    }
  };

  // Step 2 polling loop — stops immediately when state is done/cancelled.
  useEffect(() => {
    if (step !== 2 || !runId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const interval = props.pollIntervalMs ?? 500;

    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        const raw = await apiGet<unknown>(apiBase, `/onboarding/scan/progress?runId=${encodeURIComponent(runId)}`);
        if (stopped) return;
        const p = normalizeProgress(raw, runId);
        setProgress(p);
        if (p.state === "done" || p.state === "cancelled") {
          stopped = true;
          return;
        }
      } catch {
        if (stopped) return;
      }
      if (!stopped) {
        timer = setTimeout(() => {
          void tick();
        }, Math.max(16, interval));
      }
    };
    void tick();

    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [step, runId, apiBase, props.pollIntervalMs]);

  const generateDrafts = async (useModel: boolean, approvedBudget: boolean): Promise<void> => {
    if (generating) return;
    setGenerating(true);
    setActionError("");
    try {
      const raw = await apiPost<unknown>(apiBase, "/onboarding/drafts/generate", {
        runId,
        useModel,
        approvedBudget,
      });
      const list = extractDrafts(raw);
      updateDrafts(list);
      setMergePickedIds([]);
      setShowBudgetBar(false);
      setStep(3);
    } catch {
      setActionError("生成草案没有成功，请稍后重试；你的预扫进度已经保留。");
    } finally {
      setGenerating(false);
    }
  };

  const selectedBubble = useMemo(() => {
    if (!progress || !selectedBubbleId) return null;
    return progress.bubbles.find((b) => b.clusterId === selectedBubbleId) ?? null;
  }, [progress, selectedBubbleId]);

  const commitNameEdit = (draftId: string): void => {
    if (editingRef.current !== draftId) return;
    editingRef.current = null;
    setEditingNameId(null);
    const trimmed = editingNameValue.trim();
    const cur = draftsRef.current;
    const target = cur.find((d) => d.draftId === draftId);
    if (!target) return;
    const nextName = trimmed || target.name;
    if (nextName === target.name) return;
    const next = updateDrafts(cur.map((d) => (d.draftId === draftId ? { ...d, name: nextName } : d)));
    persistDrafts(next);
  };

  const unassignedSessions = useMemo(() => {
    const assignedIds = new Set<string>();
    for (const d of drafts) {
      for (const s of d.sessions) {
        if (s.selected) assignedIds.add(s.sessionId);
      }
    }
    const map = new Map<string, DraftSession>();
    for (const d of drafts) {
      for (const s of d.sessions) {
        if (!s.selected && !assignedIds.has(s.sessionId) && !map.has(s.sessionId)) {
          map.set(s.sessionId, s);
        }
      }
    }
    return [...map.values()];
  }, [drafts]);

  const selectedDrafts = drafts.filter((d) => d.selected);
  const selectedCount = selectedDrafts.length;
  const totalWorklines = selectedDrafts.reduce((sum, d) => sum + d.worklines.length, 0);
  const totalBots = selectedDrafts.reduce((sum, d) => sum + d.recommendedBots.filter((b) => b.selected && b.existing).length, 0);
  const totalSessions = selectedDrafts.reduce((sum, d) => sum + d.sessions.filter((s) => s.selected).length, 0);

  const skippedDraftCount = commitResult?.skippedStaleIds?.length ?? 0;
  const pendingFollowUpList = commitResult?.pendingFollowUps
    ?? commitResult?.createdProjects.flatMap((p) => p.pendingFollowUps ?? [])
    ?? [];
  const doCommit = async (): Promise<void> => {
    if (committing) return;
    setCommitting(true);
    setActionError("");
    try {
      const ids = draftsRef.current.filter((d) => d.selected).map((d) => d.draftId);
      const res = await apiPost<CommitResult>(apiBase, "/onboarding/commit", {
        runId,
        selectedDraftIds: ids,
      });
      const createdRaw = Array.isArray(res?.createdProjects) ? res.createdProjects : [];
      const created: CommitCreatedProject[] = createdRaw.map((p) => ({
        projectKey: typeof p?.projectKey === "string" ? p.projectKey : String(p?.title ?? "project"),
        title: typeof p?.title === "string" ? p.title : String(p?.projectKey ?? "项目"),
        streamCount: typeof p?.streamCount === "number" ? p.streamCount : undefined,
        sessionCount: typeof p?.sessionCount === "number" ? p.sessionCount : undefined,
        pendingActions: Array.isArray(p?.pendingActions) ? p.pendingActions.filter((x: unknown): x is string => typeof x === "string") : undefined,
        pendingFollowUps: Array.isArray(p?.pendingFollowUps)
          ? p.pendingFollowUps.filter((x: unknown) => x !== null && typeof x === "object") as OnboardingPendingFollowUp[] : undefined,
      }));
      const pendingFollowUps: OnboardingPendingFollowUp[] = [];
      const seenFollowUps = new Set<string>();
      const addFollowUps = (list: unknown): void => {
        if (!Array.isArray(list)) return;
        for (const raw of list) {
          const rec = asRecord(raw);
          if (!rec || typeof rec["field"] !== "string" || typeof rec["label"] !== "string") continue;
          if (seenFollowUps.has(rec["field"])) continue;
          seenFollowUps.add(rec["field"]);
          pendingFollowUps.push({
            field: rec["field"],
            label: rec["label"],
            reason: typeof rec["reason"] === "string" ? rec["reason"] : "",
            ...(typeof rec["status"] === "string" ? { status: rec["status"] } : {}),
          });
        }
      };
      addFollowUps(res?.pendingFollowUps);
      for (const p of createdRaw) addFollowUps(p?.pendingFollowUps);
      const batchId = typeof res?.batchId === "string" && res.batchId ? res.batchId : `batch-${Date.now()}`;
      setCommitResult({
        batchId,
        createdProjects: created,
        skippedStaleIds: Array.isArray(res?.skippedStaleIds) ? res.skippedStaleIds.filter((id) => typeof id === "string") : undefined,
        message: typeof res?.message === "string" ? res.message : "已经为你建好啦！",
        ...(pendingFollowUps.length > 0 ? { pendingFollowUps } : {}),
      });
      setConfirmOpen(false);
      setRollbackResult(null);
      setStep(4);
    } catch {
      setActionError("创建没有完成，请重试；你勾选的内容还在，不会丢。");
    } finally {
      setCommitting(false);
    }
  };

  const doRollback = async (): Promise<void> => {
    if (!commitResult || rollingBack) return;
    setRollingBack(true);
    try {
      const res = await apiPost<RollbackResponseData>(apiBase, "/onboarding/rollback", {
        batchId: commitResult.batchId,
      });
      const skipped: RollbackSkippedItem[] = [];
      if (Array.isArray(res?.skippedEditedItems)) {
        for (const item of res.skippedEditedItems) {
          const ir = asRecord(item);
          if (!ir) continue;
          skipped.push({
            label: typeof ir["label"] === "string" ? ir["label"] : typeof ir["title"] === "string" ? ir["title"] : "一项内容",
            reason: typeof ir["reason"] === "string" ? ir["reason"] : undefined,
          });
        }
      }
      setRollbackResult({
        rolledBack: res?.rolledBack !== false,
        removedCount: num(res?.removedCount, 0),
        skippedEditedItems: skipped,
      });
    } catch {
      setActionError("撤回暂时没有完成，请再点一次「撤回刚才这批创建」。");
    } finally {
      setRollingBack(false);
    }
  };

  const handleOpenProject = (projectKey: string): void => {
    if (props.onOpenProject) {
      props.onOpenProject(projectKey);
      return;
    }
    try {
      navigator.navigate({ type: "project", key: projectKey, view: "results" });
    } catch {
      // Navigation bus optional.
    }
  };

  const bubbleScale = (count: number): number => {
    const raw = 0.78 + count * 0.018;
    return Number(Math.min(1.65, Math.max(0.72, raw)).toFixed(3));
  };

  const cleanPercentText = (progress?.filteredPercentText || "92%").replace(/^\s*约\s*/, "");

  return (
    <div className="sf-ob-root" data-testid="onboarding-wizard" data-step={step}>
      <style>{ONBOARDING_CSS}</style>

      <nav className="sf-ob-steps" aria-label="冷启动步骤">
        {STEP_TITLES.map((label, idx) => {
          const n = idx + 1;
          return (
            <span key={label} className="sf-ob-step-pill" data-active={step === n ? "true" : "false"}>
              {n}. {label}
            </span>
          );
        })}
      </nav>

      {actionError ? (
        <div role="alert" style={{ padding: "12px 16px", borderRadius: 8, border: "1px solid var(--sf-danger-border)", background: "var(--sf-danger-soft)", color: "var(--sf-ink)", fontSize: 15 }}>
          {actionError}
        </div>
      ) : null}

      {/* Screen 1 */}
      {step === 1 ? (
        <section className="sf-ob-card" data-testid="onboarding-step-1" aria-labelledby="ob-s1-title">
          {props.illustrationUrl ? (
            <img
              src={props.illustrationUrl}
              width={96}
              height={96}
              style={{ width: 96, height: 96, objectFit: "contain", borderRadius: 12, display: "block", marginBottom: 12 }}
              alt="新用户冷启动引导插图"
              data-testid="onboarding-illustration"
            />
          ) : null}
          <h1 id="ob-s1-title" className="sf-ob-title">让我们用 10 分钟，把你已有的 AI 工作整理成家</h1>
          <ul className="sf-ob-lead-list" data-testid="plain-lead-list">
            <li className="sf-ob-lead-item" data-testid="lead-sentence-1">
              <span className="sf-ob-num">1</span>
              <span>我们会先在你电脑本地看看 DSH 里已有的对话和工作文件夹，自动找出你可能在推进的几件事和常一起干的 AI 伙伴。</span>
            </li>
            <li className="sf-ob-lead-item" data-testid="lead-sentence-2">
              <span className="sf-ob-num">2</span>
              <span>预扫整理全在你电脑本地完成。只有当你点了「让 AI 帮我归纳项目名和分工」，才会把去掉密码和隐私后的简短摘要发给你选的模型。</span>
            </li>
            <li className="sf-ob-lead-item" data-testid="lead-sentence-3">
              <span className="sf-ob-num">3</span>
              <span>结果不会直接生效——先给你看草案，你勾哪些、改哪里都行；就算确认了，也能一键撤回。</span>
            </li>
          </ul>

          <div className="sf-ob-scope-box" data-testid="auth-scope-list">
            <strong style={{ display: "block", marginBottom: 8 }}>本次授权范围（只读）</strong>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              <li>DSH 对话目录（home/sessions 下的历史会话记录，只读扫描）</li>
              <li>你授权过的工作区文件夹（只识别目录名与已有项目线索）</li>
              <li>本地规则与脱敏处理全程在你电脑内完成，原始文件不改不动</li>
            </ul>
          </div>

          <p className="sf-muted" data-testid="local-free-tip" style={{ margin: 0, fontSize: 15, color: "var(--sf-ok)" }}>
            本地预扫不调用任何模型、不花一分钱
          </p>

          <div className="sf-ob-actions">
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="start-real-scan"
              disabled={startingScan}
              onClick={() => void startScan("real_local_free")}
            >
              开始本地免费预扫
            </button>
            <button
              type="button"
              className="sf-btn"
              data-testid="start-synthetic-scan"
              disabled={startingScan}
              onClick={() => void startScan("synthetic")}
            >
              先用合成示例看看（不读我真实数据）
            </button>
          </div>
        </section>
      ) : null}

      {/* Screen 2 */}
      {step === 2 ? (
        <section className="sf-ob-card" data-testid="onboarding-step-2" aria-labelledby="ob-s2-title">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <h2 id="ob-s2-title" className="sf-ob-subtitle">正在本地看你的对话与主题</h2>
            <span className="sf-badge sf-badge-accent">{scanMode === "synthetic" ? "合成示例数据" : "真实会话只读预扫"}</span>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <p data-testid="scan-progress-text" style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>
              已看 {progress?.scannedMainCount ?? 0} 个主对话（已自动略过 {progress?.skippedSubagentCount ?? 0} 个子代理小任务）
            </p>
            <span className="sf-muted">
              状态：{progress?.state === "done" ? "预扫已完成" : progress?.state === "cancelled" ? "已取消" : <SfLoading label="正在读取" variant="compact" />} · 候选主对话 {progress?.totalMainCount ?? 0} 个 · 工具内部循环已略过 {progress?.skippedLoopCount ?? 0} 个
            </span>
          </div>

          <div className="sf-filter-card" data-testid="scan-filter-stats">
            <span>已为你过滤掉子代理碎片与工具内部循环（约 {cleanPercentText}），只聚焦你真正聊过的事</span>
            <span className="sf-badge" data-testid="scan-filtered-badge" style={{ background: "var(--sf-ok-soft)", color: "var(--sf-ok)", fontWeight: 600 }}>
              {progress?.filteredPercentText || "92%"}
            </span>
          </div>

          {progress?.partial ? (
            <div role="status" data-testid="scan-partial-warning" style={{ fontSize: 15, lineHeight: 1.6, padding: "8px 12px", borderRadius: 8, background: "var(--sf-warn-soft)", color: "var(--sf-ink)" }}>
              {progress.warning || progress.completionNote || "部分会话未能读取或内容有截断，请核对扫描范围。"}
              {" "}不可读 {progress.skippedUnreadableCount ?? 0} 个 · 超限 {progress.skippedTooLargeCount ?? 0} 个 · 目录失败 {progress.failedDirectoryCount ?? 0} 个 · 截断 {progress.truncatedFileCount ?? 0} 个
            </div>
          ) : null}

          <div className="sf-bubble-canvas" data-testid="bubble-canvas">
            {(progress?.bubbles ?? []).length === 0 ? (
              <p className="sf-muted" data-testid="bubble-placeholder" style={{ margin: 0 }}>
                {progress?.state === "done"
                  ? progress.partial ? "这次没有读到可用的会话：部分文件未能读取或被截断，请查看上方提示。" : "这批目录里没有聚出更多主题气泡，可以直接生成草案看看。"
                  : "主题气泡会随预扫进度一批批冒出来…"}
              </p>
            ) : null}
            {(progress?.bubbles ?? []).map((b) => {
              const scale = bubbleScale(b.conversationCount);
              return (
                <button
                  key={b.clusterId}
                  type="button"
                  className="sf-bubble-item"
                  data-testid={`scan-bubble-${b.clusterId}`}
                  aria-pressed={selectedBubbleId === b.clusterId}
                  data-conversation-count={b.conversationCount}
                  data-scale={scale}
                  style={{
                    transform: `scale(${scale})`,
                    transition: "transform 0.4s ease, box-shadow 0.3s ease, border-color 0.2s ease",
                  }}
                  onClick={() => setSelectedBubbleId((prev) => (prev === b.clusterId ? null : b.clusterId))}
                >
                  <span className="sf-bubble-label">{b.label}</span>
                  <span className="sf-bubble-meta">{b.conversationCount} 个对话 · {b.folderCount} 个工作文件夹</span>
                </button>
              );
            })}
          </div>

          {selectedBubble ? (
            <div className="sf-bubble-detail" data-testid="bubble-detail">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                <strong>{selectedBubble.label}</strong>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  data-testid="bubble-open-source"
                  onClick={() => {
                    if (props.onViewBubbleSource) {
                      props.onViewBubbleSource(selectedBubble);
                      return;
                    }
                    const target = selectedBubble.sampleSessionIds?.[0] ?? selectedBubble.sampleSessionTitles[0] ?? selectedBubble.clusterId;
                    if (props.onOpenSession) {
                      props.onOpenSession(target);
                    } else {
                      try {
                        navigator.navigate({ type: "session", sessionId: target });
                      } catch {
                        // Navigation optional in preview.
                      }
                    }
                  }}
                >
                  查看来源会话
                </button>
              </div>
              <span className="sf-muted">来自这些你真实聊过的会话标题：</span>
              <ul data-testid="bubble-session-titles">
                {selectedBubble.sampleSessionTitles.map((t, i) => (
                  <li key={`${t}-${String(i)}`}>{t}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="sf-ob-actions" style={{ justifyContent: "space-between" }}>
            <button
              type="button"
              className="sf-btn sf-btn-ghost"
              onClick={() => {
                setStep(1);
                setRunId("");
              }}
            >
              返回授权说明
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="generate-drafts-btn"
              data-ready={progress?.state === "done" ? "true" : "false"}
              disabled={progress?.state !== "done" || generating}
              onClick={() => void generateDrafts(false, false)}
            >
              {generating ? "正在生成草案…" : "生成项目草案"}
            </button>
          </div>
        </section>
      ) : null}

      {/* Screen 3 */}
      {step === 3 ? (
        <section data-testid="onboarding-step-3" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div className="sf-ob-card" style={{ padding: "16px 20px" }}>
            <div className="sf-ob-actions" style={{ justifyContent: "space-between" }}>
              <div>
                <h2 className="sf-ob-subtitle" style={{ margin: 0 }}>勾选和修改你的项目草案</h2>
                <p className="sf-muted" style={{ margin: "4px 0 0" }}>项目名点一下就能改；取消勾选的会话会自动移到下方「未分配」池。</p>
              </div>
              <div className="sf-ob-actions">
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  aria-expanded={showBudgetBar}
                  data-testid="toggle-budget-bar"
                  onClick={() => setShowBudgetBar((v) => !v)}
                >
                  让 AI 帮我归纳项目名和分工
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  disabled={mergePickedIds.length < 2}
                  data-testid="merge-selected-drafts"
                  onClick={() => {
                    const ids = mergePickedIds.filter((id) => draftsRef.current.some((d) => d.draftId === id));
                    if (ids.length < 2) return;
                    let cur = draftsRef.current;
                    const baseId = ids[0]!;
                    for (let i = 1; i < ids.length; i += 1) {
                      cur = mergeTwoDrafts(cur, baseId, ids[i]!);
                    }
                    updateDrafts(cur);
                    persistDrafts(cur);
                    setMergePickedIds([]);
                    if (ids.length === 2) {
                      void apiPost(apiBase, "/onboarding/drafts/merge", { firstId: baseId, secondId: ids[1] })
                        .then((res) => {
                          const server = extractDrafts(res);
                          if (server.length > 0) updateDrafts(server);
                        })
                        .catch(() => {});
                    }
                  }}
                >
                  合并选中项目
                </button>
              </div>
            </div>
            {showBudgetBar ? (
              <div className="sf-budget-bar" data-testid="model-budget-bar" style={{ marginTop: 12 }}>
                <div>
                  准备把主题摘要交给 <strong>{progress?.modelBudget?.modelLabel || "低成本命名模型"}</strong> 起名字和分角色，
                  预计消耗约 <strong data-testid="budget-tokens">{progress?.modelBudget?.estimatedTokens ?? 12000}</strong> tokens，
                  预算上限不超过 {progress?.modelBudget?.maxCostYuan ?? 1} 元。只有点「同意并开始」才会发送去掉隐私后的摘要。
                </div>
                <div className="sf-ob-actions">
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary sf-btn-sm"
                    data-testid="approve-budget-btn"
                    disabled={generating}
                    onClick={() => void generateDrafts(true, true)}
                  >
                    同意并开始
                  </button>
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    data-testid="local-rule-name-btn"
                    disabled={generating}
                    onClick={() => void generateDrafts(false, false)}
                  >
                    就用本地规则命名
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="sf-draft-grid" data-testid="draft-grid">
            {drafts.map((d, idx) => (
              <article
                key={d.draftId}
                className="sf-draft-card"
                data-testid={`draft-card-${d.draftId}`}
                data-selected={d.selected ? "true" : "false"}
              >
                <div className="sf-draft-head">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {editingNameId === d.draftId ? (
                      <input
                        type="text"
                        className="sf-input"
                        aria-label={`修改项目名 ${d.draftId}`}
                        data-testid={`draft-name-input-${d.draftId}`}
                        value={editingNameValue}
                        onChange={(e) => setEditingNameValue(e.target.value)}
                        onBlur={() => commitNameEdit(d.draftId)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitNameEdit(d.draftId);
                          } else if (e.key === "Escape") {
                            editingRef.current = null;
                            setEditingNameId(null);
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="sf-draft-name-btn"
                        data-testid={`draft-name-${d.draftId}`}
                        title="点击就地修改项目名"
                        onClick={() => {
                          editingRef.current = d.draftId;
                          setEditingNameId(d.draftId);
                          setEditingNameValue(d.name);
                        }}
                      >
                        {d.name}
                      </button>
                    )}
                  </div>
                  <input
                    type="checkbox"
                    aria-label={`选择项目 ${d.name}`}
                    data-testid={`draft-select-${d.draftId}`}
                    checked={d.selected}
                    style={CHECKBOX_STYLE}
                    onChange={(e) => {
                      const next = updateDrafts(draftsRef.current.map((x) => (x.draftId === d.draftId ? { ...x, selected: e.target.checked } : x)));
                      persistDrafts(next);
                    }}
                  />
                </div>

                {d.overlapHint ? (
                  <div className="sf-overlap-banner" data-testid={`overlap-hint-${d.draftId}`}>
                    <span>{d.overlapHint}</span>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 500, cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={Boolean(d.mergeIntoExisting)}
                        style={CHECKBOX_STYLE}
                        onChange={(e) => {
                          const next = updateDrafts(draftsRef.current.map((x) => (x.draftId === d.draftId ? { ...x, mergeIntoExisting: e.target.checked } : x)));
                          persistDrafts(next);
                        }}
                      />
                      并入现有项目
                    </label>
                  </div>
                ) : null}

                <div className="sf-draft-section">
                  <span className="sf-draft-section-title">一句话目标</span>
                  <input
                    type="text"
                    className="sf-input"
                    aria-label={`一句话目标 ${d.name}`}
                    data-testid={`draft-goal-${d.draftId}`}
                    value={d.goalText}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateDrafts(draftsRef.current.map((x) => (x.draftId === d.draftId ? { ...x, goalText: val } : x)));
                    }}
                    onBlur={() => persistDrafts(draftsRef.current)}
                  />
                </div>

                <div className="sf-draft-section">
                  <span className="sf-draft-section-title">推荐分组（{d.worklines.length}）</span>
                  {d.worklines.map((wl) => (
                    <div key={wl.id} className="sf-draft-row">
                      <input
                        type="text"
                        className="sf-input"
                        aria-label={`分组名称 ${wl.name}`}
                        value={wl.name}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateDrafts(
                            draftsRef.current.map((x) =>
                              x.draftId === d.draftId
                                ? { ...x, worklines: x.worklines.map((w) => (w.id === wl.id ? { ...w, name: val } : w)) }
                                : x,
                            ),
                          );
                        }}
                        onBlur={() => persistDrafts(draftsRef.current)}
                      />
                      <button
                        type="button"
                        className="sf-btn sf-btn-ghost sf-btn-sm"
                        aria-label={`删除分组 ${wl.name}`}
                        onClick={() => {
                          const next = updateDrafts(
                            draftsRef.current.map((x) =>
                              x.draftId === d.draftId ? { ...x, worklines: x.worklines.filter((w) => w.id !== wl.id) } : x,
                            ),
                          );
                          persistDrafts(next);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>

                <div className="sf-draft-section">
                  <span className="sf-draft-section-title">推荐 PM 与伙伴</span>
                  {d.recommendedBots.length === 0 ? <span className="sf-muted">暂未推荐伙伴</span> : null}
                  {d.recommendedBots.map((b, bi) => (
                    <label key={`${b.name}-${String(bi)}`} className="sf-draft-row" style={{ cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={b.selected}
                        style={CHECKBOX_STYLE}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          const next = updateDrafts(
                            draftsRef.current.map((x) =>
                              x.draftId === d.draftId
                                ? { ...x, recommendedBots: x.recommendedBots.map((bb, j) => (j === bi ? { ...bb, selected: checked } : bb)) }
                                : x,
                            ),
                          );
                          persistDrafts(next);
                        }}
                      />
                      <span>{b.name}</span>
                      <span className={`sf-badge${b.existing ? " sf-badge-accent" : ""}`}>
                        {b.existing ? "已有伙伴" : "将新建伙伴"}
                      </span>
                    </label>
                  ))}
                </div>

                <div className="sf-draft-section">
                  <span className="sf-draft-section-title">归入会话（勾选保留在这个项目）</span>
                  {d.sessions.filter((s) => s.selected).map((s) => (
                    <label key={s.sessionId} className="sf-draft-row" style={{ cursor: "pointer" }} data-session-row={s.sessionId}>
                      <input
                        type="checkbox"
                        checked={true}
                        data-testid={`session-check-${d.draftId}-${s.sessionId}`}
                        aria-label={`会话 ${s.title}`}
                        style={CHECKBOX_STYLE}
                        onChange={() => {
                          const next = updateDrafts(
                            draftsRef.current.map((x) =>
                              x.draftId === d.draftId
                                ? { ...x, sessions: x.sessions.map((ss) => (ss.sessionId === s.sessionId ? { ...ss, selected: false } : ss)) }
                                : x,
                            ),
                          );
                          persistDrafts(next);
                        }}
                      />
                      <span>{s.title}</span>
                    </label>
                  ))}
                </div>

                <div className="sf-ob-actions" style={{ justifyContent: "space-between", marginTop: "auto" }}>
                  <label className="sf-muted" style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      aria-label={`参与合并 ${d.name}`}
                      checked={mergePickedIds.includes(d.draftId)}
                      style={CHECKBOX_STYLE}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setMergePickedIds((prev) => checked ? [...prev, d.draftId] : prev.filter((id) => id !== d.draftId));
                      }}
                    />
                    参与合并
                  </label>
                  {idx > 0 ? (
                    <button
                      type="button"
                      className="sf-btn sf-btn-ghost sf-btn-sm"
                      data-testid={`merge-prev-${d.draftId}`}
                      onClick={() => {
                        const prevDraft = draftsRef.current[idx - 1];
                        if (!prevDraft) return;
                        const localNext = mergeTwoDrafts(draftsRef.current, prevDraft.draftId, d.draftId);
                        updateDrafts(localNext);
                        void (async () => {
                          try {
                            const res = await apiPost<unknown>(apiBase, "/onboarding/drafts/merge", {
                              firstId: prevDraft.draftId,
                              secondId: d.draftId,
                            });
                            const serverDrafts = extractDrafts(res);
                            if (serverDrafts.length > 0) updateDrafts(serverDrafts);
                            else persistDrafts(draftsRef.current);
                          } catch {
                            persistDrafts(draftsRef.current);
                          }
                        })();
                      }}
                    >
                      与上一张合并
                    </button>
                  ) : null}
                </div>
              </article>
            ))}
          </div>

          <div className="sf-ob-card" data-testid="unassigned-sessions">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 15 }}>
                <strong>未分配</strong>
                <span style={{ marginLeft: 8 }}>会话池（{unassignedSessions.length}）</span>
              </span>
              <span className="sf-muted">从项目卡取消勾选的会话会出现在这里</span>
            </div>
            {unassignedSessions.length === 0 ? (
              <span className="sf-muted">当前没有未分配的会话。</span>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 20, fontSize: 15, lineHeight: 1.7 }} data-testid="unassigned-session-list">
                {unassignedSessions.map((s) => (
                  <li key={s.sessionId} data-session-id={s.sessionId}>{s.title}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="sf-ob-commit-bar" data-testid="ob-commit-bar">
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <strong data-testid="ob-selected-count" style={{ fontSize: 16 }}>已选 {selectedCount} 个项目</strong>
              <span className="sf-muted">
                含 {totalWorklines} 个分组、{totalBots} 位已有伙伴匹配、{totalSessions} 个会话归属
              </span>
            </div>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="open-commit-confirm"
              disabled={selectedCount === 0 || committing}
              onClick={() => setConfirmOpen(true)}
            >
              一键创建这些项目
            </button>
          </div>
        </section>
      ) : null}

      {/* Screen 4 */}
      {step === 4 && commitResult ? (
        <section className="sf-ob-card" data-testid="onboarding-step-4" aria-labelledby="ob-s4-title">
          <h2 id="ob-s4-title" className="sf-ob-title" data-testid="commit-success-heading" style={{ color: "var(--sf-ok)" }}>
            {skippedDraftCount > 0
              ? `已创建 ${commitResult.createdProjects.length} 个项目`
              : pendingFollowUpList.length > 0 ? "项目已创建，还有事项等你确认" : "已经为你建好啦！"}
          </h2>
          {skippedDraftCount > 0 ? (
            <p role="status" data-testid="commit-skipped-stale" style={{ margin: 0, fontSize: 16 }}>
              另有 {skippedDraftCount} 个项目草案已失效，已跳过未创建。
            </p>
          ) : commitResult.message && commitResult.message !== "已经为你建好啦！" ? (
            <p style={{ margin: 0 }}>{commitResult.message}</p>
          ) : null}
          {pendingFollowUpList.length > 0 ? (
            <div role="status" data-testid="commit-pending-followups" style={{ fontSize: 15, lineHeight: 1.6 }}>
              <strong style={{ fontSize: 16 }}>还有 {pendingFollowUpList.length} 项没有自动写入，需要你确认后再设置：</strong>
              <ul style={{ margin: "4px 0 0", paddingLeft: 20 }}>
                {pendingFollowUpList.map((f) => (
                  <li key={f.field} data-testid={`pending-followup-${f.field}`}>
                    {f.label}：{f.reason || "已保留在草案，需本人确认后单独设置，未自动写入。"}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="sf-muted" style={{ margin: 0 }}>
            {skippedDraftCount > 0
              ? "点项目名可直接进入成果台查看。"
              : "这批项目、分组和会话归属已按你的确认一次建好。点项目名可直接进入成果台查看。"}
          </p>

          <div className="sf-ob-created-list" data-testid="created-projects-list">
            {commitResult.createdProjects.map((p) => (
              <a
                key={p.projectKey}
                href={`#project-${encodeURIComponent(p.projectKey)}`}
                className="sf-ob-created-link"
                data-testid={`created-project-${p.projectKey}`}
                onClick={(e) => {
                  e.preventDefault();
                  handleOpenProject(p.projectKey);
                }}
              >
                <span>{p.title}</span>
                <span style={{ fontSize: 15, fontWeight: 400 }}>
                  {p.streamCount !== undefined ? `分组 ${String(p.streamCount)}` : ""}
                  {p.sessionCount !== undefined ? ` · 会话 ${String(p.sessionCount)}` : ""}
                </span>
              </a>
            ))}
          </div>

          <div className="sf-ob-actions">
            <button
              type="button"
              className="sf-btn sf-btn-danger"
              data-testid="rollback-batch-btn"
              disabled={rollingBack}
              onClick={() => void doRollback()}
            >
              {rollingBack ? "正在撤回…" : "撤回刚才这批创建"}
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-ghost"
              onClick={() => {
                setStep(3);
                setRollbackResult(null);
              }}
            >
              返回草案继续调整
            </button>
          </div>

          {rollbackResult ? (
            <div className="sf-ob-report" data-testid="rollback-report" role="status">
              <strong>本次创建批次已撤回</strong>
              <span>已按批次账本撤回 {rollbackResult.removedCount} 项本批创建的项目、分组或归属记录。</span>
              {rollbackResult.skippedEditedItems && rollbackResult.skippedEditedItems.length > 0 ? (
                <>
                  <p style={{ margin: 0, fontWeight: 600 }} data-testid="rollback-skipped-summary">
                    你后来改过的 {rollbackResult.skippedEditedItems.length} 项内容已为你保留，未被撤回删掉
                  </p>
                  <ul style={{ margin: 0, paddingLeft: 20 }} data-testid="rollback-skipped-list">
                    {rollbackResult.skippedEditedItems.map((item, i) => (
                      <li key={`${item.label}-${String(i)}`}>
                        <span>{item.label}</span>
                        {item.reason && item.reason !== "你后来改过的内容已为你保留，未被撤回删掉" ? (
                          <span className="sf-muted">（{item.reason}）</span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <SfDialog layoutKind="confirm"
        open={confirmOpen}
        title="确认创建这些项目"
        onClose={() => {
          if (!committing) setConfirmOpen(false);
        }}
        size="sm"
        footer={
          <>
            <button
              type="button"
              className="sf-btn"
              disabled={committing}
              onClick={() => setConfirmOpen(false)}
            >
              再看看
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="confirm-commit-submit"
              disabled={committing}
              onClick={() => void doCommit()}
            >
              {committing ? "正在创建…" : "确认创建"}
            </button>
          </>
        }
      >
        <style>{ONBOARDING_CSS}</style>
        <div data-testid="commit-confirm-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ margin: 0 }}>本次将为你创建 <strong>{selectedCount}</strong> 个项目：</p>
          <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 1.7 }} data-testid="confirm-project-list">
            {selectedDrafts.map((d) => (
              <li key={d.draftId}>{d.name}（{d.worklines.length} 个分组）</li>
            ))}
          </ul>
          <div className="sf-ob-scope-box" data-testid="commit-attribution-note">
            以你本人的确认创建，草案来源如实记为伙伴提案。创建后可随时用「撤回刚才这批创建」整批回滚。
          </div>
        </div>
      </SfDialog>
    </div>
  );
}
