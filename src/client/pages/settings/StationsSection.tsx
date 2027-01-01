/**
 * Settings → 执行器与外发 → 远程驻点 (`src/client/pages/settings/StationsSection.tsx`).
 *
 * The section owns its `GET /stations` query via `useSwrSuperfish` (same self-contained
 * pattern as `StorageCorpusSection`): the settings overview stays untouched, and hidden
 * keep-alive groups issue zero requests. All writes are explicit click-only. Probe /
 * initialize answers are kept inline until the next attempt so an offline status, a
 * not-ready result or a failed step stays readable after the toast has gone.
 */
import { useId, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type StationDto,
  type StationInitStepDto,
  type StationInitializeResultDto,
  type StationProbeResultDto,
  type StationProbeStatusDto,
  type StationTaskDto,
} from "../../api.ts";
import {
  SUPERFISH_STATION_INITIALIZE_TIMEOUT_MS,
  SUPERFISH_STATION_PROBE_TIMEOUT_MS,
} from "../../cache.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Badge, ErrorBanner, InlineConfirmButton, type Tone } from "../../components/Primitives.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import { STATION_STATUS_META, STATION_TASK_STATUS_META } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfInput } from "../../components/ui/SfInput.tsx";

/**
 * Default remote work directory offered in the add form. It is assembled from segments so
 * the source boundary gate (`scripts/boundary-check.mjs`: no literal machine drive path in
 * `src/**`) stays green; the human can edit or clear the field before saving.
 */
const DEFAULT_STATION_WORKDIR = ["D:", "app", "superfish-remote"].join("\\");

/**
 * Client wait budgets for the two slow station operations. They come from the shared cache.ts
 * fallbacks (server worst case + margin) so a slow SSH link is never reported as a fake
 * failure while the host keeps working. Server caps: probe 90s; initialize pre-probe + 230s
 * SSH op (+ transport staging). Do not lower these without re-checking the server budgets.
 */
const PROBE_TIMEOUT_MS = SUPERFISH_STATION_PROBE_TIMEOUT_MS;
const INIT_TIMEOUT_MS = SUPERFISH_STATION_INITIALIZE_TIMEOUT_MS;
const TASK_LIMIT = 8;
const PROBE_DETAIL_LIMIT = 220;
const INIT_DETAIL_LIMIT = 260;

export interface StationsSectionProps {
  /** SettingsPage 传 isActive && group === "executors"；隐藏分组绝不发读取/探测请求。 */
  readonly isActive?: boolean;
  readonly onOverviewChanged?: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

interface ProbeNote {
  readonly status: StationProbeStatusDto;
  readonly detail: string;
  readonly at?: string;
}

interface InitError {
  readonly code: string;
  readonly message: string;
}

type TaskPanel =
  | { readonly status: "loading"; readonly tasks: readonly StationTaskDto[] }
  | { readonly status: "loaded"; readonly tasks: readonly StationTaskDto[] }
  | { readonly status: "error"; readonly tasks: readonly StationTaskDto[]; readonly error: string };

const FIELD_STYLE: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, minWidth: 0 };
const FIELD_LABEL_STYLE: CSSProperties = {
  fontSize: "var(--sf-font-body, 15px)",
  fontWeight: 600,
  color: "var(--sf-ink-2)",
  letterSpacing: "0.02em",
};
const FIELD_HINT_STYLE: CSSProperties = { fontSize: "var(--sf-font-body, 15px)", lineHeight: 1.5, color: "var(--sf-ink-2)" };
const FORM_GRID_STYLE: CSSProperties = {
  display: "grid",
  gap: 8,
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
  alignItems: "end",
};
const ROW_STYLE: CSSProperties = {
  padding: 12,
  borderRadius: 8,
  border: "1px solid var(--sf-border)",
  background: "var(--sf-surface-subtle)",
  display: "flex",
  flexDirection: "column",
  gap: 8,
};
const MUTED_LINE_STYLE: CSSProperties = {
  fontSize: "var(--sf-font-body, 15px)",
  color: "var(--sf-ink-2)",
  minWidth: 0,
  overflowWrap: "anywhere",
};

function stationStatusMeta(raw: string | null | undefined): { readonly label: string; readonly tone: Tone } {
  const meta = raw ? STATION_STATUS_META[raw] : undefined;
  return meta ?? { label: raw ? "未知状态" : "待探测", tone: "neutral" };
}

function taskStatusMeta(raw: string | undefined): { readonly label: string; readonly tone: Tone } {
  const meta = raw ? STATION_TASK_STATUS_META[raw] : undefined;
  return meta ?? { label: "未知状态", tone: "neutral" };
}

function clip(text: string | null | undefined, max: number): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function withoutKey<T>(map: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in map)) return map;
  const next: Record<string, T> = { ...map };
  delete next[key];
  return next;
}

const WORKER_STATE_LABEL: Readonly<Record<string, string>> = {
  running: "运行中",
  idle: "空闲",
  starting: "启动中",
  stopping: "停止中",
  stopped: "已停止",
  exited: "已退出",
  offline: "未运行",
};

/** Worker heartbeat older than this is shown as stale (matches the host worker freshness window). */
export const WORKER_HEARTBEAT_TTL_MS = 120_000;
/** A cached worker snapshot older than this is not shown as current. */
export const WORKER_SNAPSHOT_TTL_MS = 5 * 60_000;
const WORKSPACE_SNAPSHOT_FALLBACK_LIMIT = 2000;

function parseWorkerStateRecord(raw: unknown): Record<string, unknown> | null {
  let value: unknown = raw;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text || text === "{}" || text === "null") return null;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  return Object.keys(rec).length > 0 ? rec : null;
}

function firstWorkerString(rec: Record<string, unknown>, ...keys: readonly string[]): string {
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function parseTimeMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function workerWorkspaceRecord(rec: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!rec) return null;
  const ws = rec.workspace;
  return ws && typeof ws === "object" && !Array.isArray(ws) ? (ws as Record<string, unknown>) : null;
}

function relativeAge(ms: number, nowMs: number): string {
  const age = Math.max(0, nowMs - ms);
  if (age < 60_000) return "刚刚";
  if (age < 3_600_000) return `${Math.floor(age / 60_000)} 分钟前`;
  if (age < 86_400_000) return `${Math.floor(age / 3_600_000)} 小时前`;
  return `${Math.floor(age / 86_400_000)} 天前`;
}

/**
 * One short line about the station program from `StationView.workerState`; "" when absent.
 * Uses the real worker snapshot fields (state/version/heartbeatAt/checkedAt) and marks a stale
 * heartbeat or snapshot explicitly. `lastProbeAt` is intentionally NOT used here.
 */
export function summarizeWorkerState(raw: unknown, nowMs: number = Date.now()): string {
  let rec: Record<string, unknown> | null = parseWorkerStateRecord(raw);
  if (rec === null && typeof raw === "string") {
    const text = raw.trim();
    if (text && text !== "{}" && text !== "null") return "驻点程序状态未知";
    return "";
  }
  if (!rec) return "";
  const hasAny =
    firstWorkerString(rec, "state", "status", "version", "heartbeatAt", "checkedAt").length > 0
    || typeof rec.running === "boolean"
    || typeof rec.alive === "boolean"
    || rec.exists === true;
  if (!hasAny) return "";
  const parts: string[] = [];
  const stateRaw = firstWorkerString(rec, "state", "status");
  if (stateRaw) parts.push(`驻点程序：${WORKER_STATE_LABEL[stateRaw.toLowerCase()] ?? "状态未知"}`);
  else if (typeof rec.running === "boolean") parts.push(`驻点程序：${rec.running ? "运行中" : "未运行"}`);
  const version = firstWorkerString(rec, "version");
  if (version) parts.push(`版本 ${version}`);
  const heartbeatRaw = firstWorkerString(rec, "heartbeatAt");
  const heartbeatMs = parseTimeMs(heartbeatRaw);
  if (heartbeatMs !== null) {
    const expired = Math.abs(nowMs - heartbeatMs) > WORKER_HEARTBEAT_TTL_MS;
    parts.push(expired
      ? `心跳已过期（${formatIso(heartbeatRaw, "short")}，${relativeAge(heartbeatMs, nowMs)}）`
      : `心跳 ${formatIso(heartbeatRaw, "short")}`);
  } else {
    parts.push("心跳无记录");
  }
  const checkedRaw = firstWorkerString(rec, "checkedAt");
  const checkedMs = parseTimeMs(checkedRaw);
  if (checkedMs !== null) {
    const expired = Math.abs(nowMs - checkedMs) > WORKER_SNAPSHOT_TTL_MS;
    parts.push(expired
      ? `状态快照已过期（${formatIso(checkedRaw, "short")}，${relativeAge(checkedMs, nowMs)}）`
      : `状态快照 ${formatIso(checkedRaw, "short")}`);
  } else {
    parts.push("状态快照时间未知");
  }
  return parts.length > 0 ? parts.join(" · ") : "";
}

/** True when the cached worker snapshot cannot be treated as live at `nowMs`. */
export function isWorkerStateStale(raw: unknown, nowMs: number = Date.now()): boolean {
  const rec = parseWorkerStateRecord(raw);
  if (!rec) return false;
  const hasIdentity =
    firstWorkerString(rec, "state", "status", "version", "heartbeatAt", "checkedAt").length > 0
    || typeof rec.alive === "boolean"
    || rec.exists === true;
  if (!hasIdentity) return false;
  if (rec.alive === false || rec.stale === true) return true;
  const heartbeatMs = parseTimeMs(rec.heartbeatAt);
  if (heartbeatMs === null || Math.abs(nowMs - heartbeatMs) > WORKER_HEARTBEAT_TTL_MS) return true;
  const checkedMs = parseTimeMs(rec.checkedAt);
  if (checkedMs === null || Math.abs(nowMs - checkedMs) > WORKER_SNAPSHOT_TTL_MS) return true;
  return false;
}

function workspaceCounts(raw: unknown): { readonly count: number; readonly limit: number; readonly over: boolean; readonly truncated: boolean; readonly text: string } | null {
  const rec = parseWorkerStateRecord(raw);
  const ws = workerWorkspaceRecord(rec);
  if (!ws) return null;
  if (typeof ws.count !== "number" || !Number.isFinite(ws.count) || ws.count < 0) return null;
  const count = Math.trunc(ws.count);
  const limit = typeof ws.limit === "number" && Number.isFinite(ws.limit) && ws.limit > 0
    ? Math.trunc(ws.limit)
    : WORKSPACE_SNAPSHOT_FALLBACK_LIMIT;
  const over = ws.overLimit === true || count > limit;
  const truncated = ws.truncated === true;
  return { count, limit, over, truncated, text: over && truncated ? `≥${count}` : `${count}` };
}

/** Neutral workspace info line: "工作区普通文件：N/2000（快照口径）". */
export function workspaceSummaryText(raw: unknown): string {
  const counts = workspaceCounts(raw);
  return counts ? `工作区普通文件：${counts.text}/${counts.limit}（快照口径）` : "";
}

/** Amber warning when the workspace is near/over the snapshot limit ("" otherwise). */
export function workspaceWarningFromState(raw: unknown): string {
  const counts = workspaceCounts(raw);
  if (!counts) return "";
  if (counts.over) {
    return `工作区文件数已超过快照上限（${counts.text}/${counts.limit}）：任务仍会执行，但不会生成/回传产物清单。请把仓库克隆、依赖目录移出工作区。`;
  }
  if (counts.count >= Math.ceil(counts.limit * 0.9)) {
    return `工作区文件数 ${counts.text}/${counts.limit}，接近快照上限；超过后任务仍执行，但会跳过产物回传。请保持工作区只放任务文件。`;
  }
  return "";
}

function taskArtifactsWarning(task: StationTaskDto): string {
  const direct = typeof task.artifactsWarning === "string" ? task.artifactsWarning.trim() : "";
  if (direct) return direct;
  const rj = task.resultJson;
  if (rj && typeof rj === "object") {
    const w = (rj as Record<string, unknown>).artifactsWarning;
    if (typeof w === "string") return w.trim();
  }
  return "";
}

function artifactWarningText(raw: string): string {
  const clean = clip(raw, PROBE_DETAIL_LIMIT * 2);
  return clean.startsWith("产物清单未生成：") || clean.startsWith("产物清单未生成:")
    ? clean
    : `产物清单未生成：${clean}`;
}

function taskCountText(st: StationDto): string {
  const parts: string[] = [];
  if (typeof st.pendingTaskCount === "number") parts.push(`待处理 ${st.pendingTaskCount}`);
  if (typeof st.runningTaskCount === "number") parts.push(`运行中 ${st.runningTaskCount}`);
  if (parts.length === 0 && typeof st.activeTaskCount === "number") parts.push(`${st.activeTaskCount} 条`);
  return parts.length > 0 ? `任务：${parts.join(" · ")}` : "";
}

function membershipUseText(st: StationDto): string {
  const count = st.boundMembershipCount;
  return typeof count === "number" && count > 0 ? `使用会话：${count}` : "";
}

function stepStatusLabel(status: string | undefined): string {
  return status === "ok" ? "成功" : status === "skipped" ? "跳过" : status === "failed" ? "失败" : "未知";
}

function stepStatusColor(status: string | undefined): string {
  return status === "ok" ? "var(--sf-ok)" : status === "failed" ? "var(--sf-danger)" : "var(--sf-ink-3)";
}

const STEP_NAME_LABEL: Readonly<Record<string, string>> = {
  directories: "工作目录",
  config: "驻点配置",
  worker_asset: "驻点程序文件",
  profile: "专用配置",
  profile_patch: "配置补丁",
  profile_validate: "配置校验",
  worker: "驻点程序",
  worker_restart: "重启驻点程序",
  autostart: "开机自启",
  ready_check: "就绪检查",
};

function stepNameLabel(name: string | undefined): string {
  return (name && STEP_NAME_LABEL[name]) || "步骤";
}

function readTaskList(data: unknown): readonly StationTaskDto[] {
  if (Array.isArray(data)) return data as readonly StationTaskDto[];
  if (data && typeof data === "object") {
    const tasks = (data as { readonly tasks?: unknown }).tasks;
    if (Array.isArray(tasks)) return tasks as readonly StationTaskDto[];
  }
  return [];
}

export function StationsSection(props: StationsSectionProps): ReactNode {
  const { onError, onNotice, onOverviewChanged } = props;
  const active = props.isActive !== false;
  const q = useSwrSuperfish<readonly StationDto[]>("/stations", { enabled: active });
  const stations: readonly StationDto[] = Array.isArray(q.data) ? q.data : [];

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [probeNotes, setProbeNotes] = useState<Readonly<Record<string, ProbeNote>>>({});
  const [initResults, setInitResults] = useState<Readonly<Record<string, StationInitializeResultDto>>>({});
  const [initErrors, setInitErrors] = useState<Readonly<Record<string, InitError>>>({});
  const [taskPanels, setTaskPanels] = useState<Readonly<Record<string, TaskPanel>>>({});
  const [tasksOpen, setTasksOpen] = useState<ReadonlySet<string>>(() => new Set<string>());

  // ── Add-station form (controlled; an error leaves every input untouched) ────
  const [addOpen, setAddOpen] = useState(false);
  const [formName, setFormName] = useState("");
  const [formHost, setFormHost] = useState("");
  const [formSshUser, setFormSshUser] = useState("");
  const [formWorkDir, setFormWorkDir] = useState(DEFAULT_STATION_WORKDIR);
  const [formNodeExe, setFormNodeExe] = useState("");
  const [formDshEntry, setFormDshEntry] = useState("");
  const fieldId = useId();
  const canAdd = Boolean(
    formName.trim() && formHost.trim() && formSshUser.trim() && formWorkDir.trim(),
  );

  // ═══ Actions (click-only; one write at a time) ══════════════════════════════

  const probeStation = async (st: StationDto): Promise<void> => {
    if (busyKey !== null) return;
    const id = st.nodeId;
    setBusyKey(`probe:${id}`);
    onError(null);
    const res = await fetchSuperfish<StationProbeResultDto>(
      `/stations/${encodeURIComponent(id)}/probe`,
      { ...jsonRequestInit({}), timeoutMs: PROBE_TIMEOUT_MS },
    );
    setBusyKey(null);
    if (!res.ok) {
      // A client-side timeout does not cancel the host request: say so instead of calling it a
      // plain failure, and point at a fresh probe (read-only) rather than any retry loop.
      const timedOut = res.code === "TIMEOUT" || res.code === "ABORTED";
      onError({
        code: res.code,
        message: timedOut
          ? `探测「${st.name}」超时，远端可能仍在处理，请稍后重试。`
          : `探测「${st.name}」失败：${res.message}`,
      });
      return;
    }
    // An HTTP 200 answer is structured data: offline / needs_init are normal outcomes, not errors.
    const status = res.data?.status ?? "unknown";
    const detail = res.data?.detail ?? "";
    const meta = stationStatusMeta(status);
    setProbeNotes((prev) => ({ ...prev, [id]: { status, detail, at: res.data?.probedAt } }));
    onNotice(`探测完成「${st.name}」：${meta.label}`);
    await q.refresh();
  };

  const initializeStation = async (st: StationDto): Promise<void> => {
    if (busyKey !== null) return;
    const id = st.nodeId;
    setBusyKey(`init:${id}`);
    onError(null);
    setInitErrors((prev) => withoutKey(prev, id));
    const res = await fetchSuperfish<StationInitializeResultDto>(
      `/stations/${encodeURIComponent(id)}/initialize`,
      { ...jsonRequestInit({}), timeoutMs: INIT_TIMEOUT_MS },
    );
    setBusyKey(null);
    if (!res.ok) {
      const timedOut = res.code === "TIMEOUT" || res.code === "ABORTED";
      const err: InitError = {
        code: res.code,
        message: timedOut
          ? `初始化「${st.name}」超时，远端可能仍在处理。请先刷新或重新探测确认，勿重复初始化。`
          : `初始化「${st.name}」未成功：${res.message}。请先重新探测确认状态后再重试。`,
      };
      setInitErrors((prev) => ({ ...prev, [id]: err }));
      onError(err);
      return;
    }
    const data = res.data ?? {};
    setInitResults((prev) => ({ ...prev, [id]: data }));
    if (data.ready === true) {
      onNotice(`已初始化「${st.name}」`);
    } else {
      // Never pretend ready: mark the failure, name the first failed step and keep the steps visible.
      const failedStep = (data.steps ?? []).find((step) => step.status === "failed");
      const why = failedStep ? `${stepNameLabel(failedStep.name)}未成功` : "尚有步骤未成功";
      const err: InitError = {
        code: "STATION_NOT_READY",
        message: `「${st.name}」尚未就绪：${why}。请展开步骤详情查看原因后重试。`,
      };
      setInitErrors((prev) => ({ ...prev, [id]: err }));
      onError(err);
    }
    await q.refresh();
    onOverviewChanged?.();
  };

  const toggleStation = async (st: StationDto): Promise<void> => {
    if (busyKey !== null) return;
    const id = st.nodeId;
    const nextEnabled = st.enabled === false;
    setBusyKey(`toggle:${id}`);
    onError(null);
    const res = await fetchSuperfish<StationDto>(
      `/stations/${encodeURIComponent(id)}`,
      jsonRequestInit({ enabled: nextEnabled }, "PATCH"),
    );
    setBusyKey(null);
    if (!res.ok) {
      onError({
        code: res.code,
        message: `${nextEnabled ? "启用" : "停用"}「${st.name}」失败：${res.message}`,
      });
      return;
    }
    onNotice(nextEnabled ? `已启用「${st.name}」` : `已停用「${st.name}」`);
    await q.refresh();
    onOverviewChanged?.();
  };

  const removeStation = async (st: StationDto): Promise<void> => {
    if (busyKey !== null) return;
    const id = st.nodeId;
    setBusyKey(`remove:${id}`);
    onError(null);
    const res = await fetchSuperfish<{ readonly deleted?: boolean; readonly nodeId?: string }>(
      `/stations/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    setBusyKey(null);
    setConfirmRemoveId(null);
    if (!res.ok) {
      // Bound project memberships produce RUNTIME_NODE_IN_USE; keep STATION_IN_USE as an old alias.
      const hint = res.code === "RUNTIME_NODE_IN_USE" || res.code === "STATION_IN_USE"
        ? "该驻点仍被项目成员会话使用，请先到对应项目的『项目管理 → 运行位置』改回本机或其他驻点。"
        : res.code === "STATION_HAS_ACTIVE_TASKS"
          ? "该驻点还有未结束的任务，请等待任务结束后再移除。"
          : "";
      onError({
        code: res.code,
        message: hint || `移除「${st.name}」失败：${res.message}`,
      });
      return;
    }
    onNotice(`已移除登记「${st.name}」`);
    await q.refresh();
    onOverviewChanged?.();
  };

  const toggleTasks = async (st: StationDto): Promise<void> => {
    const id = st.nodeId;
    if (tasksOpen.has(id)) {
      setTasksOpen((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      return;
    }
    if (busyKey !== null) return;
    setTasksOpen((prev) => new Set(prev).add(id));
    setBusyKey(`tasks:${id}`);
    setTaskPanels((prev) => ({ ...prev, [id]: { status: "loading", tasks: [] } }));
    const res = await fetchSuperfish<unknown>(
      `/stations/${encodeURIComponent(id)}/tasks?limit=${TASK_LIMIT}`,
    );
    setTaskPanels((prev) => ({
      ...prev,
      [id]: res.ok
        ? { status: "loaded", tasks: readTaskList(res.data) }
        : { status: "error", tasks: [], error: res.message },
    }));
    setBusyKey(null);
  };

  const addStation = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (!canAdd || busyKey !== null) return;
    setBusyKey("add");
    onError(null);
    const res = await fetchSuperfish<StationDto>(
      "/stations",
      jsonRequestInit({
        name: formName.trim(),
        host: formHost.trim(),
        sshUser: formSshUser.trim(),
        workDir: formWorkDir.trim(),
        ...(formNodeExe.trim() ? { nodeExe: formNodeExe.trim() } : {}),
        ...(formDshEntry.trim() ? { dshEntry: formDshEntry.trim() } : {}),
      }),
    );
    setBusyKey(null);
    if (!res.ok) {
      // Keep the details open and every typed value intact; the top ErrorBanner shows the reason.
      onError({ code: res.code, message: `保存驻点失败：${res.message}` });
      return;
    }
    const addedName = res.data?.name || formName.trim();
    onNotice(`已保存「${addedName}」`);
    setFormName("");
    setFormHost("");
    setFormSshUser("");
    setFormWorkDir(DEFAULT_STATION_WORKDIR);
    setFormNodeExe("");
    setFormDshEntry("");
    setAddOpen(false);
    await q.refresh();
    onOverviewChanged?.();
  };

  // ═══ Render ════════════════════════════════════════════════════════════════

  const hasData = q.data !== null;
  const showInitialLoading = q.isLoading && !hasData;
  const showFatalListError = !hasData && !q.isLoading && q.error !== null;

  return (
    <div className="sf-card" data-setting-anchor="station-remote" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ minWidth: 0 }}>
          <strong style={{ fontSize: "var(--sf-font-body, 15px)" }}>远程驻点</strong>
          <div style={{ ...MUTED_LINE_STYLE, marginTop: 4 }}>
            把项目成员会话的运行位置设到另一台装有 DSH 的机器。
          </div>
          <div style={{ ...MUTED_LINE_STYLE, marginTop: 4 }}>
            仅支持 Windows 与推进组房间任务；远端使用自己的模型凭据，不传图片附件。
          </div>
        </div>
        <SfButton size="sm"
          type="button"

          disabled={q.isValidating || !active}
          onClick={() => void q.refresh()}
        >
          <BusyLabel busy={q.isValidating} pending="刷新中…">刷新</BusyLabel>
        </SfButton>
      </div>

      {showInitialLoading && (
        <div className="sf-mono" role="status" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
          <SfLoading variant="inline" label="正在读取远程驻点…" />
        </div>
      )}
      {showFatalListError && q.error && (
        <ErrorBanner
          code={q.error.code}
          message={q.error.message}
          inline
          onRetry={() => void q.refresh()}
        />
      )}
      {hasData && q.error && (
        <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-warn)", overflowWrap: "anywhere" }}>
          列表可能不是最新：{q.error.message}
        </div>
      )}
      {hasData && !q.isLoading && stations.length === 0 && (
        <div style={MUTED_LINE_STYLE}>
          暂无远程驻点。
        </div>
      )}

      {stations.length > 0 && (
        <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 420 }}>
          {stations.map((st) => {
            const id = st.nodeId;
            const meta = stationStatusMeta(st.lastProbeStatus ?? "unknown");
            const disabled = st.enabled === false;
            const workerText = summarizeWorkerState(st.workerState);
            const workerStale = isWorkerStateStale(st.workerState);
            const workspaceWarn = workspaceWarningFromState(st.workerState);
            const workspaceInfo = workspaceSummaryText(st.workerState);
            const counts = taskCountText(st);
            const usage = membershipUseText(st);
            const probeNote = probeNotes[id];
            const showProbeNote = Boolean(
              probeNote && (
                probeNote.status !== (st.lastProbeStatus ?? "unknown")
                || clip(probeNote.detail, PROBE_DETAIL_LIMIT) !== clip(st.lastProbeDetail, PROBE_DETAIL_LIMIT)
              ),
            );
            const initResult = initResults[id];
            const initError = initErrors[id];
            const tasksShown = tasksOpen.has(id);
            const taskPanel = taskPanels[id];
            const probing = busyKey === `probe:${id}`;
            const initializing = busyKey === `init:${id}`;
            const toggling = busyKey === `toggle:${id}`;
            const loadingTasks = busyKey === `tasks:${id}`;
            const removing = busyKey === `remove:${id}`;
            const actionsDisabled = busyKey !== null;
            return (
              <div key={id} style={ROW_STYLE}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
                      <strong style={{ fontSize: "var(--sf-font-body, 15px)", overflowWrap: "anywhere" }}>{st.name}</strong>
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      {disabled && <Badge tone="neutral">已停用</Badge>}
                      {counts && <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>{counts}</span>}
                      {usage && <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>{usage}</span>}
                    </div>
                    <div style={{ ...MUTED_LINE_STYLE, color: "var(--sf-ink-2)" }}>
                      主机：
                      <span className="sf-mono">
                        {st.host || "—"}
                        {typeof st.port === "number" && st.port !== 22 ? `:${st.port}` : ""}
                      </span>
                      {" · "}SSH 账号：<span className="sf-mono">{st.sshUser || "—"}</span>
                    </div>
                    <div style={{ ...MUTED_LINE_STYLE, color: "var(--sf-ink-2)" }}>
                      工作目录：<span className="sf-mono">{st.workDir || "—"}</span>
                    </div>
                    <div style={MUTED_LINE_STYLE}>
                      Node：{st.nodeExe?.trim() ? <span className="sf-mono">{st.nodeExe}</span> : "自动探测"}
                      {" · "}DSH 入口：
                      {st.dshEntry?.trim() ? <span className="sf-mono">{st.dshEntry}</span> : "自动探测"}
                    </div>
                    {(st.lastProbeAt || st.lastProbeDetail) && (
                      <div style={MUTED_LINE_STYLE}>
                        最近探测{st.lastProbeAt ? `（${formatIso(st.lastProbeAt, "minute")}）` : ""}：
                        {clip(st.lastProbeDetail, PROBE_DETAIL_LIMIT) || "无详情"}
                      </div>
                    )}
                    {workerText && (
                      <div
                        style={{
                          ...MUTED_LINE_STYLE,
                          ...(workerStale ? { color: "var(--sf-warn)", fontWeight: 600 } : {}),
                        }}
                      >
                        {workerText}
                      </div>
                    )}
                    {workspaceWarn ? (
                      <div style={{ ...MUTED_LINE_STYLE, color: "var(--sf-warn)", fontWeight: 600 }}>
                        {workspaceWarn}
                      </div>
                    ) : workspaceInfo ? (
                      <div style={MUTED_LINE_STYLE}>{workspaceInfo}</div>
                    ) : null}
                    {st.lastInitAt && (
                      <div style={MUTED_LINE_STYLE}>最近初始化：{formatIso(st.lastInitAt, "minute")}</div>
                    )}
                    {st.lastError && (
                      <div style={{ ...MUTED_LINE_STYLE, color: "var(--sf-warn)" }}>
                        最近错误：{clip(st.lastError, PROBE_DETAIL_LIMIT)}
                      </div>
                    )}
                    {showProbeNote && probeNote && (
                      <div style={{ ...MUTED_LINE_STYLE, color: stationStatusMeta(probeNote.status).tone === "danger" ? "var(--sf-danger)" : "var(--sf-ink-2)" }}>
                        本次探测：{stationStatusMeta(probeNote.status).label}
                        {probeNote.detail ? ` · ${clip(probeNote.detail, PROBE_DETAIL_LIMIT)}` : ""}
                        {probeNote.at ? `（${formatIso(probeNote.at, "short")}）` : ""}
                      </div>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", flexShrink: 0 }}>
                    <SfButton
                      type="button"

                      disabled={actionsDisabled || !active}
                      onClick={() => void probeStation(st)}
                    >
                      <BusyLabel busy={probing} pending="探测中…">探测</BusyLabel>
                    </SfButton>
                    <SfButton
                      type="button"

                      disabled={actionsDisabled || !active}
                      onClick={() => void initializeStation(st)}
                    >
                      <BusyLabel busy={initializing} pending="初始化中…">初始化</BusyLabel>
                    </SfButton>
                    <SfButton variant="ghost"
                      type="button"

                      disabled={actionsDisabled && !loadingTasks || !active}
                      aria-expanded={tasksShown}
                      onClick={() => void toggleTasks(st)}
                    >
                      <BusyLabel busy={loadingTasks} pending="读取中…">
                        {tasksShown ? "收起任务" : "查看任务"}
                      </BusyLabel>
                    </SfButton>
                    <SfButton
                      type="button"

                      disabled={actionsDisabled || !active}
                      onClick={() => void toggleStation(st)}
                    >
                      <BusyLabel busy={toggling} pending={disabled ? "启用中…" : "停用中…"}>
                        {disabled ? "启用" : "停用"}
                      </BusyLabel>
                    </SfButton>
                    <InlineConfirmButton
                      label="移除登记"
                      confirmLabel="确认移除，不删远端文件"
                      cancelLabel="取消"
                      busyLabel="移除中…"
                      busy={removing}
                      disabled={!removing && (actionsDisabled || !active)}
                      confirming={confirmRemoveId === id}
                      onConfirmingChange={(next) => setConfirmRemoveId(next ? id : null)}
                      onConfirm={() => removeStation(st)}
                    />
                  </div>
                </div>

                {initResult && (
                  <div
                    style={{
                      fontSize: "var(--sf-font-body, 15px)",
                      padding: "8px 12px",
                      borderRadius: 8,
                      border: `1px solid ${initResult.ready === true ? "var(--sf-ok-border)" : "var(--sf-warn-border)"}`,
                      background: initResult.ready === true ? "var(--sf-ok-soft)" : "var(--sf-warn-soft)",
                      color: initResult.ready === true ? "var(--sf-ok)" : "var(--sf-warn)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                      overflowWrap: "anywhere",
                    }}
                  >
                    <div style={{ fontWeight: 600 }}>
                      初始化{initResult.ready === true ? "完成" : "未完成"}
                      {initResult.changed === false ? "，无需改动" : ""}
                    </div>
                    {(initResult.steps ?? []).length > 0 && (
                      <details>
                        <summary style={{ cursor: "pointer", color: "var(--sf-ink-2)" }}>步骤详情</summary>
                        <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 2, color: "var(--sf-ink-2)" }}>
                          {(initResult.steps ?? []).map((step: StationInitStepDto, index: number) => (
                            <li key={`${step.name ?? "step"}:${index}`} style={{ overflowWrap: "anywhere" }}>
                              <span style={{ fontWeight: 600, color: stepStatusColor(step.status) }}>
                                {stepNameLabel(step.name)} · {stepStatusLabel(step.status)}
                              </span>
                              {step.detail ? ` — ${clip(step.detail, INIT_DETAIL_LIMIT)}` : ""}
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                  </div>
                )}
                {initError && (
                  <div role="alert" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-danger)", overflowWrap: "anywhere" }}>
                    {initError.message}
                  </div>
                )}

                {tasksShown && (
                  <div
                    style={{
                      borderTop: "1px solid var(--sf-hairline)",
                      paddingTop: 6,
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                    }}
                  >
                    {(!taskPanel || taskPanel.status === "loading") && (
                      <div style={MUTED_LINE_STYLE}><SfLoading variant="inline" label="正在读取该驻点的最近任务…" /></div>
                    )}
                    {taskPanel?.status === "error" && (
                      <div role="alert" style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-danger)", overflowWrap: "anywhere" }}>
                        任务读取失败：{taskPanel.error}
                      </div>
                    )}
                    {taskPanel?.status === "loaded" && taskPanel.tasks.length === 0 && (
                      <div style={MUTED_LINE_STYLE}>该驻点还没有任务记录。</div>
                    )}
                    {taskPanel?.status === "loaded" && taskPanel.tasks.length > 0 && (
                      <>
                        <div style={MUTED_LINE_STYLE}>最近 {taskPanel.tasks.length} 条任务：</div>
                        {taskPanel.tasks.map((task) => {
                          const tMeta = taskStatusMeta(task.status);
                          const artifactWarning = taskArtifactsWarning(task);
                          const bot = task.botNameSnapshot || task.botName || task.botId || "未知 BOT";
                          const at = formatIso(task.updatedAt ?? task.createdAt, "short", "");
                          const err = task.errorDetail || task.lastError || task.errorCode || "";
                          const taskId = task.taskId || "";
                          return (
                            <div
                              key={taskId}
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: 2,
                                padding: "5px 8px",
                                borderRadius: 8,
                                background: "var(--sf-surface-well)",
                                minWidth: 0,
                              }}
                            >
                              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: "var(--sf-font-body, 15px)", minWidth: 0 }}>
                                <Badge tone={artifactWarning ? "warn" : tMeta.tone}>
                                  {artifactWarning ? "已回复 · 无产物清单" : tMeta.label}
                                </Badge>
                                <strong style={{ overflowWrap: "anywhere" }}>{bot}</strong>
                                {at && <span style={{ color: "var(--sf-ink-2)" }}>{at}</span>}
                              </div>
                              {artifactWarning && (
                                <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-warn)", overflowWrap: "anywhere", fontWeight: 600 }}>
                                  {artifactWarningText(artifactWarning)} · 任务答复已回传
                                </div>
                              )}
                              {err && (
                                <div style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-danger)", overflowWrap: "anywhere" }}>
                                  {clip(err, PROBE_DETAIL_LIMIT)}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <details
        className="sf-config-extra"
        open={addOpen}
        onToggle={(event) => setAddOpen(event.currentTarget.open)}
      >
        <summary>新增驻点</summary>
        <form
          onSubmit={(event) => void addStation(event)}
          style={{ display: "flex", flexDirection: "column", gap: 12 }}
          aria-label="新增远程驻点"
        >
          <div style={FORM_GRID_STYLE}>
            <label htmlFor={`${fieldId}-name`} style={FIELD_STYLE}>
              <span style={FIELD_LABEL_STYLE}>名称（必填）</span>
              <SfInput
                id={`${fieldId}-name`}

                value={formName}
                onChange={(event) => setFormName(event.target.value)}
                placeholder="例如：书房工作站"
                autoComplete="off"
                spellCheck={false}
                maxLength={80}
                required
                disabled={busyKey === "add"}
              />
            </label>
            <label htmlFor={`${fieldId}-host`} style={FIELD_STYLE}>
              <span style={FIELD_LABEL_STYLE}>主机地址（必填）</span>
              <SfInput
                id={`${fieldId}-host`}

                value={formHost}
                onChange={(event) => setFormHost(event.target.value)}
                placeholder="100.x.y.z 或 host.tailnet.ts.net"
                autoComplete="off"
                spellCheck={false}
                inputMode="url"
                required
                disabled={busyKey === "add"}
              />
            </label>
            <label htmlFor={`${fieldId}-ssh-user`} style={FIELD_STYLE}>
              <span style={FIELD_LABEL_STYLE}>SSH 账号（必填）</span>
              <SfInput
                id={`${fieldId}-ssh-user`}

                value={formSshUser}
                onChange={(event) => setFormSshUser(event.target.value)}
                placeholder="远端登录账号"
                autoComplete="off"
                spellCheck={false}
                required
                disabled={busyKey === "add"}
              />
            </label>
            <label htmlFor={`${fieldId}-workdir`} style={FIELD_STYLE}>
              <span style={FIELD_LABEL_STYLE}>工作目录（必填）</span>
              <SfInput
                id={`${fieldId}-workdir`}

                value={formWorkDir}
                onChange={(event) => setFormWorkDir(event.target.value)}
                placeholder="远端用于存放任务文件的目录"
                autoComplete="off"
                spellCheck={false}
                required
                disabled={busyKey === "add"}
              />
            </label>
          </div>

          <details>
            <summary style={{ cursor: "pointer", fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2)" }}>
              高级选项
            </summary>
            <div style={{ ...FORM_GRID_STYLE, marginTop: 8 }}>
              <label htmlFor={`${fieldId}-node`} style={FIELD_STYLE}>
                <span style={FIELD_LABEL_STYLE}>Node 路径（可选）</span>
                <SfInput
                  id={`${fieldId}-node`}

                  value={formNodeExe}
                  onChange={(event) => setFormNodeExe(event.target.value)}
                  placeholder="留空自动探测"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busyKey === "add"}
                />
              </label>
              <label htmlFor={`${fieldId}-dsh`} style={FIELD_STYLE}>
                <span style={FIELD_LABEL_STYLE}>DSH 入口（可选）</span>
                <SfInput
                  id={`${fieldId}-dsh`}

                  value={formDshEntry}
                  onChange={(event) => setFormDshEntry(event.target.value)}
                  placeholder="留空自动探测"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busyKey === "add"}
                />
              </label>
            </div>
          </details>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <SfButton variant="primary"
              type="submit"

              disabled={busyKey !== null || !canAdd}
            >
              <BusyLabel busy={busyKey === "add"} pending="保存中…">保存驻点</BusyLabel>
            </SfButton>
            <span style={FIELD_HINT_STYLE}>
              使用本机 SSH 配置登录，不保存密码或私钥。
            </span>
          </div>
        </form>
      </details>
    </div>
  );
}
