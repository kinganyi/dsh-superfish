/**
 * Layer 3 — `StationProvisioner` (`src/app/station-provisioner.ts`).
 *
 * Speaks ONLY through the injected `StationTransport` (no child_process / no SSH / no filesystem on
 * the remote side). Responsibilities:
 *  - `probe(node)`: one read-only remote probe; validate discovered Node/DSH versions, workDir
 *    ownership/emptiness, managed profile, credentials-file existence (metadata only), worker
 *    heartbeat; persist a compact status through `engine.recordRuntimeNodeProbe` (never overwrites
 *    a user-supplied nodeExe/dshEntry/dshHome). Offline / needs_init are normal structured results.
 *  - `initialize(node)`: re-probe, validate local preconditions (empty/owned workDir, owned
 *    profile, managed credentials pointer, safe dshHome), then hand the static remote bootstrap a
 *    single idempotent `initialize` operation with the dedicated profile R1 patch, the built
 *    worker asset, and the expected model. Honest `ready`: only when the remote reports a fresh
 *    worker heartbeat AND no failed step AND the host re-checks the heartbeat timestamp.
 *
 * No credential value is ever read or transmitted. The only credential-related data is the
 * remote USERPROFILE-derived file path (existence probe) and the R1 YAML pointer.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallAttributionOptions, EngineForRuntime } from "../domain/engine.ts";
import {
  DEFAULT_RUNTIME_NODE_PROFILE,
  normalizeRuntimeNodeWorkDir,
  type RecordRuntimeNodeProbeInput,
  type RuntimeNodeProbeStatus,
  type RuntimeNodeView,
} from "../domain/runtime-stations.ts";
import { nowIso as defaultNowIso } from "../domain/ids.ts";
import {
  clipStationText,
  isPlainStationRecord,
  stationTargetFromNode,
  type StationTransport,
} from "./station-transport.ts";

export const STATION_PROFILE_NAME = DEFAULT_RUNTIME_NODE_PROFILE;
export const STATION_WORKER_VERSION_FALLBACK = "1.0.0";
export const STATION_TASK_TIMEOUT_MS = 900_000;
export const STATION_WORKER_HEARTBEAT_MAX_AGE_MS = 120_000;
export const STATION_MIN_NODE_VERSION = "24.22.3";
export const STATION_REQUIRED_DSH_VERSION = "0.3.0-rc.4";

const WORKER_VERSION_RE = /export\s+const\s+WORKER_VERSION\s*=\s*['"]([^'"]+)['"]/;

export interface StationProvisionerLoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface StationProvisionerOptions {
  readonly transport: StationTransport;
  readonly engine: EngineForRuntime;
  readonly logger?: StationProvisionerLoggerLike | null;
  readonly now?: () => string;
  /** Test seams: explicit worker source/asset path; production reads the built sibling asset. */
  readonly workerSource?: string;
  readonly workerAssetPath?: string;
  readonly taskTimeoutMs?: number;
}

export interface StationProbeCheckItem {
  readonly name: string;
  readonly ok: boolean;
  readonly code?: string;
  readonly detail: string;
}

export interface StationProbeChecks {
  readonly isWindows: boolean;
  readonly os: { readonly name: string; readonly version: string; readonly is64Bit?: boolean };
  readonly userProfile: string;
  readonly node: {
    readonly path: string;
    readonly version: string;
    readonly satisfies: boolean;
    readonly candidates?: readonly Record<string, unknown>[];
  };
  readonly dsh: {
    readonly path: string;
    readonly version: string;
    readonly satisfies: boolean;
    readonly candidates?: readonly Record<string, unknown>[];
  };
  readonly workDir: {
    readonly path: string;
    readonly exists: boolean;
    readonly isEmpty: boolean;
    readonly nonEmpty: boolean;
    readonly isReparse: boolean;
    readonly configExists: boolean;
    readonly configValid: boolean;
    readonly configNodeId: string;
    readonly markerMine: boolean;
    readonly foreign: boolean;
    readonly unmanagedContent: boolean;
  };
  readonly profile: {
    readonly path: string;
    readonly exists: boolean;
    readonly managed: boolean;
    readonly patchExists: boolean;
  };
  readonly credentials: { readonly exists: boolean; readonly path: string };
  readonly worker: {
    readonly exists: boolean;
    readonly alive: boolean;
    readonly fresh: boolean;
    readonly pid: number | null;
    readonly heartbeatAt: string | null;
    readonly stale: boolean;
    readonly version: string;
  };
  readonly items: readonly StationProbeCheckItem[];
}

export interface StationProbeResult {
  readonly status: RuntimeNodeProbeStatus;
  readonly detail: string;
  readonly probedAt: string;
  readonly code?: string;
  readonly station?: RuntimeNodeView;
  readonly checks: StationProbeChecks;
}

export interface StationInitializeStep {
  readonly name: string;
  readonly status: "ok" | "skipped" | "failed";
  readonly detail: string;
}

export interface StationInitializeWorker {
  readonly alive: boolean;
  readonly pid: number | null;
  readonly heartbeatAt: string | null;
  readonly stale: boolean;
  readonly version: string;
}

export type StationInitializeOutcome =
  | {
      readonly ok: true;
      readonly ready: boolean;
      readonly changed: boolean;
      readonly steps: readonly StationInitializeStep[];
      readonly worker?: StationInitializeWorker;
      readonly station: RuntimeNodeView;
      readonly probe: StationProbeResult;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly causeCode?: string;
      readonly probe?: StationProbeResult;
      readonly station?: RuntimeNodeView;
    };

function rec(value: unknown): Record<string, unknown> {
  return isPlainStationRecord(value) ? value : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Math.trunc(Number(value));
  return null;
}

function bool(value: unknown): boolean {
  return value === true;
}

/** Node >= 24.22.3. Returns false for missing/unparseable version strings. */
export function nodeVersionSatisfies(version: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major > 24) return true;
  if (major === 24 && minor > 22) return true;
  return major === 24 && minor === 22 && patch >= 3;
}

/** Only the 0.3.0-rc.4 DSH CLI line is accepted by this station phase. */
export function dshVersionSatisfies(version: string): boolean {
  return /^v?0\.3\.0-rc\.4$/m.test(String(version ?? "").trim());
}

function trimTrailingSeparators(p: string): string {
  return p.replace(/[\\/]+$/g, "");
}

function winJoin(base: string, ...parts: string[]): string {
  const cleanBase = trimTrailingSeparators(base);
  const rest = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, "")).filter((p) => p.length > 0);
  return [cleanBase, ...rest].join("\\");
}

/** R1 dedicated-profile overlay: shared credential file pointer (never copied) + fixed model. */
export function buildStationProfilePatch(credentialsPath: string): string {
  const escaped = String(credentialsPath).replace(/'/g, "''");
  return [
    "- id: credentials",
    "  disabled: false",
    "  config:",
    `    path: '${escaped}'`,
    "    watch: false",
    "- id: agent-default-model",
    "  config:",
    "    provider: deepseek-official",
    "    model: deepseek-flash",
    "",
  ].join("\n");
}

export function isWorkerHeartbeatFresh(
  worker: { readonly alive?: unknown; readonly stale?: unknown; readonly heartbeatAt?: unknown },
  nowMs: number,
  maxAgeMs: number = STATION_WORKER_HEARTBEAT_MAX_AGE_MS,
): boolean {
  if (worker.alive !== true) return false;
  if (worker.stale === true) return false;
  if (typeof worker.heartbeatAt !== "string" || worker.heartbeatAt.trim().length === 0) return false;
  const hb = Date.parse(worker.heartbeatAt);
  if (!Number.isFinite(hb)) return false;
  return Math.abs(nowMs - hb) <= maxAgeMs;
}

function readWorker(raw: unknown): StationProbeChecks["worker"] {
  const w = rec(raw);
  return {
    exists: bool(w.exists),
    alive: bool(w.alive),
    fresh: false,
    pid: num(w.pid),
    heartbeatAt: typeof w.heartbeatAt === "string" ? w.heartbeatAt : null,
    stale: bool(w.stale),
    version: str(w.version),
  };
}

function emptyChecks(detail: string): StationProbeChecks {
  return {
    isWindows: false,
    os: { name: "", version: "" },
    userProfile: "",
    node: { path: "", version: "", satisfies: false },
    dsh: { path: "", version: "", satisfies: false },
    workDir: {
      path: "",
      exists: false,
      isEmpty: true,
      nonEmpty: false,
      isReparse: false,
      configExists: false,
      configValid: false,
      configNodeId: "",
      markerMine: false,
      foreign: false,
      unmanagedContent: false,
    },
    profile: { path: "", exists: false, managed: false, patchExists: false },
    credentials: { exists: false, path: "" },
    worker: { exists: false, alive: false, fresh: false, pid: null, heartbeatAt: null, stale: true, version: "" },
    items: [{ name: "transport", ok: false, detail }],
  };
}

function classifyTransportFailureStatus(code: string): RuntimeNodeProbeStatus {
  if (
    code === "SSH_HOST_KEY_UNVERIFIED"
    || code === "SSH_AUTH_FAILED"
    || code === "SSH_CONNECT_TIMEOUT"
    || code === "SSH_CONNECT_FAILED"
    || code === "SSH_TIMEOUT"
  ) {
    return "offline";
  }
  return "error";
}

const INIT_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "STATION_WORKDIR_NOT_EMPTY",
  "STATION_WORKDIR_FOREIGN",
  "STATION_PROFILE_NOT_MANAGED",
  "STATION_CREDENTIALS_MISSING",
  "NEED_NODE_EXE",
  "NEED_DSH_ENTRY",
]);

export class StationProvisioner {
  private transport: StationTransport;
  private readonly engine: EngineForRuntime;
  private readonly logger: StationProvisionerLoggerLike | null;
  private readonly now: () => string;
  private readonly taskTimeoutMs: number;
  private readonly workerSourceOverride?: string;
  private readonly workerAssetPathOverride?: string;

  constructor(options: StationProvisionerOptions) {
    this.transport = options.transport;
    this.engine = options.engine;
    this.logger = options.logger ?? null;
    this.now = options.now ?? defaultNowIso;
    this.taskTimeoutMs = options.taskTimeoutMs ?? STATION_TASK_TIMEOUT_MS;
    this.workerSourceOverride = options.workerSource;
    this.workerAssetPathOverride = options.workerAssetPath;
  }

  /** Test seam: swap the injected transport after host boot (never used in production). */
  setTransport(transport: StationTransport): void {
    this.transport = transport;
  }

  private nowMs(): number {
    const parsed = Date.parse(this.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private async recordProbe(
    nodeId: string,
    update: RecordRuntimeNodeProbeInput,
    opts?: { readonly actorId?: string; readonly attribution?: CallAttributionOptions },
  ): Promise<RuntimeNodeView | undefined> {
    try {
      const res = this.engine.recordRuntimeNodeProbe(nodeId, update, opts?.actorId, opts?.attribution);
      return res.ok ? res.data : undefined;
    } catch (err) {
      this.logger?.warn?.(
        `[dsh-superfish:station] record probe failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /**
   * Read-only remote probe. Never throws for connectivity/incompatibility — returns a structured
   * `{status, code?, detail, probedAt, checks, station?}` and records it on the node.
   */
  async probe(
    node: RuntimeNodeView,
    opts?: {
      readonly signal?: AbortSignal;
      readonly actorId?: string;
      readonly attribution?: CallAttributionOptions;
      readonly record?: boolean;
    },
  ): Promise<StationProbeResult> {
    const probedAt = this.now();
    const record = opts?.record !== false;
    const finish = async (
      status: RuntimeNodeProbeStatus,
      detailRaw: string,
      checks: StationProbeChecks,
      code?: string,
    ): Promise<StationProbeResult> => {
      const detail = clipStationText(detailRaw, 500);
      let station: RuntimeNodeView | undefined;
      if (record) {
        const discovered: { nodeExe?: string; dshEntry?: string; dshHome?: string } = {};
        // Only fill empty auto-discovery fields; never overwrite a user-supplied value.
        if (!node.nodeExe.trim() && checks.node.path && checks.node.satisfies) discovered.nodeExe = checks.node.path;
        if (!node.dshEntry.trim() && checks.dsh.path && checks.dsh.satisfies) discovered.dshEntry = checks.dsh.path;
        if (!node.dshHome.trim()) discovered.dshHome = winJoin(node.workDir, "home");
        const update: RecordRuntimeNodeProbeInput = {
          status,
          detail,
          workerState: {
            exists: checks.worker.exists,
            alive: checks.worker.alive,
            fresh: checks.worker.fresh,
            pid: checks.worker.pid,
            heartbeatAt: checks.worker.heartbeatAt,
            stale: checks.worker.stale,
            version: checks.worker.version,
            checkedAt: probedAt,
          },
          ...discovered,
        };
        station = await this.recordProbe(node.nodeId, update, opts);
      }
      return {
        status,
        detail,
        probedAt,
        ...(code ? { code } : {}),
        ...(station ? { station } : {}),
        checks,
      };
    };

    const wdNormalized = normalizeRuntimeNodeWorkDir(node.workDir);
    if (!wdNormalized.ok) {
      const detail = `工作目录不合法：${wdNormalized.message}`;
      return finish("error", detail, emptyChecks(detail), wdNormalized.code);
    }

    let result;
    try {
      result = await this.transport.call({
        target: stationTargetFromNode(node),
        op: "probe",
        payload: {
          workDir: wdNormalized.value,
          nodeId: node.nodeId,
          profile: node.profile || STATION_PROFILE_NAME,
          nodeExe: node.nodeExe.trim(),
          dshEntry: node.dshEntry.trim(),
        },
        options: { ...(opts?.signal ? { signal: opts.signal } : {}), timeoutMs: 90_000 },
      });
    } catch (err) {
      const detail = `探测异常：${err instanceof Error ? err.message : String(err)}`;
      return finish("error", detail, emptyChecks(detail), "REMOTE_SCRIPT_ERROR");
    }

    if (!result.ok) {
      const status: RuntimeNodeProbeStatus = result.code === "UNSUPPORTED_OS" ? "incompatible" : classifyTransportFailureStatus(result.code);
      const detail = result.message;
      const checks = emptyChecks(detail);
      return finish(status, detail, checks, result.code);
    }

    const raw = result.data;
    const osRaw = rec(raw.os);
    const userRaw = rec(raw.user);
    const wdRaw = rec(raw.workDir);
    const profileRaw = rec(raw.profile);
    const credRaw = rec(raw.credentials);
    const selRaw = rec(raw.selected);
    const workerRaw = rec(raw.worker);
    const isWindows = osRaw.isWindows === true;
    const userProfile = str(userRaw.userProfile || raw.userProfile).trim();
    const credentialsPath = userProfile ? winJoin(userProfile, ".dsh", ".credentials.yaml") : "";

    const nodePath = str(selRaw.nodeExe).trim();
    const nodeVersion = str(selRaw.nodeVersion).trim();
    const nodeSatisfies = nodePath.length > 0 && nodeVersionSatisfies(nodeVersion);
    const dshPath = str(selRaw.dshEntry).trim();
    const dshVersion = str(selRaw.dshVersion).trim();
    const dshSatisfies = dshPath.length > 0 && dshVersionSatisfies(dshVersion);

    const workDir = {
      path: str(wdRaw.path) || wdNormalized.value,
      exists: bool(wdRaw.exists),
      isEmpty: !bool(wdRaw.nonEmpty),
      nonEmpty: bool(wdRaw.nonEmpty),
      isReparse: bool(wdRaw.isReparse),
      configExists: bool(wdRaw.configExists),
      configValid: bool(wdRaw.configValid),
      configNodeId: str(wdRaw.configNodeId),
      markerMine: false,
      foreign: false,
      unmanagedContent: false,
    };
    workDir.foreign = workDir.configExists && workDir.configValid && workDir.configNodeId !== node.nodeId;
    workDir.markerMine = workDir.configExists && workDir.configValid && workDir.configNodeId === node.nodeId;
    workDir.unmanagedContent =
      (workDir.nonEmpty && !workDir.configExists) || (workDir.configExists && !workDir.configValid);

    const profile = {
      path: str(profileRaw.path),
      exists: bool(profileRaw.exists),
      managed: bool(profileRaw.managed),
      patchExists: bool(profileRaw.patchExists),
    };
    const credentials = { exists: bool(credRaw.exists), path: credentialsPath };
    const workerBase = readWorker(workerRaw);
    const worker = { ...workerBase, fresh: isWorkerHeartbeatFresh(workerBase, this.nowMs()) };

    const checks: StationProbeChecks = {
      isWindows,
      os: { name: str(osRaw.name), version: str(osRaw.version), is64Bit: typeof osRaw.is64Bit === "boolean" ? osRaw.is64Bit : undefined },
      userProfile,
      node: {
        path: nodePath,
        version: nodeVersion,
        satisfies: nodeSatisfies,
        ...(Array.isArray(raw.nodeCandidates) ? { candidates: raw.nodeCandidates as Record<string, unknown>[] } : {}),
      },
      dsh: {
        path: dshPath,
        version: dshVersion,
        satisfies: dshSatisfies,
        ...(Array.isArray(raw.dshCandidates) ? { candidates: raw.dshCandidates as Record<string, unknown>[] } : {}),
      },
      workDir,
      profile,
      credentials,
      worker,
      items: [],
    };

    const mk = (status: RuntimeNodeProbeStatus, code: string | undefined, detail: string): StationProbeResult => {
      const items: StationProbeCheckItem[] = [
        { name: "os", ok: isWindows, ...(isWindows ? {} : { code: code ?? "UNSUPPORTED_OS" }), detail: isWindows ? `Windows (${checks.os.name || "windows"})` : "仅支持 Windows 远端" },
        { name: "node", ok: nodeSatisfies, ...(nodeSatisfies ? {} : { code: "NODE_VERSION" }), detail: nodePath ? `${nodePath} ${nodeVersion}` : "未发现兼具 >= 24.22.3 的 Node" },
        { name: "dsh", ok: dshSatisfies, ...(dshSatisfies ? {} : { code: "DSH_VERSION" }), detail: dshPath ? `${dshPath} ${dshVersion}` : "未发现 0.3.0-rc.4 DSH 入口" },
        { name: "workDir", ok: !workDir.foreign && !workDir.unmanagedContent && !workDir.isReparse, detail: workDir.markerMine ? "已有本驻点标记" : workDir.foreign ? "属于其它驻点" : workDir.unmanagedContent ? "非空且无本系统标记" : "不存在或为空（待初始化）" },
        { name: "profile", ok: !(profile.exists && !profile.managed), detail: profile.exists ? (profile.managed ? "受管专用 profile" : "已存在同名非受管 profile") : "尚不存在（待初始化）" },
        { name: "credentials", ok: credentials.exists, detail: credentials.exists ? "远端凭据文件存在（不读取内容）" : "远端 USERPROFILE\\.dsh\\.credentials.yaml 不存在" },
        { name: "worker", ok: worker.fresh, detail: worker.exists ? `pid=${worker.pid ?? "?"} heartbeat=${worker.heartbeatAt ?? "无"}${worker.fresh ? "" : "（未运行或心跳过期）"}` : "worker 未运行" },
      ];
      (checks as { items: readonly StationProbeCheckItem[] }).items = items;
      const p: StationProbeResult = { status, detail, probedAt, ...(code ? { code } : {}), checks };
      return p;
    };

    // Build the final (status, code, detail) decision and record in one pass.
    let status: RuntimeNodeProbeStatus = "needs_init";
    let code: string | undefined;
    let detail = "";
    if (!isWindows) {
      status = "incompatible";
      code = "UNSUPPORTED_OS";
      detail = "不兼容：仅支持 Windows 远端（UNSUPPORTED_OS）";
    } else if (node.nodeExe.trim() && nodePath.toLowerCase() !== node.nodeExe.trim().toLowerCase()) {
      status = "incompatible";
      code = "NODE_EXE_INVALID";
      detail = `手填的 Node 路径不可用（${node.nodeExe.trim()}），请修正 nodeExe 或清空后让系统自动发现`;
    } else if (!nodePath) {
      status = "needs_init";
      code = "NEED_NODE_EXE";
      detail = "待初始化：未发现可用 Node（需要 >= 24.22.3）。请安装 Node 或在驻点高级设置中手填 nodeExe";
    } else if (!nodeSatisfies) {
      status = "incompatible";
      code = "NODE_VERSION_UNSUPPORTED";
      detail = `不兼容：远端 Node ${nodeVersion || "（未知版本）"} 低于 24.22.3；可在高级设置手填满足版本的 nodeExe`;
    } else if (node.dshEntry.trim() && dshPath.toLowerCase() !== node.dshEntry.trim().toLowerCase()) {
      status = "incompatible";
      code = "DSH_ENTRY_INVALID";
      detail = `手填的 DSH 入口不可用（${node.dshEntry.trim()}），请修正 dshEntry 或清空后让系统自动发现`;
    } else if (!dshPath) {
      status = "needs_init";
      code = "NEED_DSH_ENTRY";
      detail = "待初始化：未发现 DSH 入口（需要 0.3.0-rc.4 的 apps/cli/lib/bin.js）。请在驻点高级设置中手填 dshEntry";
    } else if (!dshSatisfies) {
      status = "incompatible";
      code = "DSH_VERSION_MISMATCH";
      detail = `不兼容：远端 DSH 版本 ${dshVersion || "（未知）"} 不是 0.3.0-rc.4（需要 Node 运行 apps/cli/lib/bin.js）`;
    } else if (workDir.isReparse) {
      status = "incompatible";
      code = "STATION_UNSAFE_REPARSE";
      detail = "不兼容：工作目录或其子目录是重解析点/junction/符号链接，拒绝访问与初始化（STATION_UNSAFE_REPARSE）";
    } else if (workDir.foreign) {
      status = "incompatible";
      code = "STATION_WORKDIR_FOREIGN";
      detail = "工作目录属于另一个驻点（station/config.json 的 nodeId 不一致），拒绝覆盖";
    } else if (!workDir.markerMine && workDir.unmanagedContent) {
      status = "incompatible";
      code = "STATION_WORKDIR_NOT_EMPTY";
      detail = "工作目录非空且没有本系统的驻点标记，拒绝初始化以免覆盖已有内容；请换一个空目录";
    } else if (profile.exists && !profile.managed) {
      status = "incompatible";
      code = "STATION_PROFILE_NOT_MANAGED";
      detail = "远端已存在同名 profile，但不是本系统管理的 headless 驻点 profile；拒绝覆盖/删除";
    } else if (workDir.markerMine) {
      if (!profile.exists || !profile.patchExists || !worker.fresh) {
        status = "needs_init";
        code = "STATION_NEEDS_FINISH";
        detail = !profile.exists
          ? "待续做初始化：专用 profile 尚未创建"
          : !profile.patchExists
            ? "待续做初始化：专用 profile 补丁 cordis.patch.yml 尚未写入"
            : "待续做初始化：worker 未运行或心跳过期；可再次执行初始化拉起 worker";
      } else {
        status = "ready";
        detail = `远端就绪：Node ${nodeVersion} · DSH ${dshVersion} · worker 运行中（心跳 ${worker.heartbeatAt}）`;
      }
    } else if (!credentials.exists) {
      status = "needs_init";
      code = "STATION_CREDENTIALS_MISSING";
      detail = `待初始化：远端凭据文件不存在（${credentialsPath || "USERPROFILE\\.dsh\\.credentials.yaml"}）；不会复制本机凭据，请先在远端准备模型凭据`;
    } else {
      status = "needs_init";
      detail = `待初始化：Node ${nodeVersion} · DSH ${dshVersion}；工作目录 ${node.workDir}`;
    }

    const resultObj = mk(status, code, detail);
    if (!record) return resultObj;

    const discovered: { nodeExe?: string; dshEntry?: string; dshHome?: string } = {};
    if (!node.nodeExe.trim() && nodeSatisfies) discovered.nodeExe = nodePath;
    if (!node.dshEntry.trim() && dshSatisfies) discovered.dshEntry = dshPath;
    if (!node.dshHome.trim()) discovered.dshHome = winJoin(node.workDir, "home");
    const update: RecordRuntimeNodeProbeInput = {
      status,
      detail: clipStationText(detail, 500),
      workerState: {
        exists: worker.exists,
        alive: worker.alive,
        fresh: worker.fresh,
        pid: worker.pid,
        heartbeatAt: worker.heartbeatAt,
        stale: worker.stale,
        version: worker.version,
        checkedAt: probedAt,
      },
      ...discovered,
    };
    const station = await this.recordProbe(node.nodeId, update, opts);
    return { ...resultObj, ...(station ? { station } : {}) };
  }

  private resolveWorkerSource(): { source: string; version: string; sha256: string } | null {
    let source: string | null = null;
    if (typeof this.workerSourceOverride === "string" && this.workerSourceOverride.length > 0) {
      source = this.workerSourceOverride;
    } else {
      const candidates: string[] = [];
      if (this.workerAssetPathOverride) candidates.push(this.workerAssetPathOverride);
      try {
        const here = dirname(fileURLToPath(import.meta.url));
        candidates.push(join(here, "station-worker.mjs"));
        candidates.push(join(here, "station", "worker.mjs"));
      } catch {
        /* ignore */
      }
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          try {
            source = readFileSync(candidate, "utf8");
            if (source.trim().length > 0) break;
            source = null;
          } catch {
            source = null;
          }
        }
      }
    }
    if (source === null || source.trim().length === 0) return null;
    const m = WORKER_VERSION_RE.exec(source);
    const version = m && m[1] ? m[1] : STATION_WORKER_VERSION_FALLBACK;
    const sha256 = createHash("sha256").update(Buffer.from(source, "utf8")).digest("hex");
    return { source, version, sha256 };
  }

  /**
   * Idempotent provisioning. Re-probes first; only empty / already-owned workDirs proceed.
   * The remote `initialize` op writes station/config.json, installs the worker asset, creates the
   * dedicated headless profile only when missing, writes the R1 patch, validates `--dump-config`,
   * starts the worker only when not running and registers per-user HKCU autostart.
   */
  async initialize(
    node: RuntimeNodeView,
    opts?: {
      readonly signal?: AbortSignal;
      readonly actorId?: string;
      readonly attribution?: CallAttributionOptions;
      readonly registerAutostart?: boolean;
    },
  ): Promise<StationInitializeOutcome> {
    const wdNormalized = normalizeRuntimeNodeWorkDir(node.workDir);
    if (!wdNormalized.ok) {
      return { ok: false, code: wdNormalized.code, message: wdNormalized.message };
    }
    const probeRes = await this.probe(node, {
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.actorId !== undefined ? { actorId: opts.actorId } : {}),
      ...(opts?.attribution !== undefined ? { attribution: opts.attribution } : {}),
    });
    const stationAfterProbe = probeRes.station ?? node;

    if (probeRes.status === "offline" || probeRes.status === "error") {
      return {
        ok: false,
        code: probeRes.code ?? "STATION_OFFLINE",
        message: probeRes.detail,
        probe: probeRes,
        station: probeRes.station,
      };
    }
    if (probeRes.status === "incompatible") {
      const probeCode = probeRes.code ?? "STATION_INCOMPATIBLE";
      if (probeCode === "STATION_WORKDIR_NOT_EMPTY" || probeCode === "STATION_WORKDIR_FOREIGN" || probeCode === "STATION_PROFILE_NOT_MANAGED" || probeCode === "STATION_UNSAFE_REPARSE") {
        return { ok: false, code: probeCode, message: probeRes.detail, causeCode: probeCode, probe: probeRes, station: probeRes.station };
      }
      return { ok: false, code: "STATION_INCOMPATIBLE", causeCode: probeCode, message: probeRes.detail, probe: probeRes, station: probeRes.station };
    }
    if (probeRes.status === "needs_init") {
      if (probeRes.code === "STATION_CREDENTIALS_MISSING") {
        return { ok: false, code: "STATION_CREDENTIALS_MISSING", causeCode: probeRes.code, message: probeRes.detail, probe: probeRes, station: probeRes.station };
      }
      if (probeRes.code === "NEED_NODE_EXE" || probeRes.code === "NEED_DSH_ENTRY") {
        return { ok: false, code: probeRes.code, causeCode: probeRes.code, message: probeRes.detail, probe: probeRes, station: probeRes.station };
      }
    }

    const checks = probeRes.checks;
    const effectiveHome = winJoin(wdNormalized.value, "home");
    if (node.dshHome.trim() && trimTrailingSeparators(node.dshHome.trim()).toLowerCase() !== effectiveHome.toLowerCase()) {
      return {
        ok: false,
        code: "INVALID_STATION_DSH_HOME",
        message: "驻点的 DSH_HOME 必须是 <workDir>\\home（专用隔离 home，不能复用其它目录）",
        probe: probeRes,
        station: probeRes.station,
      };
    }
    const nodeExe = (stationAfterProbe.nodeExe || checks.node.path || "").trim();
    const dshEntry = (stationAfterProbe.dshEntry || checks.dsh.path || "").trim();
    if (!nodeExe || !checks.node.satisfies) {
      return { ok: false, code: "NEED_NODE_EXE", message: "未发现可用 Node（>= 24.22.3），请检查 nodeExe / 自动发现", probe: probeRes, station: probeRes.station };
    }
    if (!dshEntry || !checks.dsh.satisfies) {
      return { ok: false, code: "NEED_DSH_ENTRY", message: "未发现可用 DSH 入口（0.3.0-rc.4），请检查 dshEntry / 自动发现", probe: probeRes, station: probeRes.station };
    }
    if (!checks.userProfile) {
      return { ok: false, code: "STATION_CREDENTIALS_MISSING", message: "远端未返回 USERPROFILE，无法确定远端凭据文件位置", probe: probeRes, station: probeRes.station };
    }
    const credentialsPath = winJoin(checks.userProfile, ".dsh", ".credentials.yaml");
    if (!checks.credentials.exists) {
      return { ok: false, code: "STATION_CREDENTIALS_MISSING", message: `远端凭据文件不存在（${credentialsPath}）；请先在远端准备模型凭据，不会复制本机凭据`, probe: probeRes, station: probeRes.station };
    }

    const worker = this.resolveWorkerSource();
    if (!worker) {
      return { ok: false, code: "STATION_WORKER_ASSET_MISSING", message: "构建产物缺少 station-worker.mjs，请重新执行 node scripts/build.mjs", probe: probeRes, station: probeRes.station };
    }
    const profile = node.profile || STATION_PROFILE_NAME;
    const patchContent = buildStationProfilePatch(credentialsPath);
    const payload: Record<string, unknown> = {
      workDir: wdNormalized.value,
      nodeId: node.nodeId,
      profile,
      nodeExe,
      dshEntry,
      dshHome: effectiveHome,
      credentialsPath,
      patchContent,
      workerSourceBase64: Buffer.from(worker.source, "utf8").toString("base64"),
      workerSha256: worker.sha256,
      workerVersion: worker.version,
      taskTimeoutMs: this.taskTimeoutMs,
      registerAutostart: opts?.registerAutostart !== false,
    };

    let res;
    try {
      res = await this.transport.call({
        target: stationTargetFromNode(stationAfterProbe),
        op: "initialize",
        payload,
        options: { ...(opts?.signal ? { signal: opts.signal } : {}), timeoutMs: 230_000 },
      });
    } catch (err) {
      const message = `初始化调用异常：${err instanceof Error ? err.message : String(err)}`;
      const station = await this.recordProbe(
        node.nodeId,
        { status: "error", detail: clipStationText(message, 500) },
        opts,
      );
      return { ok: false, code: "REMOTE_SCRIPT_ERROR", message, probe: probeRes, ...(station ? { station } : {}) };
    }

    if (!res.ok) {
      const failStatus: RuntimeNodeProbeStatus =
        INIT_CONFLICT_CODES.has(res.code)
          ? (res.code === "STATION_CREDENTIALS_MISSING" || res.code === "NEED_NODE_EXE" || res.code === "NEED_DSH_ENTRY" ? "needs_init" : "incompatible")
          : classifyTransportFailureStatus(res.code);
      const station = await this.recordProbe(
        node.nodeId,
        { status: failStatus, detail: clipStationText(res.message, 500) },
        opts,
      );
      return {
        ok: false,
        code: res.code,
        message: res.message,
        probe: probeRes,
        ...(station ? { station } : {}),
      };
    }

    const data = res.data;
    const rawSteps = Array.isArray(data.steps) ? data.steps : [];
    let steps: StationInitializeStep[] = rawSteps.map((raw, idx) => {
      const s = rec(raw);
      const st = s.status === "ok" || s.status === "skipped" || s.status === "failed" ? s.status : "failed";
      return { name: str(s.name) || `step_${idx + 1}`, status: st, detail: clipStationText(str(s.detail), 400) };
    });
    const wRaw = rec(data.worker);
    const workerSummary: StationInitializeWorker = {
      alive: wRaw.alive === true,
      pid: num(wRaw.pid),
      heartbeatAt: typeof wRaw.heartbeatAt === "string" ? wRaw.heartbeatAt : null,
      stale: wRaw.stale === true,
      version: str(wRaw.version),
    };
    const workerFresh = isWorkerHeartbeatFresh(wRaw, this.nowMs());
    const claimReady = data.ready === true;
    let ready = claimReady && workerFresh && !steps.some((s) => s.status === "failed");
    if (!ready && !steps.some((s) => s.status === "failed")) {
      const detail = claimReady
        ? "未观察到 worker 实际新鲜心跳（或心跳已过期），不能判定就绪"
        : "远端引导脚本未确认就绪";
      steps = [...steps, { name: "ready_check", status: "failed", detail }];
    }
    const changed = data.changed === true;
    const firstFailed = steps.find((s) => s.status === "failed");
    const detailReady = `初始化完成：Node ${checks.node.version} · DSH ${checks.dsh.version} · worker 已就绪（心跳 ${workerSummary.heartbeatAt ?? "已确认"}）`;
    const detailFailed = `初始化未完成：${firstFailed ? `${firstFailed.name} - ${firstFailed.detail}` : "未确认就绪"}`;
    const workerState = {
      exists: true,
      alive: workerSummary.alive,
      fresh: workerFresh,
      pid: workerSummary.pid,
      heartbeatAt: workerSummary.heartbeatAt,
      stale: workerSummary.stale,
      version: workerSummary.version,
      checkedAt: this.now(),
    };
    const recordUpdate: RecordRuntimeNodeProbeInput = {
      status: ready ? "ready" : "error",
      detail: clipStationText(ready ? detailReady : detailFailed, 500),
      workerState,
      ...(ready ? { lastInitAt: this.now() } : {}),
    };
    const station = await this.recordProbe(node.nodeId, recordUpdate, opts);
    const finalStation = station ?? probeRes.station ?? stationAfterProbe;
    if (!ready) {
      this.logger?.warn?.(
        `[dsh-superfish:station] initialize incomplete node=${node.nodeId}: ${firstFailed?.name ?? "unknown"} (${firstFailed?.detail ?? "not ready"})`,
      );
    }
    return {
      ok: true,
      ready,
      changed,
      steps,
      worker: workerSummary,
      station: finalStation,
      probe: probeRes,
    };
  }
}
