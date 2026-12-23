/**
 * Layer 3 — `StationRelay` (`src/app/station-relay.ts`): durable remote-station task state machine.
 *
 * Synchronous DB writes only; every network/SSH operation goes through the injected
 * `StationTransport` and awaits outside SQLite. One poll round per enabled station is single-flight
 * and serialized. Public methods: start / dispose / drain / pollAllOnce / pollStation / submitTask
 * (+ setTransport, kick as test/assembly seams).
 *
 * State machine per node (bounded, idempotent, never auto-re-executes an already submitted taskId):
 *   queued --enqueue ok--> submitted --worker state--> accepted -> running
 *   any nonterminal --valid completed outbox--> completed --completeStationTaskWithReply--> replied
 *   any nonterminal --failed outbox / worker failed / invalid result--> failed (no BOT reply)
 *   replied|failed --ack ok--> ackedAt set (terminal rows only accept ackedAt)
 *
 * Ordering guarantees:
 *  - Reply is inserted (atomic control.sqlite tx) BEFORE the remote outbox is ACKed.
 *  - ACK failure leaves `ackedAt` NULL; later rounds only retry ACK — no second reply/fetch.
 *  - Queue submit timeouts keep the task `queued` with lastError/nextRetryAt; same taskId is
 *    re-enqueued on retry (remote inbox write is idempotent).
 *  - Artifacts are downloaded BEFORE the reply, chunk-verified by size/sha256, written only under
 *    `<artifactsRoot>/<nodeId>/<taskId>/<relPath>` with local symlink/traversal guards; a single
 *    artifact failure is recorded as `localError` and mentioned in the reply without failing the
 *    model's answer. Invalid outbox metadata fails the whole task (`STATION_OUTBOX_INVALID`).
 *  - dispose() aborts in-flight calls and every await is followed by a disposed check before any
 *    further DB write; in-flight tasks are never marked failed because of a local shutdown.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CallAttributionOptions, EngineForRuntime } from "../domain/engine.ts";
import {
  canTransitionStationTask,
  normalizeStationWorkspaceSummary,
  type RuntimeNodeView,
  type StationTaskArtifact,
  type StationTaskStatePatch,
  type StationTaskStatus,
  type StationTaskView,
} from "../domain/runtime-stations.ts";
import {
  isPlainStationRecord,
  stationTargetFromNode,
  type StationTransport,
  type StationTransportResult,
} from "./station-transport.ts";
import {
  persistTargetReceipt,
  type TargetDispatchReceipt,
} from "./steering-receipts.ts";

export const STATION_ARTIFACT_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const STATION_ARTIFACT_MAX_FILES = 20;
export const STATION_ARTIFACT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const STATION_OUTBOX_MAX_BYTES = 32 * 1024 * 1024;
export const STATION_OUTBOX_CHUNK_BYTES = 524288;
export const STATION_RELAY_ACTIVE_POLL_MS = 10_000;
export const STATION_RELAY_IDLE_POLL_MS = 45_000;
export const STATION_RELAY_MAX_BACKOFF_MS = 60_000;
export const STATION_RELAY_DEFAULT_LOST_AFTER_MS = 10 * 60 * 1000;

export interface StationRelayLoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface StationRelayTimerImpl {
  readonly set: (fn: () => void, ms: number) => unknown;
  readonly clear: (handle: unknown) => void;
}

export interface StationRelayOptions {
  readonly engine: EngineForRuntime;
  readonly transport: StationTransport;
  readonly logger?: StationRelayLoggerLike | null;
  /** Local directory for verified artifact copies: `<artifactsRoot>/<nodeId>/<taskId>/<relPath>`. */
  readonly artifactsRoot: string;
  readonly now?: () => number;
  readonly fetchChunkBytes?: number;
  readonly lostAfterMs?: number;
  readonly activePollMs?: number;
  readonly idlePollMs?: number;
  readonly maxBackoffMs?: number;
  readonly fetchTimeoutMs?: number;
  readonly statusTimeoutMs?: number;
  readonly ackTimeoutMs?: number;
  readonly enqueueTimeoutMs?: number;
  readonly timers?: StationRelayTimerImpl;
}

export interface StationPollSummary {
  readonly nodeId: string;
  readonly submitted: number;
  readonly accepted: number;
  readonly running: number;
  readonly completed: number;
  readonly replied: number;
  readonly failed: number;
  readonly acked: number;
  readonly fetched: number;
  readonly artifactsFetched: number;
  readonly errors: readonly string[];
  /** Tasks still requiring work after this round (nonterminal + terminal rows without ackedAt). */
  readonly pending: number;
  readonly skipped?: string;
}

export interface StationPollAllSummary {
  readonly nodes: readonly StationPollSummary[];
  readonly fetched: number;
  readonly finalized: number;
  readonly acked: number;
  readonly errors: readonly string[];
  readonly pending: number;
}

function emptySummary(nodeId: string): StationPollSummary {
  return {
    nodeId,
    submitted: 0,
    accepted: 0,
    running: 0,
    completed: 0,
    replied: 0,
    failed: 0,
    acked: 0,
    fetched: 0,
    artifactsFetched: 0,
    errors: [],
    pending: 0,
  };
}

function clipText(raw: unknown, max: number): string {
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function safeReceiptPatch(patch: Partial<TargetDispatchReceipt>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function isSafeArtifactRelPath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const rel = raw;
  if (rel.length === 0 || rel.length > 400) return false;
  if (rel.includes("\\") || rel.includes(":") || rel.includes("\0")) return false;
  if (rel.startsWith("/") || rel.endsWith("/") || rel.includes("//")) return false;
  if (/[\u0000-\u001f<>"|?*]/.test(rel)) return false;
  for (const seg of rel.split("/")) {
    if (seg.length === 0 || seg === "." || seg === "..") return false;
    if (seg.endsWith(" ") || seg.endsWith(".")) return false;
  }
  return true;
}

function sanitizeRemoteCode(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(raw.trim())) return raw.trim();
  return fallback;
}

export function composeStationReplyBody(
  replyText: string,
  artifacts: readonly StationTaskArtifact[],
  artifactsWarning?: string,
): string {
  const warning = typeof artifactsWarning === "string" ? artifactsWarning.trim() : "";
  if (artifacts.length === 0 && warning.length === 0) return replyText;
  const lines: string[] = ["", "", "---"];
  if (warning.length > 0) {
    // Workers (1.0.1+) already prefix their own warning with "产物清单未生成："; older callers /
    // tests pass a bare reason. Normalize once so the real wire value never doubles the prefix.
    const PREFIX = "产物清单未生成：";
    const bare = warning.startsWith(PREFIX)
      ? warning.slice(PREFIX.length).trim()
      : warning.startsWith("产物清单未生成:")
        ? warning.slice("产物清单未生成:".length).trim()
        : warning;
    lines.push(`${PREFIX}${bare}；任务答复仍完整回传`);
  }
  if (artifacts.length > 0) {
    lines.push("产物回传：");
    for (const a of artifacts) {
      const relPath = typeof a.relPath === "string" ? a.relPath : "(unknown)";
      if (typeof a.localPath === "string" && a.localPath.length > 0) {
        lines.push(`- \`${relPath}\` → 已回传：\`${a.localPath}\``);
      } else {
        lines.push(`- \`${relPath}\` → 未回传：${typeof a.localError === "string" && a.localError ? a.localError : "保留在远端工作目录"}`);
      }
    }
  }
  return `${replyText}\n${lines.join("\n")}`;
}

/** Extract the bounded artifacts warning persisted in a task's resultJson ("" when absent). */
function taskArtifactsWarning(task: StationTaskView): string {
  const raw = task.resultJson.artifactsWarning;
  return typeof raw === "string" ? clipText(raw.trim(), 500) : "";
}

interface ArtifactMeta {
  readonly relPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly transferable: boolean;
}

interface NormalizedOutbox {
  readonly status: "completed" | "failed";
  readonly replyText: string;
  readonly artifacts: readonly ArtifactMeta[];
  readonly sessionId: string;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly workerVersion: string;
  readonly startedAt: string;
  readonly finishedAt: string;
}

function validateOutboxEnvelope(
  raw: unknown,
  task: StationTaskView,
): { readonly ok: true; readonly value: NormalizedOutbox } | { readonly ok: false; readonly detail: string } {
  if (!isPlainStationRecord(raw)) return { ok: false, detail: "远端结果格式异常。" };
  if (raw.protocol !== 1) return { ok: false, detail: "远端结果版本不受支持。" };
  if (raw.taskId !== task.taskId) return { ok: false, detail: "远端结果与当前任务不匹配。" };
  if (raw.nodeId !== task.nodeId) return { ok: false, detail: "远端结果与当前任务不匹配。" };
  if (raw.botId !== undefined && raw.botId !== "" && raw.botId !== task.botId) {
    return { ok: false, detail: "远端结果与当前任务不匹配。" };
  }
  const statusRaw = raw.status;
  if (statusRaw !== "completed" && statusRaw !== "failed") {
    return { ok: false, detail: "远端结果状态异常。" };
  }
  const workerVersion = typeof raw.workerVersion === "string" ? raw.workerVersion : "";
  const startedAt = typeof raw.startedAt === "string" ? raw.startedAt : "";
  const finishedAt = typeof raw.finishedAt === "string" ? raw.finishedAt : "";
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : "";
  if (statusRaw === "failed") {
    const err = isPlainStationRecord(raw.error) ? raw.error : {};
    const code = sanitizeRemoteCode(err.code, "WORKER_FAILED");
    const message = typeof err.message === "string" && err.message.trim() ? err.message : "远端任务执行失败";
    return {
      ok: true,
      value: {
        status: "failed",
        replyText: "",
        artifacts: [],
        sessionId,
        errorCode: code,
        errorDetail: clipText(message, 500),
        workerVersion,
        startedAt,
        finishedAt,
      },
    };
  }
  const replyText = typeof raw.replyText === "string" ? raw.replyText : "";
  if (replyText.trim().length === 0) return { ok: false, detail: "远端返回了空回复。" };
  if (raw.artifacts !== undefined && !Array.isArray(raw.artifacts)) {
    return { ok: false, detail: "远端产物清单格式异常。" };
  }
  const rawArtifacts: unknown[] = Array.isArray(raw.artifacts) ? raw.artifacts : [];
  if (rawArtifacts.length > STATION_ARTIFACT_MAX_FILES) {
    return { ok: false, detail: `产物数量超过上限（最多 ${STATION_ARTIFACT_MAX_FILES} 个）。` };
  }
  const artifacts: ArtifactMeta[] = [];
  let transferableCount = 0;
  let transferableTotal = 0;
  for (let i = 0; i < rawArtifacts.length; i += 1) {
    const item = rawArtifacts[i];
    if (!isPlainStationRecord(item)) return { ok: false, detail: "远端产物信息格式异常。" };
    if (!isSafeArtifactRelPath(item.relPath)) {
      return { ok: false, detail: "远端产物路径无效。" };
    }
    const sizeBytes = item.sizeBytes;
    if (typeof sizeBytes !== "number" || !Number.isInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > 1e12) {
      return { ok: false, detail: "远端产物大小异常。" };
    }
    const sha256 = typeof item.sha256 === "string" ? item.sha256.toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      return { ok: false, detail: "远端产物校验信息异常。" };
    }
    if (typeof item.transferable !== "boolean") {
      return { ok: false, detail: "远端产物状态异常。" };
    }
    const transferable = item.transferable;
    if (transferable) {
      if (sizeBytes > STATION_ARTIFACT_MAX_FILE_BYTES) {
        return { ok: false, detail: "单个产物超过可回传的大小上限。" };
      }
      transferableCount += 1;
      transferableTotal += sizeBytes;
      if (transferableCount > STATION_ARTIFACT_MAX_FILES || transferableTotal > STATION_ARTIFACT_MAX_TOTAL_BYTES) {
        return { ok: false, detail: "可回传的产物超过数量或总大小上限。" };
      }
    }
    artifacts.push({ relPath: item.relPath, sizeBytes, sha256, transferable });
  }
  return {
    ok: true,
    value: {
      status: "completed",
      replyText,
      artifacts,
      sessionId,
      errorCode: "",
      errorDetail: "",
      workerVersion,
      startedAt,
      finishedAt,
    },
  };
}

export class StationRelay {
  private transport: StationTransport;
  private readonly engine: EngineForRuntime;
  private readonly logger: StationRelayLoggerLike | null;
  private readonly artifactsRoot: string;
  private readonly now: () => number;
  private readonly fetchChunkBytes: number;
  private readonly lostAfterMs: number;
  private readonly activePollMs: number;
  private readonly idlePollMs: number;
  private readonly maxBackoffMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly statusTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly enqueueTimeoutMs: number;
  private readonly timerImpl: StationRelayTimerImpl;

  private started = false;
  private disposed = false;
  private nextTimer: unknown | null = null;
  private timerRoundActive = false;
  private kickPending = false;
  private consecutiveErrors = 0;
  /** Per-node consecutive error streaks (a failing station must not back off every other station). */
  private readonly nodeErrorStreak = new Map<string, number>();
  /** Per-node earliest next automatic poll time (ms epoch); timer rounds skip nodes before this. */
  private readonly nodeNextDueAt = new Map<string, number>();
  private readonly controllers = new Set<AbortController>();
  private readonly activeRuns = new Set<Promise<StationPollSummary>>();
  private readonly nodeRuns = new Map<string, Promise<StationPollSummary>>();

  constructor(options: StationRelayOptions) {
    if (!options || typeof options.artifactsRoot !== "string" || options.artifactsRoot.trim().length === 0) {
      throw new Error("StationRelay requires artifactsRoot");
    }
    this.transport = options.transport;
    this.engine = options.engine;
    this.logger = options.logger ?? null;
    this.artifactsRoot = resolve(options.artifactsRoot);
    this.now = options.now ?? (() => Date.now());
    const chunk = options.fetchChunkBytes;
    this.fetchChunkBytes = typeof chunk === "number" && Number.isFinite(chunk) ? Math.max(1, Math.min(524_288, Math.floor(chunk))) : 524_288;
    this.lostAfterMs = options.lostAfterMs ?? STATION_RELAY_DEFAULT_LOST_AFTER_MS;
    this.activePollMs = options.activePollMs ?? STATION_RELAY_ACTIVE_POLL_MS;
    this.idlePollMs = options.idlePollMs ?? STATION_RELAY_IDLE_POLL_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? STATION_RELAY_MAX_BACKOFF_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 60_000;
    this.statusTimeoutMs = options.statusTimeoutMs ?? 30_000;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 30_000;
    this.enqueueTimeoutMs = options.enqueueTimeoutMs ?? 30_000;
    this.timerImpl =
      options.timers ??
      {
        set: (fn, ms) => {
          const t = setTimeout(fn, ms);
          (t as { unref?: () => void }).unref?.();
          return t;
        },
        clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      };
  }

  /** Test seam: swap the injected transport (never used in production). */
  setTransport(transport: StationTransport): void {
    this.transport = transport;
  }

  private iso(ms: number = this.now()): string {
    return new Date(ms).toISOString();
  }

  private warn(text: string): void {
    try {
      this.logger?.warn?.(`[dsh-superfish:station] ${clipText(text, 600)}`);
    } catch {
      /* logging must never break relay */
    }
  }

  private relayAttr(taskId: string): CallAttributionOptions {
    return {
      actorKind: "worker",
      humanApprovalVerified: false,
      attribution: {
        actorKind: "worker",
        actorId: "host:station-relay",
        onBehalfOf: null,
        recordedBy: "host:station-relay",
        delegationRef: taskId,
      },
    };
  }

  private backoffMs(attempts: number): number {
    const n = Number.isFinite(attempts) && attempts > 8 ? 8 : Math.max(0, Math.floor(attempts || 0));
    return Math.min(this.maxBackoffMs, 3_000 * Math.pow(2, Math.min(5, n)));
  }

  private updateTask(
    taskId: string,
    patch: StationTaskStatePatch,
    errorSink: string[],
  ): StationTaskView | null {
    try {
      const res = this.engine.updateStationTaskState(taskId, patch, "host:station-relay", this.relayAttr(taskId));
      if (res.ok) return res.data;
      errorSink.push(`${taskId}:state:${res.code}`);
      this.warn(`updateStationTaskState(${taskId}) failed: ${res.code}`);
      return null;
    } catch (err) {
      errorSink.push(`${taskId}:state:exception`);
      this.warn(`updateStationTaskState(${taskId}) threw: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private patchReceipt(task: StationTaskView, patch: Partial<TargetDispatchReceipt>): void {
    try {
      let defaultStatus: TargetDispatchReceipt["status"];
      if (task.status === "replied") defaultStatus = "delivered";
      else if (task.status === "failed") defaultStatus = "failed";
      else defaultStatus = "queued";
      const withStatus: Partial<TargetDispatchReceipt> = {
        ...patch,
        taskId: task.taskId,
        ...(task.nodeId ? { nodeId: task.nodeId } : {}),
        nodeName: task.nodeName,
        ...(patch.remoteState === undefined ? { remoteState: task.status } : {}),
        ...(patch.status === undefined ? { status: defaultStatus } : {}),
      };
      const roleRaw = typeof task.payload?.role === "string" ? task.payload.role : "worker";
      const role = roleRaw === "pm" || roleRaw === "leader" || roleRaw === "worker" ? roleRaw : "worker";
      const appendReceipt: TargetDispatchReceipt = {
        membershipId: task.membershipId ?? "",
        botId: task.botId,
        botName: task.botNameSnapshot || task.botId,
        role,
        hostSessionId: null,
        autoSpawned: false,
        status: "queued",
        taskId: task.taskId,
        ...(task.nodeId ? { nodeId: task.nodeId } : {}),
        nodeName: task.nodeName,
        remoteState: "queued",
      };
      const res = persistTargetReceipt(
        this.engine,
        task.roomMessageId,
        { taskId: task.taskId, botId: task.botId, membershipId: task.membershipId },
        withStatus,
        { appendIfMissing: appendReceipt },
      );
      if (!res.updated) {
        this.warn(`receipt update for task ${task.taskId} not applied: ${res.code ?? (res.matched ? "update_failed" : "target_missing")}`);
      }
    } catch (err) {
      this.warn(`receipt update threw for task ${task.taskId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Terminal receipt recovery (crash window after reply/failure commit, before receipt write).
   * Runs on every enabled-node poll without contacting the remote; strictly matches target by
   * taskId (never by botId fallback), preserves other targets/detail fields and never re-replies.
   */
  private reconcileTerminalReceipts(nodeId: string): void {
    try {
      const res = this.engine.listStationTasks({ nodeId, limit: 200 });
      if (!res.ok) return;
      for (const t of res.data) {
        if (t.nodeId !== nodeId) continue;
        if (t.status !== "replied" && t.status !== "failed") continue;
        const msgRes = this.engine.getRoomMessage(t.roomMessageId);
        if (!msgRes.ok || !msgRes.data) continue;
        const detail = isPlainStationRecord(msgRes.data.deliveryDetail) ? msgRes.data.deliveryDetail : {};
        const targets = Array.isArray(detail.targets) ? detail.targets : [];
        let rec: Record<string, unknown> | null = null;
        for (const item of targets) {
          if (isPlainStationRecord(item) && item.taskId === t.taskId) {
            rec = item;
            break;
          }
        }
        let satisfied = false;
        const warning = taskArtifactsWarning(t);
        if (rec) {
          if (t.status === "replied") {
            const recWarning = typeof rec.artifactsWarning === "string" ? rec.artifactsWarning : "";
            satisfied =
              rec.status === "delivered"
              && rec.remoteState === "replied"
              && rec.taskId === t.taskId
              && recWarning === warning;
          } else {
            satisfied =
              rec.status === "failed"
              && rec.remoteState === "failed"
              && rec.taskId === t.taskId
              && rec.code === (t.errorCode || "STATION_TASK_FAILED");
          }
          if (satisfied && t.nodeId !== null && rec.nodeId !== t.nodeId) satisfied = false;
          if (satisfied && t.nodeName && rec.nodeName !== t.nodeName) satisfied = false;
        }
        if (satisfied) continue;
        if (t.status === "replied") {
          this.patchReceipt(t, {
            status: "delivered",
            remoteState: "replied",
            ...(warning ? { artifactsWarning: warning } : {}),
          });
        } else {
          const code = t.errorCode || "STATION_TASK_FAILED";
          this.patchReceipt(t, {
            status: "failed",
            remoteState: "failed",
            code,
            reason: clipText(t.errorDetail || t.lastError || "远端任务失败", 200),
          });
        }
      }
    } catch (err) {
      this.warn(`terminal receipt reconciliation failed for node ${nodeId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private countPending(nodeId: string): number {
    try {
      const res = this.engine.listActiveStationTasks();
      if (!res.ok) return 0;
      return res.data.filter((t) => t.nodeId === nodeId).length;
    } catch {
      return 0;
    }
  }

  // ── Timer scheduling ──────────────────────────────────────────────────────

  private arm(ms: number): void {
    if (!this.started || this.disposed) return;
    if (this.nextTimer !== null) {
      try {
        this.timerImpl.clear(this.nextTimer);
      } catch {
        /* ignore */
      }
      this.nextTimer = null;
    }
    const delay = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
    try {
      this.nextTimer = this.timerImpl.set(() => {
        this.nextTimer = null;
        void this.timerRound();
      }, delay);
    } catch (err) {
      this.warn(`timer schedule failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async timerRound(): Promise<void> {
    if (!this.started || this.disposed) return;
    this.timerRoundActive = true;
    let summary: StationPollAllSummary | null = null;
    try {
      summary = await this.pollAllOnce({ respectBackoff: true });
    } catch (err) {
      this.warn(`timer poll failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.timerRoundActive = false;
    if (!this.started || this.disposed) return;
    const nowMs = this.now();
    let globalErrorDelay: number | null = null;
    if (summary) {
      if (summary.nodes.length === 0 && summary.errors.length > 0) {
        // Engine-level failure (listRuntimeNodes/listActiveStationTasks) has no per-node attribution.
        this.consecutiveErrors += 1;
        globalErrorDelay = Math.min(this.maxBackoffMs, 5_000 * Math.pow(2, Math.min(4, this.consecutiveErrors - 1)));
      } else {
        this.consecutiveErrors = 0;
      }
      for (const nodeSummary of summary.nodes) {
        const prior = this.nodeErrorStreak.get(nodeSummary.nodeId) ?? 0;
        const streak = nodeSummary.errors.length > 0 ? prior + 1 : 0;
        if (streak > 0) this.nodeErrorStreak.set(nodeSummary.nodeId, streak);
        else this.nodeErrorStreak.delete(nodeSummary.nodeId);
        // Each station keeps its own backoff streak: one poisoned task/station can no longer push
        // every healthy station's poll period to maxBackoffMs (60s).
        const delay = streak > 0
          ? Math.min(this.maxBackoffMs, 5_000 * Math.pow(2, Math.min(4, streak - 1)))
          : nodeSummary.pending > 0
            ? this.activePollMs
            : this.idlePollMs;
        this.nodeNextDueAt.set(nodeSummary.nodeId, nowMs + delay);
      }
    } else {
      this.consecutiveErrors += 1;
    }
    if (this.kickPending) {
      this.kickPending = false;
      this.nodeNextDueAt.clear();
      this.arm(150);
      return;
    }
    let enabledIds: Set<string> | null = null;
    try {
      const nodesRes = this.engine.listRuntimeNodes();
      if (nodesRes.ok) enabledIds = new Set(nodesRes.data.filter((n) => n.enabled).map((n) => n.nodeId));
    } catch {
      enabledIds = null;
    }
    let nextDue = Number.POSITIVE_INFINITY;
    for (const [nodeId, at] of [...this.nodeNextDueAt]) {
      if (enabledIds !== null && !enabledIds.has(nodeId)) {
        this.nodeNextDueAt.delete(nodeId);
        this.nodeErrorStreak.delete(nodeId);
        continue;
      }
      if (at < nextDue) nextDue = at;
    }
    let delay: number;
    if (globalErrorDelay !== null) {
      // Engine-level failure: back off globally; never spin on stale per-node due times.
      delay = globalErrorDelay;
    } else if (nextDue !== Number.POSITIVE_INFINITY) {
      delay = Math.max(0, nextDue - nowMs);
    } else if (summary === null) {
      delay = Math.min(this.maxBackoffMs, 5_000 * Math.pow(2, Math.min(4, this.consecutiveErrors - 1)));
    } else {
      delay = this.idlePollMs;
    }
    this.arm(delay);
  }

  /** Start background polling (production boot). Safe to call once; timer is unref'ed. */
  start(delayMs: number = 3_000): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.arm(Math.max(0, Number.isFinite(delayMs) ? delayMs : 3_000));
  }

  /** Wake the relay shortly after a new remote task is persisted (never runs SSH synchronously). */
  kick(nodeId?: string): void {
    if (!this.started || this.disposed) return;
    if (nodeId) this.nodeNextDueAt.delete(nodeId);
    if (this.timerRoundActive) {
      this.kickPending = true;
      return;
    }
    this.arm(250);
  }

  /** Stop timers, abort in-flight transport calls. Idempotent and synchronous. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    if (this.nextTimer !== null) {
      try {
        this.timerImpl.clear(this.nextTimer);
      } catch {
        /* ignore */
      }
      this.nextTimer = null;
    }
    for (const ctrl of [...this.controllers]) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    this.nodeNextDueAt.clear();
    this.nodeErrorStreak.clear();
  }

  /** Wait for currently running poll rounds to settle (after dispose/abort). */
  async drain(): Promise<void> {
    const runs = [...this.activeRuns];
    if (runs.length === 0) return;
    try {
      await Promise.allSettled(runs);
    } catch {
      /* ignore */
    }
  }

  // ── Public polling API ────────────────────────────────────────────────────

  async pollAllOnce(opts?: { readonly force?: boolean; readonly respectBackoff?: boolean }): Promise<StationPollAllSummary> {
    if (this.disposed) {
      return { nodes: [], fetched: 0, finalized: 0, acked: 0, errors: [], pending: 0 };
    }
    let nodesRes;
    try {
      nodesRes = this.engine.listRuntimeNodes();
    } catch (err) {
      return { nodes: [], fetched: 0, finalized: 0, acked: 0, errors: [`listRuntimeNodes:${err instanceof Error ? err.message : String(err)}`], pending: 0 };
    }
    if (!nodesRes.ok) {
      return { nodes: [], fetched: 0, finalized: 0, acked: 0, errors: [nodesRes.code], pending: 0 };
    }
    const nowMs = this.now();
    const nodes = nodesRes.data.filter((n) => n.enabled && !this.disposed
      && (opts?.respectBackoff !== true || (this.nodeNextDueAt.get(n.nodeId) ?? 0) <= nowMs));
    const nodesOut: StationPollSummary[] = [];
    for (const node of nodes) {
      if (this.disposed) break;
      nodesOut.push(await this.pollStation(node.nodeId, opts));
    }
    return {
      nodes: nodesOut,
      fetched: nodesOut.reduce((a, s) => a + s.fetched, 0),
      finalized: nodesOut.reduce((a, s) => a + s.replied + s.failed, 0),
      acked: nodesOut.reduce((a, s) => a + s.acked, 0),
      errors: nodesOut.flatMap((s) => s.errors),
      pending: nodesOut.reduce((a, s) => a + s.pending, 0),
    };
  }

  pollStation(nodeId: string, opts?: { readonly force?: boolean }): Promise<StationPollSummary> {
    if (this.disposed) return Promise.resolve({ ...emptySummary(nodeId), pending: 0, skipped: "disposed" });
    const existing = this.nodeRuns.get(nodeId);
    if (existing) return existing;
    let run!: Promise<StationPollSummary>;
    run = this.internalPollStation(nodeId, opts?.force === true)
      .catch((err): StationPollSummary => {
        this.warn(`pollStation(${nodeId}) threw: ${err instanceof Error ? err.message : String(err)}`);
        return { ...emptySummary(nodeId), errors: [`poll_exception:${err instanceof Error ? err.message : String(err)}`], pending: this.countPending(nodeId) };
      })
      .finally(() => {
        if (this.nodeRuns.get(nodeId) === run) this.nodeRuns.delete(nodeId);
        this.activeRuns.delete(run);
      });
    this.nodeRuns.set(nodeId, run);
    this.activeRuns.add(run);
    return run;
  }

  /** Force one submit/poll round for a task and return the latest persisted view. */
  async submitTask(taskId: string): Promise<StationTaskView | null> {
    if (this.disposed) return null;
    const res = this.engine.getStationTask(taskId);
    if (!res.ok) return null;
    const task = res.data;
    if (task.status === "queued" && task.nodeId) {
      await this.pollStation(task.nodeId, { force: true });
    }
    const latest = this.engine.getStationTask(taskId);
    return latest.ok ? latest.data : null;
  }

  // ── Per-node state machine ─────────────────────────────────────────────────

  private isDue(task: StationTaskView, force: boolean): boolean {
    if (force) return true;
    if (task.status === "replied" || task.status === "failed") return true;
    if (typeof task.nextRetryAt === "string" && task.nextRetryAt.length > 0) {
      const at = Date.parse(task.nextRetryAt);
      if (Number.isFinite(at) && at > this.now()) return false;
    }
    return true;
  }

  /**
   * Lightweight batched status fetch. The host splits requests into chunks (<=40 taskIds) and each
   * remote response must explicitly cover every requested id; truncated/incomplete coverage is
   * resolved by recursively splitting the batch, never by silently treating omitted ids as lost.
   */
  private async fetchRemoteStatusEntries(
    node: RuntimeNodeView,
    taskIds: readonly string[],
    ctrl: AbortController,
  ): Promise<
    | {
        readonly ok: true;
        readonly entries: Map<string, Record<string, unknown>>;
        /** `Invoke-Status.worker` from any response in the batch (absent on old/fake servers). */
        readonly worker?: Record<string, unknown>;
      }
    | { readonly ok: false; readonly failure: string; readonly message: string }
  > {
    type EntriesResult =
      | { readonly ok: true; readonly entries: Map<string, Record<string, unknown>>; readonly worker?: Record<string, unknown> }
      | { readonly ok: false; readonly failure: string; readonly message: string };
    const target = stationTargetFromNode(node);
    const fetchBatch = async (ids: readonly string[]): Promise<EntriesResult> => {
      if (ids.length === 0) return { ok: true, entries: new Map() };
      let res: StationTransportResult;
      try {
        res = await this.transport.call({
          target,
          op: "status",
          payload: { workDir: node.workDir, nodeId: node.nodeId, taskIds: [...ids] },
          options: { signal: ctrl.signal, timeoutMs: this.statusTimeoutMs },
        });
      } catch (err) {
        res = { ok: false, code: "REMOTE_SCRIPT_ERROR", message: err instanceof Error ? err.message : String(err) };
      }
      if (this.disposed) return { ok: false, failure: "disposed", message: "本地服务已停止" };
      if (!res.ok) return { ok: false, failure: `status:${res.code}`, message: res.message };
      const rawTasks = Array.isArray(res.data.tasks) ? res.data.tasks : [];
      const rawWorker = isPlainStationRecord(res.data.worker) ? res.data.worker : undefined;
      const entries = new Map<string, Record<string, unknown>>();
      const idSet = new Set(ids);
      for (const item of rawTasks) {
        if (isPlainStationRecord(item) && typeof item.taskId === "string" && idSet.has(item.taskId)) {
          entries.set(item.taskId, item);
        }
      }
      const covered =
        Array.isArray(res.data.coveredTaskIds)
          ? new Set(res.data.coveredTaskIds.filter((x): x is string => typeof x === "string"))
          : null;
      const uncovered = ids.filter((id) => !entries.has(id) && !(covered !== null && covered.has(id)));
      const truncated = res.data.truncated === true;
      if ((truncated || uncovered.length > 0) && ids.length > 1) {
        if (this.disposed) return { ok: false, failure: "disposed", message: "本地服务已停止" };
        const mid = Math.ceil(ids.length / 2);
        const left = await fetchBatch(ids.slice(0, mid));
        if (!left.ok) return left;
        if (this.disposed) return { ok: false, failure: "disposed", message: "本地服务已停止" };
        const right = await fetchBatch(ids.slice(mid));
        if (!right.ok) return right;
        const worker = right.worker ?? left.worker;
        return {
          ok: true,
          entries: new Map([...left.entries, ...right.entries]),
          ...(worker ? { worker } : {}),
        };
      }
      if (truncated || uncovered.length > 0) {
        return {
          ok: false,
          failure: truncated ? "status:TRUNCATED" : "status:COVERAGE_INCOMPLETE",
          message: "远端返回的任务状态不完整",
        };
      }
      return { ok: true, entries, ...(rawWorker ? { worker: rawWorker } : {}) };
    };
    const out = new Map<string, Record<string, unknown>>();
    let lastWorker: Record<string, unknown> | undefined;
    for (let i = 0; i < taskIds.length; i += 40) {
      const chunk = taskIds.slice(i, i + 40);
      const r = await fetchBatch(chunk);
      if (!r.ok) return r;
      for (const [id, item] of r.entries) out.set(id, item);
      if (r.worker) lastWorker = r.worker;
      if (this.disposed) return { ok: false, failure: "disposed", message: "本地服务已停止" };
    }
    return { ok: true, entries: out, ...(lastWorker ? { worker: lastWorker } : {}) };
  }

  /**
   * Cache the `worker` block that already arrived with an `Invoke-Status` response (no extra SSH).
   * Only the narrow `worker_state_json` writer is used: probe status/timestamps stay untouched,
   * no events/audit are written, and failures never break the task poll. Fake/old status responses
   * without a usable worker block (absent, `{}`, no heartbeat/version/state) are ignored.
   */
  private cacheWorkerStateFromStatus(nodeId: string, rawWorker: unknown, nowMs: number): void {
    try {
      if (!isPlainStationRecord(rawWorker)) return;
      const inner = isPlainStationRecord(rawWorker.state) ? rawWorker.state : {};
      const heartbeatStr = typeof rawWorker.heartbeatAt === "string" ? rawWorker.heartbeatAt.trim() : "";
      const hasHeartbeat = heartbeatStr.length > 0;
      const hasVersion = typeof rawWorker.version === "string" && rawWorker.version.trim().length > 0;
      const hasPid = typeof rawWorker.pid === "number" && Number.isFinite(rawWorker.pid) && rawWorker.pid > 0;
      const hasState = isPlainStationRecord(rawWorker.state) && Object.keys(rawWorker.state).length > 0;
      if (!hasHeartbeat && !hasVersion && !hasPid && !hasState && rawWorker.exists !== true && rawWorker.alive !== true && rawWorker.stale !== true) {
        return;
      }
      const patch: Record<string, unknown> = {
        exists: rawWorker.exists === true || hasHeartbeat || hasVersion || hasPid || hasState,
        alive: rawWorker.alive === true,
        // as-of checkedAt only; UI re-derives staleness from heartbeatAt against its own clock.
        fresh: rawWorker.alive === true && rawWorker.stale !== true,
        stale: rawWorker.stale === true,
        pid: typeof rawWorker.pid === "number" && Number.isFinite(rawWorker.pid) ? Math.max(0, Math.trunc(rawWorker.pid)) : null,
        heartbeatAt: hasHeartbeat ? heartbeatStr.slice(0, 64) : null,
        version: typeof rawWorker.version === "string" ? rawWorker.version.trim().slice(0, 64) : "",
        checkedAt: this.iso(nowMs),
        source: "status",
      };
      if (typeof inner.state === "string" && inner.state.trim().length > 0) {
        patch.state = inner.state.trim().slice(0, 32);
      }
      const workspace = normalizeStationWorkspaceSummary(inner.workspace);
      if (workspace) patch.workspace = workspace;
      const res = this.engine.cacheRuntimeNodeWorkerState(nodeId, patch);
      if (!res.ok) this.warn(`cache worker state(${nodeId}) failed: ${res.code}`);
    } catch (err) {
      this.warn(`cache worker state(${nodeId}) threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Fetch the full outbox JSON in raw-byte chunks (`fetch_outbox`) and verify total size + SHA-256
   * and UTF-8 JSON before delegating to the existing outbox validator.
   */
  private async fetchAndHandleOutbox(
    task: StationTaskView,
    node: RuntimeNodeView,
    ctrl: AbortController,
    s: { fetched: number; replied: number; failed: number; acked: number; artifactsFetched: number },
    errors: string[],
  ): Promise<void> {
    if (this.disposed) return;
    let offset = 0;
    let size = -1;
    let totalSha = "";
    let complete = false;
    let guard = 0;
    const chunks: Buffer[] = [];
    const chunkSize = STATION_OUTBOX_CHUNK_BYTES;
    while (!complete) {
      if (this.disposed) return;
      let res: StationTransportResult;
      try {
        res = await this.transport.call({
          target: stationTargetFromNode(node),
          op: "fetch_outbox",
          payload: { workDir: node.workDir, nodeId: node.nodeId, taskId: task.taskId, offset, maxBytes: chunkSize },
          options: { signal: ctrl.signal, timeoutMs: this.fetchTimeoutMs },
        });
      } catch (err) {
        res = { ok: false, code: "REMOTE_SCRIPT_ERROR", message: err instanceof Error ? err.message : String(err) };
      }
      if (this.disposed) return;
      if (!res.ok) {
        if (res.code === "OUTBOX_NOT_FOUND" || res.code === "OUTBOX_ALREADY_ACKED") {
          errors.push(`${task.taskId}:outbox:${res.code}`);
          this.warn(`outbox unavailable during fetch for task ${task.taskId}: ${res.code}`);
          return; // transient/race: keep local task state, never ACK or fail on this alone
        }
        if (res.code === "OUTBOX_TOO_LARGE") {
          errors.push(`${task.taskId}:outbox:${res.code}`);
          this.updateTask(task.taskId, {
            lastError: clipText("远端结果过大，未自动丢弃，请人工检查。", 600),
          }, errors);
          return; // explicit error, do NOT fail+ACK/lose the result
        }
        errors.push(`${task.taskId}:outbox:${res.code}`);
        this.updateTask(task.taskId, {
          lastError: clipText(`读取远端结果失败：${res.message}`, 600),
        }, errors);
        return;
      }
      const d = res.data;
      const chunkOffset = Number(d.chunkOffset);
      const chunkBytes = Number(d.chunkBytes);
      const totalBytes = Number(d.sizeBytes);
      const sha = typeof d.totalSha256 === "string" ? d.totalSha256.toLowerCase() : "";
      const b64 = typeof d.chunkBase64 === "string" ? d.chunkBase64 : "";
      if (
        !Number.isFinite(totalBytes)
        || totalBytes < 0
        || totalBytes > STATION_OUTBOX_MAX_BYTES
        || !/^[0-9a-f]{64}$/.test(sha)
        || chunkOffset !== offset
        || !Number.isInteger(chunkBytes)
        || chunkBytes < 0
      ) {
        await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果分块信息异常。", ctrl, s, errors, true);
        return;
      }
      if (size < 0) {
        size = totalBytes;
        totalSha = sha;
      } else if (size !== totalBytes || totalSha !== sha) {
        await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果分块校验不一致。", ctrl, s, errors, true);
        return;
      }
      const buf = Buffer.from(b64, "base64");
      if (buf.length !== chunkBytes) {
        await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果分块长度异常。", ctrl, s, errors, true);
        return;
      }
      chunks.push(buf);
      offset += buf.length;
      complete = d.complete === true;
      if (offset > size || (complete ? offset !== size : (buf.length === 0 || offset >= size))) {
        await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果不完整。", ctrl, s, errors, true);
        return;
      }
      guard += 1;
      if (guard > Math.ceil(Math.max(1, size) / chunkSize) + 4) {
        await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果分块异常。", ctrl, s, errors, true);
        return;
      }
    }
    const full = Buffer.concat(chunks);
    const actualSha = createHash("sha256").update(full).digest("hex");
    if (full.length !== size || actualSha !== totalSha) {
      await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果校验失败。", ctrl, s, errors, true);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(full.toString("utf8"));
    } catch {
      await this.failTask(task, node, "STATION_OUTBOX_INVALID", "远端结果无法解析。", ctrl, s, errors, true);
      return;
    }
    await this.handleOutbox(task, node, parsed, ctrl, s, errors);
  }

  private async internalPollStation(nodeId: string, force: boolean): Promise<StationPollSummary> {
    const s: { -readonly [K in keyof StationPollSummary]: StationPollSummary[K] } & { errors: string[] } = {
      ...emptySummary(nodeId),
      errors: [],
    };
    const errors: string[] = s.errors;
    let current: StationTaskView[] = [];
    const nodeRes = this.engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) {
      errors.push(`node:${nodeRes.code}`);
      return { ...s, pending: 0 };
    }
    const node: RuntimeNodeView = nodeRes.data;
    if (!node.enabled) return { ...s, skipped: "disabled", pending: this.countPending(nodeId) };
    if (this.disposed) return { ...s, skipped: "disposed" };

    const target = stationTargetFromNode(node);
    const ctrl = new AbortController();
    this.controllers.add(ctrl);

    const finish = (skipped?: string): StationPollSummary => {
      this.controllers.delete(ctrl);
      return { ...s, errors: [...errors], pending: this.countPending(nodeId), ...(skipped ? { skipped } : {}) };
    };

    try {
      // Repair terminal receipts first even when there are no due/active tasks or no SSH needed.
      this.reconcileTerminalReceipts(nodeId);
      if (this.disposed) return finish("disposed");
      // ── Load ALL active tasks (nonterminal + replied/failed awaiting ACK); never a latest-200 window ──
      const activeRes = this.engine.listActiveStationTasks();
      if (!activeRes.ok) errors.push(`active:${activeRes.code}`);
      const tasks = (activeRes.ok ? activeRes.data : [])
        .filter((t) => t.nodeId === nodeId)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
      const due = tasks.filter((t) => this.isDue(t, force));
      if (due.length === 0) return finish(tasks.length > 0 ? "backoff" : "idle");

      // ── 1) queued → enqueue idempotent inbox write → submitted ──
      for (const task of due.filter((t) => t.status === "queued")) {
        if (this.disposed) return finish("disposed");
        if (task.promptText.trim().length === 0) {
          const localFailedAt = this.iso();
          const u = this.updateTask(task.taskId, {
            status: "failed",
            errorCode: "STATION_TASK_PROMPT_EMPTY",
            errorDetail: "任务内容为空，未发送。",
            lastError: "任务内容为空，未发送。",
            completedAt: localFailedAt,
            // Local pre-send failure: no remote Outbox will ever exist -> mark ACKed now so the
            // relay never enters the endless SSH ack/outbox_missing loop. errorCode/errorDetail
            // stay as the audit reason.
            ackedAt: localFailedAt,
          }, errors);
          if (u) {
            s.failed += 1;
            this.patchReceipt(u, { status: "failed", remoteState: "failed", code: "STATION_TASK_PROMPT_EMPTY", reason: "任务内容为空，未发送。" });
          }
          continue;
        }
        const inboxTask = {
          protocol: 1,
          taskId: task.taskId,
          nodeId,
          botId: task.botId,
          botName: task.botNameSnapshot || "",
          projectId: task.projectId ?? "",
          roomId: task.roomId,
          roomMessageId: task.roomMessageId,
          threadId: task.threadId,
          createdAt: task.createdAt,
          prompt: task.promptText,
        };
        let res: StationTransportResult;
        try {
          res = await this.transport.call({
            target,
            op: "enqueue",
            payload: { workDir: node.workDir, nodeId, taskId: task.taskId, task: inboxTask },
            options: { signal: ctrl.signal, timeoutMs: this.enqueueTimeoutMs },
          });
        } catch (err) {
          res = { ok: false, code: "REMOTE_SCRIPT_ERROR", message: err instanceof Error ? err.message : String(err) };
        }
        if (this.disposed) return finish("disposed");
        if (res.ok) {
          const u = this.updateTask(task.taskId, {
            status: "submitted",
            lastError: "",
            errorCode: "",
            errorDetail: "",
            nextRetryAt: null,
          }, errors);
          if (u) {
            s.submitted += 1;
            this.patchReceipt(u, { remoteState: "submitted" });
          }
          continue;
        }
        const permanent =
          res.code === "STATION_INBOX_CONFLICT"
          || res.code === "STATION_NODE_ID_MISMATCH"
          || res.code === "INVALID_STATION_TASK"
          || res.code === "INVALID_STATION_TASK_ID"
          || res.code === "INVALID_STATION_ID";
        if (permanent) {
          const localFailedAt = this.iso();
          const u = this.updateTask(task.taskId, {
            status: "failed",
            errorCode: res.code,
            errorDetail: clipText(res.message, 500),
            lastError: clipText(res.message, 500),
            completedAt: localFailedAt,
            // Permanently rejected before/failed at enqueue (conflict, mismatch, invalid task): the
            // task is terminally failed locally and must not be retried via remote ACK forever.
            ackedAt: localFailedAt,
          }, errors);
          if (u) {
            s.failed += 1;
            this.patchReceipt(u, { status: "failed", remoteState: "failed", code: res.code, reason: clipText(res.message, 200) });
          }
        } else {
          const next = this.iso(this.now() + this.backoffMs(task.attempts));
          this.updateTask(task.taskId, {
            lastError: clipText(`投递失败（${res.code}）：${res.message}`, 600),
            nextRetryAt: next,
          }, errors);
          errors.push(`${task.taskId}:enqueue:${res.code}`);
          // Network-level failure: do not hammer the same unreachable host for every queued task.
          if (res.code.startsWith("SSH_") || res.code === "REMOTE_SCRIPT_ERROR") break;
        }
      }
      if (this.disposed) return finish("disposed");

      // ── 2) refresh local state; determine which tasks need a remote status/ACK ──
      const freshRes = this.engine.listActiveStationTasks();
      if (freshRes.ok) current = freshRes.data.filter((t) => t.nodeId === nodeId);
      else {
        current = tasks;
        errors.push(`active:${freshRes.code}`);
      }
      const isNeeded = (t: StationTaskView): boolean => {
        if (t.status === "queued") return false;
        if (t.status === "failed" || t.status === "replied") return t.ackedAt === null;
        return t.status === "submitted" || t.status === "accepted" || t.status === "running" || t.status === "completed";
      };
      const needed = current.filter((t) => isNeeded(t) && (t.status === "replied" || t.status === "failed" || this.isDue(t, force)));
      if (needed.length === 0) return finish();

      const statusTasks = needed.filter((t) => t.status !== "replied" && t.status !== "failed");
      const remoteById = new Map<string, Record<string, unknown>>();
      if (statusTasks.length > 0) {
        const stBatch = await this.fetchRemoteStatusEntries(node, statusTasks.map((t) => t.taskId), ctrl);
        if (this.disposed) return finish("disposed");
        if (!stBatch.ok) {
          errors.push(stBatch.failure);
          const next = this.iso(this.now() + this.backoffMs(Math.max(0, ...statusTasks.map((t) => t.attempts))));
          for (const t of statusTasks) {
            if (t.status === "submitted" || t.status === "accepted" || t.status === "running" || t.status === "completed") {
              this.updateTask(t.taskId, {
                lastError: clipText(`状态查询失败：${stBatch.message}`, 600),
                nextRetryAt: next,
              }, errors);
            }
          }
          return finish();
        }
        if (stBatch.worker !== undefined) this.cacheWorkerStateFromStatus(nodeId, stBatch.worker, this.now());
        for (const [tid, item] of stBatch.entries) {
          remoteById.set(tid, item);
        }
      }

      // ── 3) advance each task ──
      for (const task of needed) {
        if (this.disposed) return finish("disposed");
        if (task.status === "replied" || task.status === "failed") {
          if (task.ackedAt === null) await this.ackTask(task, node, ctrl, s, errors);
          continue;
        }
        const remote = remoteById.get(task.taskId) ?? {};
        const outboxError = typeof remote.outboxError === "string" ? remote.outboxError : "";
        if (outboxError) {
          await this.failTask(
            task, node, "STATION_OUTBOX_INVALID",
            clipText(`远端结果无法读取：${outboxError}`, 300), ctrl, s, errors, true,
          );
          continue;
        }
        const legacyInlineOutbox = remote.outbox !== undefined && remote.outbox !== null;
        if (legacyInlineOutbox) {
          await this.handleOutbox(task, node, remote.outbox, ctrl, s, errors);
          continue;
        }
        const outboxMeta = isPlainStationRecord(remote.outboxMeta) ? remote.outboxMeta : null;
        if (outboxMeta && outboxMeta.exists === true) {
          await this.fetchAndHandleOutbox(task, node, ctrl, s, errors);
          continue;
        }
        if (task.status === "completed") {
          // Recovery: local row recorded the verified result before replying. If remote outbox is
          // gone (e.g. lost ACK state) the stored result is enough to insert the single reply.
          if (task.resultText.trim().length > 0) {
            await this.finalizeStoredReply(task, node, ctrl, s, errors);
          } else if (remote.outboxAcked === true) {
            await this.failTask(task, node, "STATION_RESULT_LOST", "远端结果已确认，但本地未保存结果，无法补回回复。", ctrl, s, errors, true);
          }
          continue;
        }
        const state = isPlainStationRecord(remote.state) ? remote.state : null;
        if (state) {
          const rawState = typeof state.status === "string" ? state.status.toLowerCase() : "";
          if (rawState === "accepted" || rawState === "running") {
            const nextStatus: StationTaskStatus = rawState;
            if (task.status !== nextStatus && canTransitionStationTask(task.status, nextStatus)) {
              const u = this.updateTask(task.taskId, { status: nextStatus, lastError: "", errorCode: "", errorDetail: "", nextRetryAt: null }, errors);
              if (u) {
                if (nextStatus === "accepted") s.accepted += 1;
                else s.running += 1;
                this.patchReceipt(u, {});
              }
            }
            continue;
          }
          if (rawState === "failed") {
            const stErr = isPlainStationRecord(state.error) ? state.error : {};
            const code = sanitizeRemoteCode(
              stErr.code ?? state.errorCode,
              "WORKER_FAILED",
            );
            const detail =
              typeof stErr.message === "string" && stErr.message.trim()
                ? stErr.message
                : typeof state.errorMessage === "string" && state.errorMessage.trim()
                  ? state.errorMessage
                  : "远端驻点程序报告任务失败。";
            await this.failTask(task, node, code, clipText(detail, 500), ctrl, s, errors, true);
            continue;
          }
          if (rawState === "completed") {
            if (remote.outboxAcked === true) {
              if (task.resultText.trim().length > 0) await this.finalizeStoredReply(task, node, ctrl, s, errors);
              else await this.failTask(task, node, "STATION_RESULT_LOST", "远端结果已确认，但本地尚未收到结果，无法补回回复。", ctrl, s, errors, true);
            }
            continue;
          }
          continue;
        }
        if (remote.inbox === true || remote.claimed === true) {
          if (task.status === "queued") {
            // Defensive: a previous enqueue confirmed the remote inbox but the local DB write was lost.
            const u = this.updateTask(task.taskId, { status: "submitted", attempts: task.attempts + 1, lastError: "", nextRetryAt: null }, errors);
            if (u) {
              s.submitted += 1;
              this.patchReceipt(u, { remoteState: "submitted" });
            }
          }
          continue;
        }
        if (remote.outboxAcked === true) {
          await this.failTask(task, node, "STATION_RESULT_LOST", "远端结果已确认，但本地尚未完成回复。", ctrl, s, errors, true);
          continue;
        }
        // If the authoritative batch explicitly reports a record exists (e.g. unreadable oversized
        // state) we must NOT treat it as lost; wait for a future poll.
        if (remote.missing === false) continue;
        // Only after full batch coverage and confirmed missing status: never re-execute, mark lost
        // after the grace threshold.
        const anchor = Date.parse(task.updatedAt || task.submittedAt || task.createdAt);
        if (Number.isFinite(anchor) && this.now() - anchor > this.lostAfterMs) {
          await this.failTask(
            task, node, "STATION_TASK_LOST",
            "远端找不到该任务的记录；为避免重复执行，不会自动重试，请人工检查。",
            ctrl, s, errors, true,
          );
        }
      }
      return finish();
    } catch (err) {
      errors.push(`poll_exception:${err instanceof Error ? err.message : String(err)}`);
      this.warn(`internalPollStation(${nodeId}) threw: ${err instanceof Error ? err.message : String(err)}`);
      return finish();
    } finally {
      this.controllers.delete(ctrl);
    }
  }

  private async ackTask(
    task: StationTaskView,
    node: RuntimeNodeView,
    ctrl: AbortController,
    s: { acked: number },
    errors: string[],
  ): Promise<boolean> {
    if (this.disposed) return false;
    if (task.ackedAt !== null) return true;
    let res: StationTransportResult;
    try {
      res = await this.transport.call({
        target: stationTargetFromNode(node),
        op: "ack",
        payload: { workDir: node.workDir, nodeId: node.nodeId, taskId: task.taskId },
        options: { signal: ctrl.signal, timeoutMs: this.ackTimeoutMs },
      });
    } catch (err) {
      res = { ok: false, code: "REMOTE_SCRIPT_ERROR", message: err instanceof Error ? err.message : String(err) };
    }
    if (this.disposed) return false;
    if (!res.ok) {
      errors.push(`${task.taskId}:ack:${res.code}`);
      return false;
    }
    const ackData = isPlainStationRecord(res.data) ? res.data : {};
    const ackStatus = typeof ackData.status === "string" ? ackData.status : "";
    const ackReason = typeof ackData.reason === "string" ? ackData.reason : "";
    if (task.status === "failed" && ackReason === "outbox_missing") {
      // A locally-failed task (RUNTIME_NODE_DISABLED, empty prompt, ...) never produced a remote
      // Outbox. When the station explicitly reports outbox_missing (not inbox/claimed/state), there
      // is nothing left to ACK: finalize the row locally. errorCode/errorDetail keep the audit reason.
      const updated = this.updateTask(task.taskId, { ackedAt: this.iso() }, errors);
      if (!updated) return false;
      s.acked += 1;
      return true;
    }
    if (ackData.acked === false || ackStatus === "not_acked" || ackStatus === "not_found" || ackStatus === "missing") {
      errors.push(`${task.taskId}:ack:${ackStatus || "not_acked"}${ackReason ? `:${ackReason}` : ""}`);
      return false;
    }
    const updated = this.updateTask(task.taskId, { ackedAt: this.iso() }, errors);
    if (!updated) return false;
    s.acked += 1;
    return true;
  }

  private async failTask(
    task: StationTaskView,
    node: RuntimeNodeView,
    codeRaw: string,
    detailRaw: string,
    ctrl: AbortController,
    s: { failed: number; acked: number },
    errors: string[],
    ack: boolean,
  ): Promise<void> {
    const code = sanitizeRemoteCode(codeRaw, "STATION_TASK_FAILED");
    const detail = clipText(detailRaw || "远端任务失败。", 500);
    let current = task;
    if (task.status !== "failed") {
      const u = this.updateTask(task.taskId, {
        status: "failed",
        errorCode: code,
        errorDetail: detail,
        lastError: detail,
        completedAt: this.iso(),
      }, errors);
      if (!u) {
        const fresh = this.engine.getStationTask(task.taskId);
        if (fresh.ok && fresh.data.status === "failed") current = fresh.data;
        else return;
      } else {
        current = u;
      }
    }
    if (this.disposed) return;
    s.failed += 1;
    this.patchReceipt(current, { status: "failed", remoteState: "failed", code, reason: clipText(detail, 200) });
    if (ack && current.ackedAt === null) {
      await this.ackTask(current, node, ctrl, s, errors);
    }
  }

  private async handleOutbox(
    task: StationTaskView,
    node: RuntimeNodeView,
    outboxRaw: unknown,
    ctrl: AbortController,
    s: { fetched: number; replied: number; failed: number; acked: number; artifactsFetched: number },
    errors: string[],
  ): Promise<void> {
    const validated = validateOutboxEnvelope(outboxRaw, task);
    if (!validated.ok) {
      await this.failTask(task, node, "STATION_OUTBOX_INVALID", validated.detail, ctrl, s, errors, true);
      return;
    }
    s.fetched += 1;
    const ob = validated.value;
    if (ob.status === "failed") {
      await this.failTask(task, node, ob.errorCode, ob.errorDetail, ctrl, s, errors, true);
      return;
    }
    const artifacts: StationTaskArtifact[] = [];
    for (const meta of ob.artifacts) {
      if (!meta.transferable) {
        artifacts.push({
          relPath: meta.relPath,
          sizeBytes: meta.sizeBytes,
          sha256: meta.sha256,
          transferable: false,
          localError: "产物超过回传上限或不可回传，保留在远端工作目录。",
        });
        continue;
      }
      const dl = await this.downloadArtifact(node, task, meta, ctrl);
      if (this.disposed) return;
      if (dl.ok) {
        artifacts.push({
          relPath: meta.relPath,
          sizeBytes: meta.sizeBytes,
          sha256: meta.sha256,
          transferable: true,
          localPath: dl.localPath,
        });
        s.artifactsFetched += 1;
      } else {
        artifacts.push({
          relPath: meta.relPath,
          sizeBytes: meta.sizeBytes,
          sha256: meta.sha256,
          transferable: true,
          localError: dl.localError,
        });
      }
    }
    if (this.disposed) return;
    const artifactsWarning =
      isPlainStationRecord(outboxRaw) && typeof outboxRaw.artifactsWarning === "string"
        ? clipText(outboxRaw.artifactsWarning.trim(), 500)
        : "";
    const resultJson: Record<string, unknown> = {
      protocol: 1,
      status: "completed",
      ...(ob.sessionId ? { sessionId: ob.sessionId } : {}),
      ...(ob.workerVersion ? { workerVersion: ob.workerVersion } : {}),
      ...(ob.startedAt ? { startedAt: ob.startedAt } : {}),
      ...(ob.finishedAt ? { finishedAt: ob.finishedAt } : {}),
      artifactCount: artifacts.length,
      ...(artifactsWarning ? { artifactsWarning } : {}),
    };
    const body = composeStationReplyBody(ob.replyText, artifacts, artifactsWarning);
    await this.finalizeReply(task, node, ob.replyText, body, resultJson, artifacts, ob.sessionId, ctrl, s, errors);
  }

  private async finalizeStoredReply(
    task: StationTaskView,
    node: RuntimeNodeView,
    ctrl: AbortController,
    s: { fetched: number; replied: number; failed: number; acked: number; artifactsFetched: number },
    errors: string[],
  ): Promise<void> {
    const artifacts = task.artifacts;
    const warning = taskArtifactsWarning(task);
    const body = composeStationReplyBody(task.resultText, artifacts, warning);
    await this.finalizeReply(task, node, task.resultText, body, task.resultJson, artifacts, task.sessionId, ctrl, s, errors);
  }

  private async finalizeReply(
    task: StationTaskView,
    node: RuntimeNodeView,
    replyText: string,
    body: string,
    resultJson: Record<string, unknown>,
    artifacts: readonly StationTaskArtifact[],
    sessionId: string,
    ctrl: AbortController,
    s: { fetched: number; replied: number; failed: number; acked: number; artifactsFetched: number },
    errors: string[],
  ): Promise<void> {
    let current = task;
    if (current.status !== "completed") {
      const updated = this.updateTask(task.taskId, {
        status: "completed",
        resultText: replyText,
        resultJson,
        artifacts,
        sessionId,
        errorCode: "",
        errorDetail: "",
        lastError: "",
        nextRetryAt: null,
      }, errors);
      if (!updated) return;
      current = updated;
    }
    if (this.disposed) return;
    let replyRes;
    try {
      replyRes = this.engine.completeStationTaskWithReply(
        task.taskId,
        { body },
        { resultText: replyText, resultJson, artifacts, sessionId },
      );
    } catch (err) {
      errors.push(`${task.taskId}:reply:exception`);
      this.warn(`completeStationTaskWithReply(${task.taskId}) threw: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (this.disposed) return;
    if (!replyRes.ok) {
      const fresh = this.engine.getStationTask(task.taskId);
      if (fresh.ok && fresh.data.status === "replied") {
        s.replied += 1;
        const recoveredWarning = taskArtifactsWarning(fresh.data);
        this.patchReceipt(fresh.data, {
          status: "delivered",
          remoteState: "replied",
          ...(recoveredWarning ? { artifactsWarning: recoveredWarning } : {}),
        });
        await this.ackTask(fresh.data, node, ctrl, s, errors);
        return;
      }
      if (fresh.ok && fresh.data.status === "failed") return;
      errors.push(`${task.taskId}:reply:${replyRes.code}`);
      this.updateTask(task.taskId, { lastError: clipText(`保存回复失败：${replyRes.message}`, 600) }, errors);
      return;
    }
    s.replied += 1;
    const repliedTask = replyRes.data.task;
    const replyWarning = taskArtifactsWarning(repliedTask);
    this.patchReceipt(repliedTask, {
      status: "delivered",
      remoteState: "replied",
      ...(replyWarning ? { artifactsWarning: replyWarning } : {}),
    });
    await this.ackTask(repliedTask, node, ctrl, s, errors);
  }

  // ── Artifact download (verified, chunked, traversal/symlink-safe) ────────────

  private async downloadArtifact(
    node: RuntimeNodeView,
    task: StationTaskView,
    meta: ArtifactMeta,
    ctrl: AbortController,
  ): Promise<{ readonly ok: true; readonly localPath: string } | { readonly ok: false; readonly localError: string }> {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(node.nodeId) || !/^[A-Za-z0-9_-]{8,64}$/.test(task.taskId)) {
      return { ok: false, localError: "本地标识无效，未保存产物。" };
    }
    let offset = 0;
    let complete = false;
    let calls = 0;
    const chunks: Buffer[] = [];
    const maxCalls = Math.ceil(meta.sizeBytes / this.fetchChunkBytes) + 4;
    while (!complete) {
      if (this.disposed) return { ok: false, localError: "本地服务已停止，产物未回传。" };
      let res: StationTransportResult;
      try {
        res = await this.transport.call({
          target: stationTargetFromNode(node),
          op: "fetch_artifact",
          payload: {
            workDir: node.workDir,
            nodeId: node.nodeId,
            taskId: task.taskId,
            relPath: meta.relPath,
            expectedSha256: meta.sha256,
            expectedSizeBytes: meta.sizeBytes,
            offset,
            maxBytes: this.fetchChunkBytes,
          },
          options: { signal: ctrl.signal, timeoutMs: this.fetchTimeoutMs },
        });
      } catch (err) {
        return { ok: false, localError: `获取产物失败：${err instanceof Error ? err.message : String(err)}` };
      }
      if (this.disposed) return { ok: false, localError: "本地服务已停止，产物未回传。" };
      if (!res.ok) return { ok: false, localError: `获取产物失败：${clipText(res.message, 120)}` };
      const d = res.data;
      const chunkOffset = Number(d.chunkOffset);
      const chunkBytes = Number(d.chunkBytes);
      const totalBytes = Number(d.sizeBytes);
      const sha = typeof d.sha256 === "string" ? d.sha256.toLowerCase() : "";
      const b64 = typeof d.chunkBase64 === "string" ? d.chunkBase64 : "";
      if (!Number.isFinite(totalBytes) || totalBytes !== meta.sizeBytes || sha !== meta.sha256 || chunkOffset !== offset || !Number.isInteger(chunkBytes) || chunkBytes < 0) {
        return { ok: false, localError: "远端产物信息不一致，已拒绝。" };
      }
      const buf = Buffer.from(b64, "base64");
      if (buf.length !== chunkBytes) return { ok: false, localError: "远端产物数据不完整，已拒绝。" };
      chunks.push(buf);
      offset += buf.length;
      complete = d.complete === true;
      if (offset > meta.sizeBytes) return { ok: false, localError: "远端产物大小异常，已拒绝。" };
      if (complete ? offset !== meta.sizeBytes : (buf.length === 0 || offset >= meta.sizeBytes)) {
        return { ok: false, localError: "远端产物数据不完整，已拒绝。" };
      }
      calls += 1;
      if (calls > maxCalls) return { ok: false, localError: "远端产物数据异常，已拒绝。" };
    }
    const full = Buffer.concat(chunks);
    const actualSha = createHash("sha256").update(full).digest("hex");
    if (full.length !== meta.sizeBytes || actualSha !== meta.sha256) {
      return { ok: false, localError: "产物 sha256 校验失败，未保存到本地。" };
    }
    try {
      const segs = meta.relPath.split("/");
      const fileName = segs[segs.length - 1]!;
      const dirParts = [...segs.slice(0, -1)];
      const base = this.ensureSafeLocalDir([node.nodeId, task.taskId, ...dirParts]);
      const dest = join(base, fileName);
      const relCheck = relative(base, dest);
      if (relCheck === "" || relCheck.startsWith("..") || isAbsolute(relCheck)) {
        return { ok: false, localError: "产物路径无效，已拒绝。" };
      }
      let existing: ReturnType<typeof lstatSync> | null = null;
      try {
        existing = lstatSync(dest);
      } catch {
        existing = null;
      }
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          return { ok: false, localError: "本地已有同名项且无法覆盖，未保存。" };
        }
        let existingBytes: Buffer;
        try {
          existingBytes = readFileSync(dest);
        } catch {
          return { ok: false, localError: "无法读取已有本地文件，不覆盖已有文件。" };
        }
        const existingSha = createHash("sha256").update(existingBytes).digest("hex");
        if (existingBytes.length === meta.sizeBytes && existingSha === meta.sha256) {
          // Same verified content already present: idempotent success, do not rewrite.
          return { ok: true, localPath: dest };
        }
        return { ok: false, localError: "本地已有不同内容的同名文件，不覆盖已有文件。" };
      }
      const tmp = `${dest}.tmp-${randomBytes(6).toString("hex")}`;
      writeFileSync(tmp, full, { mode: 0o600 });
      try {
        renameSync(tmp, dest);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          /* ignore */
        }
        return { ok: false, localError: `保存产物失败：${err instanceof Error ? err.message : String(err)}` };
      }
      return { ok: true, localPath: dest };
    } catch (err) {
      return { ok: false, localError: `产物目录不可用：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * Create `<artifactsRoot>/<...parts>` component-by-component, refusing symlinks or non-directory
   * components anywhere below the configured local artifacts root.
   */
  private ensureSafeLocalDir(parts: readonly string[]): string {
    mkdirSync(this.artifactsRoot, { recursive: true });
    let cursor = this.artifactsRoot;
    for (const part of parts) {
      if (typeof part !== "string" || part.length === 0 || part === "." || part === ".." || part.includes("/") || part.includes("\\")) {
        throw new Error("unsafe path segment");
      }
      cursor = join(cursor, part);
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(cursor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") st = null;
        else throw err;
      }
      if (st === null) {
        mkdirSync(cursor);
        st = lstatSync(cursor);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("unsafe local artifact directory component");
      }
    }
    return cursor;
  }
}
