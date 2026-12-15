/**
 * One incremental file, one set of checkpoints. Session metadata is sampled at
 * flush time, after the host decoder has seen the latest explicit session ID.
 * Discovery, tombstones, sidechains and event decoding stay with each adapter.
 */
import type { CorpusSegmentInput, CorpusSessionInput } from "../../domain/corpus-v3.ts";
import type { CorpusDegradedInput } from "../../storage/corpus-v3-store.ts";
import {
  DEFAULT_BATCH_SEGMENT_LIMIT,
  DEFAULT_MAX_LINE_BYTES,
  sameMtimeNs,
  streamJsonlLines,
  type CorpusAdapterContext,
  type CorpusSourceWatermark,
  type SafeFileStat,
  type StreamJsonlLineInfo,
} from "./types.ts";

interface JsonlBackfillOptions {
  readonly host: "codex" | "claude" | "workbuddy";
  readonly filePath: string;
  readonly st: SafeFileStat;
  readonly watermark: CorpusSourceWatermark | null;
  readonly totalFiles: number;
  readonly processedFiles: number;
  readonly buildSessionInput: () => CorpusSessionInput;
  readonly decode: (
    obj: Record<string, unknown>,
    line: StreamJsonlLineInfo,
    segments: CorpusSegmentInput[],
  ) => void;
}

const formats = { codex: "Codex JSONL", claude: "Claude Code JSONL", workbuddy: "JSON" } as const;

export async function scanJsonlFile(
  ctx: CorpusAdapterContext,
  totals: { segmentsEmitted: number; degradedCount: number },
  options: JsonlBackfillOptions,
): Promise<{ readonly aborted: boolean; readonly sessionMutated: boolean }> {
  const { host, filePath, st, watermark, totalFiles, processedFiles } = options;
  const batchLimit = Math.max(16, ctx.config.batchSegmentLimit ?? DEFAULT_BATCH_SEGMENT_LIMIT);
  const maxLineBytes = ctx.config.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const startOffset = watermark?.bytesTotal ?? 0;
  let eventsSeen = watermark?.eventsSeen ?? 0;
  let sessionMutated = false;
  let segments: CorpusSegmentInput[] = [];
  let degraded: CorpusDegradedInput[] = [];

  const flush = async (offset: number, lineNo: number): Promise<void> => {
    const session = options.buildSessionInput();
    const res = await ctx.emitBatch({
      session,
      segments,
      degraded: degraded.length ? degraded : undefined,
      source: {
        path: filePath,
        format: `${host}_jsonl`,
        bytesTotal: offset,
        mtimeNs: st.mtimeNs,
        eventsSeen,
        status: degraded.length ? "degraded" : "ok",
        sourceKey: session.sessionId,
        lastLineSeen: lineNo,
        degradedReason: degraded[0]?.reasonCode ?? "",
      },
      ingestMode: "file_scan",
    }, "backfill");
    // Credit each successful batch even if a later line fails or the scan is cancelled.
    const added = res.inserted + res.updated;
    totals.segmentsEmitted += added;
    totals.degradedCount += degraded.length;
    if (added > 0 || segments.length > 0) sessionMutated = true;
    ctx.onProgress?.({
      adapterId: host, totalFiles, processedFiles, segmentsAdded: added,
      degradedDelta: degraded.length, currentFile: filePath, sessionId: session.sessionId,
    });
    segments = [];
    degraded = [];
  };

  const result = await streamJsonlLines(filePath, {
    startOffset, startLineNo: watermark?.lastLineSeen ?? 0, maxLineBytes, signal: ctx.signal,
    onOversizeLine: async ({ lineNo, byteFrom, byteTo, byteLength }) => {
      const limit = host === "workbuddy" ? `${maxLineBytes} bytes limit` : "limit";
      degraded.push({
        host, path: filePath, reasonCode: "oversize_line",
        detail: `Line ${lineNo} (${byteFrom}..${byteTo}, ${byteLength} bytes) exceeded ${limit}`,
      });
      if (host === "workbuddy" && degraded.length >= 16) await flush(byteTo, lineNo);
    },
    onLine: async (line) => {
      const trimmed = line.text.trim();
      if (!trimmed) return true;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        // An incomplete EOF line may still be growing. Retry it on the next scan.
        if (line.byteTo === st.size) return false;
        degraded.push({
          host, path: filePath, reasonCode: "invalid_json_line",
          detail: `Malformed ${formats[host]} at line ${line.lineNo}`,
        });
        return true;
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return true;
      eventsSeen += 1;
      options.decode(obj as Record<string, unknown>, line, segments);
      if (segments.length >= batchLimit) await flush(line.byteTo, line.lineNo);
      return true;
    },
  });

  // On abort preserve only accepted pending data. On EOF advance even on metadata-only tails.
  if (segments.length || degraded.length
    || (!result.aborted && (result.committedOffset !== startOffset || !sameMtimeNs(st.mtimeNs, watermark?.mtimeNs)))) {
    await flush(result.committedOffset, result.lastLineNo);
  }
  return { aborted: result.aborted, sessionMutated };
}
