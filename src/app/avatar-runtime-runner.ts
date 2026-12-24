/**
 * Background Host runner for Remote Avatar Phase1A runtime.
 *
 * Single-flight tick: deliver queued outbox rows, propagate cancellations, receive worker claim
 * receipts and terminal outboxes/artifacts. Within one tick job polls run in a bounded concurrent
 * pool (default 4) so one slow job never blocks the others. No network or timer exists when
 * avatarEnabled=false or when the runner is not started. Never re-delivers a claimed job and never
 * auto-retries an indeterminate job.
 */
import type { AvatarService } from "./avatar-service.ts";
import type { AvatarRelay } from "./avatar-relay.ts";
import type { AvatarEndpointRecord, AvatarJobRecord } from "../domain/avatar.ts";

export interface AvatarRuntimeRunnerOptions {
  readonly service: AvatarService;
  readonly relay: AvatarRelay;
  readonly intervalMs?: number;
  readonly dispatchLimit?: number;
  readonly pollLimit?: number;
  /** Maximum number of job polls running at once inside one tick (default 4, clamped 1..16). */
  readonly pollConcurrency?: number;
  readonly logger?: { info?: (message: string) => void; warn?: (message: string) => void; error?: (message: string) => void };
}

export interface AvatarRuntimeTickSummary {
  readonly skipped: boolean;
  readonly delivered: number;
  readonly dispatchFailed: number;
  readonly cancelSignals: number;
  readonly polled: number;
  readonly finalized: number;
  readonly indeterminate: number;
  readonly waiting: number;
  readonly errors: number;
  readonly bridgeIngested: number;
  readonly bridgeAcked: number;
  readonly bridgeEndpointsPolled: number;
}

export class AvatarRuntimeRunner {
  private readonly service: AvatarService;
  private readonly relay: AvatarRelay;
  private readonly intervalMs: number;
  private readonly dispatchLimit: number;
  private readonly pollLimit: number;
  private readonly pollConcurrency: number;
  private readonly logger: AvatarRuntimeRunnerOptions["logger"];
  private inFlight: Promise<AvatarRuntimeTickSummary> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cancelSignalled = new Set<string>();
  private started = false;

  constructor(options: AvatarRuntimeRunnerOptions) {
    this.service = options.service;
    this.relay = options.relay;
    this.intervalMs = Math.max(100, Math.floor(options.intervalMs ?? 1500));
    this.dispatchLimit = Math.max(1, Math.floor(options.dispatchLimit ?? 4));
    this.pollLimit = Math.max(1, Math.floor(options.pollLimit ?? 20));
    this.pollConcurrency = Math.min(16, Math.max(1, Math.floor(options.pollConcurrency ?? 4)));
    this.logger = options.logger;
  }

  get running(): boolean {
    return this.started;
  }

  /** Bounded poll concurrency actually used by one tick (test/diagnostics view). */
  get concurrency(): number {
    return this.pollConcurrency;
  }

  start(): void {
    if (!this.service.enabled || this.started) return;
    this.started = true;
    this.timer = setInterval(() => {
      void this.tickOnce().catch((err) => {
        this.logger?.warn?.(`[avatar-runtime] tick error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.intervalMs);
    this.timer.unref?.();
    void this.tickOnce().catch((err) => {
      this.logger?.warn?.(`[avatar-runtime] initial tick error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async dispose(): Promise<void> {
    this.stop();
    try { await this.inFlight; } catch { /* ignore */ }
  }

  /** Single-flight deterministic tick (tests call this directly; timer calls it too). */
  tickOnce(): Promise<AvatarRuntimeTickSummary> {
    if (!this.service.enabled) {
      return Promise.resolve({
        skipped: true, delivered: 0, dispatchFailed: 0, cancelSignals: 0,
        polled: 0, finalized: 0, indeterminate: 0, waiting: 0, errors: 0,
        bridgeIngested: 0, bridgeAcked: 0, bridgeEndpointsPolled: 0,
      });
    }
    if (this.inFlight) return this.inFlight;
    const run = this.runTick().finally(() => { this.inFlight = null; });
    this.inFlight = run;
    return run;
  }

  private async pollJobsBounded(
    items: readonly { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }[],
  ): Promise<{ readonly polled: number; readonly finalized: number; readonly indeterminate: number; readonly waiting: number; readonly cancelSignals: number; readonly errors: number }> {
    const totals = { polled: 0, finalized: 0, indeterminate: 0, waiting: 0, cancelSignals: 0, errors: 0 };
    if (items.length === 0) return totals;
    let nextIndex = 0;
    const workerCount = Math.min(this.pollConcurrency, items.length);
    const pollOne = async (item: { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }) => {
      const { job, endpoint } = item;
      let cancelSignals = 0;
      let errors = 0;
      let finalized = 0;
      let indeterminate = 0;
      let waiting = 0;
      if (job.status === "running" && job.cancelRequested && !this.cancelSignalled.has(job.jobId)) {
        try {
          const cancel = await this.relay.requestCancel({ job, endpoint });
          if (cancel.ok) {
            this.cancelSignalled.add(job.jobId);
            cancelSignals += 1;
          } else {
            errors += 1;
          }
        } catch {
          errors += 1;
        }
      }
      try {
        const out = await this.relay.pollJob({ job, endpoint });
        if (!out.ok) {
          errors += 1;
        } else if (out.action === "finalized") {
          finalized += 1;
        } else if (out.action === "indeterminate") {
          indeterminate += 1;
        } else {
          waiting += 1;
        }
      } catch (err) {
        errors += 1;
        this.logger?.warn?.(`[avatar-runtime] poll failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { polled: 1, finalized, indeterminate, waiting, cancelSignals, errors };
    };
    const worker = async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        const part = await pollOne(items[index]!);
        totals.polled += part.polled;
        totals.finalized += part.finalized;
        totals.indeterminate += part.indeterminate;
        totals.waiting += part.waiting;
        totals.cancelSignals += part.cancelSignals;
        totals.errors += part.errors;
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return totals;
  }

  private async runTick(): Promise<AvatarRuntimeTickSummary> {
    let delivered = 0;
    let dispatchFailed = 0;
    let cancelSignals = 0;
    let polled = 0;
    let finalized = 0;
    let indeterminate = 0;
    let waiting = 0;
    let errors = 0;
    let bridgeIngested = 0;
    let bridgeAcked = 0;
    let bridgeEndpointsPolled = 0;
    try {
      const active = this.service.listActiveJobsForRuntime();
      if (!active.ok) return { skipped: false, delivered, dispatchFailed, cancelSignals, polled, finalized, indeterminate, waiting, errors: errors + 1, bridgeIngested, bridgeAcked, bridgeEndpointsPolled };
      // `finalizing` jobs stay visible to the poller and are polled like dispatched/running ones;
      // `indeterminate_review` rows are terminal `indeterminate` jobs and are never listed here.
      const pollable = active.data.items
        .filter(({ job }) => job.status === "dispatched" || job.status === "running" || job.status === "finalizing")
        .slice(0, this.pollLimit);
      const polledResult = await this.pollJobsBounded(pollable);
      polled = polledResult.polled;
      finalized = polledResult.finalized;
      indeterminate = polledResult.indeterminate;
      waiting = polledResult.waiting;
      cancelSignals = polledResult.cancelSignals;
      errors += polledResult.errors;
      // Pump after polling so a freshly observed worker claim moves outbox sent -> claimed before
      // the retry pass; only still-unclaimed queued/sent rows are (idempotently) re-delivered.
      const pumped = await this.service.pumpDispatchOnce(this.dispatchLimit);
      if (pumped.ok) {
        delivered = pumped.data.sent;
        dispatchFailed = pumped.data.failed;
      } else if (pumped.code !== "TRANSPORT_UNAVAILABLE") {
        errors += 1;
      }
      // Separate bridge lane: real wall-clock finalizing deadlines and fair per-endpoint bridge
      // ingestion/ACK run independently of the job poll/pump queue and never hold its locks.
      if (typeof this.relay.pollBridgeOnce === "function") {
        try {
          const lane = await this.relay.pollBridgeOnce();
          bridgeIngested = lane.ingested;
          bridgeAcked = lane.acked;
          bridgeEndpointsPolled = lane.endpointsPolled;
          errors += lane.errors;
        } catch (err) {
          errors += 1;
          this.logger?.warn?.(`[avatar-runtime] bridge lane failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else if (typeof this.service.applyBridgeLifecycle === "function") {
        this.service.applyBridgeLifecycle();
      }
      return {
        skipped: false, delivered, dispatchFailed, cancelSignals, polled, finalized, indeterminate, waiting, errors,
        bridgeIngested, bridgeAcked, bridgeEndpointsPolled,
      };
    } catch (err) {
      this.logger?.warn?.(`[avatar-runtime] tick failed: ${err instanceof Error ? err.message : String(err)}`);
      return { skipped: false, delivered, dispatchFailed, cancelSignals, polled, finalized, indeterminate, waiting, errors: errors + 1, bridgeIngested, bridgeAcked, bridgeEndpointsPolled };
    }
  }
}
