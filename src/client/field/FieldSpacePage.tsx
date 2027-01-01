/**
 * FieldSpacePage — the 「现场」 soul page (`src/client/field/FieldSpacePage.tsx`).
 *
 * One concrete project space at a time; the page body only (the global 56px shell bar is
 * rendered by the shell). Real backend data only: `/n1/projects*`, `/n1/outcomes*`, W3
 * artifact review routes, `/library*`, `/projects/:key/key-results/*`.
 *
 * Q4: clicking the top-level 「现场」 lands directly in the last visited space (persisted
 * in `sessionStorage["sf.field.lastSpaceKey"]`), otherwise `initialProjectKey`, otherwise
 * the first real project. Per-space tab, selected outcome/version, scroll position and
 * unsent drafts live in a page-level map keyed by project id so switching spaces never
 * mixes or drops them.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { SfButton, SfDialog, SfInput, SfTextarea } from "../components/ui/index.ts";
import {
  SfPlusIcon,
  SfRefreshIcon,
  SfSparkleIcon,
} from "../components/ui/icons.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import { Feedback, FeedbackLayer } from "../components/Feedback.tsx";
import {
  CommissionDialog,
  createCommissionDraft,
  type CommissionAdapter,
  type CommissionDraft,
} from "../commission/index.ts";
import type { CommissionFinalResult } from "../commission/CommissionDialog.tsx";
import { UI_RESHAPE_ART_URLS } from "../agent/home/portrait/assets/manifest.ts";
import { useThemeStore } from "../theme-store.ts";
import { resolvePalette } from "../theme.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../platform/surface-styles.ts";
import { refreshStageN1Resource } from "../stage-n1/api-client.ts";
import {
  askOutcome,
  bindProjectSessions,
  createN1Project,
  createOutcome,
  fieldErrorText,
  getArtifactView,
  getClassicProjectDetail,
  getN1Project,
  getProjectSettings,
  listArtifactVersions,
  listBotOptions,
  listClassicProjects,
  listN1Projects,
  listOutcomes,
  listProjectSessions,
  listSessionCandidates,
  mergeProjects,
  renameN1Project,
  saveProjectGoal,
  saveProjectSettings,
  setProjectArchived,
} from "./fieldApi.ts";
import {
  FIELD_SCENE_TABS,
  artifactKey,
  outcomeStatusLabel,
  readLastSpaceKey,
  writeLastSpaceKey,
} from "./fieldModel.ts";
import { FIELD_CSS } from "./styles.ts";
import { fieldTokensVars } from "./palette.ts";
import { FieldReviewLens } from "./FieldReviewLens.tsx";
import { FieldWorksLens } from "./FieldWorksLens.tsx";
import { FieldLibraryLens } from "./FieldLibraryLens.tsx";
import { FieldSettingsLens } from "./FieldSettingsLens.tsx";
import { FieldSessionsPanel } from "./FieldSessionsPanel.tsx";
import { FieldSpaceTitleSwitcher } from "./FieldSpaceTitleSwitcher.tsx";
import { QuickSessionDialog } from "../stage-n1/project-follow/quick-session.tsx";
import {
  LeaveConfirmDialog,
  NewProjectDialog,
  SpacePickerDialog,
} from "./FieldSpaceDialogs.tsx";
import type {
  AskReceiptEntry,
  FieldArtifactRegistry,
  FieldNavTarget,
  FieldNotice,
  FieldProject,
  FieldSceneTabId,
  FieldSpaceActions,
  FieldSpaceData,
  FieldSpacePageProps,
  N1BotOption,
  N1OutcomeItem,
  N1ProjectDetail,
  N1PushReceipt,
  SpaceLocalState,
  W3ArtifactView,
  W3OutcomeVersions,
} from "./types.ts";
import type { ProjectDetailDto, ProjectSummaryDto } from "../api.ts";

const EMPTY_LOCAL: SpaceLocalState = Object.freeze({
  sceneTab: "active",
  selectedOutcomeId: null,
  selectedVersionByOutcome: {},
  noteDrafts: {},
  noteModes: {},
  noteTargetsByOutcome: {},
  annotationDrafts: {},
  goalDraft: null,
  settingsDraft: null,
  settingsAnchor: null,
  commissionDraft: null,
  prefillBotId: null,
  grantSelectionByItem: {},
  libraryEditor: null,
  pendingSelection: null,
  missingTarget: null,
  scrollTop: 0,
});

/** Mutable-by-field patch shape used while assembling navigation drafts (SpaceLocalState itself is readonly). */
type MutableLocalPatch = { -readonly [K in keyof SpaceLocalState]?: SpaceLocalState[K] };

/** 页内短消息：在 FieldNotice 结构上支持 warn（记录已创建但投递未确认——不冒充成功，也不误报创建失败）。 */
type FieldPageNotice = Omit<FieldNotice, "tone"> & { readonly tone: "ok" | "warn" | "error" };

function omitKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next: Record<string, T> = { ...record };
  delete next[key];
  return next;
}

/** Fetch every real data source needed for one space. Classic detail is optional enrichment. */
async function fetchSpaceBundle(projectId: string, projectKey: string): Promise<FieldSpaceData> {
  const [detail, outcomes, sessions, settings, bots, artifacts] = await Promise.all([
    getN1Project(projectId),
    listOutcomes(projectId),
    listProjectSessions(projectId),
    getProjectSettings(projectId),
    listBotOptions().catch(() => [] as N1BotOption[]),
    listArtifactVersions(projectId)
      .then((res) => res.outcomes ?? [])
      .catch(() => [] as W3OutcomeVersions[]),
  ]);
  let classic: ProjectDetailDto | null = null;
  let classicError: string | null = null;
  try {
    classic = await getClassicProjectDetail(projectKey);
  } catch (cause) {
    classicError = fieldErrorText(cause);
  }
  return {
    projectId,
    detail,
    outcomes: Array.isArray(outcomes) ? outcomes : [],
    sessions: Array.isArray(sessions) ? sessions : [],
    settings,
    bots: Array.isArray(bots) ? bots : [],
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    classic,
    classicError,
  };
}

async function resolveProjectByKey(key: string, list: readonly FieldProject[]): Promise<FieldProject | null> {
  const direct = list.find((p) => p.id === key || p.key === key);
  if (direct) return direct;
  try {
    // Classic business key → classic detail carries projectId (N1 id).
    const detail = await getClassicProjectDetail(key);
    const pid = detail?.project?.projectId;
    if (pid) return list.find((p) => p.id === pid) ?? null;
  } catch {
    // Unknown key: caller reports honestly.
  }
  return null;
}

function toFieldProject(d: N1ProjectDetail): FieldProject {
  return {
    id: d.id,
    key: d.key ?? d.id,
    name: d.name,
    archived: d.archived,
    outcomeCounts: d.outcomeCounts,
    sessionCount: d.sessionCount,
    updatedAt: d.updatedAt,
    progress: null,
    classicStatus: null,
  };
}

export function FieldSpacePage(props: FieldSpacePageProps): ReactElement {
  const active = props.isActive !== false;
  const themeStore = useThemeStore();
  const tokens = useMemo(
    () => resolvePalette(themeStore.themeMode, themeStore.hostDark, themeStore.previewPref ?? themeStore.pref),
    [themeStore.themeMode, themeStore.hostDark, themeStore.previewPref, themeStore.pref],
  );
  const themeMode: "light" | "dark" = tokens.dark ? "dark" : "light";
  const rootStyle = useMemo(() => fieldTokensVars(tokens), [tokens]);

  // Ref-counted shared surface styles provide `.sf-ui-*` primitives inside this page body.
  useEffect(() => {
    acquireSurfaceStyles(document);
    return () => releaseSurfaceStyles(document);
  }, []);

  // ── projects bootstrap ────────────────────────────────────────────────────
  const [projects, setProjects] = useState<FieldProject[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [activeSpaceId, setActiveSpaceId] = useState<string | null>(null);

  const loadProjects = useCallback(async (opts?: { readonly silent?: boolean }): Promise<FieldProject[] | null> => {
    if (!opts?.silent) setProjectsError(null);
    try {
      const n1 = await listN1Projects();
      let classic: ProjectSummaryDto[] = [];
      try {
        classic = await listClassicProjects();
      } catch {
        classic = [];
      }
      const merged = mergeProjects(Array.isArray(n1) ? n1 : [], Array.isArray(classic) ? classic : []);
      setProjects(merged);
      return merged;
    } catch (cause) {
      if (!opts?.silent) setProjectsError(fieldErrorText(cause));
      return null;
    }
  }, []);

  // ── active space data ─────────────────────────────────────────────────────
  const [spaceData, setSpaceData] = useState<FieldSpaceData | null>(null);
  const [spaceDataError, setSpaceDataError] = useState<string | null>(null);
  const [spaceReloadToken, setSpaceReloadToken] = useState(0);
  const [localMap, setLocalMap] = useState<Record<string, SpaceLocalState>>({});
  const [notice, setNoticeState] = useState<FieldPageNotice | null>(null);
  const noticeSeqRef = useRef(0);
  const [askReceipts, setAskReceipts] = useState<Record<string, AskReceiptEntry>>({});
  const [redeliveryBySpace, setRedeliveryBySpace] = useState<
    Record<string, { readonly outcomeId: string; readonly sessionUids: readonly string[] }>
  >({});
  const [registry, setRegistry] = useState<FieldArtifactRegistry>({ views: {}, errors: {}, loading: {} });
  const [libraryPendingCount, setLibraryPendingCount] = useState<number | null>(null);
  const [settingsAnchorSeq, setSettingsAnchorSeq] = useState(0);
  const [focusKr, setFocusKr] = useState<{ readonly krId: string; readonly seq: number } | null>(null);
  const focusKrSeqRef = useRef(0);
  const focusKrNow = useCallback((krId: string): void => {
    if (!krId) return;
    focusKrSeqRef.current += 1;
    setFocusKr({ krId, seq: focusKrSeqRef.current });
  }, []);

  const activeProject = useMemo(
    () => (activeSpaceId ? projects?.find((p) => p.id === activeSpaceId) ?? null : null),
    [projects, activeSpaceId],
  );
  const activeKey = activeSpaceId ? activeProject?.key ?? activeSpaceId : "";
  const currentProject: FieldProject | null = useMemo(() => {
    if (activeProject) return activeProject;
    if (spaceData && activeSpaceId && spaceData.projectId === activeSpaceId) return toFieldProject(spaceData.detail);
    return null;
  }, [activeProject, spaceData, activeSpaceId]);
  const activeLocal = activeSpaceId ? localMap[activeSpaceId] ?? EMPTY_LOCAL : EMPTY_LOCAL;

  // Latest-value refs (avoid stale closures in stable callbacks and async handlers).
  const activeSpaceIdRef = useRef<string | null>(activeSpaceId);
  activeSpaceIdRef.current = activeSpaceId;
  const activeKeyRef = useRef<string>(activeKey);
  activeKeyRef.current = activeKey;
  const projectsRef = useRef<FieldProject[] | null>(projects);
  projectsRef.current = projects;
  const spaceDataRef = useRef<FieldSpaceData | null>(spaceData);
  spaceDataRef.current = spaceData;
  const localMapRef = useRef<Record<string, SpaceLocalState>>(localMap);
  localMapRef.current = localMap;
  const registryRef = useRef<FieldArtifactRegistry>(registry);
  registryRef.current = registry;
  const viewInflightRef = useRef<Map<string, Promise<W3ArtifactView | null>>>(new Map());

  const setNotice = useCallback((tone: FieldPageNotice["tone"], message: string): void => {
    noticeSeqRef.current += 1;
    setNoticeState({ tone, message, key: noticeSeqRef.current });
  }, []);

  const patchSpaceLocal = useCallback(
    (spaceId: string, patch: Partial<SpaceLocalState> | ((prev: SpaceLocalState) => Partial<SpaceLocalState>)): void => {
      setLocalMap((prev) => {
        const cur = prev[spaceId] ?? EMPTY_LOCAL;
        const delta = typeof patch === "function" ? patch(cur) : patch;
        return { ...prev, [spaceId]: { ...cur, ...delta } };
      });
    },
    [],
  );

  const patchLocal = useCallback(
    (patch: Partial<SpaceLocalState> | ((prev: SpaceLocalState) => Partial<SpaceLocalState>)): void => {
      const id = activeSpaceIdRef.current;
      if (!id) return;
      patchSpaceLocal(id, patch);
    },
    [patchSpaceLocal],
  );

  const replaceOutcome = useCallback((outcome: N1OutcomeItem): void => {
    const id = activeSpaceIdRef.current;
    setSpaceData((prev) => {
      if (!prev || prev.projectId !== id) return prev;
      const exists = prev.outcomes.some((o) => o.id === outcome.id);
      const outcomes = exists ? prev.outcomes.map((o) => (o.id === outcome.id ? outcome : o)) : [outcome, ...prev.outcomes];
      return { ...prev, outcomes };
    });
  }, []);

  const ensureView = useCallback(
    async (projectId: string, deliveryId: string, force = false): Promise<W3ArtifactView | null> => {
      const key = artifactKey(projectId, deliveryId);
      if (!force) {
        const cached = registryRef.current.views[key];
        if (cached) return cached;
        const inflight = viewInflightRef.current.get(key);
        if (inflight) return inflight;
      }
      setRegistry((prev) => ({
        views: prev.views,
        errors: omitKey(prev.errors, key),
        loading: { ...prev.loading, [key]: true },
      }));
      const task = (async (): Promise<W3ArtifactView | null> => {
        try {
          const view = await getArtifactView(projectId, deliveryId);
          setRegistry((prev) => ({
            views: { ...prev.views, [key]: view },
            errors: omitKey(prev.errors, key),
            loading: { ...prev.loading, [key]: false },
          }));
          return view;
        } catch (cause) {
          setRegistry((prev) => ({
            views: omitKey(prev.views, key),
            errors: { ...prev.errors, [key]: fieldErrorText(cause) },
            loading: { ...prev.loading, [key]: false },
          }));
          return null;
        }
      })();
      viewInflightRef.current.set(key, task);
      try {
        return await task;
      } finally {
        if (viewInflightRef.current.get(key) === task) viewInflightRef.current.delete(key);
      }
    },
    [],
  );

  const setAskReceipt = useCallback((outcomeId: string, receipt: N1PushReceipt | null): void => {
    setAskReceipts((prev) => {
      if (!receipt) {
        if (!(outcomeId in prev)) return prev;
        const next = { ...prev };
        delete next[outcomeId];
        return next;
      }
      return { ...prev, [outcomeId]: { receipt, at: new Date().toISOString() } };
    });
  }, []);

  const refreshSpace = useCallback(
    async (opts?: { readonly silent?: boolean }): Promise<void> => {
      const id = activeSpaceIdRef.current;
      if (!id) return;
      const key = activeKeyRef.current || id;
      try {
        const bundle = await fetchSpaceBundle(id, key);
        if (activeSpaceIdRef.current !== id) return;
        setSpaceData(bundle);
        void loadProjects({ silent: true });
      } catch (cause) {
        if (activeSpaceIdRef.current === id && !opts?.silent) {
          setNotice("error", `刷新现场内容没有成功：${fieldErrorText(cause)}`);
        }
      }
    },
    [loadProjects, setNotice],
  );

  // ── dirty tracking + unified leave guard (M-04) ───────────────────────────
  const dataForActive = spaceData && spaceData.projectId === activeSpaceId ? spaceData : null;
  const dirtiness = (() => {
    const local = activeLocal;
    const data = dataForActive;
    const goalDirty = local.goalDraft !== null && local.goalDraft !== (data?.detail.goalContent ?? "");
    const settingsDirty =
      local.settingsDraft !== null &&
      (data === null ||
        local.settingsDraft.managerSessionUid !== data.settings.managerSessionUid ||
        local.settingsDraft.maxNudgeRounds !== String(data.settings.maxNudgeRounds));
    const hasDraft = (record: Readonly<Record<string, string>>): boolean =>
      Object.values(record).some((v) => typeof v === "string" && v.trim() !== "");
    const commissionDirty =
      local.commissionDraft !== null &&
      (local.commissionDraft.name.trim() !== "" ||
        local.commissionDraft.spec.trim() !== "" ||
        local.commissionDraft.refNote.trim() !== "" ||
        local.commissionDraft.teamSessionUids.length > 0 ||
        local.commissionDraft.ratio !== "");
    // FieldLibraryLens stores an entry ONLY when the selection differs from the saved readers list
    // (including an explicit all-unchecked []); a selection equal to the baseline removes the key.
    const hasGrants = Object.keys(local.grantSelectionByItem).length > 0;
    const anyDirty =
      goalDirty ||
      settingsDirty ||
      hasDraft(local.noteDrafts) ||
      hasDraft(local.annotationDrafts) ||
      commissionDirty ||
      local.libraryEditor !== null ||
      hasGrants;
    return { goalDirty, settingsDirty, anyDirty };
  })();
  const isDirtyRef = useRef(dirtiness.anyDirty);
  isDirtyRef.current = dirtiness.anyDirty;
  const runInternalNavigationRef = useRef<(run: () => void) => void>((run) => run());

  const guardedPatchLocal = useCallback(
    (patch: Partial<SpaceLocalState> | ((prev: SpaceLocalState) => Partial<SpaceLocalState>)): void => {
      const sid = activeSpaceIdRef.current;
      if (!sid) return;
      const prevLocal = localMapRef.current[sid] ?? EMPTY_LOCAL;
      const delta = typeof patch === "function" ? patch(prevLocal) : patch;
      const nextTab = delta.sceneTab ?? prevLocal.sceneTab;
      const apply = (): void => {
        if (nextTab !== prevLocal.sceneTab) scrollTopsRef.current[sid] = 0;
        patchSpaceLocal(sid, delta);
      };
      // Changing only the anchor inside the same lens is not leaving the surface.
      if (nextTab === prevLocal.sceneTab || !isDirtyRef.current) {
        apply();
        return;
      }
      runInternalNavigationRef.current(apply);
    },
    [patchSpaceLocal],
  );

  const actions: FieldSpaceActions = useMemo(
    () => ({ patchLocal, guardedPatchLocal, setNotice, replaceOutcome, refreshSpace, ensureView, setAskReceipt }),
    [patchLocal, guardedPatchLocal, setNotice, replaceOutcome, refreshSpace, ensureView, setAskReceipt],
  );

  // ── bootstrap once on mount ───────────────────────────────────────────────
  useEffect(() => {
    let alive = true;
    void (async () => {
      const merged = await loadProjects();
      if (!alive || !merged) return;
      let target: FieldProject | null = null;
      const last = readLastSpaceKey();
      if (last) target = merged.find((p) => p.id === last || p.key === last) ?? null;
      if (!target && props.initialProjectKey) {
        target = merged.find((p) => p.id === props.initialProjectKey || p.key === props.initialProjectKey) ?? null;
      }
      if (!target && props.navTarget?.key) {
        target = await resolveProjectByKey(props.navTarget.key, merged);
      }
      if (!alive) return;
      if (!target) target = merged.find((p) => !p.archived) ?? merged[0] ?? null;
      if (target) {
        setActiveSpaceId(target.id);
        writeLastSpaceKey(target.id);
      } else {
        setActiveSpaceId(null);
      }
    })();
    return () => {
      alive = false;
    };
    // One-shot bootstrap: later navTarget changes go through the dedicated effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load the active space's real data whenever the active space (or its key) changes.
  useEffect(() => {
    if (!activeSpaceId) {
      setSpaceData(null);
      setSpaceDataError(null);
      return undefined;
    }
    let alive = true;
    setSpaceData(null);
    setSpaceDataError(null);
    setLibraryPendingCount(null);
    void (async () => {
      try {
        const bundle = await fetchSpaceBundle(activeSpaceId, activeKey || activeSpaceId);
        if (alive) setSpaceData(bundle);
      } catch (cause) {
        if (alive) setSpaceDataError(fieldErrorText(cause));
      }
    })();
    return () => {
      alive = false;
    };
  }, [activeSpaceId, activeKey, spaceReloadToken]);

  // ── space switching (saves scroll; never mixes per-space state) ───────────
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTopsRef = useRef<Record<string, number>>({});
  const [commissionOpen, setCommissionOpen] = useState(false);
  const commissionOpenRef = useRef(false);
  const commissionSpaceIdRef = useRef<string | null>(null);
  /** 真实创建成功后的成果名（仅在用户关闭回执时提示一次）。 */
  const commissionSavedNameRef = useRef<string | null>(null);
  const [quickSessionOpen, setQuickSessionOpen] = useState(false);
  const [quickSessionFromCommission, setQuickSessionFromCommission] = useState(false);
  const [spaceDialogOpen, setSpaceDialogOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [goalDialogOpen, setGoalDialogOpen] = useState(false);
  type LeaveIntent =
    | { readonly kind: "internal"; readonly run: () => void }
    | { readonly kind: "external"; readonly proceed: () => void; readonly reason?: string }
    | { readonly kind: "nav"; readonly target: FieldNavTarget };
  const [leaveConfirm, setLeaveConfirm] = useState<LeaveIntent | null>(null);
  const leaveConfirmRef = useRef<LeaveIntent | null>(null);
  leaveConfirmRef.current = leaveConfirm;
  const [leaveBusy, setLeaveBusy] = useState(false);
  const leaveBusyRef = useRef(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  /** L-03: at most one SfDialog on screen — hide every other transient dialog before the confirm. */
  const closeTransientDialogs = useCallback((): void => {
    setNewProjectOpen(false);
    setSpaceDialogOpen(false);
    setGoalDialogOpen(false);
    setQuickSessionOpen(false);
    setQuickSessionFromCommission(false);
    commissionOpenRef.current = false;
    setCommissionOpen(false);
    commissionSavedNameRef.current = null;
  }, []);

  useEffect(() => {
    setGoalDialogOpen(false);
  }, [activeSpaceId]);

  const runInternalNavigation = useCallback(
    (run: () => void): void => {
      if (!isDirtyRef.current) {
        run();
        return;
      }
      closeTransientDialogs();
      setLeaveError(null);
      setLeaveConfirm({ kind: "internal", run });
    },
    [closeTransientDialogs],
  );
  runInternalNavigationRef.current = runInternalNavigation;

  const switchSpace = useCallback((id: string): void => {
    if (!id) return;
    const prevId = activeSpaceIdRef.current;
    if (id === prevId) return;
    if (prevId && scrollRef.current) {
      const top = scrollRef.current.scrollTop;
      scrollTopsRef.current[prevId] = top;
      setLocalMap((prev) => ({ ...prev, [prevId]: { ...(prev[prevId] ?? EMPTY_LOCAL), scrollTop: top } }));
    }
    activeSpaceIdRef.current = id;
    setActiveSpaceId(id);
    writeLastSpaceKey(id);
    setNoticeState(null);
    setFocusKr(null);
    commissionOpenRef.current = false;
    setCommissionOpen(false);
    commissionSavedNameRef.current = null;
    setQuickSessionOpen(false);
    setQuickSessionFromCommission(false);
    setGoalDialogOpen(false);
  }, []);

  const requestSwitchSpace = useCallback(
    (id: string): void => {
      if (!id) return;
      if (id === activeSpaceIdRef.current) return;
      runInternalNavigationRef.current(() => switchSpace(id));
    },
    [switchSpace],
  );

  const refreshProjects = useCallback(async (): Promise<void> => {
    const merged = await loadProjects({ silent: true });
    if (merged && merged.length > 0) {
      const cur = activeSpaceIdRef.current;
      if (!cur || !merged.some((p) => p.id === cur)) {
        const fallback = merged.find((p) => !p.archived) ?? merged[0]!;
        switchSpace(fallback.id);
      }
    }
  }, [loadProjects, switchSpace]);

  // Persist/restore scroll per space + lens.
  const onBodyScroll = (): void => {
    const id = activeSpaceIdRef.current;
    if (!id || !scrollRef.current) return;
    scrollTopsRef.current[id] = scrollRef.current.scrollTop;
  };

  useEffect(() => {
    if (!activeSpaceId || !spaceData || spaceData.projectId !== activeSpaceId) return;
    const el = scrollRef.current;
    if (!el) return;
    const top = scrollTopsRef.current[activeSpaceId];
    el.scrollTop = typeof top === "number" ? top : 0;
    // NOTE: settingsAnchor is intentionally NOT a dependency here — switching a settings subpage
    // used to re-run this restore and snap the body back to 0 on top of the newly selected subpage.
  }, [activeSpaceId, spaceData?.projectId, activeLocal.sceneTab]);

  // 真子页切换：右栏滚动归零（由统一的子页 effect 处理，不依赖 scrollIntoView 的异步时机）。
  const lastSettingsAnchorRef = useRef<string | null>(null);
  useEffect(() => {
    const anchor = activeLocal.sceneTab === "settings" ? activeLocal.settingsAnchor ?? "goal" : null;
    const prev = lastSettingsAnchorRef.current;
    lastSettingsAnchorRef.current = anchor;
    if (anchor === null || prev === anchor) return;
    if (activeLocal.sceneTab !== "settings") return;
    const id = activeSpaceIdRef.current;
    if (id) scrollTopsRef.current[id] = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activeSpaceId, activeLocal.sceneTab, activeLocal.settingsAnchor]);

  useEffect(() => {
    if (activeLocal.sceneTab !== "settings") return;
    if (activeLocal.settingsAnchor !== "sessions" && activeLocal.settingsAnchor !== "roster") return;
    if (!activeSpaceId) return;
    patchSpaceLocal(activeSpaceId, { sceneTab: "sessions", settingsAnchor: null });
  }, [activeSpaceId, activeLocal.sceneTab, activeLocal.settingsAnchor, patchSpaceLocal]);

  // ── tabs ──────────────────────────────────────────────────────────────────
  const switchTab = useCallback((id: FieldSceneTabId): void => {
    const sid = activeSpaceIdRef.current;
    if (!sid) return;
    if ((localMapRef.current[sid]?.sceneTab ?? "active") === id) return;
    const run = (): void => {
      scrollTopsRef.current[sid] = 0;
      patchSpaceLocal(sid, { sceneTab: id });
    };
    runInternalNavigationRef.current(run);
  }, [patchSpaceLocal]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const currentIdx = FIELD_SCENE_TABS.findIndex((t) => t.id === activeLocal.sceneTab);
    const nextIdx =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? FIELD_SCENE_TABS.length - 1
          : (Math.max(0, currentIdx) + (event.key === "ArrowRight" ? 1 : -1) + FIELD_SCENE_TABS.length) % FIELD_SCENE_TABS.length;
    const next = FIELD_SCENE_TABS[nextIdx]!;
    switchTab(next.id);
    try {
      document.getElementById(`field-tab-${next.id}`)?.focus({ preventScroll: true });
    } catch {
      // focus is best-effort
    }
  };

  // ── navigation target (seq-deduplicated, handled once) ───────────────────
  const lastHandledSeqRef = useRef<number | null>(null);

  const applyNavTarget = useCallback(
    async (target: FieldNavTarget): Promise<void> => {
      const list = projectsRef.current ?? [];
      const key = (target.key ?? "").trim();
      const view = target.view;
      let wantTab: FieldSceneTabId =
        view === "sessions" || view === "workstreams"
          ? "sessions"
          : view === "materials"
            ? "files"
            : view === "settings" || view === "goal"
              ? "settings"
              : "active";
      const anchor: string = view === "goal" ? "goal" : "params";
      let spaceId: string | null = activeSpaceIdRef.current;
      if (key) {
        let found = await resolveProjectByKey(key, list);
        if (!found) {
          // External creation (e.g. onboarding /commit) can add a project after this page mounted and
          // loaded its list. Refresh the real list once and resolve against the FRESH array (never the
          // stale projectsRef) before reporting "not found"; silent failure just falls through honestly.
          const fresh = await loadProjects({ silent: true });
          if (fresh) found = await resolveProjectByKey(key, fresh);
        }
        if (found) {
          spaceId = found.id;
        } else {
          setNotice("error", "没有找到这个现场，可能已经被移除。");
          return;
        }
      }
      if (!spaceId) {
        const fallback = list.find((p) => !p.archived) ?? list[0] ?? null;
        if (!fallback) return;
        spaceId = fallback.id;
      }
      if (!key && target.botId) {
        wantTab = "sessions";
      }
      const hasWorkTarget = Boolean(target.workId || target.versionId);
      if (hasWorkTarget) wantTab = "active";
      if (spaceId !== activeSpaceIdRef.current) switchSpace(spaceId);
      const selection: MutableLocalPatch = { sceneTab: wantTab };
      if (wantTab === "settings") {
        selection.settingsAnchor = anchor;
      } else if (wantTab === "sessions") {
        selection.settingsAnchor = null;
        selection.prefillBotId = target.botId ?? null;
      }
      if (hasWorkTarget) {
        // Never fall back to another outcome/version: resolve the exact target once the space data is loaded.
        selection.pendingSelection = {
          ...(target.workId ? { workId: target.workId } : {}),
          ...(target.versionId ? { versionId: target.versionId } : {}),
          ...(target.krId ? { krId: target.krId } : {}),
        };
        selection.missingTarget = null;
      } else if (target.krId) {
        selection.missingTarget = null;
        selection.pendingSelection = null;
      }
      if (wantTab === "files") {
        selection.libraryFocusItemId = target.libraryItemId?.trim() || null;
        selection.libraryFocusItemTitle = target.libraryItemTitle ?? null;
      }
      patchSpaceLocal(spaceId, selection);
      if (wantTab === "settings") setSettingsAnchorSeq((value) => value + 1);
      if (target.krId && !hasWorkTarget) focusKrNow(target.krId);
    },
    [focusKrNow, loadProjects, patchSpaceLocal, setNotice, switchSpace],
  );

  const runNavTarget = useCallback(
    (target: FieldNavTarget): void => {
      lastHandledSeqRef.current = target.seq;
      const handled = props.onNavTargetHandled;
      void (async () => {
        try {
          await applyNavTarget(target);
        } finally {
          handled?.(target.seq);
        }
      })();
    },
    [applyNavTarget, props.onNavTargetHandled],
  );

  useEffect(() => {
    const target = props.navTarget ?? null;
    if (!target) return;
    if (lastHandledSeqRef.current === target.seq) return;
    if (projects === null) return;
    if (isDirtyRef.current) {
      // Claim the seq now: cancelling keeps the user here and never re-prompts this same seq;
      // a newer seq (a new deep-link request) is still handled normally.
      lastHandledSeqRef.current = target.seq;
      closeTransientDialogs();
      setLeaveError(null);
      setLeaveConfirm({ kind: "nav", target });
      return;
    }
    runNavTarget(target);
  }, [props.navTarget, projects, runNavTarget, closeTransientDialogs]);

  // Resolve a pending deep-link selection against the active space's real loaded data (M-03).
  useEffect(() => {
    if (!spaceData || !activeSpaceId || spaceData.projectId !== activeSpaceId) return;
    const local = localMap[activeSpaceId];
    const pending = local?.pendingSelection;
    if (!local || !pending) return;
    const { workId, versionId, krId } = pending;
    if (!workId && !versionId) {
      setLocalMap((prev) => {
        const cur = prev[activeSpaceId] ?? EMPTY_LOCAL;
        return { ...prev, [activeSpaceId]: { ...cur, pendingSelection: null } };
      });
      return;
    }
    const outcomes = spaceData.outcomes;
    let outcome: N1OutcomeItem | undefined;
    let wantedVersion: string | undefined = versionId;
    if (workId) {
      outcome = outcomes.find((o) => o.id === workId);
      if (!outcome) {
        const owner = outcomes.find((o) => o.versions.some((v) => v.id === workId));
        if (owner) {
          outcome = owner;
          if (!wantedVersion) wantedVersion = workId;
        }
      }
    } else if (versionId) {
      outcome = outcomes.find((o) => o.versions.some((v) => v.id === versionId));
    }
    let next: Partial<SpaceLocalState>;
    if (!outcome) {
      next = {
        pendingSelection: null,
        missingTarget: workId
          ? `没有在当前现场找到指定的作品（${workId}）。`
          : `没有在当前现场找到指定的版本（${versionId}）。`,
      };
    } else if (wantedVersion && !outcome.versions.some((v) => v.id === wantedVersion)) {
      next = {
        pendingSelection: null,
        missingTarget: `作品「${outcome.name}」里没有指定的版本（${wantedVersion}）。`,
        selectedOutcomeId: outcome.id,
      };
    } else {
      next = {
        pendingSelection: null,
        missingTarget: null,
        selectedOutcomeId: outcome.id,
        ...(wantedVersion
          ? { selectedVersionByOutcome: { ...local.selectedVersionByOutcome, [outcome.id]: wantedVersion } }
          : {}),
      };
    }
    setLocalMap((prev) => {
      const cur = prev[activeSpaceId] ?? EMPTY_LOCAL;
      if (!cur.pendingSelection) return prev;
      return { ...prev, [activeSpaceId]: { ...cur, ...next } };
    });
    if (next.missingTarget && krId) {
      focusKrNow(krId);
      setNotice("error", `${next.missingTarget}已改为定位关键成果（${krId}）。`);
    }
  }, [spaceData, activeSpaceId, localMap, focusKrNow, setNotice]);

  // ── leave guard (M-04) ───────────────────────────────────────────────────
  const registerLeaveGuard = props.registerLeaveGuard;
  useEffect(() => {
    if (!registerLeaveGuard) return undefined;
    return registerLeaveGuard((proceed, reason) => {
      if (!isDirtyRef.current) {
        proceed();
        return;
      }
      closeTransientDialogs();
      setLeaveError(null);
      setLeaveConfirm({ kind: "external", proceed, reason });
    });
  }, [registerLeaveGuard, closeTransientDialogs]);

  const discardDrafts = useCallback((): void => {
    const id = activeSpaceIdRef.current;
    if (id) {
      setLocalMap((prev) => {
        const cur = prev[id] ?? EMPTY_LOCAL;
        return {
          ...prev,
          [id]: {
            ...cur,
            goalDraft: null,
            settingsDraft: null,
            noteDrafts: {},
            annotationDrafts: {},
            commissionDraft: null,
            libraryEditor: null,
            grantSelectionByItem: {},
            missingTarget: null,
            pendingSelection: null,
          },
        };
      });
    }
    commissionOpenRef.current = false;
    setCommissionOpen(false);
    commissionSavedNameRef.current = null;
  }, []);

  // Saves only what has a real persistence route (goal document + project params), then clears those drafts.
  const saveDirtyForLeave = useCallback(async (): Promise<void> => {
    const id = activeSpaceIdRef.current;
    if (!id) return;
    const data = spaceDataRef.current && spaceDataRef.current.projectId === id ? spaceDataRef.current : null;
    const cur = localMapRef.current[id] ?? EMPTY_LOCAL;
    const goalContent = data?.detail.goalContent ?? "";
    const goalDirty = cur.goalDraft !== null && cur.goalDraft !== goalContent;
    const settingsDirty =
      cur.settingsDraft !== null &&
      (data === null ||
        cur.settingsDraft.managerSessionUid !== data.settings.managerSessionUid ||
        cur.settingsDraft.maxNudgeRounds !== String(data.settings.maxNudgeRounds));
    if (!goalDirty && !settingsDirty) return;
    const nextGoal = (cur.goalDraft ?? "").trim();
    if (goalDirty && !nextGoal) throw new Error("请填写目标内容后再保存。");
    let nextRounds: number | null = null;
    if (settingsDirty && cur.settingsDraft) {
      const raw = cur.settingsDraft.maxNudgeRounds.trim();
      const parsed = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
        throw new Error("自动催收轮次请填写 0 到 10 的整数。");
      }
      nextRounds = parsed;
    }
    if (goalDirty) await saveProjectGoal(id, nextGoal);
    if (settingsDirty && cur.settingsDraft && nextRounds !== null) {
      await saveProjectSettings(id, {
        managerSessionUid: cur.settingsDraft.managerSessionUid || null,
        maxNudgeRounds: nextRounds,
      });
    }
    const cleared: MutableLocalPatch = {};
    if (goalDirty) cleared.goalDraft = null;
    if (settingsDirty) cleared.settingsDraft = null;
    setLocalMap((prev) => {
      const now = prev[id] ?? EMPTY_LOCAL;
      return { ...prev, [id]: { ...now, ...cleared } };
    });
    setSpaceData((prev) => {
      if (!prev || prev.projectId !== id) return prev;
      return {
        ...prev,
        detail: goalDirty ? { ...prev.detail, goalContent: nextGoal } : prev.detail,
        settings:
          settingsDirty && cur.settingsDraft && nextRounds !== null
            ? { ...prev.settings, managerSessionUid: cur.settingsDraft.managerSessionUid || null, maxNudgeRounds: nextRounds }
            : prev.settings,
      };
    });
    setNotice("ok", goalDirty && settingsDirty ? "目标文档与项目参数已保存。" : goalDirty ? "目标文档已保存。" : "项目参数已保存。");
  }, [setNotice]);

  // ── dialogs & commission ─────────────────────────────────────────────────
  const [firstRunName, setFirstRunName] = useState("");
  const [firstRunGoal, setFirstRunGoal] = useState("");
  const [firstRunBusy, setFirstRunBusy] = useState(false);
  const [firstRunError, setFirstRunError] = useState<string | null>(null);

  const openCommission = useCallback((): void => {
    const sid = activeSpaceIdRef.current;
    if (!sid) return;
    commissionSpaceIdRef.current = sid;
    commissionOpenRef.current = true;
    commissionSavedNameRef.current = null;
    setCommissionOpen(true);
  }, []);

  // 成果需求统一内核适配器（现场真实传输）：创建 / 重试推送 / 会话候选 / 绑定 / 整表读取。
  const commissionAdapter = useMemo<CommissionAdapter>(
    () => ({
      createOutcome: (projectId, input) => createOutcome(projectId, input),
      pushOutcomeAsk: (outcomeId, input) => askOutcome(outcomeId, input),
      listCandidateSessions: (projectId) => listSessionCandidates(projectId),
      bindProjectSessions: (projectId, input) => bindProjectSessions(projectId, input),
      listProjectSessions: (projectId) => listProjectSessions(projectId),
    }),
    [],
  );

  const handleCommissionDraftChange = useCallback((draft: CommissionDraft): void => {
    const id = commissionSpaceIdRef.current;
    if (!id || !commissionOpenRef.current) return;
    const blank =
      draft.name.trim() === "" &&
      draft.spec.trim() === "" &&
      draft.refNote.trim() === "" &&
      draft.teamSessionUids.length === 0 &&
      draft.ratio === "" &&
      !draft.refOpen;
    setLocalMap((prev) => {
      const cur = prev[id] ?? EMPTY_LOCAL;
      const old = cur.commissionDraft;
      if (blank) {
        if (old === null) return prev;
        return { ...prev, [id]: { ...cur, commissionDraft: null } };
      }
      if (
        old &&
        old.name === draft.name &&
        old.spec === draft.spec &&
        old.ratio === draft.ratio &&
        old.refNote === draft.refNote &&
        old.refOpen === draft.refOpen &&
        old.teamSessionUids.length === draft.teamSessionUids.length &&
        old.teamSessionUids.every((uid, index) => uid === draft.teamSessionUids[index])
      ) {
        return prev;
      }
      return { ...prev, [id]: { ...cur, commissionDraft: draft } };
    });
  }, []);

  /** 真实创建成功（内核 onSaved 仅调一次）：登记新成果并立即清对应项目草稿，关闭/切项目后再开不会重复创建。 */
  const handleCommissionSaved = useCallback((created: N1OutcomeItem): void => {
    const spaceId = commissionSpaceIdRef.current ?? created.projectId;
    if (!spaceId) return;
    commissionSavedNameRef.current = created.name;
    setLocalMap((prev) => {
      const cur = prev[spaceId] ?? EMPTY_LOCAL;
      return {
        ...prev,
        [spaceId]: {
          ...cur,
          commissionDraft: null,
          selectedOutcomeId: created.id,
          sceneTab: activeSpaceIdRef.current === spaceId ? "active" : cur.sceneTab,
        },
      };
    });
    if (activeSpaceIdRef.current === spaceId) {
      setSpaceData((prev) => {
        if (!prev || prev.projectId !== spaceId) return prev;
        return { ...prev, outcomes: [created, ...prev.outcomes.filter((o) => o.id !== created.id)] };
      });
    }
  }, []);

  /**
   * 回执页关闭（完成 / 叉 / Esc）：再清一次草稿、关闭并静默重取现场；短消息按**最终**真实回执分流：
   *  - final 来自 CommissionDialog 回执面板此刻的最终 model（已合并 /ask 重试后的逐会话状态），
   *    绝不再读首次 created.initialReceipt（否则重试成功仍误报首次失败，入队也不会被说成开跑）；
   *  - 仅最终 model 为 running 且 tone=ok（全部会话已确认开跑）才给 tone=ok；
   *    缺回执 / 部分失败 / 入队未确认 / 仅保存未投递一律 tone=warn（持久显示至用户关闭），
   *    如实说明记录已创建但投递未确认，不否定创建成功，也不冒充投递成功。
   */
  const handleCommissionDone = useCallback((final: CommissionFinalResult | null): void => {
    const spaceId = commissionSpaceIdRef.current;
    const savedName = commissionSavedNameRef.current;
    commissionSavedNameRef.current = null;
    if (spaceId) {
      setLocalMap((prev) => {
        const cur = prev[spaceId] ?? EMPTY_LOCAL;
        if (cur.commissionDraft === null) return prev;
        return { ...prev, [spaceId]: { ...cur, commissionDraft: null } };
      });
      if (activeSpaceIdRef.current === spaceId) void refreshSpace({ silent: true });
      const finalModel = final && final.outcome && final.outcome.projectId === spaceId ? final.model : null;
      const name = final && final.outcome && final.outcome.name ? final.outcome.name : savedName;
      if (final && final.outcome && finalModel) {
        const outcomeId = final.outcome.id;
        const retrySessionUids = [...finalModel.retrySessionUids];
        setRedeliveryBySpace((prev) => {
          const current = prev[spaceId];
          if (retrySessionUids.length === 0) {
            if (!current || current.outcomeId !== outcomeId) return prev;
            const next = { ...prev };
            delete next[spaceId];
            return next;
          }
          if (current && current.outcomeId === outcomeId
            && current.sessionUids.length === retrySessionUids.length
            && current.sessionUids.every((uid, index) => uid === retrySessionUids[index])) {
            return prev;
          }
          return { ...prev, [spaceId]: { outcomeId, sessionUids: retrySessionUids } };
        });
      }
      if (name) {
        const lines = finalModel?.lines ?? [];
        const count = (status: string): number => lines.filter((line) => line.status === status).length;
        const running = count("running");
        const queued = count("queued_unconfirmed");
        const failed = count("failed");
        const unknown = count("unknown");
        const deliveryConfirmed = finalModel !== null && finalModel.kind === "running" && finalModel.tone === "ok"
          && lines.length > 0 && running === lines.length && failed === 0 && queued === 0 && unknown === 0;
        if (deliveryConfirmed && finalModel) {
          setNotice("ok", `已创建成果需求「${name}」，${running} 个会话已确认开跑。`);
        } else {
          let reason: string;
          if (!finalModel) {
            reason = "当前服务未返回有效投递回执，无法确认投递结果";
          } else if (failed > 0) {
            const parts = [`${running} 个已确认开跑`, `${failed} 个投递失败`];
            if (queued > 0) parts.push(`${queued} 个已入队暂未确认开跑`);
            if (unknown > 0) parts.push(`${unknown} 个结果未确认`);
            reason = `${lines.length} 个投递会话中：${parts.join("，")}`;
          } else if (queued > 0) {
            reason = `${queued} 个会话已入队但暂未确认开跑（共 ${lines.length} 个，已确认开跑 ${running} 个）`;
          } else if (finalModel.kind === "not-delivered" || finalModel.kind === "edit-saved" || lines.length === 0) {
            reason = "本次未选择承接会话投递，仅保存了需求记录";
          } else if (running === 0 && unknown === lines.length) {
            reason = "当前服务未返回有效投递回执，无法确认投递结果";
          } else {
            const extra = unknown > 0 ? `，${unknown} 个结果未确认` : "";
            reason = `回执计数未确认全部开跑（已确认开跑 ${running}/${lines.length} 个${extra}）`;
          }
          const recovery = finalModel && finalModel.retrySessionUids.length > 0
            ? "可在「重新投递原需求」重投未确认会话，回执见「伙伴的来话」。"
            : "记录已保留在现场，投递回执见「伙伴的来话」。";
          setNotice(
            "warn",
            `已创建成果需求「${name}」，记录已创建，但投递未确认：${reason}，不能视为投递成功。${recovery}`,
          );
        }
      }
    }
    commissionOpenRef.current = false;
    setCommissionOpen(false);
  }, [refreshSpace, setNotice]);

  const closeCommission = useCallback((): void => {
    commissionOpenRef.current = false;
    setCommissionOpen(false);
  }, []);

  // 现场自己的新建会话弹窗：从成果需求表单暂收起需求弹窗再打开它（同一时刻只留一个 SfDialog），
  // 创建成功后整表重取会话并预选为承接会话，关闭后带着草稿回到需求表单。
  const openQuickSessionFromCommission = useCallback((): void => {
    setQuickSessionFromCommission(true);
    commissionOpenRef.current = false;
    setCommissionOpen(false);
    setQuickSessionOpen(true);
  }, []);
  const closeQuickSession = useCallback((): void => {
    setQuickSessionOpen(false);
    if (quickSessionFromCommission) {
      setQuickSessionFromCommission(false);
      const sid = commissionSpaceIdRef.current;
      if (sid && activeSpaceIdRef.current === sid) {
        commissionOpenRef.current = true;
        setCommissionOpen(true);
      }
    }
  }, [quickSessionFromCommission]);

  const handleQuickSessionCreated = useCallback(async (created?: { sessionUid?: string; hostSessionId?: string }): Promise<void> => {
    const spaceId = commissionSpaceIdRef.current ?? activeSpaceIdRef.current;
    if (!spaceId) return;
    try {
      const fresh = await listProjectSessions(spaceId);
      if (!Array.isArray(fresh)) return;
      setSpaceData((prev) => (prev && prev.projectId === spaceId ? { ...prev, sessions: fresh } : prev));
      const createdUid = created?.sessionUid;
      if (createdUid) {
        setLocalMap((prev) => {
          const cur = prev[spaceId] ?? EMPTY_LOCAL;
          const draft = cur.commissionDraft ?? createCommissionDraft();
          if (draft.teamSessionUids.includes(createdUid)) return prev;
          return {
            ...prev,
            [spaceId]: { ...cur, commissionDraft: { ...draft, teamSessionUids: [...draft.teamSessionUids, createdUid] } },
          };
        });
      }
    } catch {
      // 会话已真实创建；名册刷新失败时下次进入「会话归属」会再次整表重验，绝不重复创建。
    }
  }, []);

  const handleLeaveContinue = useCallback((): void => {
    if (leaveBusyRef.current) return;
    setLeaveConfirm(null);
    setLeaveError(null);
  }, []);

  const handleLeaveDiscard = useCallback((): void => {
    if (leaveBusyRef.current) return;
    const intent = leaveConfirmRef.current;
    setLeaveConfirm(null);
    setLeaveError(null);
    if (!intent) return;
    if (intent.kind === "external") {
      discardDrafts();
      intent.proceed();
      return;
    }
    if (intent.kind === "internal") {
      intent.run();
      return;
    }
    runNavTarget(intent.target);
  }, [discardDrafts, runNavTarget]);

  const handleLeaveSave = useCallback((): void => {
    if (leaveBusyRef.current) return;
    const intent = leaveConfirmRef.current;
    if (!intent) return;
    leaveBusyRef.current = true;
    setLeaveBusy(true);
    setLeaveError(null);
    void (async () => {
      try {
        await saveDirtyForLeave();
        leaveBusyRef.current = false;
        setLeaveBusy(false);
        setLeaveConfirm(null);
        if (intent.kind === "external") {
          discardDrafts();
          intent.proceed();
        } else if (intent.kind === "internal") {
          intent.run();
        } else {
          runNavTarget(intent.target);
        }
      } catch (cause) {
        leaveBusyRef.current = false;
        setLeaveBusy(false);
        setLeaveError(cause instanceof Error && cause.message ? cause.message : fieldErrorText(cause));
      }
    })();
  }, [discardDrafts, runNavTarget, saveDirtyForLeave]);

  // ── title switcher actions: real PATCH rename / archive ──────────────────
  const handleRenameSpace = useCallback(async (id: string, name: string): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("请填写现场名称。");
    // 失败必须向上抛（FieldApiError 原文回到切换器行内 role=alert），绝不先改 UI 假装成功。
    const updated = await renameN1Project(id, trimmed);
    setProjects((prev) => (prev ?? []).map((p) => (p.id === id ? { ...p, name: updated.name, key: updated.key ?? p.key } : p)));
    if (activeSpaceIdRef.current === id) {
      setSpaceData((prev) => (prev && prev.projectId === id ? { ...prev, detail: { ...prev.detail, ...updated } } : prev));
    }
    try {
      refreshStageN1Resource("/projects");
      refreshStageN1Resource(`/projects/${encodeURIComponent(id)}`);
    } catch {
      // tag-cache invalidation is best-effort; the PATCH response is authoritative.
    }
    setNotice("ok", "现场名称已更新。");
  }, [setNotice]);

  const handleSetArchivedSpace = useCallback(async (id: string, archived: boolean): Promise<void> => {
    const name = projectsRef.current?.find((p) => p.id === id)?.name ?? "现场";
    await setProjectArchived(id, archived);
    const merged = await loadProjects({ silent: true });
    if (!merged) {
      setProjects((prev) => (prev ?? []).map((p) => (p.id === id ? { ...p, archived } : p)));
    }
    if (activeSpaceIdRef.current === id) {
      setSpaceData((prev) => (prev && prev.projectId === id ? { ...prev, detail: { ...prev.detail, archived } } : prev));
    }
    try {
      refreshStageN1Resource("/projects");
      refreshStageN1Resource(`/projects/${encodeURIComponent(id)}`);
    } catch {
      // best-effort
    }
    setNotice("ok", archived ? `已归档现场「${name}」，可在标题下拉「已归档」里恢复。` : `已恢复现场「${name}」到进行中。`);
  }, [loadProjects, setNotice]);

  // ── new project creation ─────────────────────────────────────────────────
  const handleProjectCreated = async (created: N1ProjectDetail): Promise<void> => {
    const merged = await loadProjects({ silent: true });
    if (!merged || !merged.some((p) => p.id === created.id)) {
      const asProject = toFieldProject(created);
      setProjects((prev) => {
        const base = prev ?? [];
        return base.some((p) => p.id === asProject.id) ? base : [asProject, ...base];
      });
    }
    setNewProjectOpen(false);
    setSpaceDialogOpen(false);
    setFirstRunError(null);
    setFirstRunName("");
    setFirstRunGoal("");
    patchSpaceLocal(created.id, { sceneTab: "active" });
    switchSpace(created.id);
    setNotice("ok", `已创建现场「${created.name}」。`);
  };

  const createFirstProject = async (): Promise<void> => {
    if (firstRunBusy) return;
    const name = firstRunName.trim();
    if (!name) {
      setFirstRunError("请填写现场名字。");
      return;
    }
    setFirstRunBusy(true);
    setFirstRunError(null);
    try {
      const created = await createN1Project({ name, ...(firstRunGoal.trim() ? { goal: firstRunGoal.trim() } : {}) });
      await handleProjectCreated(created);
    } catch (cause) {
      setFirstRunError(fieldErrorText(cause));
    } finally {
      setFirstRunBusy(false);
    }
  };

  const retryBootstrap = (): void => {
    void (async () => {
      const merged = await loadProjects();
      if (!merged) return;
      if (!activeSpaceIdRef.current) {
        const target = merged.find((p) => !p.archived) ?? merged[0] ?? null;
        if (target) {
          setActiveSpaceId(target.id);
          writeLastSpaceKey(target.id);
        }
      }
    })();
  };

  // ── derived display values ───────────────────────────────────────────────
  const dataReady = spaceData !== null && spaceData.projectId === activeSpaceId;
  const goalText = dataReady ? spaceData!.detail.goalContent ?? "" : "";
  const goalSummary = goalText.trim()
    ? (goalText.split(/\r?\n/).find((line) => line.trim().length > 0) ?? goalText).trim()
    : "还没有填写目标文档";
  // While the active space's fresh detail is loaded it is authoritative; the projects list row may
  // lag behind one list round-trip after archive/restore.
  const archived = dataReady ? Boolean(spaceData!.detail.archived) : Boolean(currentProject?.archived);
  const paused = currentProject?.classicStatus === "paused";
  const reviewCount = dataReady
    ? spaceData!.outcomes.filter((o) => o.status === "review").length
    : currentProject?.outcomeCounts.review ?? 0;
  const filesBadge = libraryPendingCount ?? null;
  const activeTabIndex = Math.max(0, FIELD_SCENE_TABS.findIndex((t) => t.id === activeLocal.sceneTab));
  const quickSessionInitialBot = (() => {
    const first = activeLocal.commissionDraft?.teamSessionUids[0];
    const session = first ? spaceData?.sessions.find((s) => s.sessionUid === first) : undefined;
    return session?.botId ?? spaceData?.bots[0]?.botId ?? undefined;
  })();

  // ── render: root style helpers ───────────────────────────────────────────
  const styleTag = <style>{FIELD_CSS}</style>;
  const ambient = (
    <div className="sf-field-ambient" aria-hidden="true">
      <img className="sf-field-ambient-img" src={UI_RESHAPE_ART_URLS.studioBg} alt="" />
      <span className="sf-field-ambient-veil" />
    </div>
  );

  // ── render: loading / error bootstrap ────────────────────────────────────
  if (projects === null) {
    return (
      <div className="sf-field-root" data-theme={themeMode} data-testid="sf-field-root" style={rootStyle}>
        {styleTag}
        {ambient}
        {projectsError ? (
          <div className="sf-field-error-panel" role="alert" style={{ marginTop: 40 }}>
            <strong>现场空间没有读取成功</strong>
            <span>{projectsError}</span>
            <div className="sf-field-row">
              <SfButton size="sm" variant="secondary" icon={<SfRefreshIcon size={15} strokeWidth={1.5} />} onClick={retryBootstrap}>
                重试
              </SfButton>
            </div>
          </div>
        ) : (
          <div className="sf-field-loading" style={{ paddingTop: 80 }}>
            <SfLoading variant="block" label="正在读取现场空间…" delayMs={120} />
          </div>
        )}
      </div>
    );
  }

  // ── render: first-run (no project exists yet) ────────────────────────────
  if (projects.length === 0) {
    return (
      <div className="sf-field-root" data-theme={themeMode} data-testid="sf-field-root" style={rootStyle}>
        {styleTag}
        {ambient}
        <section className="sf-field-firstrun" aria-label="创建第一个现场">
          <div className="sf-field-firstrun-card">
            <div className="sf-field-firstrun-art" aria-hidden="true">
              <img src={UI_RESHAPE_ART_URLS.stillLife} alt="" />
            </div>
            <div className="sf-field-firstrun-main">
              <div className="sf-field-presence">
                <span className="sf-field-presence-avatar" aria-hidden="true">
                  <img src={UI_RESHAPE_ART_URLS.sheMaster} alt="" />
                </span>
                <span>超级肥鱼已就位 · 还没有现场</span>
              </div>
              <h1 className="sf-field-firstrun-title">从一句话，做出第一件作品</h1>
              <p className="sf-field-firstrun-sub">
                起个名字、写下目标，剩下的拆解与推进交给伙伴。
              </p>
              <div className="sf-field-step">
                <span className="sf-field-step-num" aria-hidden="true">
                  1
                </span>
                <label className="sf-field-step-label" htmlFor="field-firstrun-name">
                  现场名字
                </label>
                <div className="sf-field-step-control">
                  <SfInput
                    id="field-firstrun-name"
                    aria-label="现场名字"
                    value={firstRunName}
                    maxLength={200}
                    disabled={firstRunBusy}
                    placeholder="比如：第三集短片"
                    onChange={(event) => setFirstRunName(event.target.value)}
                  />
                </div>
              </div>
              <div className="sf-field-step">
                <span className="sf-field-step-num" aria-hidden="true">
                  2
                </span>
                <span className="sf-field-step-label">初始目标</span>
                <div className="sf-field-step-control">
                  <SfTextarea
                    aria-label="初始目标（可选）"
                    value={firstRunGoal}
                    rows={2}
                    maxAutoHeight={140}
                    disabled={firstRunBusy}
                    placeholder="可选：写一句这个现场要达成什么"
                    onChange={(event) => setFirstRunGoal(event.target.value)}
                  />
                </div>
              </div>
              <div className="sf-field-step">
                <span className="sf-field-step-num" aria-hidden="true">
                  3
                </span>
                <span className="sf-field-step-label">创建现场</span>
                <div className="sf-field-step-control">
                  <SfButton
                    id="field-firstrun-submit"
                    variant="primary"
                    loading={firstRunBusy}
                    disabled={firstRunBusy || !firstRunName.trim()}
                    icon={<SfSparkleIcon size={16} strokeWidth={1.5} />}
                    onClick={() => void createFirstProject()}
                  >
                    创建第一个现场
                  </SfButton>
                </div>
              </div>
              {firstRunError ? (
                <div className="sf-field-alert" role="alert" data-testid="field-firstrun-error">
                  {firstRunError}
                </div>
              ) : null}
              <p className="sf-field-muted">名字和目标以后都能在「项目设置」里修改。</p>
            </div>
          </div>
        </section>
      </div>
    );
  }

  // ── render: main space page ──────────────────────────────────────────────
  // 独立短消息：沿用共享 Feedback（portal 到本页 FeedbackLayer，不挤占页面布局；
  // 成功 4.2–12s 自动收起且悬停/聚焦/页面不可见时暂停，warn / 错误由用户关闭；重复消息用 id 重新计时）。
  const feedbackNode = (
    <FeedbackLayer>
      {notice ? (
        <Feedback
          id={notice.key}
          tone={notice.tone === "ok" ? "ok" : notice.tone === "warn" ? "warn" : "danger"}
          message={notice.message}
          onDismiss={() => setNoticeState((prev) => (prev && prev.key === notice.key ? null : prev))}
        />
      ) : null}
    </FeedbackLayer>
  );

  return (
    <div
      className="sf-field-root"
      data-theme={themeMode}
      data-space={activeSpaceId ?? ""}
      data-scene-tab={activeLocal.sceneTab}
      data-testid="sf-field-root"
      style={rootStyle}
    >
      {styleTag}
      {ambient}
      <div className="sf-field-shell">
        <header className="sf-field-head">
          <div className="sf-field-head-main">
            <div className="sf-field-title-row">
              <FieldSpaceTitleSwitcher
                current={currentProject}
                projects={projects}
                onRequestSwitch={requestSwitchSpace}
                onRename={handleRenameSpace}
                onSetArchived={handleSetArchivedSpace}
                onNew={() => setNewProjectOpen(true)}
                onManageAll={() => setSpaceDialogOpen(true)}
                themeStyle={rootStyle}
              />
              <span
                className="sf-field-badge"
                data-tone={archived ? "plain" : paused ? "gold" : "emerald"}
                data-testid="field-project-status-badge"
              >
                {archived ? "已归档" : paused ? "已暂停" : "推进中"}
              </span>
              {goalText.trim() ? (
                <button
                  type="button"
                  className="sf-field-ghostbtn"
                  aria-haspopup="dialog"
                  onClick={() => setGoalDialogOpen(true)}
                >
                  目标
                </button>
              ) : null}
            </div>
            <div className="sf-field-goal-line">
              <span className="sf-field-goal-inline" data-testid="field-goal-summary">
                {goalSummary}
              </span>
            </div>
          </div>
          <div className="sf-field-head-actions">
            <SfButton
              id="field-open-commission"
              size="sm"
              variant="secondary"
              icon={<SfPlusIcon size={16} strokeWidth={1.5} />}
              disabled={!currentProject || !dataReady}
              onClick={openCommission}
            >
              提出成果需求
            </SfButton>
            <button type="button" id="field-go-to-works" className="sf-field-linkbtn" onClick={() => props.onGoWorks?.()}>
              去作品库 →
            </button>
          </div>
        </header>

        <div className="sf-field-lensbar">
          <div className="sf-field-tabs-wrap">
            <div
              className="sf-field-tabs"
              role="tablist"
              aria-label="现场内部视图"
              style={{ "--field-tab-index": activeTabIndex, "--field-tab-count": FIELD_SCENE_TABS.length } as CSSProperties}
              onKeyDown={handleTabKeyDown}
            >
              <span className="sf-field-tab-slider" aria-hidden="true" />
              {FIELD_SCENE_TABS.map((tab) => {
                const selected = activeLocal.sceneTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    id={`field-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`field-panel-${tab.id}`}
                    tabIndex={selected ? 0 : -1}
                    className="sf-field-tab"
                    data-active={selected ? "true" : "false"}
                    onClick={() => switchTab(tab.id)}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
            {reviewCount > 0 || (filesBadge ?? 0) > 0 ? (
              <span className="sf-field-lens-meta" data-testid="field-lens-meta">
                {[
                  reviewCount > 0 ? `待你审片 ${reviewCount}` : "",
                  (filesBadge ?? 0) > 0 ? `待确认资料 ${filesBadge}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            ) : null}
          </div>
        </div>

        {feedbackNode}

        <div className="sf-field-body" ref={scrollRef} onScroll={onBodyScroll} data-testid="field-body">
          {!dataReady ? (
            spaceDataError ? (
              <div className="sf-field-error-panel" role="alert" data-testid="field-space-error">
                <strong>现场内容没有读取成功</strong>
                <span>{spaceDataError}</span>
                <div className="sf-field-row">
                  <SfButton
                    size="sm"
                    variant="secondary"
                    icon={<SfRefreshIcon size={15} strokeWidth={1.5} />}
                    onClick={() => setSpaceReloadToken((value) => value + 1)}
                  >
                    重试
                  </SfButton>
                </div>
              </div>
            ) : (
              <div className="sf-field-loading">
                <SfLoading variant="block" label="正在读取现场内容…" delayMs={120} />
              </div>
            )
          ) : currentProject ? (
            <div
              key={`${activeSpaceId}:${activeLocal.sceneTab}`}
              id={`field-panel-${activeLocal.sceneTab}`}
              role="tabpanel"
              aria-labelledby={`field-tab-${activeLocal.sceneTab}`}
              tabIndex={-1}
              className="sf-field-lens-enter"
            >
              {activeLocal.sceneTab === "active" ? (
                <FieldReviewLens
                  project={currentProject}
                  detail={spaceData!.detail}
                  outcomes={spaceData!.outcomes}
                  sessions={spaceData!.sessions}
                  artifacts={spaceData!.artifacts}
                  keyResults={spaceData!.classic?.keyResults ?? []}
                  local={activeLocal}
                  registry={registry}
                  actions={actions}
                  askReceipts={askReceipts}
                  isActive={active}
                  openSession={props.openSession}
                  onOpenCommission={openCommission}
                  pendingSelection={activeLocal.pendingSelection}
                  missingTarget={activeLocal.missingTarget}
                  focusKr={focusKr}
                  redelivery={activeSpaceId ? redeliveryBySpace[activeSpaceId] ?? null : null}
                  onRedeliveryResult={(outcomeId, remainingSessionUids) => {
                    const sid = activeSpaceId;
                    if (!sid) return;
                    setRedeliveryBySpace((prev) => {
                      const current = prev[sid];
                      if (!current || current.outcomeId !== outcomeId) return prev;
                      if (remainingSessionUids.length === 0) {
                        const next = { ...prev };
                        delete next[sid];
                        return next;
                      }
                      return { ...prev, [sid]: { outcomeId, sessionUids: [...remainingSessionUids] } };
                    });
                  }}
                />
              ) : null}
              {activeLocal.sceneTab === "works" ? (
                <FieldWorksLens
                  project={currentProject}
                  outcomes={spaceData!.outcomes}
                  artifacts={spaceData!.artifacts}
                  registry={registry}
                  actions={actions}
                  isActive={active}
                  onGoWorks={props.onGoWorks}
                  openSession={props.openSession}
                />
              ) : null}
              {activeLocal.sceneTab === "files" ? (
                <FieldLibraryLens
                  projectId={spaceData!.projectId}
                  projectName={currentProject.name}
                  isActive={active}
                  openSession={props.openSession}
                  onOpenCredentials={props.onOpenCredentials}
                  onNotice={setNotice}
                  onPendingCount={setLibraryPendingCount}
                  local={activeLocal}
                  actions={actions}
                  suspendModals={leaveConfirm !== null}
                  focusItemId={activeLocal.libraryFocusItemId ?? null}
                  focusItemTitle={activeLocal.libraryFocusItemTitle ?? null}
                />
              ) : null}
              {activeLocal.sceneTab === "sessions" ? (
                <FieldSessionsPanel
                  project={spaceData!.detail}
                  sessions={spaceData!.sessions}
                  bots={spaceData!.bots}
                  initialBotId={activeLocal.prefillBotId}
                  openSession={props.openSession}
                  onPatchData={(patch) => {
                    setSpaceData((prev) => (prev ? { ...prev, ...patch } : prev));
                  }}
                  actions={actions}
                />
              ) : null}
              {activeLocal.sceneTab === "settings" ? (
                <FieldSettingsLens
                  project={currentProject}
                  detail={spaceData!.detail}
                  sessions={spaceData!.sessions}
                  settings={spaceData!.settings}
                  keyResults={spaceData!.classic?.keyResults ?? []}
                  classicError={spaceData!.classicError ?? null}
                  localGoalDraft={activeLocal.goalDraft}
                  localSettingsDraft={activeLocal.settingsDraft}
                  localAnchor={activeLocal.settingsAnchor}
                  anchorSeq={settingsAnchorSeq}
                  actions={actions}
                  onPatchData={(patch) => {
                    setSpaceData((prev) => (prev ? { ...prev, ...patch } : prev));
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {commissionOpen && dataReady ? (
        <CommissionDialog
          open
          projectId={activeSpaceId ?? spaceData!.projectId}
          projectName={currentProject?.name ?? spaceData?.detail.name ?? ""}
          draft={activeLocal.commissionDraft ?? createCommissionDraft()}
          onDraftChange={handleCommissionDraftChange}
          sessions={spaceData!.sessions}
          adapter={commissionAdapter}
          onSessionsChange={(fresh) => {
            const sid = commissionSpaceIdRef.current ?? activeSpaceIdRef.current;
            if (!sid) return;
            setSpaceData((prev) => (prev && prev.projectId === sid ? { ...prev, sessions: fresh } : prev));
          }}
          onNewSession={openQuickSessionFromCommission}
          onSaved={handleCommissionSaved}
          onDone={handleCommissionDone}
          onClose={closeCommission}
          title="提出成果需求"
          width={780}
          idPrefix="field-commission"
          emptyHint="暂未绑定会话，本次只保存需求记录。"
        />
      ) : null}

      <SfDialog
        open={goalDialogOpen && dataReady}
        title="现场目标"
        subtitle={currentProject?.name}
        layoutKind="reader"
        width={680}
        panelClassName="sf-field-dialog-panel"
        onClose={() => setGoalDialogOpen(false)}
        footer={
          <>
            <SfButton size="sm" variant="ghost" onClick={() => setGoalDialogOpen(false)}>
              关闭
            </SfButton>
            <SfButton
              size="sm"
              variant="secondary"
              onClick={() => {
                setGoalDialogOpen(false);
                actions.guardedPatchLocal({ sceneTab: "settings", settingsAnchor: "goal", goalDraft: goalText });
              }}
            >
              去编辑目标
            </SfButton>
          </>
        }
      >
        <div className="sf-field-goal-dialog-text" data-testid="field-goal-dialog-content">
          {goalText.trim() || "尚未填写目标。"}
        </div>
      </SfDialog>

      {quickSessionOpen && dataReady ? (
        <QuickSessionDialog
          open
          project={spaceData!.detail}
          bots={[...spaceData!.bots]}
          lockToProject
          initialBotId={quickSessionInitialBot}
          onClose={closeQuickSession}
          onSessionCreated={handleQuickSessionCreated}
        />
      ) : null}

      <NewProjectDialog
        open={newProjectOpen}
        onClose={() => setNewProjectOpen(false)}
        onCreated={handleProjectCreated}
      />

      <SpacePickerDialog
        open={spaceDialogOpen}
        projects={projects}
        activeId={activeSpaceId}
        onClose={() => setSpaceDialogOpen(false)}
        onSelect={(id) => {
          setSpaceDialogOpen(false);
          requestSwitchSpace(id);
        }}
        onNew={() => {
          setSpaceDialogOpen(false);
          setNewProjectOpen(true);
        }}
        onRefreshProjects={refreshProjects}
        onNotice={setNotice}
      />

      <LeaveConfirmDialog
        open={leaveConfirm !== null}
        mode={leaveConfirm?.kind === "external" ? "external" : "internal"}
        reason={
          leaveConfirm?.kind === "external"
            ? leaveConfirm.reason
            : leaveConfirm?.kind === "nav"
              ? "正在按链接切换到指定的作品或关键成果。"
              : undefined
        }
        canSave={leaveConfirm !== null && dataForActive !== null && (dirtiness.goalDirty || dirtiness.settingsDirty)}
        busy={leaveBusy}
        error={leaveError}
        onContinue={handleLeaveContinue}
        onDiscard={handleLeaveDiscard}
        onSaveAndLeave={handleLeaveSave}
      />
    </div>
  );
}
