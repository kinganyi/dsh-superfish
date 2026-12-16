/**
 * Layer 3 — Single-flight automatic analysis loop (`src/app/analysis-auto-runner.ts`).
 *
 * Drives owner-triggered "自动运行" for the three main analysis groups only:
 * `vault_analysis`, `corpus_triage`, `memory_consolidate`. Deep distillation
 * (`corpus_distill`) stays a manual action from the corpus pull menu.
 *
 * Semantics:
 *  - At most ONE auto-run loop exists per host process (global single-flight across groups).
 *  - Each loop repeats: pull next batch → await AnalysisRunner.runBatch → continue only on `done`.
 *  - Stops on: no samples (zero-item pull), failed/aborted batch, pull/exception failure,
 *    explicit stop, or host teardown. There is no retry loop on failure.
 *  - `start()` returns immediately; all loop failures are captured into state and never
 *    surface as unhandled rejections.
 *  - `stop()` / `dispose()` set a stop flag and abort the current batch through the existing
 *    `AnalysisRunner.abortBatch` path. A finished batch after the flag was set never pulls again.
 *  - State lives only in process memory; after a host restart everything starts `idle` again.
 */
import type {
  AnalysisBatchView,
  AnalysisGroupKind,
  AnalysisOverviewView,
} from "../domain/decision-evolution.ts";
import type { DomainResult } from "../domain/types.ts";
import type { AnalysisRunOutcome } from "./analysis-runner.ts";

export const ANALYSIS_AUTO_RUN_GROUP_KINDS = [
  "vault_analysis",
  "corpus_triage",
  "memory_consolidate",
] as const;

export type AnalysisAutoRunGroupKind = (typeof ANALYSIS_AUTO_RUN_GROUP_KINDS)[number];

export type AnalysisAutoRunStatus =
  | "idle"
  | "running"
  | "stopping"
  | "done"
  | "failed"
  | "stopped";

export interface AnalysisAutoRunState {
  readonly groupKind: AnalysisAutoRunGroupKind;
  readonly status: AnalysisAutoRunStatus;
  readonly currentBatchId: string | null;
  readonly batchesStarted: number;
  readonly itemsProcessed: number;
  readonly lastError: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly order: "newest" | "oldest";
  readonly includeSubagents: boolean;
}

export interface AnalysisAutoRunOptions {
  readonly order?: "newest" | "oldest";
  readonly includeSubagents?: boolean;
}

/** Narrow engine port: only the two reads/mutations the loop actually needs. */
export interface AnalysisAutoRunEngine {
  pullNextAnalysisBatch(params: {
    readonly groupKind: AnalysisGroupKind;
    readonly batchSize?: number;
    readonly order?: "newest" | "oldest";
    readonly includeSubagents?: boolean;
    readonly source?: "backend_runner" | "external_bot";
  }): DomainResult<{
    readonly batch: AnalysisBatchView;
    readonly items: ReadonlyArray<Record<string, unknown>>;
  }>;
  getAnalysisOverview(): DomainResult<AnalysisOverviewView>;
  /** Optional exact DB-wide count of running/queued batches (beyond the UI's 12-row window). */
  getActiveAnalysisBatchCount?(): DomainResult<number>;
}

/** Narrow AnalysisRunner port (same instance the manual panel routes already use). */
export interface AnalysisAutoRunBatchExecutor {
  runBatch(
    batch: AnalysisBatchView,
    items: ReadonlyArray<Record<string, unknown>>,
  ): Promise<AnalysisRunOutcome>;
  abortBatch(batchId: string): {
    readonly ok: boolean;
    readonly abortedLive: boolean;
    readonly message?: string;
  };
  getActiveBatchIds?(): ReadonlySet<string>;
  reapStaleRunningBatches?(): number;
}

export interface AnalysisAutoRunnerDeps {
  readonly engine: AnalysisAutoRunEngine;
  readonly analysisRunner: AnalysisAutoRunBatchExecutor;
  readonly now?: () => string;
}

export type AnalysisAutoRunStartResult =
  | {
      readonly ok: true;
      readonly state: AnalysisAutoRunState;
      readonly alreadyRunning: boolean;
    }
  | {
      readonly ok: false;
      readonly code:
        | "AUTO_RUN_UNSUPPORTED"
        | "ANALYSIS_BUSY"
        | "AUTO_RUN_DISPOSED"
        | "AUTO_RUN_START_FAILED";
      readonly message: string;
    };

export type AnalysisAutoRunStopResult =
  | { readonly ok: true; readonly state: AnalysisAutoRunState }
  | { readonly ok: false; readonly code: "AUTO_RUN_UNSUPPORTED"; readonly message: string };

/** Mirrors `BATCH_SIZE` in `client/pages/evolution/AnalysisLab.tsx` (deep-distill is manual only). */
export const ANALYSIS_AUTO_RUN_BATCH_SIZES: Readonly<Record<AnalysisAutoRunGroupKind, number>> = {
  vault_analysis: 10,
  corpus_triage: 50,
  memory_consolidate: 10,
};

const ANALYSIS_AUTO_RUN_LABELS: Readonly<Record<AnalysisAutoRunGroupKind, string>> = {
  vault_analysis: "知识库分析",
  corpus_triage: "全域语料",
  memory_consolidate: "记忆整理与职能打磨",
};

export function isAnalysisAutoRunGroupKind(value: unknown): value is AnalysisAutoRunGroupKind {
  return (
    typeof value === "string"
    && (ANALYSIS_AUTO_RUN_GROUP_KINDS as readonly string[]).includes(value)
  );
}

interface AutoRunRecord {
  state: AnalysisAutoRunState;
  stopRequested: boolean;
  loop: Promise<void> | null;
  token: number;
}

function errorText(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  const text = String(err ?? "").trim();
  return text.length > 0 ? text : "未知错误";
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export class AnalysisAutoRunner {
  private readonly engine: AnalysisAutoRunEngine;
  private readonly analysisRunner: AnalysisAutoRunBatchExecutor;
  private readonly now: () => string;
  private readonly runs = new Map<AnalysisAutoRunGroupKind, AutoRunRecord>();
  private disposed = false;

  constructor(deps: AnalysisAutoRunnerDeps) {
    this.engine = deps.engine;
    this.analysisRunner = deps.analysisRunner;
    this.now = deps.now ?? (() => new Date().toISOString());
    const ts = this.now();
    for (const groupKind of ANALYSIS_AUTO_RUN_GROUP_KINDS) {
      this.runs.set(groupKind, {
        state: {
          groupKind,
          status: "idle",
          currentBatchId: null,
          batchesStarted: 0,
          itemsProcessed: 0,
          lastError: null,
          startedAt: null,
          updatedAt: ts,
          endedAt: null,
          order: "newest",
          includeSubagents: false,
        },
        stopRequested: false,
        loop: null,
        token: 0,
      });
    }
  }

  getState(groupKind: string): AnalysisAutoRunState | null {
    if (!isAnalysisAutoRunGroupKind(groupKind)) return null;
    return this.runs.get(groupKind)!.state;
  }

  getStates(): readonly AnalysisAutoRunState[] {
    return ANALYSIS_AUTO_RUN_GROUP_KINDS.map((kind) => this.runs.get(kind)!.state);
  }

  /** True while any group has an auto-run loop in `running`/`stopping` state. */
  hasActiveRun(): boolean {
    for (const rec of this.runs.values()) {
      if (rec.state.status === "running" || rec.state.status === "stopping") return true;
    }
    return false;
  }

  start(groupKind: string, options: AnalysisAutoRunOptions = {}): AnalysisAutoRunStartResult {
    if (!isAnalysisAutoRunGroupKind(groupKind)) {
      return {
        ok: false,
        code: "AUTO_RUN_UNSUPPORTED",
        message:
          groupKind === "corpus_distill"
            ? "二阶深炼不支持自动运行，请从「粗筛」下拉菜单手动触发深炼批次"
            : `不支持自动运行的分析分组：${String(groupKind)}`,
      };
    }
    if (this.disposed) {
      return {
        ok: false,
        code: "AUTO_RUN_DISPOSED",
        message: "宿主正在退出或自动运行器已释放，无法启动自动运行",
      };
    }
    const rec = this.runs.get(groupKind)!;
    if (rec.state.status === "running" || rec.state.status === "stopping") {
      return { ok: true, state: rec.state, alreadyRunning: true };
    }
    if (rec.loop !== null) {
      return {
        ok: false,
        code: "ANALYSIS_BUSY",
        message: "上一轮自动运行仍在收尾，请稍后重试",
      };
    }
    for (const [otherKind, other] of this.runs) {
      if (otherKind === groupKind) continue;
      if (other.state.status === "running" || other.state.status === "stopping" || other.loop !== null) {
        return {
          ok: false,
          code: "ANALYSIS_BUSY",
          message: `「${ANALYSIS_AUTO_RUN_LABELS[otherKind]}」自动运行进行中；请先停止或等待其完成后再启动`,
        };
      }
    }

    // Reap abandoned rows first, then require the whole table (not just recentBatches) to be idle.
    try {
      this.analysisRunner.reapStaleRunningBatches?.();
    } catch {
      // A reap failure must not hide live work; the explicit checks below still fail closed.
    }
    let activeIds: ReadonlySet<string> | undefined;
    try {
      activeIds = this.analysisRunner.getActiveBatchIds?.();
    } catch {
      activeIds = undefined;
    }
    let dbActiveCount = 0;
    if (typeof this.engine.getActiveAnalysisBatchCount === "function") {
      try {
        const countResult = this.engine.getActiveAnalysisBatchCount();
        if (!countResult.ok) {
          return {
            ok: false,
            code: "AUTO_RUN_START_FAILED",
            message: `读取活动分析批次失败：${countResult.message}`,
          };
        }
        dbActiveCount = Math.max(0, Math.floor(Number(countResult.data) || 0));
      } catch (err) {
        return {
          ok: false,
          code: "AUTO_RUN_START_FAILED",
          message: `读取活动分析批次失败：${errorText(err)}`,
        };
      }
    }
    const activeBatchCount = Math.max(activeIds?.size ?? 0, dbActiveCount);
    if (activeBatchCount > 0) {
      return {
        ok: false,
        code: "ANALYSIS_BUSY",
        message: `当前有 ${activeBatchCount} 个分析批次正在运行，请等待完成或先中止后再启动自动运行`,
      };
    }

    try {
      const overview = this.engine.getAnalysisOverview();
      if (!overview.ok) {
        return {
          ok: false,
          code: "AUTO_RUN_START_FAILED",
          message: `读取分析进度失败：${overview.message}`,
        };
      }
      const running = overview.data.recentBatches.filter(
        (batch) => batch.status === "running" || batch.status === "queued",
      );
      if (running.length > 0) {
        return {
          ok: false,
          code: "ANALYSIS_BUSY",
          message: `当前有 ${running.length} 个分析批次正在运行，请等待完成或先中止后再启动自动运行`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        code: "AUTO_RUN_START_FAILED",
        message: `读取分析进度失败：${errorText(err)}`,
      };
    }

    const ts = this.now();
    rec.stopRequested = false;
    rec.token += 1;
    const token = rec.token;
    rec.state = {
      groupKind,
      status: "running",
      currentBatchId: null,
      batchesStarted: 0,
      itemsProcessed: 0,
      lastError: null,
      startedAt: ts,
      updatedAt: ts,
      endedAt: null,
      order: options.order === "oldest" ? "oldest" : "newest",
      includeSubagents: options.includeSubagents === true,
    };
    rec.loop = this.runLoop(rec, token)
      .catch((err: unknown) => {
        if (rec.token === token) {
          this.commitTerminal(rec, token, "failed", {
            lastError: `自动运行异常：${errorText(err)}`,
          });
        }
      })
      .finally(() => {
        if (rec.token === token) rec.loop = null;
      });
    return { ok: true, state: rec.state, alreadyRunning: false };
  }

  stop(groupKind: string): AnalysisAutoRunStopResult {
    if (!isAnalysisAutoRunGroupKind(groupKind)) {
      return {
        ok: false,
        code: "AUTO_RUN_UNSUPPORTED",
        message: "不支持停止该分析分组的自动运行",
      };
    }
    const rec = this.runs.get(groupKind)!;
    if (rec.state.status === "running") {
      rec.stopRequested = true;
      const batchId = rec.state.currentBatchId;
      const ts = this.now();
      rec.state = { ...rec.state, status: "stopping", updatedAt: ts };
      if (batchId) {
        this.abortBatchQuietly(batchId);
      }
      if (rec.loop === null) {
        this.commitTerminal(rec, rec.token, "stopped", { lastError: null });
      }
    }
    return { ok: true, state: rec.state };
  }

  /**
   * Host teardown: set the stop flag on every group, abort the current batch, mark active loops
   * stopped, and guarantee that the loop cannot pull again after its pending yield resolves.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const rec of this.runs.values()) {
      rec.stopRequested = true;
      if (rec.state.status === "running" || rec.state.status === "stopping") {
        const batchId = rec.state.currentBatchId;
        if (batchId) this.abortBatchQuietly(batchId);
        const ts = this.now();
        rec.state = {
          ...rec.state,
          status: "stopped",
          currentBatchId: null,
          lastError: null,
          endedAt: ts,
          updatedAt: ts,
        };
      }
    }
  }

  /** Deterministic wait used by verification and orderly teardown (never rejects). */
  async waitForIdle(groupKind?: string): Promise<void> {
    const loops: Array<Promise<void>> = [];
    if (groupKind !== undefined) {
      if (isAnalysisAutoRunGroupKind(groupKind)) {
        const rec = this.runs.get(groupKind)!;
        if (rec.loop) loops.push(rec.loop);
      }
    } else {
      for (const rec of this.runs.values()) {
        if (rec.loop) loops.push(rec.loop);
      }
    }
    await Promise.all(loops);
  }

  private abortBatchQuietly(batchId: string): void {
    try {
      this.analysisRunner.abortBatch(batchId);
    } catch {
      // Stop flag is already set; the loop will not pull another batch even if abort throws.
    }
  }

  private commitTerminal(
    rec: AutoRunRecord,
    token: number,
    status: "done" | "failed" | "stopped",
    extra: { readonly itemsProcessed?: number; readonly lastError?: string | null } = {},
  ): void {
    if (rec.token !== token) return;
    const ts = this.now();
    rec.state = {
      ...rec.state,
      status,
      currentBatchId: null,
      itemsProcessed:
        extra.itemsProcessed !== undefined ? extra.itemsProcessed : rec.state.itemsProcessed,
      lastError: extra.lastError ?? null,
      endedAt: ts,
      updatedAt: ts,
    };
  }

  private async runLoop(rec: AutoRunRecord, token: number): Promise<void> {
    try {
      while (rec.token === token) {
        // Give HTTP requests / timers a turn before each pull; stop or dispose may land here.
        await yieldToEventLoop();
        if (rec.token !== token) return;
        if (this.disposed || rec.stopRequested) {
          this.commitTerminal(rec, token, "stopped", { lastError: null });
          return;
        }

        const stateBeforePull = rec.state;
        const groupKind = stateBeforePull.groupKind;
        const pullParams: Parameters<AnalysisAutoRunEngine["pullNextAnalysisBatch"]>[0] = {
          groupKind,
          batchSize: ANALYSIS_AUTO_RUN_BATCH_SIZES[groupKind],
          source: "backend_runner",
          ...(groupKind === "corpus_triage"
            ? {
                order: stateBeforePull.order,
                includeSubagents: stateBeforePull.includeSubagents,
              }
            : {}),
        };
        let pulled: ReturnType<AnalysisAutoRunEngine["pullNextAnalysisBatch"]>;
        try {
          pulled = this.engine.pullNextAnalysisBatch(pullParams);
        } catch (err) {
          if (this.disposed || rec.stopRequested) {
            this.commitTerminal(rec, token, "stopped", { lastError: null });
          } else {
            this.commitTerminal(rec, token, "failed", {
              lastError: `拉取分析批次失败：${errorText(err)}`,
            });
          }
          return;
        }
        if (rec.token !== token) return;
        if (!pulled.ok) {
          if (this.disposed || rec.stopRequested) {
            this.commitTerminal(rec, token, "stopped", { lastError: null });
          } else {
            this.commitTerminal(rec, token, "failed", {
              lastError: `拉取分析批次失败（${pulled.code}）：${pulled.message}`,
            });
          }
          return;
        }
        const { batch, items } = pulled.data;
        if (items.length === 0) {
          this.commitTerminal(rec, token, "done", { lastError: null });
          return;
        }
        if (this.disposed || rec.stopRequested) {
          // Defensive: no await happened since the pre-pull check, but never run after a stop.
          this.abortBatchQuietly(batch.batchId);
          this.commitTerminal(rec, token, "stopped", { lastError: null });
          return;
        }

        const startedTs = this.now();
        rec.state = {
          ...rec.state,
          batchesStarted: rec.state.batchesStarted + 1,
          currentBatchId: batch.batchId,
          updatedAt: startedTs,
        };

        let outcome: AnalysisRunOutcome;
        try {
          outcome = await this.analysisRunner.runBatch(batch, items);
        } catch (err) {
          if (rec.token !== token) return;
          this.abortBatchQuietly(batch.batchId);
          if (this.disposed || rec.stopRequested) {
            this.commitTerminal(rec, token, "stopped", { lastError: null });
          } else {
            this.commitTerminal(rec, token, "failed", {
              lastError: `分析批次异常：${errorText(err)}`,
            });
          }
          return;
        }
        if (rec.token !== token) return;

        const processedDelta = Number.isFinite(outcome.processedCount)
          ? Math.max(0, Math.floor(outcome.processedCount))
          : 0;
        const itemsProcessed = rec.state.itemsProcessed + processedDelta;
        if (this.disposed || rec.stopRequested) {
          const errorOnStop =
            outcome.status === "failed" ? (outcome.errorMessage ?? "当前批次执行失败") : null;
          this.commitTerminal(rec, token, "stopped", { itemsProcessed, lastError: errorOnStop });
          return;
        }
        if (outcome.status === "done") {
          rec.state = {
            ...rec.state,
            itemsProcessed,
            currentBatchId: null,
            updatedAt: this.now(),
          };
          continue;
        }
        if (outcome.status === "aborted") {
          this.commitTerminal(rec, token, "stopped", {
            itemsProcessed,
            lastError: outcome.errorMessage ?? "分析批次已中止",
          });
          return;
        }
        this.commitTerminal(rec, token, "failed", {
          itemsProcessed,
          lastError: outcome.errorMessage ?? "分析批次执行失败",
        });
        return;
      }
    } catch (err) {
      if (rec.token !== token) return;
      if (this.disposed || rec.stopRequested) {
        this.commitTerminal(rec, token, "stopped", { lastError: null });
      } else {
        this.commitTerminal(rec, token, "failed", {
          lastError: `自动运行异常：${errorText(err)}`,
        });
      }
    }
  }
}
