/**
 * Background Token-Bucket & Cooperative-Yield Corpus Backfill Scheduler
 * (`src/app/corpus-backfill-scheduler.ts`).
 *
 * Orchestrates all registered `CorpusAdapter` instances without ever blocking
 * the main thread or starving live ingestion:
 *  - Low-frequency periodic watch (`startPeriodicWatch`, default 60s, non-overlapping).
 *  - Manual or startup-deferred gap backfill (`triggerBackfillNow`, `scheduleStartupBackfill`,
 *    default 14-day lookback window configurable per call or globally).
 *  - Token-bucket rate limiter + cooperative per-batch yield (default 40ms) around `emitBatch`.
 *  - Real-time `BackfillProgressView` and per-adapter `CorpusAdapterStatusView`.
 *  - Relocation-safe quiesce (`pauseForRelocation` / `resumeAfterRelocation`) and `dispose()`
 *    driven by `AbortController`.
 *
 * Layer 3 (`src/app/**`) boundary invariants:
 *  - Zero `node:sqlite` imports.
 *  - Zero hardcoded machine drive paths.
 */
import type {
  BackfillProgressView,
  CorpusAdapterId,
  CorpusAdapterState,
  CorpusAdapterStatusView,
  CorpusIngestBatchResult,
} from "../domain/corpus-v3.ts";
import { nowIso } from "../domain/ids.ts";
import type { CorpusIngestBatchInput } from "../storage/corpus-v3-store.ts";
import type {
  CorpusAdapter,
  CorpusAdapterConfig,
  CorpusAdapterContext,
  CorpusAdapterEmitPriority,
  CorpusAdapterProgressEvent,
  CorpusAdapterScanResult,
  CorpusSourceWatermark,
} from "./adapters/types.ts";

// ── Public Types ─────────────────────────────────────────────────────────────

export interface CorpusBackfillSchedulerDeps {
  readonly adapters: readonly CorpusAdapter[];
  readonly resolveProjectIdByCwd: (cwd: string | null | undefined) => string | null;
  readonly isAnalystSession: (
    host: string,
    sessionId: string,
    parentSessionId?: string | null,
  ) => boolean;
  readonly isTombstoned: (host: string, sessionId: string) => boolean;
  readonly listWatermarks: (host?: string) => readonly CorpusSourceWatermark[];
  readonly emitBatch: (
    batch: CorpusIngestBatchInput,
    priority: CorpusAdapterEmitPriority,
  ) => Promise<CorpusIngestBatchResult>;
  readonly markSessionShadowed?: (
    host: string,
    sessionId: string,
    locs: readonly string[],
  ) => Promise<{ readonly updated: number }>;
}

export interface CorpusBackfillSchedulerOptions {
  /** Low-frequency periodic watch interval in ms (default 60_000). */
  readonly watchIntervalMs?: number;
  /** Cooperative yield delay after each committed backfill batch in ms (default 40). */
  readonly batchYieldMs?: number;
  /** Token-bucket refill rate: max backfill batches per second (default 20). */
  readonly maxBatchesPerSecond?: number;
  /** Token-bucket burst capacity (default 4). */
  readonly bucketBurst?: number;
  /** Default gap backfill lookback window in days (default 14). */
  readonly defaultGapBackfillDays?: number;
  /** Initial adapter configuration. */
  readonly config?: CorpusAdapterConfig;
  /** Optional initial enabled adapter IDs (default: all registered adapters enabled). */
  readonly enabledAdapters?: readonly CorpusAdapterId[];
}

export interface BackfillTriggerOptions {
  /** Override lookback window in days (`null` = full history). */
  readonly maxAgeDays?: number | null;
}

export interface BackfillRunSummary {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly skippedReason: string | null;
  readonly aborted: boolean;
  readonly results: readonly CorpusAdapterScanResult[];
  readonly totalSegmentsAdded: number;
  readonly totalDegraded: number;
}

// ── Internal Token Bucket & Per-Adapter Mutable State ────────────────────────

const DEFAULT_WATCH_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_YIELD_MS = 40;
const DEFAULT_MAX_BATCHES_PER_SECOND = 20;
const DEFAULT_BUCKET_BURST = 4;
const DEFAULT_GAP_BACKFILL_DAYS = 14;

interface AdapterRuntimeRecord {
  readonly adapter: CorpusAdapter;
  enabled: boolean;
  status: CorpusAdapterState;
  detectedPaths: readonly string[];
  sessionsTracked: number;
  segmentsIngested: number;
  degradedCount: number;
  lastSyncAt: string | null;
  lastError: string | null;
  backfillProgress: BackfillProgressView | null;
}

class AsyncTokenBucket {
  private readonly refillPerMs: number;
  private readonly capacity: number;
  private tokens: number;
  private lastRefillMs: number;

  constructor(ratePerSecond: number, burst: number) {
    const safeRate = Number.isFinite(ratePerSecond) && ratePerSecond > 0 ? ratePerSecond : DEFAULT_MAX_BATCHES_PER_SECOND;
    const safeBurst = Number.isFinite(burst) && burst >= 1 ? burst : DEFAULT_BUCKET_BURST;
    this.refillPerMs = safeRate / 1000;
    this.capacity = safeBurst;
    this.tokens = safeBurst;
    this.lastRefillMs = Date.now();
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
      this.lastRefillMs = now;
    }
  }

  async acquire(signal: AbortSignal): Promise<boolean> {
    while (!signal.aborted) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return true;
      }
      const waitMs = Math.max(5, Math.ceil((1 - this.tokens) / this.refillPerMs));
      const completed = await abortableSleep(waitMs, signal);
      if (!completed) return false;
    }
    return false;
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function makeEmptyProgress(): BackfillProgressView {
  return {
    running: false,
    totalFiles: 0,
    processedFiles: 0,
    totalSegmentsAdded: 0,
    currentAdapter: null,
    currentFile: null,
    startedAt: null,
    updatedAt: null,
    lastCompletedAt: null,
    lastError: null,
  };
}

// ── Main Scheduler Class ─────────────────────────────────────────────────────

export class CorpusBackfillScheduler {
  private readonly deps: CorpusBackfillSchedulerDeps;
  private readonly watchIntervalMs: number;
  private readonly batchYieldMs: number;
  private readonly defaultGapBackfillDays: number;
  private readonly tokenBucket: AsyncTokenBucket;

  private config: CorpusAdapterConfig;
  private readonly records = new Map<CorpusAdapterId, AdapterRuntimeRecord>();
  private readonly adapterOrder: CorpusAdapterId[] = [];

  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private watchRequested = false;
  private paused = false;
  private disposed = false;

  private activeController: AbortController | null = null;
  private activeRunPromise: Promise<BackfillRunSummary> | null = null;

  private progress: BackfillProgressView = makeEmptyProgress();

  constructor(
    deps: CorpusBackfillSchedulerDeps,
    options: CorpusBackfillSchedulerOptions = {},
  ) {
    this.deps = deps;
    this.watchIntervalMs =
      options.watchIntervalMs != null && options.watchIntervalMs >= 1_000
        ? Math.trunc(options.watchIntervalMs)
        : DEFAULT_WATCH_INTERVAL_MS;
    this.batchYieldMs =
      options.batchYieldMs != null && options.batchYieldMs >= 0
        ? Math.trunc(options.batchYieldMs)
        : DEFAULT_BATCH_YIELD_MS;
    this.defaultGapBackfillDays =
      options.defaultGapBackfillDays != null && options.defaultGapBackfillDays >= 0
        ? Math.trunc(options.defaultGapBackfillDays)
        : DEFAULT_GAP_BACKFILL_DAYS;
    this.tokenBucket = new AsyncTokenBucket(
      options.maxBatchesPerSecond ?? DEFAULT_MAX_BATCHES_PER_SECOND,
      options.bucketBurst ?? DEFAULT_BUCKET_BURST,
    );
    this.config = { ...(options.config ?? {}) };

    const enabledSet = options.enabledAdapters
      ? new Set<CorpusAdapterId>(options.enabledAdapters)
      : null;

    for (const adapter of deps.adapters) {
      if (this.records.has(adapter.id)) continue;
      const detected = this.safeDetectPaths(adapter);
      const enabled = enabledSet ? enabledSet.has(adapter.id) : true;
      this.adapterOrder.push(adapter.id);
      this.records.set(adapter.id, {
        adapter,
        enabled,
        status: detected.length > 0 ? "idle" : "unavailable",
        detectedPaths: detected,
        sessionsTracked: 0,
        segmentsIngested: 0,
        degradedCount: 0,
        lastSyncAt: null,
        lastError: null,
        backfillProgress: null,
      });
    }
  }

  private safeDetectPaths(adapter: CorpusAdapter): readonly string[] {
    try {
      return adapter.detectPaths(this.config);
    } catch {
      return [];
    }
  }

  // ── Configuration & Observability Views ────────────────────────────────────

  updateConfig(patch: Partial<CorpusAdapterConfig>): void {
    this.config = { ...this.config, ...patch };
    for (const rec of this.records.values()) {
      rec.detectedPaths = this.safeDetectPaths(rec.adapter);
      if (rec.status === "unavailable" && rec.detectedPaths.length > 0) {
        rec.status = this.watchTimer ? "watching" : "idle";
      } else if (rec.status !== "backfilling" && rec.detectedPaths.length === 0) {
        rec.status = "unavailable";
      }
    }
  }

  setAdapterEnabled(adapterId: CorpusAdapterId, enabled: boolean): boolean {
    const rec = this.records.get(adapterId);
    if (!rec) return false;
    rec.enabled = enabled;
    if (!enabled && rec.status === "watching") {
      rec.status = "idle";
    } else if (enabled && rec.status === "idle" && this.watchTimer && rec.detectedPaths.length > 0) {
      rec.status = "watching";
    }
    return true;
  }

  getProgress(): BackfillProgressView {
    return { ...this.progress };
  }

  getAdapterStatuses(): CorpusAdapterStatusView[] {
    const out: CorpusAdapterStatusView[] = [];
    for (const id of this.adapterOrder) {
      const rec = this.records.get(id);
      if (!rec) continue;
      out.push({
        adapterId: rec.adapter.id,
        displayName: rec.adapter.displayName,
        channelKind: rec.adapter.channelKind,
        enabled: rec.enabled,
        detectedPaths: [...rec.detectedPaths],
        status: rec.status,
        sessionsTracked: rec.sessionsTracked,
        segmentsIngested: rec.segmentsIngested,
        degradedCount: rec.degradedCount,
        lastSyncAt: rec.lastSyncAt,
        lastError: rec.lastError,
        backfillProgress: rec.backfillProgress ? { ...rec.backfillProgress } : null,
      });
    }
    return out;
  }

  isRunning(): boolean {
    return this.activeRunPromise !== null;
  }

  isPaused(): boolean {
    return this.paused;
  }

  // ── Periodic Watch & Startup Backfill ──────────────────────────────────────

  /**
   * Starts the low-frequency periodic file/DB scanner (default every 60s).
   * Guaranteed non-overlapping: if a scan is already running, the tick is a no-op.
   */
  startPeriodicWatch(intervalMs?: number): void {
    if (this.disposed) return;
    this.watchRequested = true;
    if (this.paused) return;

    const effectiveMs =
      intervalMs != null && intervalMs >= 1_000 ? Math.trunc(intervalMs) : this.watchIntervalMs;

    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }

    for (const rec of this.records.values()) {
      rec.detectedPaths = this.safeDetectPaths(rec.adapter);
      if (rec.enabled && rec.detectedPaths.length > 0 && rec.status === "idle") {
        rec.status = "watching";
      }
    }

    this.watchTimer = setInterval(() => {
      if (this.paused || this.disposed || this.activeRunPromise !== null) return;
      void this.triggerBackfillNow(undefined, { maxAgeDays: this.defaultGapBackfillDays });
    }, effectiveMs);
    this.watchTimer.unref?.();
  }

  stopPeriodicWatch(): void {
    this.watchRequested = false;
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    for (const rec of this.records.values()) {
      if (rec.status === "watching") {
        rec.status = rec.detectedPaths.length > 0 ? "idle" : "unavailable";
      }
    }
  }

  /**
   * Schedules a one-shot startup gap backfill after `delayMs` (default 5s) so DSH
   * plugin boot stays instant while recovering recent cross-host gaps.
   */
  scheduleStartupBackfill(
    delayMs: number = 5_000,
    adapterIds?: readonly CorpusAdapterId[],
    maxAgeDays: number | null = this.defaultGapBackfillDays,
  ): void {
    if (this.disposed || this.paused) return;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    const safeDelay = Math.max(0, Math.trunc(delayMs));
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.disposed || this.paused || this.activeRunPromise !== null) return;
      void this.triggerBackfillNow(adapterIds, { maxAgeDays });
    }, safeDelay);
    this.startupTimer.unref?.();
  }

  // ── Core Backfill Execution ────────────────────────────────────────────────

  /**
   * Executes one sequential, token-bucket-throttled incremental scan across the
   * requested (or all enabled) adapters. Non-overlapping: if a run is already active,
   * returns immediately with `skippedReason = "already_running"`.
   */
  async triggerBackfillNow(
    adapterIds?: readonly CorpusAdapterId[],
    options: BackfillTriggerOptions = {},
  ): Promise<BackfillRunSummary> {
    const startedAt = nowIso();
    if (this.disposed) {
      return {
        startedAt,
        finishedAt: startedAt,
        skippedReason: "disposed",
        aborted: false,
        results: [],
        totalSegmentsAdded: 0,
        totalDegraded: 0,
      };
    }
    if (this.paused) {
      return {
        startedAt,
        finishedAt: startedAt,
        skippedReason: "paused_for_relocation",
        aborted: false,
        results: [],
        totalSegmentsAdded: 0,
        totalDegraded: 0,
      };
    }
    if (this.activeRunPromise !== null) {
      return {
        startedAt,
        finishedAt: startedAt,
        skippedReason: "already_running",
        aborted: false,
        results: [],
        totalSegmentsAdded: 0,
        totalDegraded: 0,
      };
    }

    const filterSet = adapterIds && adapterIds.length > 0 ? new Set(adapterIds) : null;
    const selectedRecords: AdapterRuntimeRecord[] = [];
    for (const id of this.adapterOrder) {
      const rec = this.records.get(id);
      if (!rec) continue;
      if (filterSet && !filterSet.has(id)) continue;
      if (!filterSet && !rec.enabled) continue;
      selectedRecords.push(rec);
    }

    const controller = new AbortController();
    this.activeController = controller;

    const runPromise = this.executeRun(selectedRecords, startedAt, options, controller);
    this.activeRunPromise = runPromise;

    try {
      return await runPromise;
    } finally {
      if (this.activeRunPromise === runPromise) {
        this.activeRunPromise = null;
      }
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  private async executeRun(
    selected: readonly AdapterRuntimeRecord[],
    startedAt: string,
    options: BackfillTriggerOptions,
    controller: AbortController,
  ): Promise<BackfillRunSummary> {
    const signal = controller.signal;
    const effectiveConfig: CorpusAdapterConfig = {
      ...this.config,
      maxAgeDays:
        options.maxAgeDays !== undefined
          ? options.maxAgeDays
          : this.config.maxAgeDays !== undefined
            ? this.config.maxAgeDays
            : this.defaultGapBackfillDays,
    };

    // Build fast in-memory watermark snapshot for this run (kept fresh as batches emit)
    const watermarkMap = new Map<string, CorpusSourceWatermark>();
    try {
      const existing = this.deps.listWatermarks();
      for (const wm of existing) {
        watermarkMap.set(`${wm.host}\0${wm.sessionId}`, wm);
      }
    } catch {
      // Proceed with empty cache if store is initializing
    }

    this.progress = {
      running: true,
      totalFiles: 0,
      processedFiles: 0,
      totalSegmentsAdded: 0,
      currentAdapter: null,
      currentFile: null,
      startedAt,
      updatedAt: startedAt,
      lastCompletedAt: this.progress.lastCompletedAt,
      lastError: null,
    };

    const results: CorpusAdapterScanResult[] = [];
    let totalSegmentsAdded = 0;
    let totalDegraded = 0;
    let runAborted = false;
    let lastError: string | null = null;

    // Track per-adapter file totals to compute global progress cleanly
    let completedAdaptersFiles = 0;

    for (const rec of selected) {
      if (signal.aborted) {
        runAborted = true;
        break;
      }

      const detected = this.safeDetectPaths(rec.adapter);
      rec.detectedPaths = detected;
      if (detected.length === 0 && rec.adapter.id !== "dsh") {
        rec.status = "unavailable";
        continue;
      }

      const adapterStartedAt = nowIso();
      rec.status = "backfilling";
      rec.lastError = null;
      rec.backfillProgress = {
        running: true,
        totalFiles: 0,
        processedFiles: 0,
        totalSegmentsAdded: 0,
        currentAdapter: rec.adapter.id,
        currentFile: null,
        startedAt: adapterStartedAt,
        updatedAt: adapterStartedAt,
        lastCompletedAt: rec.backfillProgress?.lastCompletedAt ?? null,
        lastError: null,
      };

      this.progress = {
        ...this.progress,
        currentAdapter: rec.adapter.id,
        currentFile: null,
        updatedAt: adapterStartedAt,
      };

      let adapterTotalFiles = 0;
      let adapterProcessedFiles = 0;
      let adapterSegsAdded = 0;

      const onProgress = (ev: CorpusAdapterProgressEvent): void => {
        if (ev.totalFiles != null && ev.totalFiles >= 0) {
          adapterTotalFiles = ev.totalFiles;
        }
        if (ev.processedFiles != null && ev.processedFiles >= 0) {
          adapterProcessedFiles = ev.processedFiles;
        }
        if (ev.segmentsAdded != null && ev.segmentsAdded > 0) {
          adapterSegsAdded += ev.segmentsAdded;
          totalSegmentsAdded += ev.segmentsAdded;
        }
        if (ev.degradedDelta != null && ev.degradedDelta > 0) {
          totalDegraded += ev.degradedDelta;
        }

        const now = nowIso();
        rec.backfillProgress = {
          running: true,
          totalFiles: adapterTotalFiles,
          processedFiles: adapterProcessedFiles,
          totalSegmentsAdded: adapterSegsAdded,
          currentAdapter: rec.adapter.id,
          currentFile: ev.currentFile ?? rec.backfillProgress?.currentFile ?? null,
          startedAt: adapterStartedAt,
          updatedAt: now,
          lastCompletedAt: rec.backfillProgress?.lastCompletedAt ?? null,
          lastError: null,
        };

        this.progress = {
          ...this.progress,
          running: true,
          totalFiles: completedAdaptersFiles + adapterTotalFiles,
          processedFiles: completedAdaptersFiles + adapterProcessedFiles,
          totalSegmentsAdded,
          currentAdapter: rec.adapter.id,
          currentFile: ev.currentFile ?? this.progress.currentFile,
          updatedAt: now,
        };
      };

      const throttledEmitBatch = async (
        batch: CorpusIngestBatchInput,
        priority: CorpusAdapterEmitPriority,
      ): Promise<CorpusIngestBatchResult> => {
        if (priority === "backfill") {
          const ok = await this.tokenBucket.acquire(signal);
          if (!ok) {
            return {
              accepted: 0,
              inserted: 0,
              updated: 0,
              deduplicated: 0,
              redactedSegments: 0,
              tombstonedSkipped: 0,
              sessionsUpserted: 0,
              errors: ["BACKFILL_ABORTED"],
            };
          }
        }

        const res = await this.deps.emitBatch(batch, priority);

        // Refresh in-memory watermark cache from committed batch sources
        const turns = "turns" in batch && Array.isArray(batch.turns) ? batch.turns : [batch];
        const ts = nowIso();
        for (const t of turns) {
          if (!t.source) continue;
          const key = `${t.session.host}\0${t.session.sessionId}`;
          const prev = watermarkMap.get(key);
          watermarkMap.set(key, {
            host: t.session.host,
            sessionId: t.session.sessionId,
            path: t.source.path,
            format: t.source.format,
            bytesTotal: t.source.bytesTotal ?? prev?.bytesTotal ?? 0,
            mtimeNs: t.source.mtimeNs ?? prev?.mtimeNs ?? "0",
            eventsSeen: t.source.eventsSeen ?? prev?.eventsSeen ?? 0,
            segmentsKept: (prev?.segmentsKept ?? 0) + t.segments.length,
            status: t.source.status ?? "ok",
            sourceKey: t.source.sourceKey ?? prev?.sourceKey ?? t.session.sessionId,
            lastSeqSeen: t.source.lastSeqSeen ?? prev?.lastSeqSeen ?? null,
            lastLineSeen: t.source.lastLineSeen ?? prev?.lastLineSeen ?? null,
            lastStepIdx: t.source.lastStepIdx ?? prev?.lastStepIdx ?? null,
            revisionToken: t.source.revisionToken ?? prev?.revisionToken ?? "",
            degradedReason: t.source.degradedReason ?? "",
            firstIngestedAt: prev?.firstIngestedAt ?? ts,
            lastIngestedAt: ts,
          });
        }

        // Cooperative yield between backfill batches so live work never lags
        if (priority === "backfill" && this.batchYieldMs > 0 && !signal.aborted) {
          await abortableSleep(this.batchYieldMs, signal);
        }

        return res;
      };

      const adapterCtx: CorpusAdapterContext = {
        resolveProjectIdByCwd: this.deps.resolveProjectIdByCwd,
        isAnalystSession: this.deps.isAnalystSession,
        isTombstoned: this.deps.isTombstoned,
        getWatermark: (host, sessionId) => watermarkMap.get(`${host}\0${sessionId}`) ?? null,
        emitBatch: throttledEmitBatch,
        markSessionShadowed: this.deps.markSessionShadowed,
        signal,
        onProgress,
        config: effectiveConfig,
      };

      try {
        const res = await rec.adapter.scanIncremental(adapterCtx);
        results.push(res);
        completedAdaptersFiles += Math.max(adapterTotalFiles, res.filesScanned + res.filesSkipped);

        const finishedAt = nowIso();
        rec.sessionsTracked += res.sessionsTouched;
        rec.segmentsIngested += res.segmentsEmitted;
        rec.degradedCount += res.degradedCount;
        rec.lastSyncAt = finishedAt;
        rec.lastError = res.warnings.length > 0 ? res.warnings[res.warnings.length - 1]! : null;
        rec.status = this.watchTimer && rec.enabled ? "watching" : "idle";
        rec.backfillProgress = {
          running: false,
          totalFiles: adapterTotalFiles,
          processedFiles: adapterProcessedFiles,
          totalSegmentsAdded: adapterSegsAdded,
          currentAdapter: null,
          currentFile: null,
          startedAt: adapterStartedAt,
          updatedAt: finishedAt,
          lastCompletedAt: finishedAt,
          lastError: rec.lastError,
        };

        if (res.aborted) {
          runAborted = true;
          break;
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        lastError = `${rec.adapter.id}: ${errMsg}`;
        const failedAt = nowIso();
        rec.status = "error";
        rec.lastError = errMsg;
        rec.backfillProgress = {
          running: false,
          totalFiles: adapterTotalFiles,
          processedFiles: adapterProcessedFiles,
          totalSegmentsAdded: adapterSegsAdded,
          currentAdapter: null,
          currentFile: null,
          startedAt: adapterStartedAt,
          updatedAt: failedAt,
          lastCompletedAt: rec.backfillProgress?.lastCompletedAt ?? null,
          lastError: errMsg,
        };
      }
    }

    const finishedAt = nowIso();
    this.progress = {
      running: false,
      totalFiles: this.progress.totalFiles,
      processedFiles: this.progress.processedFiles,
      totalSegmentsAdded,
      currentAdapter: null,
      currentFile: null,
      startedAt,
      updatedAt: finishedAt,
      lastCompletedAt: runAborted ? this.progress.lastCompletedAt : finishedAt,
      lastError,
    };

    return {
      startedAt,
      finishedAt,
      skippedReason: null,
      aborted: runAborted,
      results,
      totalSegmentsAdded,
      totalDegraded,
    };
  }

  // ── Relocation Quiesce / Resume & Dispose ──────────────────────────────────

  /**
   * Aborts any running scan, stops timers, and waits until all adapter I/O has
   * cleanly settled so managed storage relocation can safely move `corpus.sqlite`.
   */
  async pauseForRelocation(): Promise<void> {
    if (this.disposed) return;
    this.paused = true;

    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }

    if (this.activeController) {
      this.activeController.abort();
    }
    if (this.activeRunPromise) {
      try {
        await this.activeRunPromise;
      } catch {
        // ignore abort error
      }
    }

    for (const rec of this.records.values()) {
      if (rec.status === "watching" || rec.status === "backfilling") {
        rec.status = rec.detectedPaths.length > 0 ? "idle" : "unavailable";
      }
    }
  }

  /**
   * Resumes scheduler activity after relocation finishes, restoring periodic watch
   * if it had been enabled prior to `pauseForRelocation()`.
   */
  resumeAfterRelocation(): void {
    if (this.disposed) return;
    this.paused = false;
    if (this.watchRequested) {
      this.startPeriodicWatch(this.watchIntervalMs);
    }
  }

  /**
   * Permanently stops all timers, aborts any in-flight scan, and waits for clean exit.
   * Idempotent and safe to call multiple times.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.paused = true;
    this.watchRequested = false;

    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.activeController) {
      this.activeController.abort();
    }
    if (this.activeRunPromise) {
      try {
        await this.activeRunPromise;
      } catch {
        // ignore abort errors during teardown
      }
    }
  }
}
