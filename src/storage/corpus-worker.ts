/**
 * Dedicated Node `worker_threads` Single-Writer for SuperFish Corpus v3 (`src/storage/corpus-worker.ts`).
 *
 * Bundled as `lib/corpus-worker.js` by `tsdown.config.ts`.
 * Also exports `createCorpusWorkerRuntime` (async open with busy-lock retry) & `runWorkerActionDirect`
 * so in-process fallback and unit tests share the exact same single-writer execution semantics.
 *
 * Layer 1 (`src/storage/**`) boundary invariant:
 *  - NEVER imports `node:sqlite` directly; uses `./sqlite-engine.ts` exclusively.
 *  - Importing this module on the main thread has ZERO side effects (worker loop only boots when `!isMainThread`).
 */
import { join, resolve } from "node:path";
import { isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
import {
  DEFAULT_CORPUS_TIERING_CONFIG,
  type CorpusIngestBatchResult,
  type CorpusTieringConfig,
  type CorpusVolumeView,
} from "../domain/corpus-v3.ts";
import { nowIso } from "../domain/ids.ts";
import {
  CorpusV3Store,
  type CorpusIngestBatchInput,
  type DeleteSessionTombstoneResult,
  type FoldToolSummariesResult,
  type RollColdVolumeOptions,
  type RollColdVolumeResult,
} from "./corpus-v3-store.ts";
import { ensureMigrations } from "./migrator.ts";
import { openSqlite, optimizeBeforeClose, type SqlDatabase } from "./sqlite-engine.ts";

export const CORPUS_WORKER_PROTOCOL_VERSION = 1 as const;

/**
 * Handshake frame id. The worker posts exactly one `{ reqId: "__ready__" }` frame after its RW
 * connection is fully migrated; the main thread flips to `mode = "worker"` only after `ok: true`.
 */
export const CORPUS_WORKER_READY_REQ_ID = "__ready__" as const;

/** Explicit busy timeout for the worker RW connection (default engine value is only 5s). */
export const CORPUS_WORKER_BUSY_TIMEOUT_MS = 10_000;

/** Exponential backoff between RW-open retries (5 retries after the first attempt). */
export const CORPUS_WORKER_INIT_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const;

// ── Wire Protocol Contracts ──────────────────────────────────────────────────

export interface CorpusWorkerBootstrapData {
  readonly corpusRoot: string;
}

export type CorpusWorkerRequest =
  | {
      readonly reqId: string;
      readonly action: "ping";
    }
  | {
      readonly reqId: string;
      readonly action: "ingest_batch";
      readonly batch: CorpusIngestBatchInput;
      readonly analystSessionIds?: readonly string[];
    }
  | {
      readonly reqId: string;
      readonly action: "mark_shadowed";
      readonly host: string;
      readonly sessionId: string;
      readonly locs: readonly string[];
    }
  | {
      readonly reqId: string;
      readonly action: "mark_analyst";
      readonly host: string;
      readonly sessionId: string;
      readonly isAnalyst: boolean;
    }
  | {
      readonly reqId: string;
      readonly action: "delete_session";
      readonly host: string;
      readonly sessionId: string;
      readonly reason?: string;
      readonly deletedBy?: string;
    }
  | {
      readonly reqId: string;
      readonly action: "fold_tools";
      readonly retentionDays?: number;
      readonly nowIso?: string;
    }
  | {
      readonly reqId: string;
      readonly action: "roll_volume";
      readonly config?: CorpusTieringConfig;
      readonly options?: RollColdVolumeOptions;
    }
  | {
      readonly reqId: string;
      readonly action: "reconcile_volumes";
    }
  | {
      readonly reqId: string;
      readonly action: "checkpoint_and_close";
    };

export interface CorpusWorkerPingResult {
  readonly ok: true;
  readonly pid: number;
  readonly threadId: number;
  readonly corpusRoot: string;
  readonly closed: boolean;
}

export interface CorpusWorkerReadyResult {
  readonly ready: true;
  readonly threadId: number | null;
}

export interface CorpusWorkerCheckpointResult {
  readonly closed: true;
  readonly corpusRoot: string;
  readonly checkpointed: boolean;
}

export type CorpusWorkerResultPayload =
  | CorpusWorkerReadyResult
  | CorpusWorkerPingResult
  | CorpusIngestBatchResult
  | { readonly updated: number }
  | { readonly updated: boolean }
  | DeleteSessionTombstoneResult
  | FoldToolSummariesResult
  | RollColdVolumeResult
  | { readonly volumes: readonly CorpusVolumeView[] }
  | CorpusWorkerCheckpointResult;

export type CorpusWorkerResponse =
  | {
      readonly reqId: string;
      readonly ok: true;
      readonly protocolVersion: typeof CORPUS_WORKER_PROTOCOL_VERSION;
      readonly result: CorpusWorkerResultPayload;
      /**
       * Monotonic cross-thread write sequence (v2.6). Present only when this request actually
       * mutated `corpus.sqlite`, so the parent can bump its storage generation immediately
       * (`engine.notifyCorpusMutated(seq)`) instead of waiting for a `PRAGMA data_version` probe.
       * Absence is fully backward compatible.
       */
      readonly corpusWriteSeq?: number;
    }
  | {
      readonly reqId: string;
      readonly ok: false;
      readonly protocolVersion: typeof CORPUS_WORKER_PROTOCOL_VERSION;
      readonly code: string;
      readonly message: string;
      readonly corpusWriteSeq?: number;
    };

export interface CorpusWorkerHeartbeat {
  readonly protocolVersion: typeof CORPUS_WORKER_PROTOCOL_VERSION;
  readonly ready: boolean;
  readonly pid: number;
  readonly threadId: number;
  readonly ts: string;
}

export function createCorpusWorkerHeartbeat(): CorpusWorkerHeartbeat {
  return {
    protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
    ready: true,
    pid: process.pid,
    threadId,
    ts: nowIso(),
  };
}

// ── Reusable Single-Writer Runtime (Worker + Direct In-Process Fallback) ─────

export interface CorpusWorkerRuntime {
  readonly corpusRoot: string;
  readonly hotDbPath: string;
  isClosed(): boolean;
  getStore(): CorpusV3Store;
  checkpointAndClose(): CorpusWorkerCheckpointResult;
  /** Monotonic count of committed corpus write batches observed by this runtime (v2.6). */
  getWriteSeq(): number;
  /** Increments and returns the cross-thread write sequence after a successful mutation (v2.6). */
  markMutated(): number;
}

class CorpusWorkerRuntimeImpl implements CorpusWorkerRuntime {
  readonly corpusRoot: string;
  readonly hotDbPath: string;
  private db: SqlDatabase | null;
  private store: CorpusV3Store | null;
  private closed = false;
  private writeSeq = 0;

  constructor(corpusRoot: string) {
    const cleanRoot = typeof corpusRoot === "string" ? corpusRoot.trim() : "";
    if (!cleanRoot) {
      throw new Error("CORPUS_WORKER_INVALID_ROOT: corpusRoot must be a non-empty path");
    }
    this.corpusRoot = resolve(cleanRoot);
    this.hotDbPath = join(this.corpusRoot, "corpus.sqlite");
    const db = openSqlite(this.hotDbPath, {
      readOnly: false,
      busyTimeoutMs: CORPUS_WORKER_BUSY_TIMEOUT_MS,
      // v2.6: the single-writer corpus connection gets the `corpus_rw` tuning profile
      // (32 MiB page cache, 256 MiB mmap, in-memory temp store, 4000-page WAL auto-checkpoint,
      // 128 MiB journal size limit) instead of the legacy 2 MiB default cache.
      profile: "corpus_rw",
    });
    try {
      ensureMigrations(db, "corpus");
    } catch (err) {
      try {
        db.close();
      } catch {
        // ignore close error on init failure
      }
      throw err;
    }
    this.db = db;
    this.store = new CorpusV3Store({
      corpusRoot: this.corpusRoot,
      db,
      readOnly: false,
    });
  }

  isClosed(): boolean {
    return this.closed || this.db === null || this.store === null;
  }

  getStore(): CorpusV3Store {
    if (this.closed || !this.store) {
      throw new Error("CORPUS_WORKER_CLOSED: corpus writer connection is already closed");
    }
    return this.store;
  }

  getWriteSeq(): number {
    return this.writeSeq;
  }

  /** Bumps the cross-thread write sequence after a successful corpus mutation. */
  markMutated(): number {
    this.writeSeq += 1;
    return this.writeSeq;
  }

  checkpointAndClose(): CorpusWorkerCheckpointResult {
    if (this.closed || !this.db) {
      this.closed = true;
      this.store = null;
      this.db = null;
      return {
        closed: true,
        corpusRoot: this.corpusRoot,
        checkpointed: false,
      };
    }

    let checkpointed = false;
    const db = this.db;
    this.db = null;
    this.store = null;
    this.closed = true;

    try {
      optimizeBeforeClose(db);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      checkpointed = true;
    } catch {
      checkpointed = false;
    } finally {
      try {
        db.close();
      } catch {
        // ignore double-close errors
      }
    }

    return {
      closed: true,
      corpusRoot: this.corpusRoot,
      checkpointed,
    };
  }
}

function isRetryableCorpusBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|database table is locked|sqlite_busy|sqlite_locked|locking protocol/i.test(msg);
}

async function sleepGapMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((res) => {
    // Deliberately NOT unref'ed: the backoff gap must keep the loop alive in worker_threads.
    setTimeout(res, ms);
  });
}

/**
 * Opens the single-writer RW connection (and applies migrations) with exponential backoff on
 * `SQLITE_BUSY` / `database is locked` only. Any other error is rethrown immediately.
 */
export async function createCorpusWorkerRuntime(corpusRoot: string): Promise<CorpusWorkerRuntime> {
  const retryDelays = CORPUS_WORKER_INIT_RETRY_DELAYS_MS;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      return new CorpusWorkerRuntimeImpl(corpusRoot);
    } catch (err) {
      lastError = err;
      if (!isRetryableCorpusBusyError(err) || attempt >= retryDelays.length) {
        throw err;
      }
      await sleepGapMs(retryDelays[attempt]!);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function classifyErrorCode(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const colonIdx = msg.indexOf(":");
  if (colonIdx > 0 && colonIdx <= 40) {
    const prefix = msg.slice(0, colonIdx).trim();
    if (/^[A-Z][A-Z0-9_]+$/.test(prefix)) {
      return prefix;
    }
  }
  return "CORPUS_WORKER_ERROR";
}

/**
 * Executes a single worker protocol request against a `CorpusWorkerRuntime`.
 * Never throws; always returns a structured `CorpusWorkerResponse`.
 */
export function runWorkerActionDirect(
  runtime: CorpusWorkerRuntime,
  request: CorpusWorkerRequest,
): CorpusWorkerResponse {
  const reqId = typeof request?.reqId === "string" ? request.reqId : "";
  try {
    switch (request.action) {
      case "ping": {
        const result: CorpusWorkerPingResult = {
          ok: true,
          pid: process.pid,
          threadId,
          corpusRoot: runtime.corpusRoot,
          closed: runtime.isClosed(),
        };
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result,
        };
      }

      case "ingest_batch": {
        const store = runtime.getStore();
        const analystSet =
          request.analystSessionIds && request.analystSessionIds.length > 0
            ? new Set<string>(request.analystSessionIds)
            : undefined;
        const result = store.ingestBatch(
          request.batch,
          analystSet ? { analystSessionIds: analystSet } : undefined,
        );
        const mutated = result.inserted + result.updated > 0;
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result,
          ...(mutated ? { corpusWriteSeq: runtime.markMutated() } : {}),
        };
      }

      case "mark_shadowed": {
        const store = runtime.getStore();
        const updated = store.markSessionShadowed(request.host, request.sessionId, request.locs);
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result: { updated },
          ...(updated > 0 ? { corpusWriteSeq: runtime.markMutated() } : {}),
        };
      }

      case "mark_analyst": {
        const store = runtime.getStore();
        const updated = store.markSessionAnalystMirror(
          request.host,
          request.sessionId,
          request.isAnalyst,
        );
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result: { updated },
          ...(updated === true ? { corpusWriteSeq: runtime.markMutated() } : {}),
        };
      }

      case "delete_session": {
        const store = runtime.getStore();
        const result = store.deleteSessionWithTombstone(
          request.host,
          request.sessionId,
          request.reason,
          request.deletedBy,
        );
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result,
          corpusWriteSeq: runtime.markMutated(),
        };
      }

      case "fold_tools": {
        const store = runtime.getStore();
        const result = store.foldExpiredToolSummaries(request.retentionDays, request.nowIso);
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result,
          ...(result.segmentsDeleted > 0 ? { corpusWriteSeq: runtime.markMutated() } : {}),
        };
      }

      case "roll_volume": {
        const store = runtime.getStore();
        const result = store.rollColdVolume(
          request.config ?? DEFAULT_CORPUS_TIERING_CONFIG,
          request.options,
        );
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result,
          ...(result.rolled === true ? { corpusWriteSeq: runtime.markMutated() } : {}),
        };
      }

      case "reconcile_volumes": {
        const store = runtime.getStore();
        const volumes = store.listVolumesWithDiskCheck();
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result: { volumes },
        };
      }

      case "checkpoint_and_close": {
        const result = runtime.checkpointAndClose();
        return {
          reqId,
          ok: true,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          result,
        };
      }

      default: {
        const unknownAction = (request as { readonly action?: unknown }).action;
        return {
          reqId,
          ok: false,
          protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
          code: "UNKNOWN_WORKER_ACTION",
          message: `Unsupported corpus worker action: ${String(unknownAction)}`,
        };
      }
    }
  } catch (err) {
    return {
      reqId,
      ok: false,
      protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
      code: classifyErrorCode(err),
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Worker Thread Main Loop ──────────────────────────────────────────────────

async function bootWorkerThread(): Promise<void> {
  const port = parentPort;
  if (!port) return;

  let runtime: CorpusWorkerRuntime | null = null;
  let initError: string | null = null;
  let initSettled = false;
  const earlyRequests: unknown[] = [];

  const handleRequest = (rawMessage: unknown): void => {
    const req = rawMessage as CorpusWorkerRequest | null | undefined;
    const reqId = req && typeof req === "object" && typeof req.reqId === "string" ? req.reqId : "";

    if (!req || typeof req !== "object" || typeof req.action !== "string") {
      port.postMessage({
        reqId,
        ok: false,
        protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
        code: "INVALID_WORKER_REQUEST",
        message: "Malformed worker request envelope",
      } satisfies CorpusWorkerResponse);
      return;
    }

    if (!runtime) {
      port.postMessage({
        reqId,
        ok: false,
        protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
        code: "CORPUS_WORKER_INIT_FAILED",
        message: initError ?? "Corpus worker failed to initialize",
      } satisfies CorpusWorkerResponse);
      return;
    }

    const response = runWorkerActionDirect(runtime, req);
    port.postMessage(response);

    if (req.action === "checkpoint_and_close") {
      try {
        port.close();
      } catch {
        // ignore
      }
    }
  };

  // Attach the request listener BEFORE the async RW open. The ref'ed MessagePort keeps the
  // worker event loop alive across `await` backoff gaps; without it a retried init can let the
  // worker exit with code 0 before the handshake frame is even posted (which the parent would
  // then observe as a failed handshake and degrade to direct mode).
  port.on("message", (rawMessage: unknown) => {
    if (!initSettled) {
      earlyRequests.push(rawMessage);
      return;
    }
    handleRequest(rawMessage);
  });

  try {
    const data = (workerData ?? {}) as Partial<CorpusWorkerBootstrapData>;
    if (typeof data.corpusRoot !== "string" || data.corpusRoot.trim().length === 0) {
      throw new Error("CORPUS_WORKER_MISSING_ROOT: workerData.corpusRoot is required");
    }
    runtime = await createCorpusWorkerRuntime(data.corpusRoot);
  } catch (err) {
    initError = err instanceof Error ? err.message : String(err);
  }
  initSettled = true;

  process.on("uncaughtException", (err) => {
    try {
      port.postMessage({
        reqId: "",
        ok: false,
        protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
        code: "WORKER_UNCAUGHT_EXCEPTION",
        message: err instanceof Error ? err.message : String(err),
      } satisfies CorpusWorkerResponse);
    } catch {
      // ignore if parentPort is already closed
    }
  });

  process.on("unhandledRejection", (reason) => {
    try {
      port.postMessage({
        reqId: "",
        ok: false,
        protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
        code: "WORKER_UNHANDLED_REJECTION",
        message: reason instanceof Error ? reason.message : String(reason),
      } satisfies CorpusWorkerResponse);
    } catch {
      // ignore if parentPort is already closed
    }
  });

  // Handshake: the parent stays in `starting` and never assumes a usable writer until this frame.
  // A failed init is reported explicitly (never silent) so the parent can degrade to direct mode.
  try {
    if (runtime) {
      const readyThreadId = (process as { readonly threadId?: number }).threadId ?? threadId ?? null;
      port.postMessage({
        reqId: CORPUS_WORKER_READY_REQ_ID,
        ok: true,
        protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
        result: { ready: true, threadId: readyThreadId },
      } satisfies CorpusWorkerResponse);
    } else {
      port.postMessage({
        reqId: CORPUS_WORKER_READY_REQ_ID,
        ok: false,
        protocolVersion: CORPUS_WORKER_PROTOCOL_VERSION,
        code: "CORPUS_WORKER_INIT_FAILED",
        message: initError ?? "Corpus worker failed to initialize",
      } satisfies CorpusWorkerResponse);
    }
  } catch {
    // parentPort already closed: nothing to hand shake with
  }

  // Requests that arrived during the RW open are answered only after the handshake frame.
  while (earlyRequests.length > 0) {
    const queued = earlyRequests.shift();
    handleRequest(queued);
  }
}

if (!isMainThread && parentPort) {
  void bootWorkerThread();
}
