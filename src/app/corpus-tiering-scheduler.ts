/**
 * v2.7 Corpus Tiering Scheduler (`src/app/corpus-tiering-scheduler.ts`).
 *
 * Route A shipped the four-tier storage primitives — `foldExpiredToolSummaries()` and
 * `rollColdVolume()` — but only exposed them behind a human-triggered
 * `POST /corpus/tiering` route. In production that meant `corpus_volumes` stayed at 0 rows and
 * `corpus-archive/` / `corpus-blobs/` were never even created: the "180 days / 1.5 GiB rolls out
 * automatically" promise was a button, not a schedule.
 *
 * This scheduler is the missing executor. It drives the very same primitives on a low-priority
 * timer, so sealing cold volumes actually happens without anyone pressing anything.
 *
 * Deliberate design constraints:
 *  - It never opens SQLite itself. Every mutation goes through the single-writer
 *    `CorpusIngestClient` port, preserving the one-writer invariant.
 *  - It runs its own timer, separate from `CorpusBackfillScheduler`, so a long cold-volume copy
 *    cannot starve incremental backfill (and vice versa).
 *  - It participates in managed-storage relocation quiesce exactly like the backfill scheduler,
 *    so moving `corpusRoot` can never collide with an in-flight roll.
 *  - Directory creation is NOT duplicated here: `CorpusV3Store` already lazily `mkdirSync`s
 *    `corpus-archive/` and `corpus-blobs/` at the moment it first needs them.
 *  - Every failure is non-fatal: a tiering round must never take down the host or the ingest
 *    pipeline. Errors are reported through the optional `warn` sink and recorded in the summary.
 */
import type { CorpusTieringConfig } from "../domain/corpus-v3.ts";
import type {
  FoldToolSummariesResult,
  RollColdVolumeOptions,
  RollColdVolumeResult,
} from "../storage/corpus-v3-store.ts";
import { nowIso } from "../domain/ids.ts";

/**
 * Narrow port onto the single-writer ingest client.
 *
 * Typed structurally (rather than as `CorpusIngestClient`) so unit tests can inject a fake
 * without spinning up a worker thread.
 */
export interface CorpusTieringIngestPort {
  foldExpiredToolSummaries(
    retentionDays?: number,
    nowIso?: string,
  ): Promise<FoldToolSummariesResult>;
  rollColdVolume(
    config?: CorpusTieringConfig,
    options?: RollColdVolumeOptions,
  ): Promise<RollColdVolumeResult>;
}

export interface CorpusTieringSchedulerDeps {
  readonly ingestClient: CorpusTieringIngestPort;
  /** Current tiering config (hot retention days, hot max bytes, tool-summary retention days). */
  readonly getConfig: () => CorpusTieringConfig;
  /** Optional non-fatal diagnostics sink (`logger.warn`). */
  readonly warn?: (message: string) => void;
  /** Optional per-round observer, used to persist last-round telemetry. */
  readonly onRoundComplete?: (summary: CorpusTieringRoundSummary) => void;
}

export interface CorpusTieringSchedulerOptions {
  /** Master switch (default true). When false, `start()` is a no-op. */
  readonly enabled?: boolean;
  /** Gap between rounds in ms (default 6 hours). */
  readonly intervalMs?: number;
  /** Run the first round this long after `start()` (default 120 s); set to 0 to run immediately. */
  readonly initialDelayMs?: number;
  /** Skip the tool-summary fold when a round just folded recently (default = intervalMs). */
  readonly foldIntervalMs?: number;
}

export interface CorpusTieringRoundSummary {
  readonly startedAt: string;
  readonly finishedAt: string;
  /** Non-null when the round did not run or bailed out early. */
  readonly skippedReason: string | null;
  readonly folded: FoldToolSummariesResult | null;
  readonly rolled: RollColdVolumeResult | null;
  /** Non-null when a phase failed; the round continues but the failure is surfaced honestly. */
  readonly failure: string | null;
}

/** Default: every 6 hours. Tiering is a background housekeeping job, not a hot path. */
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1_000;
/** Default first-round delay: let the host finish booting and the first backfill settle. */
const DEFAULT_INITIAL_DELAY_MS = 120_000;

export class CorpusTieringScheduler {
  private readonly deps: CorpusTieringSchedulerDeps;
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private readonly foldIntervalMs: number;
  private readonly enabled: boolean;

  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private paused = false;
  private disposed = false;
  private lastFoldAtMs = 0;
  private lastSummary: CorpusTieringRoundSummary | null = null;

  constructor(deps: CorpusTieringSchedulerDeps, options: CorpusTieringSchedulerOptions = {}) {
    this.deps = deps;
    this.enabled = options.enabled !== false;
    this.intervalMs =
      options.intervalMs != null && options.intervalMs >= 60_000
        ? Math.trunc(options.intervalMs)
        : DEFAULT_INTERVAL_MS;
    this.initialDelayMs =
      options.initialDelayMs != null && options.initialDelayMs >= 0
        ? Math.trunc(options.initialDelayMs)
        : DEFAULT_INITIAL_DELAY_MS;
    this.foldIntervalMs =
      options.foldIntervalMs != null && options.foldIntervalMs >= 0
        ? Math.trunc(options.foldIntervalMs)
        : this.intervalMs;
  }

  /** Starts the periodic timer. Idempotent; a no-op when disabled, paused or disposed. */
  start(): void {
    if (!this.enabled || this.disposed || this.paused || this.timer || this.startupTimer) return;
    if (this.initialDelayMs > 0) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        if (this.disposed || this.paused) return;
        void this.runOnce("startup");
        this.startPeriodic();
      }, this.initialDelayMs);
      this.startupTimer.unref?.();
      return;
    }
    this.startPeriodic();
  }

  private startPeriodic(): void {
    if (this.timer || this.disposed || this.paused) return;
    this.timer = setInterval(() => {
      void this.runOnce("periodic");
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** Last completed round, for the settings panel / diagnostics. */
  getLastSummary(): CorpusTieringRoundSummary | null {
    return this.lastSummary;
  }

  /** Runs one round on demand (manual trigger path). Never throws. */
  async triggerNow(): Promise<CorpusTieringRoundSummary> {
    return this.runOnce("manual");
  }

  /**
   * Aborts the timers and waits for an in-flight round so managed storage relocation can safely
   * move `corpus.sqlite`.
   */
  async pauseForRelocation(): Promise<void> {
    if (this.disposed) return;
    this.paused = true;
    this.clearTimers();
    // An in-flight round owns the single writer right now; the relocation hook awaits us, so give
    // it a bounded window to finish rather than leaving the worker half-sealed.
    await this.waitForIdle(30_000);
  }

  /** Resumes periodic tiering after relocation finishes. */
  resumeAfterRelocation(): void {
    if (this.disposed) return;
    this.paused = false;
    this.start();
  }

  /** Permanently stops the scheduler. Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.paused = true;
    this.clearTimers();
    await this.waitForIdle(10_000);
  }

  private clearTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Bounded wait for an in-flight round to settle. */
  private async waitForIdle(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    // `running` is flipped inside `runOnce`; poll cheaply rather than holding a promise reference.
    while (this.running && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * One tiering round: fold expired tool summaries, then attempt a cold-volume roll.
   *
   * Non-reentrant — a tick that lands while a previous round is still copying a large volume is
   * skipped instead of queueing up behind it.
   */
  private async runOnce(reason: "startup" | "periodic" | "manual"): Promise<CorpusTieringRoundSummary> {
    const startedAt = nowIso();
    if (this.disposed || this.paused) {
      const skipped: CorpusTieringRoundSummary = {
        startedAt,
        finishedAt: startedAt,
        skippedReason: this.disposed ? "disposed" : "paused_for_relocation",
        folded: null,
        rolled: null,
        failure: null,
      };
      this.lastSummary = skipped;
      return skipped;
    }
    if (this.running) {
      const skipped: CorpusTieringRoundSummary = {
        startedAt,
        finishedAt: startedAt,
        skippedReason: "round_in_flight",
        folded: null,
        rolled: null,
        failure: null,
      };
      this.lastSummary = skipped;
      return skipped;
    }

    this.running = true;
    let folded: FoldToolSummariesResult | null = null;
    let rolled: RollColdVolumeResult | null = null;
    let failure: string | null = null;

    try {
      const config = this.deps.getConfig();

      // Phase 1 — fold tool summaries past their retention window. Guarded by its own interval so
      // a long roll does not make us fold on every single tick.
      const nowMs = Date.parse(startedAt);
      const foldDue =
        this.lastFoldAtMs === 0
        || !Number.isFinite(nowMs)
        || nowMs - this.lastFoldAtMs >= this.foldIntervalMs;
      if (foldDue) {
        try {
          folded = await this.deps.ingestClient.foldExpiredToolSummaries(
            config.toolSummaryRetentionDays,
          );
          this.lastFoldAtMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        } catch (err) {
          failure = `fold_failed: ${err instanceof Error ? err.message : String(err)}`;
          this.deps.warn?.(`[corpus-tiering] ${failure}`);
        }
      }

      // Phase 2 — attempt a cold-volume roll. `rollColdVolume` decides on its own whether the hot
      // DB actually crosses the age/size threshold; a no-op result (`rolled: false`) is normal and
      // is NOT an error.
      try {
        rolled = await this.deps.ingestClient.rollColdVolume(config);
      } catch (err) {
        const msg = `roll_failed: ${err instanceof Error ? err.message : String(err)}`;
        failure = failure ? `${failure}; ${msg}` : msg;
        this.deps.warn?.(`[corpus-tiering] ${msg}`);
      }
    } catch (err) {
      const msg = `round_failed: ${err instanceof Error ? err.message : String(err)}`;
      failure = failure ? `${failure}; ${msg}` : msg;
      this.deps.warn?.(`[corpus-tiering] ${msg}`);
    } finally {
      this.running = false;
    }

    const summary: CorpusTieringRoundSummary = {
      startedAt,
      finishedAt: nowIso(),
      skippedReason: reason === "periodic" && !this.enabled ? "disabled" : null,
      folded,
      rolled,
      failure,
    };
    this.lastSummary = summary;
    try {
      this.deps.onRoundComplete?.(summary);
    } catch {
      // Telemetry persistence must never break the round it is observing.
    }
    return summary;
  }
}
