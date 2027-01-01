/**
 * `<ProjectIntakeDialog>` — onboarding phase 1 project intake.
 *
 * Landing screen lists real DSH workspaces/sessions read-only. Only an explicit
 * click on 「创建项目」 starts guide-session preparation, reading selected real
 * content and drafting. Closing the dialog never cancels background work; the
 * request state lives in a module store so reopening restores draft or result.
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
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import type {
  IntakeAnalysisResult,
  IntakeCatalog,
  IntakeCommitResult,
  IntakeDraftSession,
  IntakeLatestView,
  IntakeStageState,
  IntakeStageView,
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

interface IntakeUiState {
  phase: Phase;
  selection: { workspaceIds: string[]; sessionIds: string[] };
  clientRequestId: string | null;
  /** Whether the read-only `/latest` recovery lookup already ran for this store. */
  latestChecked: boolean;
  catalog: IntakeCatalog | null;
  catalogLoading: boolean;
  catalogError: string | null;
  analysis: IntakeAnalysisResult | null;
  draftEdit: DraftEdit | null;
  result: IntakeCommitResult | null;
  error: { message: string; code?: string } | null;
  notice: string | null;
}

interface StoreEntry {
  state: IntakeUiState;
  listeners: Set<() => void>;
}

const stores = new Map<string, StoreEntry>();
const catalogPending = new Map<string, Promise<void>>();
const latestPending = new Map<string, Promise<void>>();

function initialState(): IntakeUiState {
  return {
    phase: "landing",
    selection: { workspaceIds: [], sessionIds: [] },
    clientRequestId: null,
    latestChecked: false,
    catalog: null,
    catalogLoading: false,
    catalogError: null,
    analysis: null,
    draftEdit: null,
    result: null,
    error: null,
    notice: null,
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
  entry.state = { ...entry.state, ...updater(entry.state) };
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

/**
 * Read-only recovery of the last persisted draft/result (`GET /latest`).
 * Never starts analyze/commit/model work; only applies while the store is still on a clean landing.
 */
function loadLatest(base: string): Promise<void> {
  const pending = latestPending.get(base);
  if (pending) return pending;
  const run = (async () => {
    try {
      const data = await apiRequest<IntakeLatestView>(base, "/latest", "GET");
      const latest = data?.latest ?? null;
      patchStore(base, (current) => {
        if (!latest || !latest.analysis) return { latestChecked: true };
        if (current.phase !== "landing" || current.analysis || current.result || current.clientRequestId) {
          return { latestChecked: true };
        }
        const analysis = latest.analysis;
        const restoredSelection = {
          workspaceIds: [...(analysis.draft.selectedWorkspaceIds ?? [])],
          sessionIds: [...(analysis.draft.selectedSessionIds ?? [])],
        };
        if (latest.result) {
          return {
            latestChecked: true,
            phase: "result",
            clientRequestId: latest.clientRequestId,
            selection: restoredSelection,
            analysis,
            draftEdit: draftEditFrom(analysis),
            result: latest.result,
            error: null,
            notice: null,
          };
        }
        if (latest.status === "draft") {
          return {
            latestChecked: true,
            phase: "draft",
            clientRequestId: latest.clientRequestId,
            selection: restoredSelection,
            analysis,
            draftEdit: draftEditFrom(analysis),
            result: null,
            error: null,
            notice: null,
          };
        }
        return { latestChecked: true };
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

function startAnalyze(base: string): void {
  const state = storeFor(base).state;
  if (state.phase !== "landing") return;
  const { workspaceIds, sessionIds } = state.selection;
  if (workspaceIds.length === 0 && sessionIds.length === 0) {
    patchStore(base, () => ({
      error: { message: "请先选择至少一个工作区或会话。", code: "NO_SESSION_SELECTED" },
      notice: null,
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
    error: null,
    notice: "正在读取所选会话并生成草案，可关闭窗口，完成后重开会保留结果。",
  }));
  void (async () => {
    try {
      const data = await apiRequest<IntakeAnalysisResult>(base, "/analyze", "POST", {
        clientRequestId: requestId,
        workspaceIds,
        sessionIds,
      });
      patchStore(base, () => ({
        phase: "draft",
        analysis: data,
        draftEdit: draftEditFrom(data),
        error: null,
        notice: null,
      }));
    } catch (error) {
      patchStore(base, () => ({
        phase: "landing",
        error: { message: errorMessage(error), code: errorCode(error) },
        notice: null,
      }));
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
    patchStore(base, () => ({ error: { message: "请先完成项目归纳草案。", code: "ANALYSIS_REQUIRED" }, notice: null }));
    return;
  }
  const continuingPartial = state.phase === "result"
    && state.result?.status === "partial"
    && state.result.failedSessionCount > 0;
  let body: Record<string, unknown>;
  if (continuingPartial) {
    body = { clientRequestId: state.clientRequestId };
  } else {
    const payload = buildDraftPayload(state);
    if (!payload) {
      patchStore(base, () => ({ error: { message: "草案内容尚未准备好。", code: "DRAFT_INVALID" }, notice: null }));
      return;
    }
    if (!payload.name) {
      patchStore(base, () => ({ error: { message: "请填写项目名称。", code: "INVALID_PROJECT_NAME" }, notice: null }));
      return;
    }
    if (payload.selectedSessionIds.length === 0) {
      patchStore(base, () => ({ error: { message: "请至少保留一个会话。", code: "NO_SESSION_SELECTED" }, notice: null }));
      return;
    }
    if (payload.selectedSessionIds.some((sid) => !payload.sessionBots[sid])) {
      patchStore(base, () => ({ error: { message: "请为每个选中的会话选择负责伙伴。", code: "BOT_REQUIRED" }, notice: null }));
      return;
    }
    body = { clientRequestId: state.clientRequestId, draft: payload };
  }
  patchStore(base, () => ({
    phase: "committing",
    error: null,
    notice: "正在正式创建项目并绑定所选会话，可关闭窗口，完成后重开会保留结果。",
  }));
  void (async () => {
    try {
      const data = await apiRequest<IntakeCommitResult>(base, "/commit", "POST", body);
      patchStore(base, () => ({ phase: "result", result: data, error: null, notice: null }));
    } catch (error) {
      patchStore(base, (current) => ({
        phase: current.result ? "result" : "draft",
        error: { message: errorMessage(error), code: errorCode(error) },
        notice: null,
      }));
    }
  })();
}

function resetForNewProject(base: string): void {
  patchStore(base, () => ({
    phase: "landing",
    selection: { workspaceIds: [], sessionIds: [] },
    clientRequestId: null,
    latestChecked: true,
    analysis: null,
    draftEdit: null,
    result: null,
    error: null,
    notice: null,
  }));
  void loadCatalog(base);
}

function backToSelection(base: string): void {
  patchStore(base, () => ({
    phase: "landing",
    clientRequestId: null,
    analysis: null,
    draftEdit: null,
    result: null,
    error: null,
    notice: null,
  }));
}

function toggleWorkspaceSelection(base: string, id: string): void {
  const state = storeFor(base).state;
  if (state.phase !== "landing") return;
  const has = state.selection.workspaceIds.includes(id);
  const workspaceIds = has
    ? state.selection.workspaceIds.filter((x) => x !== id)
    : [...state.selection.workspaceIds, id];
  patchStore(base, () => ({
    selection: { ...state.selection, workspaceIds },
    clientRequestId: null,
    error: null,
  }));
}

function toggleSessionSelection(base: string, id: string): void {
  const state = storeFor(base).state;
  if (state.phase !== "landing") return;
  const has = state.selection.sessionIds.includes(id);
  const sessionIds = has
    ? state.selection.sessionIds.filter((x) => x !== id)
    : [...state.selection.sessionIds, id];
  patchStore(base, () => ({
    selection: { ...state.selection, sessionIds },
    clientRequestId: null,
    error: null,
  }));
}

function updateDraftEdit(base: string, updater: (edit: DraftEdit) => DraftEdit): void {
  const state = storeFor(base).state;
  if (!state.draftEdit || state.phase !== "draft") return;
  patchStore(base, () => ({ draftEdit: updater(state.draftEdit!), error: null }));
}

function transientStages(phase: Phase): readonly IntakeStageView[] {
  const labels: Array<[IntakeStageView["key"], string]> = [
    ["read", "读取"],
    ["analyze", "分析"],
    ["draft", "草案"],
    ["commit", "提交"],
    ["result", "结果"],
  ];
  const states: IntakeStageState[] = phase === "analyzing"
    ? ["running", "running", "pending", "pending", "pending"]
    : phase === "committing"
      ? ["done", "done", "done", "running", "pending"]
      : ["pending", "pending", "pending", "pending", "pending"];
  return labels.map(([key, label], idx) => ({ key, label, state: states[idx]! }));
}

function stagesFor(state: IntakeUiState): readonly IntakeStageView[] {
  if (state.phase === "result" && state.result?.stages?.length) return state.result.stages;
  if (state.phase === "draft" && state.analysis?.stages?.length) return state.analysis.stages;
  return transientStages(state.phase);
}

function roleLabel(role: string | undefined): string {
  if (role === "pm") return "项目经理";
  if (role === "leader") return "负责人";
  if (role === "worker") return "执行成员";
  return role || "执行成员";
}

function StageStrip({ stages }: { readonly stages: readonly IntakeStageView[] }): ReactElement {
  return (
    <div className="sf-pi-stages" aria-label="项目创建进度">
      {stages.map((stage, idx) => (
        <span
          key={stage.key}
          className="sf-pi-stage"
          data-state={stage.state}
          data-testid={`intake-stage-${stage.key}`}
          title={stage.detail}
        >
          <span className="sf-pi-stage-num">{idx + 1}</span>
          <span>{stage.label}</span>
          <span className="sf-pi-muted">
            {stage.state === "running" ? "进行中" : stage.state === "done" ? "已完成" : stage.state === "failed" ? "未完成" : "待开始"}
          </span>
        </span>
      ))}
    </div>
  );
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
  const { phase, catalog, analysis, draftEdit, result } = state;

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

  const stages = stagesFor(state);

  // ── Landing content ────────────────────────────────────────────────────
  const workspaceSelected = (id: string): boolean => state.selection.workspaceIds.includes(id);
  const sessionChecked = (sid: string, workspaceId: string | null): boolean =>
    state.selection.sessionIds.includes(sid)
    || (workspaceId !== null && state.selection.workspaceIds.includes(workspaceId));
  const selectedSessionCount = catalog
    ? catalog.sessions.filter((s) => sessionChecked(s.hostSessionId, s.workspaceId)).length
    : 0;

  const landingContent: ReactNode = (
    <>
      {state.catalogError && (
        <div className="sf-pi-alert" role="alert" data-testid="intake-catalog-error">
          <span>{state.catalogError}</span>
          <SfButton size="sm" variant="secondary" onClick={() => void loadCatalog(base)}>重新读取</SfButton>
        </div>
      )}
      {catalogPending.has(base) || state.catalogLoading ? (
        <div className="sf-pi-loading" role="status">正在读取工作区与会话列表…</div>
      ) : !catalog ? (
        !state.catalogError && <div className="sf-pi-loading" role="status">正在准备项目创建入口…</div>
      ) : (
        <>
          <div className="sf-pi-section sf-pi-section-soft">
            <p className="sf-pi-lead">
              {catalog.guide
                ? "新手指引会话已就绪，可继续创建项目；这次不会重复创建指引会话。"
                : "点击下方「创建项目」后，才会准备新手指引会话并开始读取所选内容；现在不会创建会话、不会调用模型、不会扫描。"}
            </p>
            <p className="sf-pi-note" data-testid="intake-model-availability">{catalog.modelNote}</p>
            <NoticeList items={catalog.warnings} tone="warn" testId="intake-catalog-warnings" />
            {catalog.empty && (
              <div className="sf-pi-empty" data-testid="intake-empty">
                还没有可选的 DSH 工作区或会话。先在 DSH 里开始一段对话，再回来创建项目。
              </div>
            )}
            {catalog.guide && (
              <p className="sf-pi-note">
                新手指引工作区：{catalog.guide.workspaceTitle}（这是专用的指引会话，不会当作项目内容，也不会被绑定到项目。）
              </p>
            )}
          </div>

          <div className="sf-pi-section">
            <h3>选择工作区（可多选）</h3>
            <p className="sf-pi-hint">选中的工作区会包含其下所有可读取的主会话；也可以只在下方挑选具体会话。</p>
            {catalog.workspaces.length === 0 ? (
              <div className="sf-pi-empty">还没有可选的 DSH 工作区。</div>
            ) : (
              <div className="sf-pi-grid">
                {catalog.workspaces.map((ws) => {
                  const checked = workspaceSelected(ws.id);
                  return (
                    <label
                      key={ws.id}
                      className="sf-pi-choice"
                      data-checked={checked}
                      data-testid={`intake-workspace-${ws.id}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleWorkspaceSelection(base, ws.id)}
                        aria-label={`选择工作区 ${ws.title}`}
                      />
                      <span className="sf-pi-choice-text">
                        <span className="sf-pi-choice-title">{ws.title}</span>
                        <span className="sf-pi-choice-meta">{ws.path || "位置暂不可读"}</span>
                        <span className="sf-pi-choice-meta">{ws.sessionIds.length} 个会话</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="sf-pi-section">
            <h3>选择会话（可多选）</h3>
            {catalog.sessions.length === 0 ? (
              <div className="sf-pi-empty">还没有可选的 DSH 会话。先在 DSH 里开始一段对话，再回来创建项目。</div>
            ) : (
              <div className="sf-pi-choice-list">
                {catalog.sessions.map((session) => {
                  const impliedByWorkspace = session.workspaceId !== null && workspaceSelected(session.workspaceId);
                  const checked = sessionChecked(session.hostSessionId, session.workspaceId);
                  return (
                    <label
                      key={session.hostSessionId}
                      className="sf-pi-choice"
                      data-checked={checked}
                      data-disabled={impliedByWorkspace}
                      data-testid={`intake-session-${session.hostSessionId}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={impliedByWorkspace}
                        onChange={() => toggleSessionSelection(base, session.hostSessionId)}
                        aria-label={`选择会话 ${session.title}`}
                      />
                      <span className="sf-pi-choice-text">
                        <span className="sf-pi-choice-title">{session.title}</span>
                        <span className="sf-pi-choice-meta">
                          {session.cwd || "未记录目录"}
                          {session.updatedAt ? ` · 更新于 ${session.updatedAt}` : ""}
                          {impliedByWorkspace ? " · 已由所选工作区包含" : ""}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="sf-pi-section">
            <h3>负责伙伴与岗位</h3>
            <p className="sf-pi-hint">
              归纳与创建时，负责伙伴只能从下面这些既有伙伴与已挂载职能中选择；不会新造伙伴、修改职能正文或发布职能。
              默认建议使用旗舰伙伴；项目经理在创建后由你确认，若要把另一位现任项目经理的会话设为项目经理，需要明确确认交接。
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
        {analysis.mode === "local_rules" && (
          <p className="sf-pi-note">模型不可用或输出未通过安全校验时，使用本地规则草案并明确标注，不伪造模型成功。</p>
        )}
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
        <p className="sf-pi-hint">
          可取消不想加入的会话；每个会话要指定一位既有伙伴。会话先以执行成员身份加入，项目经理在创建后确认。
        </p>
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
                    <span className="sf-pi-choice-meta">{session.cwd || sid}</span>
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
        {analysis.draft.uncertainties.length > 0 && (
          <div>
            <h3>不确定项与待确认内容</h3>
            <NoticeList items={analysis.draft.uncertainties} testId="intake-uncertainties" />
          </div>
        )}
        <p className="sf-pi-note">
          归纳时已核对：资料 {analysis.draft.evidence.materials.length} 份、成果记录 {analysis.draft.evidence.outcomes.length} 条、快照 {analysis.draft.evidence.snapshots.length} 个。这些仅作归纳依据，不会自动关联到新项目。
        </p>
      </div>
    </>
  ) : null;

  // ── Committing content ─────────────────────────────────────────────────
  const committingContent: ReactNode = (
    <div className="sf-pi-section">
      <h3>正在创建项目并绑定会话</h3>
      <p className="sf-pi-lead">正式创建项目与绑定会话在后台继续；可以关闭窗口，完成后重新打开会保留结果。</p>
      <p className="sf-pi-note">项目名称：{draftEdit?.name || analysis?.draft.name || "未命名项目"}</p>
    </div>
  );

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
                <span className="sf-pi-row-meta">会话标识：{session.hostSessionId}</span>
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
            {catalog
              ? `已选 ${state.selection.workspaceIds.length} 个工作区、${selectedSessionCount} 个会话`
              : "先读取可选的工作区与会话"}
          </span>
        </div>
        <SfButton variant="ghost" onClick={onClose}>关闭</SfButton>
        <SfButton
          variant="primary"
          data-testid="intake-create"
          disabled={!catalog || catalog.empty || catalogPending.has(base) || state.catalogLoading}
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
          <span className="sf-pi-hint">可关闭窗口，后台继续归纳，重开不会丢失结果。</span>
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
          <span className="sf-pi-hint">正在提交，可关闭窗口，重开可查看结果。</span>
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
      subtitle="把已有的 DSH 工作区与会话整理成一个 SuperFish 项目"
      width={960}
      data-testid="project-intake-dialog"
      footer={footer}
    >
      <style>{PROJECT_INTAKE_CSS}</style>
      <div className="sf-pi-root">
        <StageStrip stages={stages} />
        {state.notice && phase !== "draft" && phase !== "result" && (
          <p className="sf-pi-note" role="status">{state.notice}</p>
        )}
        {errorBanner}
        {phase === "landing" && landingContent}
        {phase === "analyzing" && (
          <div className="sf-pi-section">
            <h3>正在归纳所选内容</h3>
            <p className="sf-pi-lead">
              正在读取所选工作区与会话，并生成项目名称、目标、会话分工与不确定项的草案。完成后会显示可编辑草案。
            </p>
            <p className="sf-pi-note">模型不可用时会明确改用本地规则草案，不会静默切换到其他模型。</p>
          </div>
        )}
        {phase === "draft" && draftContent}
        {phase === "committing" && committingContent}
        {phase === "result" && resultContent}
      </div>
    </SfDialog>
  );
}
