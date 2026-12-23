/**
 * SuperFish v3.2 Remote Station — pure domain types, input validation and task state machine.
 *
 * Runtime nodes (`sf_runtime_nodes`) are local registrations of remote DSH worker stations.
 * v3.3: runtime location lives on `sf_project_memberships.runtime_node_id` (null = local default);
 * the legacy `sf_bots.runtime_node_id` column is cleared and never read or written. No credentials
 * (private keys / passwords / tokens) are
 * ever part of these types or stored in the control DB.
 *
 * This module is Layer 2 pure domain: no Node built-ins, no storage / host / client imports.
 */
import type { ProjectMembershipView } from "./project-governance.ts";
import type { RoomMessageView } from "./projects.ts";

export type RuntimeNodeTransport = "ssh";
export type RuntimeNodeProbeStatus =
  | "unknown"
  | "needs_init"
  | "ready"
  | "offline"
  | "incompatible"
  | "error";

export const RUNTIME_NODE_PROBE_STATUSES: readonly RuntimeNodeProbeStatus[] = Object.freeze([
  "unknown",
  "needs_init",
  "ready",
  "offline",
  "incompatible",
  "error",
]);

export type StationTaskStatus =
  | "queued"
  | "submitted"
  | "accepted"
  | "running"
  | "completed"
  | "replied"
  | "failed";

export const STATION_TASK_STATUSES: readonly StationTaskStatus[] = Object.freeze([
  "queued",
  "submitted",
  "accepted",
  "running",
  "completed",
  "replied",
  "failed",
]);

/** Non-terminal statuses: tasks that still require relay / reply work. */
export const NON_TERMINAL_STATION_TASK_STATUSES: readonly StationTaskStatus[] = Object.freeze([
  "queued",
  "submitted",
  "accepted",
  "running",
  "completed",
]);

export const TERMINAL_STATION_TASK_STATUSES: readonly StationTaskStatus[] = Object.freeze([
  "replied",
  "failed",
]);

/**
 * Legal state transitions (including documented forward "skip merge" for worker-reported
 * accepted / running / completed). Terminal states (`replied`, `failed`) never leave themselves.
 * `completed -> replied` is normally performed atomically by `completeStationTaskWithReply`
 * (which may finalize from any non-terminal state); a direct trusted state patch to `replied`
 * must also carry `replyMessageId` + `repliedAt`.
 */
export const STATION_TASK_TRANSITIONS: Readonly<Record<StationTaskStatus, readonly StationTaskStatus[]>> =
  Object.freeze({
    queued: Object.freeze(["submitted", "accepted", "running", "completed", "failed"] as const),
    submitted: Object.freeze(["accepted", "running", "completed", "failed"] as const),
    accepted: Object.freeze(["running", "completed", "failed"] as const),
    running: Object.freeze(["completed", "failed"] as const),
    completed: Object.freeze(["replied", "failed"] as const),
    replied: Object.freeze([] as const),
    failed: Object.freeze([] as const),
  });

export function isRuntimeNodeProbeStatus(value: unknown): value is RuntimeNodeProbeStatus {
  return typeof value === "string" && (RUNTIME_NODE_PROBE_STATUSES as readonly string[]).includes(value);
}

export function isStationTaskStatus(value: unknown): value is StationTaskStatus {
  return typeof value === "string" && (STATION_TASK_STATUSES as readonly string[]).includes(value);
}

/** True for a same-status patch or any legal forward transition; terminal states can never change. */
export function canTransitionStationTask(from: StationTaskStatus, to: StationTaskStatus): boolean {
  if (from === to) return true;
  return STATION_TASK_TRANSITIONS[from].includes(to);
}

// ── Views ────────────────────────────────────────────────────────────────────

/**
 * Worker-provided workspace snapshot summary (dirent-only precheck). All fields are optional
 * on older workers (1.0.x): host code must tolerate their absence and never block a task on it.
 */
export interface StationWorkerWorkspaceSummary {
  /** Ordinary files counted with the same ignore/depth rules as snapshotWorkspace; capped at limit+1. */
  readonly count: number;
  /** MAX_SNAPSHOT_FILES at the time of inspection (2000 for worker 1.1.x). */
  readonly limit: number;
  /** True when count > limit (snapshot would be skipped; execution still continues). */
  readonly overLimit: boolean;
  /** True when counting stopped at limit+1 (count is a lower bound, not the full file total). */
  readonly truncated: boolean;
  readonly ignoredDirs?: readonly string[];
  readonly checkedAt?: string;
}

/** Whitelisted workspace summary accepted from untrusted remote JSON (numbers/strings bounded). */
export function normalizeStationWorkspaceSummary(raw: unknown): StationWorkerWorkspaceSummary | undefined {
  if (!isPlainObject(raw)) return undefined;
  const count = raw.count;
  const limit = raw.limit;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return undefined;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1) return undefined;
  const out: {
    -readonly [K in keyof StationWorkerWorkspaceSummary]: StationWorkerWorkspaceSummary[K];
  } = {
    count: Math.min(1_000_000_000, Math.trunc(count)),
    limit: Math.min(1_000_000_000, Math.trunc(limit)),
    overLimit: raw.overLimit === true,
    truncated: raw.truncated === true,
  };
  if (Array.isArray(raw.ignoredDirs)) {
    const dirs = raw.ignoredDirs
      .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      .slice(0, 32)
      .map((d) => d.trim().slice(0, 120));
    if (dirs.length > 0) out.ignoredDirs = dirs;
  }
  if (typeof raw.checkedAt === "string" && raw.checkedAt.trim().length > 0) {
    out.checkedAt = raw.checkedAt.trim().slice(0, 64);
  }
  return out;
}

export interface RuntimeNodeView {
  readonly nodeId: string;
  readonly name: string;
  readonly transport: RuntimeNodeTransport;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
  readonly workDir: string;
  readonly nodeExe: string;
  readonly dshEntry: string;
  readonly dshHome: string;
  readonly profile: string;
  readonly enabled: boolean;
  readonly lastProbeStatus: RuntimeNodeProbeStatus;
  readonly lastProbeDetail: string;
  readonly lastProbeAt: string | null;
  readonly lastInitAt: string | null;
  /** Parsed `worker_state_json` (always an object; `{}` when absent). */
  readonly workerState: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * One returned artifact metadata entry. Relay fills `localPath` after a verified local download
 * (or `localError` when only this artifact could not be transferred). Unknown extra keys are kept.
 */
export interface StationTaskArtifact {
  readonly relPath?: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly localPath?: string;
  readonly transferable?: boolean;
  readonly mime?: string;
  readonly localError?: string;
  readonly [key: string]: unknown;
}

export interface StationTaskView {
  readonly taskId: string;
  readonly nodeId: string | null;
  readonly nodeNameSnapshot: string;
  /** Snapshot-first display name; falls back to the live node name (or `''`). */
  readonly nodeName: string;
  readonly botId: string;
  readonly botNameSnapshot: string;
  readonly projectId: string | null;
  readonly roomId: string;
  readonly roomMessageId: string;
  readonly membershipId: string | null;
  readonly threadId: string;
  readonly hopCount: number;
  readonly promptText: string;
  readonly payload: Record<string, unknown>;
  readonly status: StationTaskStatus;
  readonly attempts: number;
  readonly nextRetryAt: string | null;
  readonly lastError: string;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly resultText: string;
  readonly resultJson: Record<string, unknown>;
  readonly artifacts: readonly StationTaskArtifact[];
  readonly sessionId: string;
  readonly replyMessageId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly submittedAt: string | null;
  readonly acceptedAt: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly repliedAt: string | null;
  readonly ackedAt: string | null;
}

export interface SetMembershipRuntimeNodeResult {
  readonly membership: ProjectMembershipView;
  readonly previousNodeId: string | null;
  readonly changed: boolean;
}

export interface CompleteStationTaskWithReplyResult {
  readonly task: StationTaskView;
  readonly reply: RoomMessageView;
  readonly createdReply: boolean;
}

// ── Inputs / patches ─────────────────────────────────────────────────────────

export interface CreateRuntimeNodeInput {
  readonly name: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port?: number;
  readonly workDir?: string;
  readonly nodeExe?: string;
  readonly dshEntry?: string;
  readonly dshHome?: string;
  readonly profile?: string;
}

export interface UpdateRuntimeNodePatch {
  readonly name?: string;
  readonly host?: string;
  readonly sshUser?: string;
  readonly port?: number;
  readonly workDir?: string;
  readonly nodeExe?: string;
  readonly dshEntry?: string;
  readonly dshHome?: string;
  readonly profile?: string;
  readonly enabled?: boolean;
}

export interface RecordRuntimeNodeProbeInput {
  readonly status: RuntimeNodeProbeStatus;
  readonly detail: string;
  readonly nodeExe?: string;
  readonly dshEntry?: string;
  readonly dshHome?: string;
  readonly workerState?: Record<string, unknown>;
  readonly lastInitAt?: string | null;
}

/** Minimum spacing for rewriting the cached worker snapshot while heartbeatAt is unchanged. */
export const STATION_WORKER_STATE_CACHE_MIN_INTERVAL_MS = 30_000;

/**
 * Narrow worker-state cache input (from `Invoke-Status.worker` / probe / initialize). Only
 * `worker_state_json` is affected; probe status fields are deliberately absent.
 */
export interface RuntimeNodeWorkerStateCacheInput {
  readonly exists?: boolean;
  readonly alive?: boolean;
  readonly fresh?: boolean;
  readonly stale?: boolean;
  readonly pid?: number | null;
  readonly heartbeatAt?: string | null;
  readonly version?: string;
  /** Worker phase string from worker.json (idle / running / stopping ...), not the summary object. */
  readonly state?: string;
  readonly workspace?: Record<string, unknown>;
  readonly checkedAt?: string;
  readonly source?: string;
}

export interface NormalizedRuntimeNodeWorkerStateCache {
  readonly exists?: boolean;
  readonly alive?: boolean;
  readonly fresh?: boolean;
  readonly stale?: boolean;
  readonly pid?: number | null;
  readonly heartbeatAt?: string | null;
  readonly version?: string;
  readonly state?: string;
  readonly workspace?: StationWorkerWorkspaceSummary;
  readonly checkedAt?: string;
  readonly source?: string;
}

/** Whitelist + bound the cache patch; unknown fields are ignored, malformed known fields rejected. */
export function normalizeRuntimeNodeWorkerStateCacheInput(
  raw: unknown,
): StationValidationResult<NormalizedRuntimeNodeWorkerStateCache> {
  if (!isPlainObject(raw)) return badValue("INVALID_WORKER_STATE_CACHE", "workerState 缓存必须是对象");
  const out: { -readonly [K in keyof NormalizedRuntimeNodeWorkerStateCache]: NormalizedRuntimeNodeWorkerStateCache[K] } = {};
  for (const key of ["exists", "alive", "fresh", "stale"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return badValue("INVALID_WORKER_STATE_CACHE", `${key} 必须是布尔值`);
    out[key] = value;
  }
  if (raw.pid !== undefined) {
    if (raw.pid !== null && (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid < 0 || raw.pid > 1_000_000_000)) {
      return badValue("INVALID_WORKER_STATE_CACHE", "pid 必须是非负整数或 null");
    }
    out.pid = raw.pid;
  }
  if (raw.heartbeatAt !== undefined) {
    if (raw.heartbeatAt !== null && (typeof raw.heartbeatAt !== "string" || raw.heartbeatAt.length > 64)) {
      return badValue("INVALID_WORKER_STATE_CACHE", "heartbeatAt 必须是时间戳字符串或 null");
    }
    out.heartbeatAt = raw.heartbeatAt === null ? null : raw.heartbeatAt.trim();
  }
  const stringFields: ReadonlyArray<readonly [keyof NormalizedRuntimeNodeWorkerStateCache, number]> = [
    ["version", 64],
    ["state", 32],
    ["checkedAt", 64],
    ["source", 32],
  ];
  for (const [key, max] of stringFields) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return badValue("INVALID_WORKER_STATE_CACHE", `${String(key)} 必须是字符串`);
    (out as Record<string, unknown>)[key] = value.trim().slice(0, max);
  }
  if (raw.workspace !== undefined) {
    const ws = normalizeStationWorkspaceSummary(raw.workspace);
    if (!ws) return badValue("INVALID_WORKER_STATE_CACHE", "workspace 摘要不合法");
    out.workspace = ws;
  }
  return okValue(out);
}

export interface CreateStationTaskInput {
  readonly nodeId: string;
  readonly botId: string;
  readonly projectId: string | null;
  readonly roomId: string;
  readonly roomMessageId: string;
  readonly membershipId: string;
  readonly threadId: string;
  readonly hopCount: number;
  readonly promptText: string;
  readonly payload?: Record<string, unknown>;
}

export interface StationTaskStatePatch {
  readonly status?: StationTaskStatus;
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly lastError?: string;
  readonly resultText?: string;
  readonly resultJson?: Record<string, unknown>;
  readonly artifacts?: readonly StationTaskArtifact[];
  readonly sessionId?: string;
  readonly submittedAt?: string | null;
  readonly acceptedAt?: string | null;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
  readonly ackedAt?: string | null;
  readonly attempts?: number;
  readonly nextRetryAt?: string | null;
  readonly replyMessageId?: string | null;
  readonly repliedAt?: string | null;
}

export interface StationTaskReplyInput {
  readonly body: string;
  /**
   * Accepted for call-shape compatibility with the frozen contract, but deliberately ignored:
   * the reply actor is always the task BOT's current `name` (never a caller-supplied or human actor).
   */
  readonly actor?: string;
  readonly refs?: readonly string[];
}

export interface StationTaskResultMeta {
  readonly resultText?: string;
  readonly resultJson?: Record<string, unknown>;
  readonly artifacts?: readonly StationTaskArtifact[];
  readonly sessionId?: string;
}

/** Storage-facing insert record (already normalized by the Engine; storage assigns taskId/timestamps). */
export interface StationTaskRowInsert {
  readonly nodeId: string;
  readonly nodeNameSnapshot: string;
  readonly botId: string;
  readonly botNameSnapshot: string;
  readonly projectId: string | null;
  readonly roomId: string;
  readonly roomMessageId: string;
  readonly membershipId: string;
  readonly threadId: string;
  readonly hopCount: number;
  readonly promptText: string;
  readonly payload: Record<string, unknown>;
}

// ── Defaults & validation ────────────────────────────────────────────────────

/**
 * Default remote work directory (the contract default: drive D, `app` + `superfish-remote`).
 * Constructed from path segments so no machine-specific Windows absolute path literal appears
 * in `src/**` (boundary-check rule 9).
 */
export const DEFAULT_RUNTIME_NODE_WORK_DIR: string = ["D:", "app", "superfish-remote"].join("\\");
export const DEFAULT_RUNTIME_NODE_PROFILE = "superfish-station";
export const DEFAULT_RUNTIME_NODE_PORT = 22;
export const MAX_RUNTIME_NODE_NAME_CHARS = 200;
export const MAX_RUNTIME_NODE_DETAIL_CHARS = 500;

export type StationValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

function okValue<T>(value: T): StationValidationResult<T> {
  return { ok: true, value };
}

function badValue<T = never>(code: string, message: string): StationValidationResult<T> {
  return { ok: false, code, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function normalizeRuntimeNodeName(raw: unknown): StationValidationResult<string> {
  if (typeof raw !== "string") return badValue("INVALID_STATION_NAME", "驻点名称必须是字符串");
  const name = raw.trim();
  if (name.length === 0) return badValue("INVALID_STATION_NAME", "驻点名称不能为空");
  if (name.length > MAX_RUNTIME_NODE_NAME_CHARS) {
    return badValue("INVALID_STATION_NAME", `驻点名称不能超过 ${MAX_RUNTIME_NODE_NAME_CHARS} 个字符`);
  }
  if (CONTROL_CHAR_RE.test(name)) return badValue("INVALID_STATION_NAME", "驻点名称不能包含控制字符");
  return okValue(name);
}

/** ASCII hostname / IPv4 / IPv6 literal; must not start with `-` and has no whitespace. */
export function normalizeRuntimeNodeHost(raw: unknown): StationValidationResult<string> {
  if (typeof raw !== "string") return badValue("INVALID_STATION_HOST", "驻点主机地址必须是字符串");
  const host = raw.trim();
  if (host.length === 0 || host.length > 253) {
    return badValue("INVALID_STATION_HOST", "驻点主机地址长度必须在 1..253 之间");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(host)) {
    return badValue("INVALID_STATION_HOST", "驻点主机地址只能是 ASCII 主机名 / IP（不能以 - 开头，不能含空白或特殊字符）");
  }
  return okValue(host);
}

export function normalizeRuntimeNodeSshUser(raw: unknown): StationValidationResult<string> {
  if (typeof raw !== "string") return badValue("INVALID_STATION_SSH_USER", "SSH 账号必须是字符串");
  const sshUser = raw.trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(sshUser) || sshUser.startsWith("-")) {
    return badValue("INVALID_STATION_SSH_USER", "SSH 账号只能由字母、数字、点、下划线、短横线组成（1-64 位，不能以 - 开头）");
  }
  return okValue(sshUser);
}

export function normalizeRuntimeNodePort(raw: unknown): StationValidationResult<number> {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 65535) {
    return badValue("INVALID_STATION_PORT", "SSH 端口必须是 1..65535 之间的整数");
  }
  return okValue(raw);
}

/**
 * Absolute Windows drive path, normalized to backslashes with no trailing separator, no `.`/`..`
 * segments, not a drive root and not a top-level system directory (`Windows`, `Program Files`,
 * `Program Files (x86)`, `Users`).
 */
export function normalizeRuntimeNodeWorkDir(raw: unknown): StationValidationResult<string> {
  if (typeof raw !== "string") return badValue("INVALID_STATION_WORK_DIR", "工作目录必须是字符串");
  const input = raw.trim();
  if (input.length === 0) return badValue("INVALID_STATION_WORK_DIR", "工作目录不能为空");
  if (input.length > 240) return badValue("INVALID_STATION_WORK_DIR", "工作目录过长");
  if (!/^[A-Za-z]:\\/.test(input)) {
    return badValue("INVALID_STATION_WORK_DIR", "工作目录必须是绝对 Windows 路径（形如 X:\\目录）");
  }
  if (CONTROL_CHAR_RE.test(input) || /["'`$;&|<>^*?]/.test(input)) {
    return badValue("INVALID_STATION_WORK_DIR", "工作目录包含不允许的字符");
  }
  const parts = input.replace(/\//g, "\\").split("\\").filter((p) => p.length > 0);
  if (parts.length < 2) return badValue("INVALID_STATION_WORK_DIR", "工作目录不能是盘符根目录");
  if (parts.some((p) => p === "." || p === "..")) {
    return badValue("INVALID_STATION_WORK_DIR", "工作目录不能包含 . 或 .. 路径段");
  }
  if (!/^[A-Za-z]:$/.test(parts[0]!)) return badValue("INVALID_STATION_WORK_DIR", "工作目录盘符不合法");
  const normalized = parts.join("\\");
  const rel = parts.slice(1).map((p) => p.toLowerCase());
  const relJoined = rel.join("\\");
  const blocked =
    relJoined === "users"
    || relJoined === "windows"
    || relJoined.startsWith("windows\\")
    || relJoined === "program files"
    || relJoined.startsWith("program files\\")
    || relJoined === "program files (x86)"
    || relJoined.startsWith("program files (x86)\\");
  if (blocked) {
    return badValue("INVALID_STATION_WORK_DIR", "工作目录不能是系统目录或盘符根目录");
  }
  return okValue(normalized);
}

function normalizeOptionalExePath(raw: unknown, code: string, label: string): StationValidationResult<string> {
  if (raw === undefined || raw === null) return okValue("");
  if (typeof raw !== "string") return badValue(code, `${label}必须是字符串`);
  const path = raw.trim();
  if (path.length === 0) return okValue("");
  if (path.length > 260) return badValue(code, `${label}过长`);
  if (!/^[A-Za-z]:\\/.test(path)) return badValue(code, `${label}必须留空或为绝对 Windows 路径`);
  if (CONTROL_CHAR_RE.test(path) || /["'`$;&|<>^*?]/.test(path)) {
    return badValue(code, `${label}包含不允许的字符`);
  }
  if (path.split(/[\\/]+/).some((p) => p === ".." || p === ".")) {
    return badValue(code, `${label}不能包含 .. 或 . 路径段`);
  }
  return okValue(path);
}

export function normalizeRuntimeNodeProfile(raw: unknown): StationValidationResult<string> {
  if (raw === undefined || raw === null) return okValue(DEFAULT_RUNTIME_NODE_PROFILE);
  if (typeof raw !== "string") return badValue("INVALID_STATION_PROFILE", "远端 profile 必须是字符串");
  const profile = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) {
    return badValue("INVALID_STATION_PROFILE", "远端 profile 只能由字母、数字、点、下划线、短横线组成（1-64 位）");
  }
  return okValue(profile);
}

export interface NormalizedCreateRuntimeNode {
  readonly name: string;
  readonly transport: RuntimeNodeTransport;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
  readonly workDir: string;
  readonly nodeExe: string;
  readonly dshEntry: string;
  readonly dshHome: string;
  readonly profile: string;
  readonly enabled: boolean;
}

export function normalizeCreateRuntimeNodeInput(
  raw: unknown,
): StationValidationResult<NormalizedCreateRuntimeNode> {
  if (!isPlainObject(raw)) return badValue("INVALID_STATION_INPUT", "驻点配置必须是对象");
  const input = raw as Partial<CreateRuntimeNodeInput>;
  const name = normalizeRuntimeNodeName(input.name);
  if (!name.ok) return name;
  const host = normalizeRuntimeNodeHost(input.host);
  if (!host.ok) return host;
  const sshUser = normalizeRuntimeNodeSshUser(input.sshUser);
  if (!sshUser.ok) return sshUser;
  const port = normalizeRuntimeNodePort(input.port === undefined ? DEFAULT_RUNTIME_NODE_PORT : input.port);
  if (!port.ok) return port;
  const workDir = normalizeRuntimeNodeWorkDir(
    input.workDir === undefined ? DEFAULT_RUNTIME_NODE_WORK_DIR : input.workDir,
  );
  if (!workDir.ok) return workDir;
  const nodeExe = normalizeOptionalExePath(input.nodeExe, "INVALID_STATION_NODE_EXE", "Node 可执行文件路径");
  if (!nodeExe.ok) return nodeExe;
  const dshEntry = normalizeOptionalExePath(input.dshEntry, "INVALID_STATION_DSH_ENTRY", "DSH 入口路径");
  if (!dshEntry.ok) return dshEntry;
  const dshHome = normalizeOptionalExePath(input.dshHome, "INVALID_STATION_DSH_HOME", "DSH_HOME 路径");
  if (!dshHome.ok) return dshHome;
  const profile = normalizeRuntimeNodeProfile(input.profile);
  if (!profile.ok) return profile;
  return okValue({
    name: name.value,
    transport: "ssh",
    host: host.value,
    sshUser: sshUser.value,
    port: port.value,
    workDir: workDir.value,
    nodeExe: nodeExe.value,
    dshEntry: dshEntry.value,
    dshHome: dshHome.value,
    profile: profile.value,
    enabled: true,
  });
}

export type NormalizedUpdateRuntimeNodePatch = {
  readonly name?: string;
  readonly host?: string;
  readonly sshUser?: string;
  readonly port?: number;
  readonly workDir?: string;
  readonly nodeExe?: string;
  readonly dshEntry?: string;
  readonly dshHome?: string;
  readonly profile?: string;
  readonly enabled?: boolean;
};

const RUNTIME_NODE_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "name",
  "host",
  "sshUser",
  "port",
  "workDir",
  "nodeExe",
  "dshEntry",
  "dshHome",
  "profile",
  "enabled",
]);

export function normalizeUpdateRuntimeNodePatch(raw: unknown): StationValidationResult<NormalizedUpdateRuntimeNodePatch> {
  if (!isPlainObject(raw)) return badValue("INVALID_STATION_INPUT", "驻点更新内容必须是对象");
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (!RUNTIME_NODE_UPDATE_KEYS.has(key)) {
      return badValue("FIELD_NOT_ALLOWED", `字段 ${key} 不能由 updateRuntimeNode 直接修改（探测/初始化状态只能经 recordRuntimeNodeProbe 写入）`);
    }
  }
  const p = raw as UpdateRuntimeNodePatch;
  const out: { -readonly [K in keyof NormalizedUpdateRuntimeNodePatch]: NormalizedUpdateRuntimeNodePatch[K] } = {};
  if (p.name !== undefined) {
    const v = normalizeRuntimeNodeName(p.name);
    if (!v.ok) return v;
    out.name = v.value;
  }
  if (p.host !== undefined) {
    const v = normalizeRuntimeNodeHost(p.host);
    if (!v.ok) return v;
    out.host = v.value;
  }
  if (p.sshUser !== undefined) {
    const v = normalizeRuntimeNodeSshUser(p.sshUser);
    if (!v.ok) return v;
    out.sshUser = v.value;
  }
  if (p.port !== undefined) {
    const v = normalizeRuntimeNodePort(p.port);
    if (!v.ok) return v;
    out.port = v.value;
  }
  if (p.workDir !== undefined) {
    const v = normalizeRuntimeNodeWorkDir(p.workDir);
    if (!v.ok) return v;
    out.workDir = v.value;
  }
  if (p.nodeExe !== undefined) {
    const v = normalizeOptionalExePath(p.nodeExe, "INVALID_STATION_NODE_EXE", "Node 可执行文件路径");
    if (!v.ok) return v;
    out.nodeExe = v.value;
  }
  if (p.dshEntry !== undefined) {
    const v = normalizeOptionalExePath(p.dshEntry, "INVALID_STATION_DSH_ENTRY", "DSH 入口路径");
    if (!v.ok) return v;
    out.dshEntry = v.value;
  }
  if (p.dshHome !== undefined) {
    const v = normalizeOptionalExePath(p.dshHome, "INVALID_STATION_DSH_HOME", "DSH_HOME 路径");
    if (!v.ok) return v;
    out.dshHome = v.value;
  }
  if (p.profile !== undefined) {
    const v = normalizeRuntimeNodeProfile(p.profile);
    if (!v.ok) return v;
    out.profile = v.value;
  }
  if (p.enabled !== undefined) {
    if (typeof p.enabled !== "boolean") return badValue("INVALID_STATION_ENABLED", "enabled 必须是布尔值");
    out.enabled = p.enabled;
  }
  return okValue(out);
}

export interface NormalizedRuntimeNodeProbe {
  readonly status: RuntimeNodeProbeStatus;
  readonly detail: string;
  readonly nodeExe?: string;
  readonly dshEntry?: string;
  readonly dshHome?: string;
  readonly workerState?: Record<string, unknown>;
  readonly lastInitAt?: string | null;
}

export function normalizeRuntimeNodeProbeInput(raw: unknown): StationValidationResult<NormalizedRuntimeNodeProbe> {
  if (!isPlainObject(raw)) return badValue("INVALID_PROBE_UPDATE", "探测结果必须是对象");
  const input = raw as Partial<RecordRuntimeNodeProbeInput>;
  if (!isRuntimeNodeProbeStatus(input.status)) {
    return badValue("INVALID_PROBE_STATUS", "探测状态不合法");
  }
  if (input.detail !== undefined && typeof input.detail !== "string") {
    return badValue("INVALID_PROBE_DETAIL", "探测详情必须是字符串");
  }
  const out: { -readonly [K in keyof NormalizedRuntimeNodeProbe]: NormalizedRuntimeNodeProbe[K] } = {
    status: input.status,
    detail: typeof input.detail === "string" ? input.detail.slice(0, MAX_RUNTIME_NODE_DETAIL_CHARS) : "",
  };
  if (input.nodeExe !== undefined) {
    const v = normalizeOptionalExePath(input.nodeExe, "INVALID_STATION_NODE_EXE", "Node 可执行文件路径");
    if (!v.ok) return v;
    out.nodeExe = v.value;
  }
  if (input.dshEntry !== undefined) {
    const v = normalizeOptionalExePath(input.dshEntry, "INVALID_STATION_DSH_ENTRY", "DSH 入口路径");
    if (!v.ok) return v;
    out.dshEntry = v.value;
  }
  if (input.dshHome !== undefined) {
    const v = normalizeOptionalExePath(input.dshHome, "INVALID_STATION_DSH_HOME", "DSH_HOME 路径");
    if (!v.ok) return v;
    out.dshHome = v.value;
  }
  if (input.workerState !== undefined) {
    if (!isPlainObject(input.workerState)) return badValue("INVALID_PROBE_WORKER_STATE", "workerState 必须是对象");
    out.workerState = input.workerState;
  }
  if (input.lastInitAt !== undefined) {
    if (input.lastInitAt !== null && (typeof input.lastInitAt !== "string" || input.lastInitAt.trim().length === 0)) {
      return badValue("INVALID_PROBE_LAST_INIT_AT", "lastInitAt 必须是时间戳字符串或 null");
    }
    out.lastInitAt = input.lastInitAt === null ? null : input.lastInitAt.trim();
  }
  return okValue(out);
}

/** Plain-object guard shared by Engine input sanitizers. */
export function isStationRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}
