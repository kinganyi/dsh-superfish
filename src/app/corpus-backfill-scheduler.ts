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
 *  - v2.6 single-round in-memory snapshot (`getAnalystSessionKeySet` / `getTombstoneKeySet` +
 *    `cwd -> projectId` memo) so the ~4,500 per-file `corpus_session` full scans that burned
 *    200+ CPU seconds degrade to O(1) `Set`/`Map` lookups.
 *  - v2.6 `markPanelActivity()` UI-priority yielding: background (auto) rounds step aside while the
 *    user is actively clicking the panel, so a click is never starved by a backfill sweep.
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
  /**
   * v2.6 optional single-query snapshot of every analyst `session_id` / `session_uid`
   * (`sf_sessions` ∪ `corpus_session`). When supplied, the whole round answers
   * `ctx.isAnalystSession(...)` from an in-memory `Set` instead of `~4,500` full table scans
   * (0.8–3 ms each). Absent ⇒ transparent fallback to `isAnalystSession`.
   */
  readonly getAnalystSessionKeySet?: () => ReadonlySet<string>;
  /**
   * v2.6 optional single-query snapshot of the tombstone key set, keyed exactly
   * `` `${host}\0${sessionId}` ``. Absent ⇒ fallback to `isTombstoned`.
   */
  readonly getTombstoneKeySet?: () => ReadonlySet<string>;
  /**
   * v2.7 optional adapter-stats persistence hook, invoked after an adapter round finishes.
   *
   * Throttled by `statsPersistIntervalMs` (default 60 s) so the watch loop does not issue a
   * write on every tick. Implementations MUST NOT throw: a persistence failure must never break
   * a scan. Absent means the scheduler keeps counters in memory only (v2.6 behaviour).
   */
  readonly onAdapterStatsPersist?: (snapshot: CorpusAdapterStatsSnapshot) => void;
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
  /**
   * v2.7 minimum gap between two `onAdapterStatsPersist` calls for the same adapter
   * (default 60 000 ms). Set to 0 to persist on every completed round.
   */
  readonly statsPersistIntervalMs?: number;
}

export interface BackfillTriggerOptions {
  /** Override lookback window in days (`null` = full history). */
  readonly maxAgeDays?: number | null;
  /**
   * v2.6 run intent. `"auto"` (periodic watch / startup backfill) additionally defers to recent
   * panel activity; `"manual"` (the panel's explicit "backfill now" button, the default) never does.
   */
  readonly runKind?: "auto" | "manual";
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

/**
 * v2.7 Adapter runtime snapshot handed to `onAdapterStatsPersist`.
 *
 * These are exactly the counters the settings panel renders. Before v2.7 they lived only in
 * memory (`sf_corpus_adapters` was written solely when a human edited adapter config), so a
 * restart silently reset every "segments ingested / last sync" reading back to zero even though
 * the adapters had been scanning continuously.
 */
export interface CorpusAdapterStatsSnapshot {
  readonly adapterId: string;
  readonly displayName: string;
  readonly channelKind: string;
  readonly sessionsTracked: number;
  readonly segmentsIngested: number;
  readonly degradedCount: number;
  readonly lastSyncAt: string | null;
  readonly status: CorpusAdapterState;
  readonly lastError: string | null;
}

// ── Internal Token Bucket & Per-Adapter Mutable State ────────────────────────

const DEFAULT_WATCH_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_YIELD_MS = 40;
const DEFAULT_MAX_BATCHES_PER_SECOND = 20;
const DEFAULT_BUCKET_BURST = 4;
const DEFAULT_GAP_BACKFILL_DAYS = 14;
/** v2.7 default gap between persisted adapter-stats writes for one adapter. */
const DEFAULT_STATS_PERSIST_INTERVAL_MS = 60_000;
/** A panel HTTP interaction this recent makes an automatic round step aside (v2.6). */
const PANEL_ACTIVITY_QUIET_MS = 5_000;
/** Granularity of the UI-priority back-off (v2.6). */
const PANEL_ACTIVITY_YIELD_MS = 500;
/**
 * Upper bound for ONE UI-priority back-off. Normally the round resumes as soon as the 5 s quiet
 * window is reached; this cap keeps a continuously-clicking user from starving the sweep for more
 * than 10 s per adapter (the next periodic tick retries anyway).
 */
const PANEL_ACTIVITY_MAX_DEFER_MS = 10_000;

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
  /** v2.7 throttled adapter-stats persistence. */
  private readonly statsPersistIntervalMs: number;
  private readonly lastStatsPersistAtMs = new Map<CorpusAdapterId, number>();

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
  /** Wall-clock ms of the last panel HTTP interaction (`markPanelActivity()`), 0 = never. */
  private lastPanelActivityMs = 0;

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
    this.statsPersistIntervalMs =
      options.statsPersistIntervalMs != null && options.statsPersistIntervalMs >= 0
        ? Math.trunc(options.statsPersistIntervalMs)
        : DEFAULT_STATS_PERSIST_INTERVAL_MS;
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

  /**
   * v2.7: persist an adapter's runtime counters through the optional hook, throttled per adapter.
   *
   * Failures are swallowed deliberately — losing a stats write is strictly better than aborting a
   * scan that has already ingested real segments.
   */
  private maybePersistAdapterStats(rec: AdapterRuntimeRecord, finishedAt: string): void {
    const hook = this.deps.onAdapterStatsPersist;
    if (!hook) return;
    const parsed = Date.parse(finishedAt);
    const nowMs = Number.isFinite(parsed) ? parsed : Date.now();
    const lastMs = this.lastStatsPersistAtMs.get(rec.adapter.id) ?? 0;
    if (this.statsPersistIntervalMs > 0 && nowMs - lastMs < this.statsPersistIntervalMs) return;
    this.lastStatsPersistAtMs.set(rec.adapter.id, nowMs);
    try {
      hook({
        adapterId: rec.adapter.id,
        displayName: rec.adapter.displayName,
        channelKind: rec.adapter.channelKind,
        sessionsTracked: rec.sessionsTracked,
        segmentsIngested: rec.segmentsIngested,
        degradedCount: rec.degradedCount,
        lastSyncAt: rec.lastSyncAt,
        status: rec.status,
        lastError: rec.lastError,
      });
    } catch {
      // Stats persistence must never break a scan.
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

  /**
   * v2.6 UI-priority signal. Called from the panel HTTP entry point on every request; automatic
   * (periodic/startup) backfill rounds temporarily step aside while the user is actively clicking,
   * so a page interaction never competes with a background sweep. Explicit
   * `triggerBackfillNow(...)` calls (`runKind: "manual"`) are never delayed.
   */
  markPanelActivity(): void {
    this.lastPanelActivityMs = Date.now();
  }

  /** ms timestamp of the last reported panel interaction (0 = never); exposed for diagnostics. */
  getLastPanelActivityMs(): number {
    return this.lastPanelActivityMs;
  }

  /**
   * v2.6 UI-priority back-off for automatic rounds only. While the panel saw an HTTP interaction
   * within the last `PANEL_ACTIVITY_QUIET_MS` (5 s), the round sleeps in `PANEL_ACTIVITY_YIELD_MS`
   * (500 ms) steps — total deferral is capped at `PANEL_ACTIVITY_MAX_DEFER_MS` (10 s) so a user who
   * keeps browsing can never starve the periodic sweep indefinitely (the next tick simply retries).
   * Returns immediately when the signal aborts.
   */
  private async deferToPanelActivity(signal: AbortSignal): Promise<void> {
    const anchor = Date.now();
    while (!signal.aborted) {
      const idleForMs = Date.now() - this.lastPanelActivityMs;
      if (idleForMs >= PANEL_ACTIVITY_QUIET_MS) return;
      if (Date.now() - anchor >= PANEL_ACTIVITY_MAX_DEFER_MS) return;
      const slept = await abortableSleep(PANEL_ACTIVITY_YIELD_MS, signal);
      if (!slept) return;
    }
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
      void this.triggerBackfillNow(undefined, {
        maxAgeDays: this.defaultGapBackfillDays,
        runKind: "auto",
      });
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
      void this.triggerBackfillNow(adapterIds, { maxAgeDays, runKind: "auto" });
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
    const isAutoRun = options.runKind === "auto";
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
    // O-05: normalized-path index. File-backed adapters (Codex/Claude) need this because the
    // persisted logical session id (session_meta UUID / explicit Claude UUID) may differ from the
    // file stem the previous code used for lookup.
    const watermarkByPath = new Map<string, CorpusSourceWatermark>();
    const watermarkPathKey = (host: string, path: string): string =>
      `${host}\0${path.replace(/\\/g, "/").trim().toLowerCase()}`;
    try {
      const existing = this.deps.listWatermarks();
      for (const wm of existing) {
        watermarkMap.set(`${wm.host}\0${wm.sessionId}`, wm);
        if (wm.path) {
          // listWatermarks is newest-first; keep the newest row for a path (a legacy mis-keyed
          // row may still point at the same file after self-heal).
          const pathKey = watermarkPathKey(wm.host, wm.path);
          if (!watermarkByPath.has(pathKey)) watermarkByPath.set(pathKey, wm);
        }
      }
    } catch {
      // Proceed with empty cache if store is initializing
    }

    // v2.6 单轮内存快照：把「每个文件一次 DB 往返」压成「每轮（每个适配器）一次查询 + O(1) 查表」。
    // 生产实测 2,292 WorkBuddy + 1,541 DSH ≈ 4,500 次 corpus_session/sf_sessions 全表扫描（0.8–3 ms/次，
    // 单轮 3.7–13.5 秒主线程 100% 占用），快照后为 0 次往返。两个读取器可选，缺失时透明回退旧路径。
    const readKeySet = (
      reader: (() => ReadonlySet<string>) | undefined,
    ): ReadonlySet<string> | null => {
      if (typeof reader !== "function") return null;
      try {
        const keys = reader();
        return keys instanceof Set || (keys && typeof keys.has === "function")
          ? keys
          : null;
      } catch {
        return null;
      }
    };
    let analystKeySet = readKeySet(this.deps.getAnalystSessionKeySet);
    let tombstoneKeySet = readKeySet(this.deps.getTombstoneKeySet);
    // Per-round `cwd -> projectId` memo (the same roots repeat thousands of times across adapters).
    const projectIdByCwd = new Map<string, string | null>();

    const resolveProjectIdMemo = (cwd: string | null | undefined): string | null => {
      if (typeof cwd !== "string" || cwd.trim().length === 0) return null;
      const key = cwd;
      if (projectIdByCwd.has(key)) return projectIdByCwd.get(key) ?? null;
      let resolved: string | null = null;
      try {
        resolved = this.deps.resolveProjectIdByCwd(cwd);
      } catch {
        resolved = null;
      }
      projectIdByCwd.set(key, resolved);
      return resolved;
    };

    const isAnalystSessionMemo = (
      host: string,
      sessionId: string,
      parentSessionId?: string | null,
    ): boolean => {
      if (analystKeySet) {
        return analystKeySet.has(sessionId)
          || (typeof parentSessionId === "string" && analystKeySet.has(parentSessionId));
      }
      return this.deps.isAnalystSession(host, sessionId, parentSessionId);
    };

    const isTombstonedMemo = (host: string, sessionId: string): boolean => {
      if (tombstoneKeySet) return tombstoneKeySet.has(`${host}\0${sessionId}`);
      return this.deps.isTombstoned(host, sessionId);
    };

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

      // v2.6 UI-priority: an automatic round steps aside while the user is clicking the panel.
      if (isAutoRun) {
        await this.deferToPanelActivity(signal);
        if (signal.aborted) {
          runAborted = true;
          break;
        }
        // Refresh the snapshots once per adapter so a long multi-host round stays fresh while the
        // steady-state cost remains one query per adapter instead of one per file.
        analystKeySet = readKeySet(this.deps.getAnalystSessionKeySet) ?? analystKeySet;
        tombstoneKeySet = readKeySet(this.deps.getTombstoneKeySet) ?? tombstoneKeySet;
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
        // W4 O7: never advance the in-memory watermark past rejected (unpersisted) rows.
        // Replaying the range is idempotent via content-hash dedup; skipping a bad row is not.
        const rejectedInBatch = Number(res.rejectedCount ?? 0) > 0;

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
            lastSeqSeen: rejectedInBatch ? (prev?.lastSeqSeen ?? null) : (t.source.lastSeqSeen ?? prev?.lastSeqSeen ?? null),
            lastLineSeen: rejectedInBatch ? (prev?.lastLineSeen ?? null) : (t.source.lastLineSeen ?? prev?.lastLineSeen ?? null),
            lastStepIdx: t.source.lastStepIdx ?? prev?.lastStepIdx ?? null,
            revisionToken: t.source.revisionToken ?? prev?.revisionToken ?? "",
            degradedReason: t.source.degradedReason ?? "",
            firstIngestedAt: prev?.firstIngestedAt ?? ts,
            lastIngestedAt: ts,
          });
          if (t.source.path) {
            const updated = watermarkMap.get(key);
            if (updated) watermarkByPath.set(watermarkPathKey(t.session.host, t.source.path), updated);
          }
        }

        // Cooperative yield between backfill batches so live work never lags
        if (priority === "backfill" && this.batchYieldMs > 0 && !signal.aborted) {
          await abortableSleep(this.batchYieldMs, signal);
        }

        return res;
      };

      const adapterCtx: CorpusAdapterContext = {
        resolveProjectIdByCwd: resolveProjectIdMemo,
        isAnalystSession: isAnalystSessionMemo,
        isTombstoned: isTombstonedMemo,
        getWatermark: (host, sessionId) => watermarkMap.get(`${host}\0${sessionId}`) ?? null,
        getWatermarkByPath: (host, filePath) =>
          watermarkByPath.get(watermarkPathKey(host, filePath)) ?? null,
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
        this.maybePersistAdapterStats(rec, finishedAt);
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
