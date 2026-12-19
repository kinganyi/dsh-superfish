/**
 * Main-Thread Async Single-Writer Bridge for SuperFish Corpus v3 (`src/app/corpus-ingest-client.ts`).
 *
 * Responsibilities:
 *  - Owns the dedicated `node:worker_threads` single-writer (`lib/corpus-worker.js`) so the
 *    DSH main thread stays strictly read-only on `corpus.sqlite` (zero WAL write contention).
 *  - Awaits the worker's `__ready__` handshake (default 15s) BEFORE advertising `mode = "worker"`;
 *    a failed/timed-out handshake terminates that worker and transparently degrades to an
 *    in-process single-writer runtime (`runWorkerActionDirect`) with a `logger.warn` reason.
 *    Concurrent startups share one pending promise so two writers never race the WAL lock.
 *  - Dual-priority micro-batch queue:
 *      - Live queue (`enqueueLive`): high priority, flushes on 250ms debounce OR 32 items.
 *      - Backfill queue (`enqueueBackfill`): low priority, drains only when live queue is empty
 *        with a configurable yield interval (default 40ms) between batches.
 *      - Bounded queue backpressure (`maxQueueSize`) to prevent unbounded memory growth.
 *  - Managed storage relocation quiesce/resume primitives (`pauseAndCloseForRelocation` &
 *    `resumeAtNewRoot`) that drain queues, `PRAGMA wal_checkpoint(TRUNCATE)`, close SQLite,
 *    and terminate the worker thread so Windows releases every file handle before move/delete.
 *  - v2.6 cross-thread cache coherence: `onCorpusMutated(writeSeq?)` fires the moment a write is
 *    committed (worker `corpusWriteSeq`, or the direct writer's changed-row counts), so the parent
 *    can bump `corpusGen` instantly instead of waiting for a `PRAGMA data_version` probe.
 *
 * Layer 3 (`src/app/**`) boundary invariant:
 *  - NEVER imports `node:sqlite` directly.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  DEFAULT_CORPUS_TIERING_CONFIG,
  type CorpusIngestBatchResult,
  type CorpusTieringConfig,
  type CorpusVolumeView,
} from "../domain/corpus-v3.ts";
import type {
  CorpusDegradedInput,
  CorpusIngestBatchInput,
  CorpusIngestTurnWithDegraded,
  DeleteSessionTombstoneResult,
  FoldToolSummariesResult,
  RollColdVolumeOptions,
  RollColdVolumeResult,
} from "../storage/corpus-v3-store.ts";
import {
  CORPUS_WORKER_READY_REQ_ID,
  createCorpusWorkerRuntime,
  runWorkerActionDirect,
  type CorpusWorkerBootstrapData,
  type CorpusWorkerCheckpointResult,
  type CorpusWorkerPingResult,
  type CorpusWorkerRequest,
  type CorpusWorkerResponse,
  type CorpusWorkerResultPayload,
  type CorpusWorkerRuntime,
} from "../storage/corpus-worker.ts";

// ── Public Options & Status Types ────────────────────────────────────────────

export interface CorpusIngestClientOptions {
  readonly corpusRoot: string;
  readonly workerScriptPath?: string;
  readonly preferDirect?: boolean;
  /** High-priority live debounce window in ms (default 250). */
  readonly liveFlushIntervalMs?: number;
  /** Max items per live micro-batch before immediate flush (default 32). */
  readonly liveBatchSize?: number;
  /** Max items per backfill micro-batch (default 32). */
  readonly backfillBatchSize?: number;
  /** Cooperative yield gap between backfill batches in ms (default 40). */
  readonly backfillYieldMs?: number;
  /** Hard in-memory queue bound for backpressure (default 256). */
  readonly maxQueueSize?: number;
  /** Per-RPC worker request timeout in ms (default 30_000). */
  readonly requestTimeoutMs?: number;
  /** Long-running cold-volume maintenance timeout in ms (default 1_800_000; never below requestTimeoutMs). */
  readonly rollVolumeTimeoutMs?: number;
  /** Fold-tool-summary maintenance timeout in ms (default 120_000; never below requestTimeoutMs). */
  readonly maintenanceTimeoutMs?: number;
  /** Max wait for the worker `__ready__` handshake before degrading to direct mode (default 15_000). */
  readonly workerReadyTimeoutMs?: number;
  /** Optional non-fatal warning sink (worker handshake degradation reasons are reported here). */
  readonly logger?: { readonly warn: (...args: unknown[]) => void };
  /**
   * v2.6 cross-thread cache-invalidation sink. Invoked synchronously right after a `corpus.sqlite`
   * write commits: with the worker's monotonic `corpusWriteSeq` when present, otherwise with no
   * argument (direct fallback / legacy worker). The host wires this to
   * `engine.notifyCorpusMutated(seq)` so every corpus-derived panel view is invalidated instantly.
   * Throwing here is swallowed — a cache hint must never break the write path.
   */
  readonly onCorpusMutated?: (writeSeq?: number) => void;
}

export interface CorpusEnqueueOptions {
  readonly analystSessionIds?: readonly string[];
}

export interface CorpusIngestClientStatus {
  readonly mode: "starting" | "worker" | "direct" | "closed";
  readonly corpusRoot: string;
  /** Why the worker backend was abandoned for the in-process direct writer (`null` when healthy). */
  readonly degradeReason: string | null;
  readonly paused: boolean;
  readonly disposed: boolean;
  readonly liveQueued: number;
  readonly backfillQueued: number;
  readonly inFlightRequests: number;
  readonly workerThreadId: number | null;
}

// ── Internal Queue & Pending RPC Types ───────────────────────────────────────

interface QueuedBatchItem {
  readonly turns: readonly CorpusIngestTurnWithDegraded[];
  readonly degraded: readonly CorpusDegradedInput[];
  readonly analystSessionIds: readonly string[];
  readonly resolve: (result: CorpusIngestBatchResult) => void;
  readonly reject: (err: Error) => void;
}

interface PendingRpc {
  readonly action: CorpusWorkerRequest["action"];
  readonly resolve: (payload: CorpusWorkerResultPayload) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_LIVE_FLUSH_MS = 250;
const DEFAULT_LIVE_BATCH_SIZE = 32;
const DEFAULT_BACKFILL_BATCH_SIZE = 32;
const DEFAULT_BACKFILL_YIELD_MS = 40;
const DEFAULT_MAX_QUEUE_SIZE = 256;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_ROLL_VOLUME_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_MAINTENANCE_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_WORKER_READY_TIMEOUT_MS = 15_000;
/** Bounded wait for a failed-handshake worker thread to actually exit before the direct fallback. */
const DEFAULT_FAILED_WORKER_TERMINATE_TIMEOUT_MS = 5_000;

function extractTurnsAndDegraded(batch: CorpusIngestBatchInput): {
  readonly turns: readonly CorpusIngestTurnWithDegraded[];
  readonly degraded: readonly CorpusDegradedInput[];
} {
  if ("turns" in batch && Array.isArray(batch.turns)) {
    return {
      turns: batch.turns,
      degraded: batch.degraded ?? [],
    };
  }
  return {
    turns: [batch as CorpusIngestTurnWithDegraded],
    degraded: [],
  };
}

function resolveDefaultWorkerScriptPath(explicitPath?: string): string | null {
  if (explicitPath && explicitPath.trim().length > 0) {
    const abs = resolve(explicitPath.trim());
    return existsSync(abs) ? abs : null;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "corpus-worker.js"),                // bundled: lib/index.js -> lib/corpus-worker.js
    join(here, "..", "lib", "corpus-worker.js"),   // nested under lib/app/
    join(here, "..", "..", "lib", "corpus-worker.js"), // running from src/app/ when lib/ is built
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((res) => {
    const t = setTimeout(res, ms);
    t.unref?.();
  });
}

/**
 * v2.6: does this completed direct (in-process) worker action represent a real `corpus.sqlite`
 * mutation? Used only as the fallback when the runtime did not attach a `corpusWriteSeq`.
 */
function directResultMutated(
  action: CorpusWorkerRequest["action"],
  result: CorpusWorkerResultPayload,
): boolean {
  const rec = (result ?? {}) as Record<string, unknown>;
  switch (action) {
    case "ingest_batch": {
      const inserted = Number(rec.inserted ?? 0);
      const updated = Number(rec.updated ?? 0);
      return Number.isFinite(inserted) && Number.isFinite(updated) && inserted + updated > 0;
    }
    case "mark_shadowed":
      return Number(rec.updated ?? 0) > 0;
    case "mark_analyst":
      return rec.updated === true;
    case "delete_session":
      return true;
    case "fold_tools":
      return Number(rec.segmentsDeleted ?? 0) > 0;
    case "roll_volume":
      return rec.rolled === true;
    default:
      return false;
  }
}

// ── Main Client Class ────────────────────────────────────────────────────────

export class CorpusIngestClient {
  private corpusRoot: string;
  private readonly explicitWorkerPath?: string;
  private readonly preferDirect: boolean;
  private readonly liveFlushIntervalMs: number;
  private readonly liveBatchSize: number;
  private readonly backfillBatchSize: number;
  private readonly backfillYieldMs: number;
  private readonly maxQueueSize: number;
  private readonly requestTimeoutMs: number;
  private readonly rollVolumeTimeoutMs: number;
  private readonly maintenanceTimeoutMs: number;
  private readonly workerReadyTimeoutMs: number;
  private readonly logger?: { readonly warn: (...args: unknown[]) => void };
  private readonly onCorpusMutated?: (writeSeq?: number) => void;
  /** Highest `corpusWriteSeq` already reported to `onCorpusMutated` (v2.6). */
  private lastSeenWriteSeq = 0;

  private worker: Worker | null = null;
  private directRuntime: CorpusWorkerRuntime | null = null;
  private mode: "starting" | "worker" | "direct" | "closed" = "starting";
  /** Single in-flight backend startup (worker handshake or direct fallback); never rejects. */
  private startupPromise: Promise<void> | null = null;
  private startupError: Error | null = null;
  /** Observable reason for a worker -> direct degradation (also reported as a `logger.warn`). */
  private degradeReason: string | null = null;

  private readonly pending = new Map<string, PendingRpc>();
  private reqCounter = 0;

  private readonly liveQueue: QueuedBatchItem[] = [];
  private readonly backfillQueue: QueuedBatchItem[] = [];

  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private backfillTimer: ReturnType<typeof setTimeout> | null = null;
  private drainPromise: Promise<void> | null = null;
  private pausePromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;

  private paused = false;
  private quiescing = false;
  private disposed = false;

  constructor(options: CorpusIngestClientOptions) {
    const cleanRoot = typeof options.corpusRoot === "string" ? options.corpusRoot.trim() : "";
    if (!cleanRoot) {
      throw new Error("CORPUS_INGEST_INVALID_ROOT: corpusRoot is required");
    }
    this.corpusRoot = resolve(cleanRoot);
    this.explicitWorkerPath = options.workerScriptPath;
    this.preferDirect = options.preferDirect === true;
    this.liveFlushIntervalMs =
      options.liveFlushIntervalMs != null && options.liveFlushIntervalMs >= 0
        ? Math.trunc(options.liveFlushIntervalMs)
        : DEFAULT_LIVE_FLUSH_MS;
    this.liveBatchSize =
      options.liveBatchSize != null && options.liveBatchSize >= 1
        ? Math.trunc(options.liveBatchSize)
        : DEFAULT_LIVE_BATCH_SIZE;
    this.backfillBatchSize =
      options.backfillBatchSize != null && options.backfillBatchSize >= 1
        ? Math.trunc(options.backfillBatchSize)
        : DEFAULT_BACKFILL_BATCH_SIZE;
    this.backfillYieldMs =
      options.backfillYieldMs != null && options.backfillYieldMs >= 0
        ? Math.trunc(options.backfillYieldMs)
        : DEFAULT_BACKFILL_YIELD_MS;
    this.maxQueueSize =
      options.maxQueueSize != null && options.maxQueueSize >= 1
        ? Math.trunc(options.maxQueueSize)
        : DEFAULT_MAX_QUEUE_SIZE;
    this.requestTimeoutMs =
      options.requestTimeoutMs != null && options.requestTimeoutMs >= 1_000
        ? Math.trunc(options.requestTimeoutMs)
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.rollVolumeTimeoutMs =
      options.rollVolumeTimeoutMs != null && options.rollVolumeTimeoutMs >= 1_000
        ? Math.trunc(options.rollVolumeTimeoutMs)
        : DEFAULT_ROLL_VOLUME_TIMEOUT_MS;
    this.maintenanceTimeoutMs =
      options.maintenanceTimeoutMs != null && options.maintenanceTimeoutMs >= 1_000
        ? Math.trunc(options.maintenanceTimeoutMs)
        : DEFAULT_MAINTENANCE_TIMEOUT_MS;
    this.workerReadyTimeoutMs =
      options.workerReadyTimeoutMs != null && options.workerReadyTimeoutMs >= 1_000
        ? Math.trunc(options.workerReadyTimeoutMs)
        : DEFAULT_WORKER_READY_TIMEOUT_MS;
    this.logger = options.logger;
    this.onCorpusMutated = options.onCorpusMutated;

    void this.beginStartup(this.corpusRoot);
  }

  getStatus(): CorpusIngestClientStatus {
    return {
      mode: this.mode,
      corpusRoot: this.corpusRoot,
      degradeReason: this.degradeReason,
      paused: this.paused,
      disposed: this.disposed,
      liveQueued: this.liveQueue.length,
      backfillQueued: this.backfillQueue.length,
      inFlightRequests: this.pending.size,
      workerThreadId: this.worker ? this.worker.threadId : null,
    };
  }

  // ── Backend Lifecycle (Worker Thread with Transparent Direct Fallback) ─────

  /**
   * Serialized backend startup. Reuses one in-flight promise so concurrent callers can never
   * spawn two writers racing for the same WAL lock. Never rejects: failures are recorded in
   * `startupError` and surfaced by `ensureBackendReady()`.
   */
  private beginStartup(root: string): Promise<void> {
    if (this.startupPromise) return this.startupPromise;
    const pending = this.startBackend(root);
    this.startupPromise = pending;
    void pending.then(
      () => {
        if (this.startupPromise === pending) this.startupPromise = null;
      },
      () => {
        if (this.startupPromise === pending) this.startupPromise = null;
      },
    );
    return pending;
  }

  /**
   * Starts the worker backend by awaiting its `__ready__` handshake (max `workerReadyTimeoutMs`).
   * The `worker` mode is only entered AFTER `ok: true`; a failed/timed-out handshake terminates
   * that worker and transparently degrades to the in-process direct writer (availability first).
   */
  private async startBackend(root: string): Promise<void> {
    const resolvedRoot = resolve(root);
    this.corpusRoot = resolvedRoot;
    this.startupError = null;
    this.degradeReason = null;

    const scriptPath = this.preferDirect
      ? null
      : resolveDefaultWorkerScriptPath(this.explicitWorkerPath);

    if (scriptPath) {
      const handshake = await this.spawnWorkerWithHandshake(scriptPath, resolvedRoot);
      if (handshake.ok) {
        this.directRuntime = null;
        this.mode = "worker";
        return;
      }
      // N2: `spawnWorkerWithHandshake` already awaited the doomed worker's termination, so the
      // direct writer below never races a thread that may still hold `corpus.sqlite` handles.
      this.degradeReason = `worker_handshake_failed: ${handshake.reason}`;
      this.logger?.warn(
        `[corpus-ingest] corpus worker handshake failed (${handshake.reason}); degrading to in-process direct writer`,
      );
    }

    try {
      this.worker = null;
      this.directRuntime = await createCorpusWorkerRuntime(resolvedRoot);
      this.mode = "direct";
    } catch (err) {
      this.directRuntime = null;
      this.mode = "closed";
      this.startupError = err instanceof Error ? err : new Error(String(err));
    }
  }

  /**
   * Spawns `lib/corpus-worker.js` and waits for its `__ready__` frame. On failure the worker is
   * always terminated so no half-initialized writer can leak across a relocation.
   */
  private spawnWorkerWithHandshake(
    scriptPath: string,
    root: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    return new Promise((resolveHandshake) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let handshakeWorker: Worker | null = null;

      const finish = (result: { readonly ok: true } | { readonly ok: false; readonly reason: string }): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (result.ok || !handshakeWorker) {
          resolveHandshake(result);
          return;
        }
        const failedWorker = handshakeWorker;
        if (this.worker === failedWorker) this.worker = null;
        // N2: await the thread's exit BEFORE the handshake settles. Resolving first let
        // `startBackend` open the direct writer while the old worker still held Windows file
        // handles / the SQLite WAL lock on the same `corpus.sqlite` (EBUSY / EPERM races).
        void this.terminateFailedWorker(failedWorker).then(() => resolveHandshake(result));
      };

      try {
        const bootstrap: CorpusWorkerBootstrapData = { corpusRoot: root };
        handshakeWorker = new Worker(scriptPath, {
          workerData: bootstrap,
          execArgv: [],
        });
      } catch (err) {
        finish({
          ok: false,
          reason: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }

      const worker = handshakeWorker;
      this.worker = worker;
      this.attachWorkerListeners(worker);

      worker.on("message", (raw: unknown) => {
        const msg = raw as
          | { readonly reqId?: unknown; readonly ok?: unknown; readonly code?: unknown; readonly message?: unknown }
          | null
          | undefined;
        if (!msg || typeof msg !== "object" || msg.reqId !== CORPUS_WORKER_READY_REQ_ID) return;
        if (msg.ok === true) {
          finish({ ok: true });
          return;
        }
        finish({
          ok: false,
          reason: `${String(msg.code ?? "CORPUS_WORKER_INIT_FAILED")}: ${String(msg.message ?? "worker init failed")}`,
        });
      });
      worker.on("error", (err: Error) => {
        finish({ ok: false, reason: `worker error before ready: ${err.message}` });
      });
      worker.on("exit", (code: number) => {
        finish({ ok: false, reason: `worker exited before ready (code ${String(code)})` });
      });

      timer = setTimeout(() => {
        finish({
          ok: false,
          reason: `ready handshake timed out after ${String(this.workerReadyTimeoutMs)}ms`,
        });
      }, this.workerReadyTimeoutMs);
      timer.unref?.();
    });
  }

  /**
   * N2: awaits a failed-handshake worker's exit (bounded) so the direct fallback cannot race a
   * still-dying thread for `corpus.sqlite`. A wedged thread must not block availability forever,
   * so after the bounded wait we warn and continue (the runtime still retries busy opens).
   */
  private async terminateFailedWorker(worker: Worker): Promise<void> {
    const timeoutMs = DEFAULT_FAILED_WORKER_TERMINATE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resTimeout) => {
      timer = setTimeout(() => resTimeout("timeout"), timeoutMs);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race<"terminated" | "failed" | "timeout">([
        Promise.resolve(worker.terminate()).then(
          () => "terminated" as const,
          () => "failed" as const,
        ),
        timeout,
      ]);
      if (outcome !== "terminated") {
        this.logger?.warn(
          `[corpus-ingest] failed-handshake worker termination not confirmed (${
            outcome === "timeout" ? `timed out after ${String(timeoutMs)}ms` : "terminate() rejected"
          }); the direct fallback may race a stale handle on corpus.sqlite`,
        );
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private attachWorkerListeners(worker: Worker): void {
    worker.on("message", (raw: unknown) => {
      const msg = raw as CorpusWorkerResponse | null | undefined;
      if (!msg || typeof msg !== "object" || typeof msg.reqId !== "string" || msg.reqId.length === 0) {
        return;
      }
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      this.pending.delete(msg.reqId);
      clearTimeout(entry.timer);

      // v2.6: a committed cross-thread write invalidates the parent's corpus generation instantly.
      // Only mutation-bearing actions count, so a `ping`/zero-change batch never invalidates.
      this.reportCorpusMutation(
        msg.corpusWriteSeq,
        entry.action,
        msg.ok ? msg.result : null,
      );

      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(`${msg.code}: ${msg.message}`));
      }
    });

    worker.on("error", (err: Error) => {
      // A worker already replaced after a timeout/handshake failure must never reject RPCs
      // that belong to the fresh replacement worker.
      if (this.worker !== worker) return;
      this.worker = null;
      // N1: never advertise `closed` while a quiesce drain still owns the queue.
      if (!this.paused && !this.disposed && !this.quiescing) {
        this.mode = "closed";
      }
      this.rejectAllPending(new Error(`CORPUS_WORKER_ERROR: ${err.message}`));
    });

    worker.on("exit", (code: number) => {
      // Late exit of a recycled worker (terminate() is async) is not an exit of the active one.
      if (this.worker !== worker) return;
      this.worker = null;
      // N1: never advertise `closed` while a quiesce drain still owns the queue.
      if (!this.paused && !this.disposed && !this.quiescing) {
        this.mode = "closed";
      }
      if (this.pending.size > 0) {
        this.rejectAllPending(
          new Error(`CORPUS_WORKER_EXITED: worker terminated with exit code ${String(code)}`),
        );
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [reqId, entry] of this.pending.entries()) {
      this.pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  /**
   * v2.6: forwards a corpus write notification to the host.
   *
   *  - A worker frame carrying `corpusWriteSeq` is authoritative and forwarded once per sequence
   *    (monotonic de-duplication keeps repeated/stale frames from thrashing the read cache).
   *  - Without a sequence (direct fallback / legacy worker / an older runtime) the action's
   *    changed-row counts decide, so a read-only `ping` or a zero-change batch never invalidates.
   *  - A throwing listener can never break the writer.
   */
  private reportCorpusMutation(
    writeSeq?: number,
    action?: CorpusWorkerRequest["action"],
    result?: CorpusWorkerResultPayload | null,
  ): void {
    if (!this.onCorpusMutated) return;
    if (typeof writeSeq === "number" && Number.isFinite(writeSeq)) {
      if (writeSeq <= this.lastSeenWriteSeq) return;
      this.lastSeenWriteSeq = writeSeq;
    } else if (!action || !result || !directResultMutated(action, result)) {
      return;
    }
    try {
      this.onCorpusMutated(writeSeq);
    } catch {
      // A cache-invalidation hint must never break the writer.
    }
  }

  private async ensureBackendReady(): Promise<void> {
    if (this.disposed) {
      throw new Error("CORPUS_INGEST_DISPOSED: client has been disposed");
    }
    if (this.paused) {
      throw new Error("CORPUS_INGEST_PAUSED: client is paused for relocation");
    }
    if (this.mode === "worker" && this.worker) return;
    if (this.mode === "direct" && this.directRuntime && !this.directRuntime.isClosed()) return;

    const pendingStartup = this.startupPromise;
    if (pendingStartup) {
      await pendingStartup;
    } else {
      await this.beginStartup(this.corpusRoot);
    }

    if (this.mode === "worker" && this.worker) return;
    if (this.mode === "direct" && this.directRuntime && !this.directRuntime.isClosed()) return;
    throw this.startupError ?? new Error("CORPUS_WORKER_UNAVAILABLE: no active corpus writer backend");
  }

  /**
   * N1: converges any in-flight backend startup before quiescing / disposing. Draining into a
   * client whose `__ready__` handshake is still in flight used to hit `mode === "starting"` and
   * reject every queued batch with `CORPUS_WORKER_UNAVAILABLE`. Never rejects: a failed handshake
   * is tolerated and the caller continues down its graceful path.
   */
  private async settleStartup(): Promise<void> {
    const pendingStartup = this.startupPromise;
    if (pendingStartup) {
      try {
        await pendingStartup;
      } catch {
        // startBackend never rejects; defensive only
      }
      return;
    }
    if (this.mode === "starting") {
      // No startup is in flight yet the client still advertises `starting` (only reachable after
      // a synchronous bookkeeping failure): start one so a queued batch is not dropped.
      try {
        await this.beginStartup(this.corpusRoot);
      } catch {
        // startBackend never rejects; defensive only
      }
    }
  }

  /** Resolves once the backend is usable (worker handshake done or direct fallback opened). */
  async whenReady(): Promise<void> {
    await this.ensureBackendReady();
  }

  private nextReqId(): string {
    this.reqCounter += 1;
    return `cw_${String(this.reqCounter)}`;
  }

  /**
   * Action-class timeouts (audit 08 Wave2 §⑤): ordinary RPCs keep the 30 s guard, while the
   * mandatory cold-volume roll and the fold pass get explicit longer budgets instead of being
   * killed mid-copy by the generic RPC timer.
   */
  private timeoutForAction(action: CorpusWorkerRequest["action"]): number {
    if (action === "roll_volume") return Math.max(this.requestTimeoutMs, this.rollVolumeTimeoutMs);
    if (action === "fold_tools") return Math.max(this.requestTimeoutMs, this.maintenanceTimeoutMs);
    return this.requestTimeoutMs;
  }

  /**
   * A timed-out RPC must not leave the single-worker thread continuing to mutate the DB or
   * chewing queued messages: terminate it, reject its remaining pending RPCs honestly, and let
   * the next request transparently restart a fresh worker.
   */
  private recycleTimedOutWorker(
    worker: Worker,
    action: CorpusWorkerRequest["action"],
    timeoutMs: number,
  ): void {
    if (this.worker !== worker) return;
    this.worker = null;
    if (!this.paused && !this.disposed && !this.quiescing) this.mode = "closed";
    const reason = `CORPUS_WORKER_TIMEOUT_RECYCLED: action=${action} exceeded ${String(timeoutMs)}ms; worker terminated`;
    this.logger?.warn(`[corpus-ingest] ${reason}`);
    this.rejectAllPending(new Error(reason));
    void worker.terminate().catch(() => {
      // Termination is best-effort; exit/error listeners clean up any late frames.
    });
  }

  private async sendRequest<T extends CorpusWorkerResultPayload>(
    payload:
      | { readonly action: "ping" }
      | {
          readonly action: "ingest_batch";
          readonly batch: CorpusIngestBatchInput;
          readonly analystSessionIds?: readonly string[];
        }
      | {
          readonly action: "mark_shadowed";
          readonly host: string;
          readonly sessionId: string;
          readonly locs: readonly string[];
        }
      | {
          readonly action: "mark_analyst";
          readonly host: string;
          readonly sessionId: string;
          readonly isAnalyst: boolean;
        }
      | {
          readonly action: "delete_session";
          readonly host: string;
          readonly sessionId: string;
          readonly reason?: string;
          readonly deletedBy?: string;
        }
      | {
          readonly action: "fold_tools";
          readonly retentionDays?: number;
          readonly nowIso?: string;
        }
      | {
          readonly action: "roll_volume";
          readonly config?: CorpusTieringConfig;
          readonly options?: RollColdVolumeOptions;
        }
      | { readonly action: "reconcile_volumes" }
      | { readonly action: "checkpoint_and_close" },
    allowDuringQuiesce: boolean = false,
  ): Promise<T> {
    if (this.disposed && !allowDuringQuiesce) {
      return Promise.reject(new Error("CORPUS_INGEST_DISPOSED: client has been disposed"));
    }
    if (this.paused && !allowDuringQuiesce) {
      return Promise.reject(new Error("CORPUS_INGEST_PAUSED: client is paused for relocation"));
    }
    if (!allowDuringQuiesce) {
      await this.ensureBackendReady();
    } else if (this.startupPromise || this.mode === "starting") {
      // N1: the quiesce/drain path must wait for the startup handshake instead of rejecting just
      // because `mode` has not left `starting` yet. Only a genuinely closed backend rejects below.
      await this.settleStartup();
    }

    const reqId = this.nextReqId();
    const request = { ...payload, reqId } as CorpusWorkerRequest;

    if (this.mode === "worker" && this.worker) {
      const worker = this.worker;
      const rpcTimeoutMs = this.timeoutForAction(payload.action);
      return new Promise<T>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          const entry = this.pending.get(reqId);
          if (!entry) return;
          this.pending.delete(reqId);
          entry.reject(
            new Error(
              `CORPUS_WORKER_TIMEOUT: action=${payload.action} exceeded ${String(rpcTimeoutMs)}ms`,
            ),
          );
          this.recycleTimedOutWorker(worker, payload.action, rpcTimeoutMs);
        }, rpcTimeoutMs);
        timer.unref?.();

        this.pending.set(reqId, {
          action: payload.action,
          resolve: (res) => resolveReq(res as T),
          reject: rejectReq,
          timer,
        });

        try {
          worker.postMessage(request);
        } catch (err) {
          this.pending.delete(reqId);
          clearTimeout(timer);
          rejectReq(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }

    if (this.mode === "direct" && this.directRuntime) {
      const response = runWorkerActionDirect(this.directRuntime, request);
      // v2.6: the direct fallback shares the loop, so no `PRAGMA data_version` probe is needed —
      // report the mutation the instant the statement committed (sequence when available, else
      // the changed-row counts of the action's result).
      this.reportCorpusMutation(
        response.corpusWriteSeq,
        payload.action,
        response.ok ? response.result : null,
      );
      if (response.ok) {
        return Promise.resolve(response.result as T);
      }
      return Promise.reject(new Error(`${response.code}: ${response.message}`));
    }

    return Promise.reject(new Error("CORPUS_WORKER_UNAVAILABLE: no active corpus writer backend"));
  }

  // ── Dual-Priority Micro-Batch Queue & Backpressure ─────────────────────────

  private clearTimers(): void {
    if (this.liveTimer) {
      clearTimeout(this.liveTimer);
      this.liveTimer = null;
    }
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
  }

  private totalQueued(): number {
    return this.liveQueue.length + this.backfillQueue.length;
  }

  private scheduleDrain(immediateLive: boolean = false): void {
    // N1: while quiescing only the quiesce loop drives drains (no competing timers).
    if (this.paused || this.disposed || this.quiescing) return;

    if (this.liveQueue.length > 0) {
      if (this.backfillTimer) {
        clearTimeout(this.backfillTimer);
        this.backfillTimer = null;
      }
      if (immediateLive || this.liveQueue.length >= this.liveBatchSize || this.liveFlushIntervalMs === 0) {
        if (this.liveTimer) {
          clearTimeout(this.liveTimer);
          this.liveTimer = null;
        }
        this.kickDrainLoop(false);
        return;
      }
      if (!this.liveTimer && !this.drainPromise) {
        this.liveTimer = setTimeout(() => {
          this.liveTimer = null;
          this.kickDrainLoop(false);
        }, this.liveFlushIntervalMs);
        this.liveTimer.unref?.();
      }
      return;
    }

    if (this.backfillQueue.length > 0 && !this.drainPromise && !this.backfillTimer) {
      this.backfillTimer = setTimeout(() => {
        this.backfillTimer = null;
        this.kickDrainLoop(false);
      }, 0);
      this.backfillTimer.unref?.();
    }
  }

  private kickDrainLoop(flushAll: boolean): Promise<void> {
    if (this.drainPromise) {
      return this.drainPromise;
    }

    const runner = (async (): Promise<void> => {
      try {
        while (!this.paused && !this.disposed) {
          if (this.liveQueue.length > 0) {
            const chunk = this.liveQueue.splice(0, this.liveBatchSize);
            await this.commitMicroBatch(chunk);
            continue;
          }

          if (this.backfillQueue.length > 0) {
            const chunk = this.backfillQueue.splice(0, this.backfillBatchSize);
            await this.commitMicroBatch(chunk);
            // Yield between backfill batches so live events can preempt cleanly
            if (!flushAll && this.backfillQueue.length > 0 && this.liveQueue.length === 0 && !this.paused) {
              await sleepMs(this.backfillYieldMs);
            }
            continue;
          }

          break;
        }
      } finally {
        this.drainPromise = null;
        // Re-check in case new items arrived right before loop exit
        if (!this.paused && !this.disposed && this.totalQueued() > 0) {
          this.scheduleDrain(this.liveQueue.length >= this.liveBatchSize);
        }
      }
    })();

    this.drainPromise = runner;
    return runner;
  }

  private async commitMicroBatch(items: readonly QueuedBatchItem[]): Promise<void> {
    if (items.length === 0) return;

    const mergedTurns: CorpusIngestTurnWithDegraded[] = [];
    const mergedDegraded: CorpusDegradedInput[] = [];
    const analystSet = new Set<string>();

    for (const item of items) {
      for (const turn of item.turns) mergedTurns.push(turn);
      for (const deg of item.degraded) mergedDegraded.push(deg);
      for (const id of item.analystSessionIds) analystSet.add(id);
    }

    try {
      const result = await this.sendRequest<CorpusIngestBatchResult>(
        {
          action: "ingest_batch",
          batch: {
            turns: mergedTurns,
            degraded: mergedDegraded.length > 0 ? mergedDegraded : undefined,
          },
          analystSessionIds: analystSet.size > 0 ? [...analystSet] : undefined,
        },
        this.quiescing,
      );
      for (const item of items) {
        item.resolve(result);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      for (const item of items) {
        item.reject(error);
      }
    }
  }

  /**
   * Enqueues a high-priority live corpus batch.
   * Flushes immediately when 32 items accumulate or after the 250ms micro-batch window.
   * Applies bounded-queue backpressure when `maxQueueSize` is reached.
   */
  async enqueueLive(
    batch: CorpusIngestBatchInput,
    options?: CorpusEnqueueOptions,
  ): Promise<CorpusIngestBatchResult> {
    if (this.disposed) {
      throw new Error("CORPUS_INGEST_DISPOSED: cannot enqueueLive after dispose()");
    }
    if (!this.paused && !this.quiescing && this.totalQueued() >= this.maxQueueSize) {
      await this.flushNow();
    }

    const { turns, degraded } = extractTurnsAndDegraded(batch);
    const analystSessionIds = options?.analystSessionIds ? [...options.analystSessionIds] : [];

    return new Promise<CorpusIngestBatchResult>((res, rej) => {
      this.liveQueue.push({
        turns,
        degraded,
        analystSessionIds,
        resolve: res,
        reject: rej,
      });
      if (!this.paused && !this.quiescing) {
        this.scheduleDrain(this.liveQueue.length >= this.liveBatchSize);
      }
    });
  }

  /**
   * Enqueues a low-priority historical backfill batch.
   * Only drains when the live queue is empty, yielding `backfillYieldMs` (default 40ms)
   * between batches, and applies bounded-queue backpressure at `maxQueueSize`.
   */
  async enqueueBackfill(
    batch: CorpusIngestBatchInput,
    options?: CorpusEnqueueOptions,
  ): Promise<CorpusIngestBatchResult> {
    if (this.disposed) {
      throw new Error("CORPUS_INGEST_DISPOSED: cannot enqueueBackfill after dispose()");
    }
    if (!this.paused && !this.quiescing && this.totalQueued() >= this.maxQueueSize) {
      await this.flushNow();
    }

    const { turns, degraded } = extractTurnsAndDegraded(batch);
    const analystSessionIds = options?.analystSessionIds ? [...options.analystSessionIds] : [];

    return new Promise<CorpusIngestBatchResult>((res, rej) => {
      this.backfillQueue.push({
        turns,
        degraded,
        analystSessionIds,
        resolve: res,
        reject: rej,
      });
      if (!this.paused && !this.quiescing) {
        this.scheduleDrain(false);
      }
    });
  }

  /**
   * Immediately drains every currently queued live and backfill micro-batch to disk.
   */
  async flushNow(): Promise<void> {
    if (this.disposed || this.paused) return;
    this.clearTimers();
    while (this.totalQueued() > 0 || this.drainPromise !== null) {
      if (this.paused || this.disposed) break;
      await this.kickDrainLoop(true);
    }
  }

  // ── Direct Single-Writer Control RPCs ──────────────────────────────────────

  async ping(): Promise<CorpusWorkerPingResult> {
    return this.sendRequest<CorpusWorkerPingResult>({ action: "ping" });
  }

  async markSessionShadowed(
    host: string,
    sessionId: string,
    locs: readonly string[],
  ): Promise<{ readonly updated: number }> {
    await this.flushNow();
    return this.sendRequest<{ readonly updated: number }>({
      action: "mark_shadowed",
      host,
      sessionId,
      locs,
    });
  }

  async markSessionAnalystMirror(
    host: string,
    sessionId: string,
    isAnalyst: boolean,
  ): Promise<{ readonly updated: boolean }> {
    await this.flushNow();
    return this.sendRequest<{ readonly updated: boolean }>({
      action: "mark_analyst",
      host,
      sessionId,
      isAnalyst,
    });
  }

  async deleteSessionWithTombstone(
    host: string,
    sessionId: string,
    reason?: string,
    deletedBy?: string,
  ): Promise<DeleteSessionTombstoneResult> {
    await this.flushNow();
    return this.sendRequest<DeleteSessionTombstoneResult>({
      action: "delete_session",
      host,
      sessionId,
      reason,
      deletedBy,
    });
  }

  async foldExpiredToolSummaries(
    retentionDays: number = 90,
    nowIso?: string,
  ): Promise<FoldToolSummariesResult> {
    await this.flushNow();
    return this.sendRequest<FoldToolSummariesResult>({
      action: "fold_tools",
      retentionDays,
      nowIso,
    });
  }

  async rollColdVolume(
    config: CorpusTieringConfig = DEFAULT_CORPUS_TIERING_CONFIG,
    options?: RollColdVolumeOptions,
  ): Promise<RollColdVolumeResult> {
    await this.flushNow();
    return this.sendRequest<RollColdVolumeResult>({
      action: "roll_volume",
      config,
      options,
    });
  }

  async reconcileVolumes(): Promise<{ readonly volumes: readonly CorpusVolumeView[] }> {
    return this.sendRequest<{ readonly volumes: readonly CorpusVolumeView[] }>({
      action: "reconcile_volumes",
    });
  }

  // ── Relocation Quiesce / Resume & Dispose ──────────────────────────────────

  private async closeCurrentBackend(): Promise<void> {
    // N1: serialize concurrent close requests (pause vs. dispose vs. resume) so the worker is
    // terminated and the runtime checkpointed exactly once.
    if (this.closePromise) {
      return this.closePromise;
    }
    const op = (async (): Promise<void> => {
      await this.closeBackendOnce();
    })();
    this.closePromise = op;
    try {
      await op;
    } finally {
      if (this.closePromise === op) this.closePromise = null;
    }
  }

  private async closeBackendOnce(): Promise<void> {
    // Never tear down a half-initialized backend: the pending handshake may still publish a
    // worker into `this.worker` after we return, which would leak a writer holding the WAL lock.
    const pendingStartup = this.startupPromise;
    if (pendingStartup) {
      try {
        await pendingStartup;
      } catch {
        // startBackend never rejects; defensive only
      }
    }

    const worker = this.worker;
    const direct = this.directRuntime;

    if (worker) {
      try {
        await this.sendRequest<CorpusWorkerCheckpointResult>(
          { action: "checkpoint_and_close" },
          true,
        );
      } catch {
        // Proceed to terminate worker so OS handles are always released
      }
      this.worker = null;
      try {
        await worker.terminate();
      } catch {
        // ignore if worker already exited
      }
    }

    if (direct) {
      try {
        direct.checkpointAndClose();
      } catch {
        // ignore
      }
      this.directRuntime = null;
    }

    this.mode = "closed";
  }

  /**
   * Managed Storage Relocation Quiesce Primitive:
   *  0. Converges any in-flight backend startup (N1) so the drain below always has a real writer;
   *  1. Stops scheduling timers and drains every already-queued batch;
   *  2. Sends `checkpoint_and_close` (`PRAGMA wal_checkpoint(TRUNCATE)` + `db.close()`);
   *  3. Terminates the worker thread so Windows releases 100% of file handles on
   *     `<corpusRoot>/corpus.sqlite` (and `-wal`/`-shm`) before directory copy/move.
   * Idempotent: concurrent/repeat calls share one in-flight operation.
   */
  async pauseAndCloseForRelocation(): Promise<void> {
    if (this.disposed) return;
    if (this.pausePromise) {
      return this.pausePromise;
    }
    const pendingDispose = this.disposePromise;
    if (pendingDispose) {
      try {
        await pendingDispose;
      } catch {
        // dispose never rejects; defensive only
      }
      return;
    }
    if (this.paused && this.mode === "closed") {
      return;
    }

    const op = (async (): Promise<void> => {
      // N1: converge the `__ready__` handshake BEFORE `quiescing` is raised. Otherwise every
      // queued batch is drained through sendRequest(..., allowDuringQuiesce = true) while
      // `mode === "starting"`, and the whole queue dies with CORPUS_WORKER_UNAVAILABLE.
      await this.settleStartup();

      this.quiescing = true;
      this.clearTimers();
      try {
        // Drain every batch queued before pause started
        while (this.totalQueued() > 0 || this.drainPromise !== null) {
          await this.kickDrainLoop(true);
        }
      } finally {
        // N1: `mode` is only flipped to `closed` by closeCurrentBackend(), i.e. after the drain,
        // so no queued batch is ever judged as having no backend mid-drain.
        this.paused = true;
        this.quiescing = false;
        await this.closeCurrentBackend();
      }
    })();

    this.pausePromise = op;
    try {
      await op;
    } finally {
      if (this.pausePromise === op) this.pausePromise = null;
    }
  }

  /**
   * Resumes single-writer ingestion at `newCorpusRoot`, spawning a fresh worker
   * and draining any micro-batches queued while paused.
   */
  async resumeAtNewRoot(newCorpusRoot: string): Promise<void> {
    if (this.disposed) {
      throw new Error("CORPUS_INGEST_DISPOSED: cannot resume a disposed client");
    }
    const cleanRoot = typeof newCorpusRoot === "string" ? newCorpusRoot.trim() : "";
    if (!cleanRoot) {
      throw new Error("CORPUS_INGEST_INVALID_ROOT: newCorpusRoot must be a non-empty path");
    }
    if (this.pausePromise) {
      await this.pausePromise;
    }
    if (this.startupPromise) {
      await this.startupPromise;
    }
    if (this.mode !== "closed") {
      await this.closeCurrentBackend();
    }

    await this.beginStartup(cleanRoot);
    if (this.mode === "closed") {
      throw this.startupError
        ?? new Error("CORPUS_WORKER_UNAVAILABLE: resume failed to open any corpus writer backend");
    }
    this.paused = false;
    this.quiescing = false;

    if (this.totalQueued() > 0) {
      this.scheduleDrain(this.liveQueue.length >= this.liveBatchSize);
    }
  }

  /**
   * Gracefully flushes pending queues, checkpoints WAL, closes SQLite, and terminates the worker.
   * Idempotent: repeated/concurrent calls share one in-flight disposal.
   */
  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    if (this.disposed) return;

    const pendingPause = this.pausePromise;
    const op = (async (): Promise<void> => {
      if (pendingPause) {
        try {
          await pendingPause;
        } catch {
          // A failed pause must not block disposal of the backend/handles.
        }
      }
      // N1: same startup convergence as pauseAndCloseForRelocation — draining before the first
      // handshake settles used to reject every queued batch with CORPUS_WORKER_UNAVAILABLE.
      await this.settleStartup();

      this.quiescing = true;
      this.clearTimers();

      try {
        if (!this.paused && this.mode !== "closed") {
          while (this.totalQueued() > 0 || this.drainPromise !== null) {
            await this.kickDrainLoop(true);
          }
        }
      } finally {
        this.disposed = true;
        this.paused = true;
        try {
          await this.closeCurrentBackend();
        } finally {
          this.quiescing = false;

          const disposedErr = new Error("CORPUS_INGEST_DISPOSED: client disposed before batch committed");
          while (this.liveQueue.length > 0) {
            this.liveQueue.shift()!.reject(disposedErr);
          }
          while (this.backfillQueue.length > 0) {
            this.backfillQueue.shift()!.reject(disposedErr);
          }
          this.rejectAllPending(disposedErr);
        }
      }
    })();

    this.disposePromise = op;
    try {
      await op;
    } finally {
      if (this.disposePromise === op) this.disposePromise = null;
    }
  }
}
