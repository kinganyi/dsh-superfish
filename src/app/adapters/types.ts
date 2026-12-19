/**
 * Unified Multi-Host Corpus Adapter Contracts (`src/app/adapters/types.ts`).
 *
 * Pure interface definitions + backward-compatible re-exports from `./shared.ts`.
 * Layer 3 (`src/app/**`) boundary invariants:
 *  - Zero `node:sqlite` imports (all SQLite access goes through `../../storage/sqlite-engine.ts`).
 *  - Zero hardcoded machine drive paths; all discovery relies on `os.homedir()` and env vars.
 *  - Zero external npm dependencies (pure TypeScript + Node standard library).
 */
import type {
  CorpusAdapterId,
  CorpusChannelKind,
  CorpusIngestBatchResult,
} from "../../domain/corpus-v3.ts";
import type {
  CorpusIngestBatchInput,
  CorpusSourceWatermarkView,
} from "../../storage/corpus-v3-store.ts";

// ── Watermark & Adapter Contracts ────────────────────────────────────────────

/**
 * Watermark shape aligned with `CorpusV3Store.listSourceWatermarks`.
 * `mtimeNs` stays `bigint | string` so 64-bit nanosecond timestamps never lose precision via `Number()`.
 */
export interface CorpusSourceWatermark
  extends Omit<CorpusSourceWatermarkView, "mtimeNs"> {
  readonly mtimeNs: bigint | string;
}

export type CorpusAdapterEmitPriority = "live" | "backfill";

export interface CorpusAdapterConfig {
  readonly includeReasoning?: boolean;
  readonly includeToolSummaries?: boolean;
  /** Optional lookback window in days for initial/gap backfill (`null` or `<= 0` = unlimited). */
  readonly maxAgeDays?: number | null;
  /** Segment flush chunk size for streaming adapters (default 128). */
  readonly batchSegmentLimit?: number;
  /** Maximum single JSONL line byte size before skipping with `oversize_line` (default 8 MiB). */
  readonly maxLineBytes?: number;
  /** Optional per-adapter custom root paths overriding/extending auto-discovery. */
  readonly customPaths?: Readonly<Partial<Record<CorpusAdapterId, readonly string[]>>>;
  /** Optional explicit host home overrides (primarily for testing or non-default installs). */
  readonly dshHome?: string;
  readonly workbuddyHome?: string;
  readonly antigravityHome?: string;
  readonly antigravityCliHome?: string;
  readonly zcodeHome?: string;
  readonly codexHome?: string;
  readonly claudeHome?: string;
}

export interface CorpusAdapterProgressEvent {
  readonly adapterId: CorpusAdapterId;
  readonly totalFiles?: number;
  readonly processedFiles?: number;
  readonly segmentsAdded?: number;
  readonly currentFile?: string | null;
  readonly degradedDelta?: number;
  readonly sessionId?: string;
}

export interface CorpusAdapterScanResult {
  readonly adapterId: CorpusAdapterId;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly sessionsTouched: number;
  readonly segmentsEmitted: number;
  readonly degradedCount: number;
  readonly warnings: readonly string[];
  readonly aborted: boolean;
}

export interface CorpusAdapterContext {
  readonly resolveProjectIdByCwd: (cwd: string | null | undefined) => string | null;
  readonly isAnalystSession: (
    host: string,
    sessionId: string,
    parentSessionId?: string | null,
  ) => boolean;
  readonly isTombstoned: (host: string, sessionId: string) => boolean;
  readonly getWatermark: (host: string, sessionId: string) => CorpusSourceWatermark | null;
  /**
   * O-05: watermark lookup keyed by the normalized source file path (case-insensitive,
   * slash-normalized). File-backed adapters whose logical session id can differ from the file
   * stem MUST resolve their watermark this way so one round's source row can never be looked up
   * under another key (and two files can never share/pollute one watermark).
   */
  readonly getWatermarkByPath?: (host: string, filePath: string) => CorpusSourceWatermark | null;
  readonly emitBatch: (
    batch: CorpusIngestBatchInput,
    priority: CorpusAdapterEmitPriority,
  ) => Promise<CorpusIngestBatchResult>;
  readonly markSessionShadowed?: (
    host: string,
    sessionId: string,
    locs: readonly string[],
  ) => Promise<{ readonly updated: number }>;
  readonly signal: AbortSignal;
  readonly onProgress?: (event: CorpusAdapterProgressEvent) => void;
  readonly config: CorpusAdapterConfig;
}

export interface CorpusAdapter {
  readonly id: CorpusAdapterId;
  readonly displayName: string;
  readonly channelKind: CorpusChannelKind;
  detectPaths(config?: CorpusAdapterConfig): readonly string[];
  scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult>;
}

// Re-export shared helpers for full backward compatibility with existing callers
export * from "./shared.ts";
