/**
 * `<ProjectIntakeDialog>` — onboarding phase 1 project intake.
 *
 * Selection is a single workspace directory (official picker -> opaque handle) or one existing
 * DSH workspace. Landing performs read-only GETs only; explicit 「创建项目」 runs `/analyze`, and
 * progress comes from `/progress` polling (SfLoading scenes ai / ingest / works), never fake stages.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  type ReactElement,
  type ReactNode,
} from "react";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfSelect } from "../../components/ui/SfSelect.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import type {
  IntakeAnalysisResult,
  IntakeCatalog,
  IntakeCommitResult,
  IntakeDirectoryStatusView,
  IntakeDraftSession,
  IntakeLatestView,
  IntakePickDirectoryResponse,
  IntakeProgressResponse,
  IntakeProgressView,
} from "./types.ts";
import { PROJECT_INTAKE_CSS } from "./styles.ts";

export interface ProjectIntakeDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly apiBase?: string;
  readonly onOpenProject?: (key: string) => void;
  readonly onOpenSession?: (hostSessionId: string) => void;
}

const DEFAULT_API_BASE = "/superfish/api";
const PROGRESS_POLL_MS = 500;
const PARTNER_SCOPE_TIP = "只用已挂载已发布职能的既有伙伴；不新建伙伴、不改职能正文，岗位创建后确认。";
const EMPTY_SESSIONS_HINT = "该目录暂无已记录的对话会话，将按工作区目录创建项目";

function resolveIntakeBase(apiBase?: string): string {
  const raw = (apiBase ?? "").trim();
  if (!raw) return DEFAULT_API_BASE;
  const cleaned = raw.replace(/\/+$/, "");
  return cleaned.endsWith("/superfish/api/v3") ? cleaned.slice(0, -3) : cleaned;
}

class IntakeApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = "REQUEST_FAILED", status = 0) {
    super(message);
    this.name = "IntakeApiError";
    this.code = code;
    this.status = status;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "请求没有完成，请重试。";
}

function errorCode(error: unknown): string {
  return error instanceof IntakeApiError ? error.code : "REQUEST_FAILED";
}

async function apiRequest<T>(
  base: string,
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${base}/onboarding-phase1-project${path}`, {
      method,
      credentials: "same-origin",
      headers: method === "POST" ? { "content-type": "application/json" } : undefined,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  } catch {
    throw new IntakeApiError("网络连接失败，请检查连接后重试。", "NETWORK_ERROR", 0);
  }
  let payload: unknown = null;
  try { payload = await response.json(); } catch { payload = null; }
  const rec = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as { ok?: unknown; data?: unknown; error?: { code?: unknown; message?: unknown } | null }
    : null;
  if (response.ok && rec?.ok === true) return rec.data as T;
  const message = typeof rec?.error?.message === "string" && rec.error.message.trim()
    ? rec.error.message.trim()
    : `请求没有完成（${response.status || "网络异常"}），请重试。`;
  const code = typeof rec?.error?.code === "string" && rec.error.code.trim() ? rec.error.code.trim() : "REQUEST_FAILED";
  throw new IntakeApiError(message, code, response.status || 0);
}

type Phase = "landing" | "analyzing" | "draft" | "committing" | "result";

interface DraftEdit {
  name: string;
  goalText: string;
  selected: Record<string, boolean>;
  bots: Record<string, string>;
}

interface WorkspaceSelection {
  /** Opaque host grant handle — never a path. */
  directoryHandle: string | null;
  /** Safe directory basename shown for display. */
  directoryName: string;
  workspaceId: string | null;
  directoryInfo: IntakeDirectoryStatusView | null;
  directoryInfoLoading: boolean;
}

interface IntakeUiState {
  phase: Phase;
  selection: WorkspaceSelection;
  clientRequestId: string | null;
  latestChecked: boolean;
  catalog: IntakeCatalog | null;
  catalogLoading: boolean;
  catalogError: string | null;
  analysis: IntakeAnalysisResult | null;
  draftEdit: DraftEdit | null;
  result: IntakeCommitResult | null;
  progress: IntakeProgressView | null;
  pickingDirectory: boolean;
  error: { message: string; code?: string } | null;
}

interface StoreEntry {
  state: IntakeUiState;
  listeners: Set<() => void>;
}

const stores = new Map<string, StoreEntry>();
const catalogPending = new Map<string, Promise<void>>();
const latestPending = new Map<string, Promise<void>>();

function emptySelection(): WorkspaceSelection {
  return {
    directoryHandle: null,
    directoryName: "",
    workspaceId: null,
    directoryInfo: null,
    directoryInfoLoading: false,
  };
}

function initialState(): IntakeUiState {
  return {
    phase: "landing",
    selection: emptySelection(),
    clientRequestId: null,
    latestChecked: false,
    catalog: null,
    catalogLoading: false,
    catalogError: null,
    analysis: null,
    draftEdit: null,
    result: null,
    progress: null,
    pickingDirectory: false,
    error: null,
  };
}

function storeFor(base: string): StoreEntry {
  let entry = stores.get(base);
  if (!entry) {
    entry = { state: initialState(), listeners: new Set() };
    stores.set(base, entry);
  }
  return entry;
}

function patchStore(base: string, updater: (state: IntakeUiState) => Partial<IntakeUiState>): void {
  const entry = storeFor(base);
  const patch = updater(entry.state);
  if (!patch || Object.keys(patch).length === 0) return;
  entry.state = { ...entry.state, ...patch };
  for (const listener of [...entry.listeners]) {
    try { listener(); } catch { /* a listener must never break state propagation */ }
  }
}

function newRequestId(): string {
  try {
    const holder = globalThis as { crypto?: { randomUUID?: () => string } };
    if (holder.crypto && typeof holder.crypto.randomUUID === "function") {
      return `intake-${holder.crypto.randomUUID()}`;
    }
  } catch { /* fall through to a time-based id */ }
  return `intake-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function draftEditFrom(analysis: IntakeAnalysisResult): DraftEdit {
  const allowed = new Set(analysis.bots.map((b) => b.botId));
  return {
    name: analysis.draft.name,
    goalText: analysis.draft.goalText,
    selected: Object.fromEntries(analysis.draft.sessions.map((s) => [s.hostSessionId, s.selected !== false])),
    bots: Object.fromEntries(analysis.draft.sessions.map((s) => [
      s.hostSessionId,
      s.botId && allowed.has(s.botId) ? s.botId : "",
    ])),
  };
}

function loadCatalog(base: string): Promise<void> {
  const pending = catalogPending.get(base);
  if (pending) return pending;
  patchStore(base, () => ({ catalogLoading: true, catalogError: null }));
  const run = (async () => {
    try {
      const data = await apiRequest<IntakeCatalog>(base, "/catalog", "GET");
      patchStore(base, () => ({ catalog: data, catalogLoading: false, catalogError: null }));
    } catch (error) {
      patchStore(base, () => ({ catalogLoading: false, catalogError: errorMessage(error) }));
    } finally {
      catalogPending.delete(base);
    }
  })();
  catalogPending.set(base, run);
  return run;
}

function loadDirectoryStatus(base: string, handle: string): Promise<void> {
  patchStore(base, (current) => {
    if (current.selection.directoryHandle !== handle) return {};
    return { selection: { ...current.selection, directoryInfoLoading: true } };
  });
  return (async () => {
    try {
      const data = await apiRequest<IntakeDirectoryStatusView>(
        base,
        `/directory/status?handle=${encodeURIComponent(handle)}`,
        "GET",
      );
      patchStore(base, (current) => {
        if (current.phase !== "landing" || current.selection.directoryHandle !== handle) return {};
        return {
          selection: { ...current.selection, directoryInfo: data, directoryInfoLoading: false },
        };
      });
    } catch (error) {
      patchStore(base, (current) => {
        if (current.phase !== "landing" || current.selection.directoryHandle !== handle) return {};
        return {
          selection: { ...current.selection, directoryInfo: null, directoryInfoLoading: false },
          error: { message: errorMessage(error), code: errorCode(error) },
        };
      });
    }
  })();
}

function loadLatest(base: string): Promise<void> {
  const pending = latestPending.get(base);
  if (pending) return pending;
  const run = (async () => {
    try {
      const data = await apiRequest<IntakeLatestView>(base, "/latest", "GET");
      const latest = data?.latest ?? null;
      patchStore(base, (current) => {
        if (!latest) return { latestChecked: true };
        if (current.phase !== "landing" || current.analysis || current.result || current.clientRequestId) {
          return { latestChecked: true };
        }
        if (latest.status === "analyzing") {
          if (latest.progress?.state === "failed") return { latestChecked: true };
          return {
            latestChecked: true,
            phase: "analyzing",
            clientRequestId: latest.clientRequestId,
            progress: latest.progress ?? null,
            analysis: null,
            draftEdit: null,
            result: null,
            error: null,
          };
        }
        const analysis = latest.analysis;
        if (!analysis) return { latestChecked: true };
        if (latest.status === "committing" && latest.progress?.state !== "failed") {
          return {
            latestChecked: true,
            phase: "committing",
            clientRequestId: latest.clientRequestId,
            progress: latest.progress ?? null,
            analysis,
            draftEdit: draftEditFrom(analysis),
            result: latest.result ?? null,
            error: null,
          };
        }
        const guideWorkspaceId = analysis.guide?.workspaceId ?? null;
        const firstWorkspaceId = (analysis.draft.selectedWorkspaceIds ?? [])
          .find((id) => id && id !== guideWorkspaceId) ?? null;
        const restoredSelection: WorkspaceSelection = {
          ...emptySelection(),
          workspaceId: firstWorkspaceId,
          directoryName: analysis.draft.sourceDirectoryName ?? "",
        };
        const progress = latest.progress ?? null;
        const failedProgressError = progress?.state === "failed"
          ? { message: progress.label || "上次提交未完成，可继续确认创建。", code: "COMMIT_FAILED" }
          : null;
        if (latest.result) {
          return {
            latestChecked: true,
            phase: "result",
            clientRequestId: latest.clientRequestId,
            selection: restoredSelection,
            analysis,
            draftEdit: draftEditFrom(analysis),
            result: latest.result,
            progress,
            error: failedProgressError,
          };
        }
        return {
          latestChecked: true,
          phase: "draft",
          clientRequestId: latest.clientRequestId,
          selection: restoredSelection,
          analysis,
          draftEdit: draftEditFrom(analysis),
          result: null,
          progress,
          error: failedProgressError,
        };
      });
    } catch {
      patchStore(base, () => ({ latestChecked: true }));
    } finally {
      latestPending.delete(base);
    }
  })();
  latestPending.set(base, run);
  return run;
}

async function pickDirectory(base: string): Promise<void> {
  const state = storeFor(base).state;
  if (state.phase !== "landing" || state.pickingDirectory) return;
  patchStore(base, () => ({ pickingDirectory: true, error: null }));
  try {
    const data = await apiRequest<IntakePickDirectoryResponse>(base, "/directory/pick", "POST", {});
    if (data && data.cancelled === true) {
      patchStore(base, () => ({ pickingDirectory: false }));
      return;
    }
    const handle = typeof data?.handle === "string" ? data.handle.trim() : "";
    const name = typeof data?.name === "string" ? data.name.trim() : "";
    if (!handle || !name) {
      patchStore(base, () => ({
        pickingDirectory: false,
        error: { message: "目录选择未返回有效结果，请重试。", code: "DIRECTORY_PICK_FAILED" },
      }));
      return;
    }
    patchStore(base, (current) => {
      if (current.phase !== "landing") return { pickingDirectory: false };
      return {
        pickingDirectory: false,
        selection: {
          ...emptySelection(),
          directoryHandle: handle,
          directoryName: name,
          directoryInfoLoading: true,
        },
        clientRequestId: null,
        error: null,
      };
    });
    void loadDirectoryStatus(base, handle);
  } catch (error) {
    patchStore(base, () => ({
      pickingDirectory: false,
      error: { message: errorMessage(error), code: errorCode(error) },
    }));
  }
}

function selectExistingWorkspace(base: string, workspaceId: string): void {
  const state = storeFor(base).state;
  if (state.phase !== "landing") return;
  patchStore(base, () => ({
    selection: { ...emptySelection(), workspaceId: workspaceId || null },
    clientRequestId: null,
    error: null,
  }));
}

function applyProgressSnapshot(base: string, requestId: string, data: IntakeProgressResponse): void {
  patchStore(base, (current) => {
    if (current.clientRequestId !== requestId) return {};
    if (current.phase !== "analyzing" && current.phase !== "committing") return {};
    const incoming = data.progress ?? current.progress;
    let progress = incoming;
    if (incoming && current.progress
      && typeof incoming.percent === "number" && typeof current.progress.percent === "number") {
      progress = { ...incoming, percent: Math.max(current.progress.percent, incoming.percent) };
    }

    if (progress?.state === "failed") {
      if (current.phase === "analyzing") {
        return {
          phase: "landing",
          progress: null,
          error: { message: progress.label || "归纳未完成，请重试。", code: "ANALYZE_FAILED" },
        };
      }
      const fallbackAnalysis = current.analysis ?? data.analysis ?? null;
      return {
        phase: fallbackAnalysis ? "draft" : "landing",
        analysis: fallbackAnalysis,
        draftEdit: current.draftEdit ?? (fallbackAnalysis ? draftEditFrom(fallbackAnalysis) : null),
        progress: null,
        error: { message: progress.label || "创建未完成，请重试。", code: "COMMIT_FAILED" },
      };
    }

    if (current.phase === "analyzing" && data.analysisReady && data.analysis) {
      return {
        phase: "draft",
        analysis: data.analysis,
        draftEdit: draftEditFrom(data.analysis),
        progress: null,
        error: null,
      };
    }
    if (current.phase === "committing" && data.resultReady && data.result) {
      return {
        phase: "result",
        result: data.result,
        progress: null,
        error: null,
      };
    }
    return { progress };
  });
}

function startAnalyze(base: string): void {
  const state = storeFor(base).state;
  if (state.phase !== "landing") return;
  const { directoryHandle, workspaceId } = state.selection;
  if (!directoryHandle && !workspaceId) {
    patchStore(base, () => ({
      error: { message: "请先选择一个工作区目录。", code: "NO_SESSION_SELECTED" },
    }));
    return;
  }
  const requestId = state.clientRequestId ?? newRequestId();
  patchStore(base, () => ({
    phase: "analyzing",
    clientRequestId: requestId,
    analysis: null,
    draftEdit: null,
    result: null,
    progress: null,
    error: null,
  }));
  const body: Record<string, unknown> = directoryHandle
    ? { clientRequestId: requestId, directoryName: directoryHandle }
    : { clientRequestId: requestId, workspaceId };
  void (async () => {
    try {
      const data = await apiRequest<IntakeAnalysisResult>(base, "/analyze", "POST", body);
      patchStore(base, (current) => {
        if (current.phase !== "analyzing" || current.clientRequestId !== requestId) return {};
        return {
          phase: "draft",
          analysis: data,
          draftEdit: draftEditFrom(data),
          progress: null,
          error: null,
        };
      });
    } catch (error) {
      patchStore(base, (current) => {
        if (current.phase !== "analyzing" || current.clientRequestId !== requestId) return {};
        return {
          phase: "landing",
          progress: null,
          error: { message: errorMessage(error), code: errorCode(error) },
        };
      });
    }
  })();
}

function buildDraftPayload(state: IntakeUiState): {
  name: string;
  goalText: string;
  selectedSessionIds: string[];
  sessionBots: Record<string, string>;
} | null {
  const { draftEdit, analysis } = state;
  if (!draftEdit || !analysis) return null;
  const selectedSessionIds = analysis.draft.sessions
    .filter((s) => draftEdit.selected[s.hostSessionId] !== false)
    .map((s) => s.hostSessionId);
  const sessionBots: Record<string, string> = {};
  for (const sid of selectedSessionIds) sessionBots[sid] = draftEdit.bots[sid] ?? "";
  return { name: draftEdit.name.trim(), goalText: draftEdit.goalText, selectedSessionIds, sessionBots };
}

function startCommit(base: string): void {
  const state = storeFor(base).state;
  if (state.phase === "committing" || state.phase === "analyzing") return;
  if (!state.clientRequestId || !state.analysis) {
    patchStore(base, () => ({ error: { message: "请先完成项目归纳草案。", code: "ANALYSIS_REQUIRED" } }));
    return;
  }
  const requestId = state.clientRequestId;
  const continuingPartial = state.phase === "result"
    && state.result?.status === "partial"
    && state.result.failedSessionCount > 0;
  let body: Record<string, unknown>;
  if (continuingPartial) {
    body = { clientRequestId: requestId };
  } else {
    const payload = buildDraftPayload(state);
    if (!payload) {
      patchStore(base, () => ({ error: { message: "草案内容尚未准备好。", code: "DRAFT_INVALID" } }));
      return;
    }
    if (!payload.name) {
      patchStore(base, () => ({ error: { message: "请填写项目名称。", code: "INVALID_PROJECT_NAME" } }));
      return;
    }
    const allowEmptySessions = state.analysis.draft.sourceKind === "directory"
      || state.analysis.draft.sourceKind === "workspace"
      || state.analysis.draft.sessions.length === 0;
    if (!allowEmptySessions && payload.selectedSessionIds.length === 0) {
      patchStore(base, () => ({ error: { message: "请至少保留一个会话。", code: "NO_SESSION_SELECTED" } }));
      return;
    }
    if (payload.selectedSessionIds.some((sid) => !payload.sessionBots[sid])) {
      patchStore(base, () => ({ error: { message: "请为每个选中的会话选择负责伙伴。", code: "BOT_REQUIRED" } }));
      return;
    }
    body = { clientRequestId: requestId, draft: payload };
  }
  patchStore(base, () => ({ phase: "committing", progress: null, error: null }));
  void (async () => {
    try {
      const data = await apiRequest<IntakeCommitResult>(base, "/commit", "POST", body);
      patchStore(base, (current) => {
        if (current.phase !== "committing" || current.clientRequestId !== requestId) return {};
        return { phase: "result", result: data, progress: null, error: null };
      });
    } catch (error) {
      patchStore(base, (current) => {
        if (current.phase !== "committing" || current.clientRequestId !== requestId) return {};
        const hasAnalysis = Boolean(current.analysis);
        return {
          phase: current.result ? "result" : hasAnalysis ? "draft" : "landing",
          error: { message: errorMessage(error), code: errorCode(error) },
          progress: null,
        };
      });
    }
  })();
}

function resetForNewProject(base: string): void {
  patchStore(base, () => ({
    phase: "landing",
    selection: emptySelection(),
    clientRequestId: null,
    latestChecked: true,
    analysis: null,
    draftEdit: null,
    result: null,
    progress: null,
    error: null,
  }));
  void loadCatalog(base);
}

function backToSelection(base: string): void {
  const handle = storeFor(base).state.selection.directoryHandle;
  patchStore(base, () => ({
    phase: "landing",
    clientRequestId: null,
    analysis: null,
    draftEdit: null,
    result: null,
    progress: null,
    error: null,
  }));
  if (handle) void loadDirectoryStatus(base, handle);
}

function updateDraftEdit(base: string, updater: (edit: DraftEdit) => DraftEdit): void {
  const state = storeFor(base).state;
  if (!state.draftEdit || state.phase !== "draft") return;
  patchStore(base, () => ({ draftEdit: updater(state.draftEdit!) }));
}

function roleLabel(role: string | undefined): string {
  if (role === "pm") return "项目经理";
  if (role === "leader") return "负责人";
  if (role === "worker") return "执行成员";
  return role || "执行成员";
}

function NoticeList({ items, testId, tone }: {
  readonly items: readonly string[];
  readonly testId?: string;
  readonly tone?: "warn";
}): ReactElement | null {
  if (items.length === 0) return null;
  return (
    <ul className={tone === "warn" ? "sf-pi-warn-list" : undefined} data-testid={testId}>
      {items.map((item, idx) => <li key={`${idx}-${item}`}>{item}</li>)}
    </ul>
  );
}

export function ProjectIntakeDialog(props: ProjectIntakeDialogProps): ReactElement | null {
  const { open, onClose, apiBase, onOpenProject, onOpenSession } = props;
  const navigator = useSuperfishNavigator();
  const base = useMemo(() => resolveIntakeBase(apiBase), [apiBase]);
  const [, forceRender] = useReducer((n: number) => n + 1, 0);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const nameId = `sf-pi-name-${uid}`;
  const goalId = `sf-pi-goal-${uid}`;

  useEffect(() => {
    const entry = storeFor(base);
    const listener = () => forceRender();
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); };
  }, [base]);

  useEffect(() => {
    if (!open) return;
    const entry = storeFor(base);
    if (!entry.state.catalog && !entry.state.catalogError && !catalogPending.has(base)) {
      void loadCatalog(base);
    }
    if (!entry.state.latestChecked && !entry.state.analysis && !entry.state.result && !latestPending.has(base)) {
      void loadLatest(base);
    }
  }, [open, base]);

  const state = storeFor(base).state;
  const { phase, catalog, analysis, draftEdit, result, progress } = state;
  const requestId = state.clientRequestId;

  // Poll real server progress every 500ms while an analyzing/committing view is visible.
  // Timer is cleaned up on unmount, close, or phase/request change; reopening resumes via /latest.
  useEffect(() => {
    if (!open || (phase !== "analyzing" && phase !== "committing") || !requestId) return undefined;
    let stopped = false;
    let inFlight = false;
    const tick = async (): Promise<void> => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const data = await apiRequest<IntakeProgressResponse>(
          base,
          `/progress?clientRequestId=${encodeURIComponent(requestId)}`,
          "GET",
        );
        if (!stopped) applyProgressSnapshot(base, requestId, data);
      } catch {
        /* transient progress read failure keeps the real animation steady */
      } finally {
        inFlight = false;
      }
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, PROGRESS_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [base, open, phase, requestId]);

  const openProjectGoal = useCallback((key: string) => {
    if (onOpenProject) onOpenProject(key);
    else navigator.navigate({ type: "project", key, view: "goal" });
    onClose();
  }, [navigator, onClose, onOpenProject]);

  const openProjectMaterials = useCallback((key: string) => {
    navigator.navigate({ type: "project", key, view: "materials" });
    onClose();
  }, [navigator, onClose]);

  const openSession = useCallback((hostSessionId: string) => {
    if (onOpenSession) onOpenSession(hostSessionId);
    else navigator.navigate({ type: "session", sessionId: hostSessionId });
    onClose();
  }, [navigator, onClose, onOpenSession]);

  const openArtifact = useCallback((deliveryId: string) => {
    navigator.navigate({ type: "artifact", artifactId: deliveryId });
    onClose();
  }, [navigator, onClose]);

  // ── Landing content ────────────────────────────────────────────────────
  const selectableWorkspaces = (catalog?.workspaces ?? []).filter((ws) => !ws.isGuide);
  const selectedWorkspace = state.selection.workspaceId
    ? selectableWorkspaces.find((ws) => ws.id === state.selection.workspaceId) ?? null
    : null;
  const selectedWorkspaceSessions = selectedWorkspace
    ? (catalog?.sessions ?? []).filter((s) => s.workspaceId === selectedWorkspace.id)
    : [];
  const directoryInfo = state.selection.directoryInfo;
  const hasSelection = Boolean(state.selection.directoryHandle || selectedWorkspace);

  const landingContent: ReactNode = (
    <>
      {state.catalogError && (
        <div className="sf-pi-alert" role="alert" data-testid="intake-catalog-error">
          <span>{state.catalogError}</span>
          <SfButton size="sm" variant="secondary" onClick={() => void loadCatalog(base)}>重新读取</SfButton>
        </div>
      )}
      {catalogPending.has(base) || state.catalogLoading ? (
        <div className="sf-pi-loading-block" data-testid="intake-catalog-loading">
          <SfLoading variant="block" scene="works" rotateTips label="正在读取工作区列表…" />
        </div>
      ) : !catalog ? (
        !state.catalogError && (
          <div className="sf-pi-loading-block">
            <SfLoading variant="block" scene="works" rotateTips label="正在准备工作区列表…" />
          </div>
        )
      ) : (
        <>
          <div className="sf-pi-section sf-pi-section-soft">
            <p className="sf-pi-lead">
              {catalog.guide
                ? "新手指引会话已就绪，可继续创建项目。"
                : "选定工作区后点创建项目开始归纳；现在不会创建会话、不会调用模型、不会扫描。"}
            </p>
            <p className="sf-pi-note" data-testid="intake-model-availability">{catalog.modelNote}</p>
            <NoticeList items={catalog.warnings} tone="warn" testId="intake-catalog-warnings" />
            {catalog.empty && (
              <div className="sf-pi-empty" data-testid="intake-empty">
                还没有可选的 DSH 工作区或会话；也可直接选择本地工作区目录创建项目。
              </div>
            )}
          </div>

          <div className="sf-pi-section">
            <h3>选择工作区</h3>
            <div className="sf-pi-picker-row">
              <SfButton
                variant="primary"
                data-testid="intake-pick-directory"
                disabled={state.pickingDirectory}
                onClick={() => void pickDirectory(base)}
              >
                {state.pickingDirectory ? "正在打开选择窗口…" : "选择工作区目录"}
              </SfButton>
              {state.selection.directoryHandle && (
                <SfButton
                  variant="secondary"
                  data-testid="intake-repick-directory"
                  disabled={state.pickingDirectory}
                  onClick={() => void pickDirectory(base)}
                >
                  重新选择
                </SfButton>
              )}
            </div>

            {state.selection.directoryHandle && (
              <div className="sf-pi-selected-box" data-testid="intake-directory-selected">
                <div className="sf-pi-selected-head">
                  <span className="sf-pi-badge">已选目录</span>
                  <span className="sf-pi-directory-title" data-testid="intake-directory-name">
                    {state.selection.directoryName}
                  </span>
                </div>
                <p className="sf-pi-note" data-testid="intake-directory-status">
                  {state.selection.directoryInfoLoading && !directoryInfo
                    ? "正在核对目录状态…"
                    : directoryInfo
                      ? `${directoryInfo.registered ? "已关联工作区" : "尚未登记工作区"} · 会话 ${directoryInfo.sessionCount} 个`
                      : "目录状态待核对，创建时将重新解析"}
                </p>
                {directoryInfo && !directoryInfo.registered && (
                  <p className="sf-pi-note">创建时会将该目录登记为 DSH 工作区并绑定为主目录。</p>
                )}
                {directoryInfo?.registered && directoryInfo.workspaceTitle && (
                  <p className="sf-pi-note">关联工作区：{directoryInfo.workspaceTitle}</p>
                )}
                {directoryInfo && directoryInfo.sessionCount === 0 && (
                  <p className="sf-pi-note" data-testid="intake-directory-empty-sessions">
                    {EMPTY_SESSIONS_HINT}
                  </p>
                )}
                {directoryInfo && directoryInfo.sessions.length > 0 && (
                  <details className="sf-pi-details" data-testid="intake-directory-sessions">
                    <summary>{`查看该目录下的会话 · ${directoryInfo.sessions.length} 个`}</summary>
                    <ul className="sf-pi-session-list">
                      {directoryInfo.sessions.map((s) => <li key={s.hostSessionId}>{s.title}</li>)}
                    </ul>
                  </details>
                )}
              </div>
            )}

            <div className="sf-pi-divider-label">或选择已有工作区</div>
            <div className="sf-pi-field">
              <SfSelect
                ariaLabel="选择已有工作区"
                value={selectedWorkspace?.id ?? ""}
                options={selectableWorkspaces.map((ws) => ({
                  value: ws.id,
                  label: ws.title,
                  hint: `${ws.sessionIds.length} 个会话`,
                }))}
                placeholder="请选择已有工作区"
                emptyText="没有可选的已有工作区"
                onChange={(id) => selectExistingWorkspace(base, id)}
              />
            </div>

            {selectedWorkspace && (
              <div className="sf-pi-selected-box" data-testid="intake-workspace-selected">
                <div className="sf-pi-selected-head">
                  <span className="sf-pi-badge">已选工作区</span>
                  <span className="sf-pi-directory-title">{selectedWorkspace.title}</span>
                </div>
                <p className="sf-pi-note" data-testid="intake-workspace-session-count">
                  {`已有会话 ${selectedWorkspaceSessions.length} 个，默认全部纳入分析`}
                </p>
                {selectedWorkspaceSessions.length === 0 ? (
                  <p className="sf-pi-note" data-testid="intake-workspace-empty-sessions">
                    {EMPTY_SESSIONS_HINT}
                  </p>
                ) : (
                  <details className="sf-pi-details" data-testid="intake-workspace-sessions">
                    <summary>{`查看该工作区的会话 · ${selectedWorkspaceSessions.length} 个`}</summary>
                    <ul className="sf-pi-session-list">
                      {selectedWorkspaceSessions.map((s) => <li key={s.hostSessionId}>{s.title}</li>)}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </div>

          <div className="sf-pi-section">
            <h3>负责伙伴与岗位</h3>
            <p
              className="sf-pi-hint"
              title={PARTNER_SCOPE_TIP}
              data-sf-tip={PARTNER_SCOPE_TIP}
            >
              只从既有伙伴与已挂载职能中选择
            </p>
            {catalog.bots.length === 0 ? (
              <div className="sf-pi-empty">没有读取到可用的既有伙伴与已挂载职能，请先在伙伴页确认。</div>
            ) : (
              <ul>
                {catalog.bots.map((bot) => (
                  <li key={bot.botId}>
                    <strong>{bot.name}</strong>
                    {bot.isFlagship ? "（旗舰）" : ""}
                    {" · 已挂载职能："}
                    {bot.mountedFunctions.map((f) => f.name).join("、")}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </>
  );

  // ── Draft content ──────────────────────────────────────────────────────
  const draftContent: ReactNode = analysis && draftEdit ? (
    <>
      <div className="sf-pi-section">
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <h3>项目草案</h3>
          <span className="sf-pi-badge" data-testid="intake-mode">
            {analysis.mode === "model" ? "模型归纳" : "本地规则草案"}
          </span>
        </div>
        <p className="sf-pi-note" data-testid="intake-model-note">{analysis.modelNote}</p>
        <NoticeList items={analysis.warnings} tone="warn" testId="intake-analysis-warnings" />
        {analysis.guide && (
          <p className="sf-pi-note">新手指引会话已准备：{analysis.guide.title}（仅用于指引，不会加入项目。）</p>
        )}
      </div>

      <div className="sf-pi-section">
        <h3>项目名称与目标</h3>
        <div className="sf-pi-field">
          <label htmlFor={nameId}>项目名称</label>
          <input
            id={nameId}
            className="sf-pi-input"
            type="text"
            value={draftEdit.name}
            maxLength={120}
            onChange={(e) => updateDraftEdit(base, (edit) => ({ ...edit, name: e.target.value }))}
          />
        </div>
        <div className="sf-pi-field">
          <label htmlFor={goalId}>项目目标</label>
          <textarea
            id={goalId}
            className="sf-pi-textarea"
            value={draftEdit.goalText}
            maxLength={2000}
            placeholder="一句话说明这个项目要拿到什么结果"
            onChange={(e) => updateDraftEdit(base, (edit) => ({ ...edit, goalText: e.target.value }))}
          />
        </div>
      </div>

      <div className="sf-pi-section">
        <h3>会话与负责伙伴</h3>
        {analysis.draft.sessions.length === 0 ? (
          <>
            <div className="sf-pi-empty" data-testid="intake-draft-no-sessions">
              {EMPTY_SESSIONS_HINT}
            </div>
            <NoticeList items={analysis.draft.pendingFollowUps} testId="intake-draft-pending" />
          </>
        ) : (
          <>
            <p className="sf-pi-hint">可取消不想加入的会话；每个会话需指定一位既有伙伴。</p>
            {analysis.bots.length === 0 && (
              <div className="sf-pi-alert" role="alert">
                没有可用的既有伙伴与已挂载职能，请先在伙伴页确认后再创建。
              </div>
            )}
            {analysis.draft.sessions.map((session: IntakeDraftSession, idx: number) => {
              const sid = session.hostSessionId;
              const checked = draftEdit.selected[sid] !== false;
              const botValue = draftEdit.bots[sid] && analysis.bots.some((b) => b.botId === draftEdit.bots[sid])
                ? draftEdit.bots[sid]
                : "";
              const selectId = `sf-pi-bot-${uid}-${idx}`;
              return (
                <div className="sf-pi-session-card" key={sid} data-testid={`intake-draft-session-${sid}`}>
                  <div className="sf-pi-session-head">
                    <label className="sf-pi-choice" data-checked={checked}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => updateDraftEdit(base, (edit) => ({
                          ...edit,
                          selected: { ...edit.selected, [sid]: !checked },
                        }))}
                        aria-label={`选择会话 ${session.title}`}
                      />
                      <span className="sf-pi-choice-text">
                        <span className="sf-pi-choice-title">{session.title}</span>
                        <span className="sf-pi-choice-meta">已纳入本次归纳</span>
                      </span>
                    </label>
                    <div className="sf-pi-session-bot">
                      <label className="sf-pi-label" htmlFor={selectId}>负责伙伴</label>
                      <select
                        id={selectId}
                        className="sf-pi-select"
                        value={botValue}
                        disabled={!checked}
                        data-testid={`intake-bot-${sid}`}
                        onChange={(e) => updateDraftEdit(base, (edit) => ({
                          ...edit,
                          bots: { ...edit.bots, [sid]: e.target.value },
                        }))}
                      >
                        <option value="">请选择负责伙伴</option>
                        {analysis.bots.map((bot) => (
                          <option key={bot.botId} value={bot.botId}>
                            {bot.name}{bot.isFlagship ? "（旗舰）" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  {session.reason && <p className="sf-pi-muted">归纳说明：{session.reason}</p>}
                </div>
              );
            })}
          </>
        )}
        {analysis.draft.uncertainties.length > 0 && (
          <div>
            <h3>不确定项与待确认内容</h3>
            <NoticeList items={analysis.draft.uncertainties} testId="intake-uncertainties" />
          </div>
        )}
        <p className="sf-pi-note">
          归纳时已核对：资料 {analysis.draft.evidence.materials.length} 份、成果记录 {analysis.draft.evidence.outcomes.length} 条、快照 {analysis.draft.evidence.snapshots.length} 个。仅作归纳依据。
        </p>
      </div>
    </>
  ) : null;

  // ── Result content ─────────────────────────────────────────────────────
  const resultContent: ReactNode = result ? (
    <>
      <div className="sf-pi-section">
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <h3>{result.status === "partial" ? "项目已创建，部分会话待补齐" : "项目已创建"}</h3>
          <span className="sf-pi-badge" data-testid="intake-result-status">
            {result.status === "partial" ? "部分完成" : "已完成"}
          </span>
        </div>
        <p className="sf-pi-lead" data-testid="intake-result-project">
          {result.project.name} · 项目标识：{result.project.key}
        </p>
        <div className="sf-pi-metrics">
          <div className="sf-pi-metric">
            <span className="sf-pi-metric-value">{result.sessionCount}</span>
            <span className="sf-pi-metric-label">已绑定会话</span>
          </div>
          <div className="sf-pi-metric">
            <span className="sf-pi-metric-value">{result.materialsCount}</span>
            <span className="sf-pi-metric-label">项目资料</span>
          </div>
          <div className="sf-pi-metric">
            <span className="sf-pi-metric-value">{result.outcomesCount}</span>
            <span className="sf-pi-metric-label">成果记录</span>
          </div>
          <div className="sf-pi-metric">
            <span className="sf-pi-metric-value">{result.snapshotsCount}</span>
            <span className="sf-pi-metric-label">成果快照</span>
          </div>
        </div>
        {result.warnings.length > 0 && (
          <div>
            <h3>警告</h3>
            <NoticeList items={result.warnings} tone="warn" testId="intake-result-warnings" />
          </div>
        )}
        {result.pendingFollowUps.length > 0 && (
          <div>
            <h3>未完成项</h3>
            <NoticeList items={result.pendingFollowUps} testId="intake-pending" />
          </div>
        )}
      </div>

      <div className="sf-pi-section">
        <h3>会话</h3>
        {result.sessions.length === 0 ? (
          <div className="sf-pi-empty">还没有绑定任何会话，可在上方继续补齐。</div>
        ) : (
          result.sessions.map((session) => (
            <div className="sf-pi-row" key={session.hostSessionId}>
              <div className="sf-pi-row-main">
                <span className="sf-pi-row-title">{session.title || session.hostSessionId}</span>
                <span className="sf-pi-row-meta">
                  {session.status === "bound"
                    ? `已绑定 · 负责伙伴：${session.botName || "未命名"} · 岗位：${roleLabel(session.role)}`
                    : `未完成：${session.error?.message || "会话绑定未完成，可继续补齐。"}`}
                </span>
              </div>
              {session.status === "bound" && (
                <SfButton
                  size="sm"
                  variant="secondary"
                  data-testid={`intake-open-session-${session.hostSessionId}`}
                  onClick={() => openSession(session.hostSessionId)}
                >
                  打开会话
                </SfButton>
              )}
            </div>
          ))
        )}
      </div>

      {result.artifacts.length > 0 && (
        <div className="sf-pi-section">
          <h3>具体成果</h3>
          {result.artifacts.map((artifact) => (
            <div className="sf-pi-row" key={artifact.deliveryId}>
              <div className="sf-pi-row-main">
                <span className="sf-pi-row-title">{artifact.title}</span>
                <span className="sf-pi-row-meta">
                  {artifact.outcomeName} · {artifact.kind}
                  {artifact.hasSnapshot ? " · 已有快照" : " · 暂无快照"}
                </span>
              </div>
              <SfButton
                size="sm"
                variant="secondary"
                data-testid={`intake-open-artifact-${artifact.deliveryId}`}
                onClick={() => openArtifact(artifact.deliveryId)}
              >
                打开成果
              </SfButton>
            </div>
          ))}
        </div>
      )}
    </>
  ) : null;

  const errorBanner = state.error ? (
    <div className="sf-pi-alert" role="alert" data-testid="intake-error">
      <span>{state.error.message}</span>
    </div>
  ) : null;

  let footer: ReactNode;
  if (phase === "landing") {
    footer = (
      <div className="sf-pi-footer">
        <div className="sf-pi-footer-left">
          <span className="sf-pi-hint">
            {state.selection.directoryHandle
              ? `已选目录：${state.selection.directoryName}`
              : selectedWorkspace
                ? `已选工作区：${selectedWorkspace.title}`
                : "请选择一个工作区目录"}
          </span>
        </div>
        <SfButton variant="ghost" onClick={onClose}>关闭</SfButton>
        <SfButton
          variant="primary"
          data-testid="intake-create"
          disabled={!hasSelection || state.pickingDirectory}
          onClick={() => startAnalyze(base)}
        >
          创建项目
        </SfButton>
      </div>
    );
  } else if (phase === "analyzing") {
    footer = (
      <div className="sf-pi-footer">
        <div className="sf-pi-footer-left">
          <span className="sf-pi-hint">后台继续归纳，可关闭窗口。</span>
        </div>
        <SfButton variant="ghost" onClick={onClose}>关闭</SfButton>
      </div>
    );
  } else if (phase === "draft") {
    footer = (
      <div className="sf-pi-footer">
        <div className="sf-pi-footer-left">
          <SfButton variant="ghost" onClick={() => backToSelection(base)}>返回修改选择</SfButton>
        </div>
        <SfButton variant="ghost" onClick={onClose}>关闭</SfButton>
        <SfButton variant="primary" data-testid="intake-commit" onClick={() => startCommit(base)}>
          确认创建项目
        </SfButton>
      </div>
    );
  } else if (phase === "committing") {
    footer = (
      <div className="sf-pi-footer">
        <div className="sf-pi-footer-left">
          <span className="sf-pi-hint">正在提交，可关闭窗口稍后查看。</span>
        </div>
        <SfButton variant="ghost" onClick={onClose}>关闭</SfButton>
      </div>
    );
  } else {
    const partial = result?.status === "partial" && (result.failedSessionCount ?? 0) > 0;
    const projectKey = result?.project.key ?? "";
    footer = (
      <div className="sf-pi-footer">
        <div className="sf-pi-footer-left">
          <SfButton variant="ghost" data-testid="intake-new" onClick={() => resetForNewProject(base)}>
            再创建一个项目
          </SfButton>
        </div>
        <SfButton variant="ghost" onClick={onClose}>关闭</SfButton>
        <SfButton
          variant="secondary"
          data-testid="intake-open-materials"
          disabled={!projectKey}
          onClick={() => openProjectMaterials(projectKey)}
        >
          打开项目资料
        </SfButton>
        {partial ? (
          <SfButton variant="primary" data-testid="intake-continue" onClick={() => startCommit(base)}>
            继续补齐未完成会话
          </SfButton>
        ) : (
          <SfButton
            variant="primary"
            data-testid="intake-open-goal"
            disabled={!projectKey}
            onClick={() => openProjectGoal(projectKey)}
          >
            打开项目目标
          </SfButton>
        )}
      </div>
    );
  }

  return (
    <SfDialog
      open={open}
      onClose={() => onClose()}
      title="创建项目"
      subtitle="从单个工作区目录整理成 SuperFish 项目"
      width={960}
      data-testid="project-intake-dialog"
      footer={footer}
    >
      <style>{PROJECT_INTAKE_CSS}</style>
      <div className="sf-pi-root">
        {errorBanner}
        {phase === "landing" && landingContent}
        {phase === "analyzing" && (
          <div className="sf-pi-section" data-testid="intake-analyzing">
            <SfLoading
              variant="block"
              scene="ai"
              rotateTips
              label={progress?.label ?? "正在分析工作区…"}
              percent={progress?.percent ?? null}
              testId="intake-analyzing-loading"
            />
          </div>
        )}
        {phase === "draft" && draftContent}
        {phase === "committing" && (
          <div className="sf-pi-section" data-testid="intake-committing">
            <SfLoading
              variant="block"
              scene="ingest"
              rotateTips
              label={progress?.label ?? "正在创建项目…"}
              percent={progress?.percent ?? null}
              testId="intake-committing-loading"
            />
            <p className="sf-pi-note">项目名称：{draftEdit?.name || analysis?.draft.name || "未命名项目"}</p>
          </div>
        )}
        {phase === "result" && resultContent}
      </div>
    </SfDialog>
  );
}
