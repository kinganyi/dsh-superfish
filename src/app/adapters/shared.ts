/**
 * Shared Corpus Adapter Implementation Primitives (`src/app/adapters/shared.ts`).
 *
 * Extracted from `src/app/adapters/types.ts` and deduplicated across `workbuddy-adapter.ts`,
 * `codex-claude-adapter.ts`, `zcode-adapter.ts`, `dsh-adapter.ts`, and `antigravity-adapter.ts`:
 *  - BigInt-safe mtime, timestamp normalization, SQLite busy detection, max-age checks
 *  - Text & tool argument sanitization (`stripSystemReminders`, `summarizeToolArgs`, `extractErrorCode`, `extractContentTextBlocks`)
 *  - Streaming bounded-memory JSONL line reader (`streamJsonlLines`, `statFileBigInt`, `verifyLineBoundaryAtOffset`)
 *  - Directory discovery (`existingPathsOnly`, `walkFilesByExtension`) & scan result factory (`emptyScanResult`)
 *  - v2.6 cooperative main-thread scheduling (`yieldToEventLoop`, `createSliceBudget`, `sliceTick`,
 *    `walkFilesByExtensionAsync`, `statFileBigIntAsync`): every adapter walk/loop yields to the
 *    event loop at least every 8 ms, so a 3,018-directory / 2,292-file WorkBuddy sweep can never
 *    freeze the Electron main thread again (the root cause of the 6.8 s UI stall).
 *
 * Re-exported from `src/app/adapters/types.ts` and `src/app/adapters/index.ts` for full backward compatibility.
 */
import {
  closeSync,
  createReadStream,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { readdir as readdirAsync, stat as statAsync } from "node:fs/promises";
import { join } from "node:path";
import type { CorpusAdapterId } from "../../domain/corpus-v3.ts";
import { nowIso } from "../../domain/ids.ts";
import type { CorpusAdapterScanResult, CorpusSourceWatermark } from "./types.ts";

// ── Safe BigInt Mtime, Timestamp & Error Utilities ───────────────────────────

export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_BATCH_SEGMENT_LIMIT = 128;

export function readNonEmptyStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readNonNegInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return null;
}

export function emptyScanResult(
  adapterId: CorpusAdapterId,
  warnings: readonly string[] = [],
): CorpusAdapterScanResult {
  return {
    adapterId,
    filesScanned: 0,
    filesSkipped: 0,
    sessionsTouched: 0,
    segmentsEmitted: 0,
    degradedCount: 0,
    warnings,
    aborted: false,
  };
}

export function toMtimeNsBigInt(value: bigint | string | number | null | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return 0n;
      }
    }
    return 0n;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  return 0n;
}

export function sameMtimeNs(
  a: bigint | string | number | null | undefined,
  b: bigint | string | number | null | undefined,
): boolean {
  return toMtimeNsBigInt(a) === toMtimeNsBigInt(b);
}

/**
 * Safely converts an ISO string, Unix epoch seconds, or Unix epoch milliseconds
 * into strict UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`).
 */
export function normalizeTimestampIso(raw: unknown, fallbackIso?: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (/^\d+$/.test(trimmed)) {
        const numeric = Number(trimmed);
        if (Number.isFinite(numeric) && numeric > 0) {
          const ms = numeric < 1e11 ? numeric * 1000 : numeric;
          const d = new Date(ms);
          if (!Number.isNaN(d.getTime())) return d.toISOString();
        }
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) {
        return new Date(parsed).toISOString();
      }
    }
  } else if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  } else if (typeof raw === "bigint" && raw > 0n) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e11 ? num * 1000 : num;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
  } else if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString();
  }
  return fallbackIso && fallbackIso.trim().length > 0 ? fallbackIso : nowIso();
}

export function isSqliteBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? "");
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const combined = `${code} ${msg}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(combined);
}

export function isWithinMaxAge(mtimeMs: number, maxAgeDays: number | null | undefined): boolean {
  if (maxAgeDays == null || !Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
    return true;
  }
  const cutoffMs = Date.now() - maxAgeDays * 86_400_000;
  return mtimeMs >= cutoffMs;
}

// ── Text & Tool Argument Sanitization Helpers ────────────────────────────────

const SYSTEM_REMINDER_CLOSED_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi;
const SYSTEM_REMINDER_UNCLOSED_RE = /<system-reminder\b[^>]*>[\s\S]*$/gi;

/**
 * Strips injected `<system-reminder>...</system-reminder>` blocks and unclosed trailing
 * reminder fragments from host dialogue text.
 */
export function stripSystemReminders(raw: string): string {
  if (!raw) return "";
  const withoutClosed = raw.replace(SYSTEM_REMINDER_CLOSED_RE, "");
  const withoutUnclosed = withoutClosed.replace(SYSTEM_REMINDER_UNCLOSED_RE, "");
  return withoutUnclosed.trim();
}

/**
 * Extracts sanitized text blocks from heterogeneous message `content` payloads
 * (`string` or array of `string | { type: text | input_text | output_text | "", text?, content? }`).
 */
export function extractContentTextBlocks(content: unknown): string[] {
  const blocks: string[] = [];
  if (typeof content === "string") {
    const cleaned = stripSystemReminders(content);
    if (cleaned) blocks.push(cleaned);
    return blocks;
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string") {
        const cleaned = stripSystemReminders(item);
        if (cleaned) blocks.push(cleaned);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const type = String(rec.type ?? "text").trim().toLowerCase();
      if (type === "text" || type === "input_text" || type === "output_text" || type === "") {
        const rawText = readNonEmptyStr(rec.text) ?? readNonEmptyStr(rec.content);
        if (!rawText) continue;
        const cleaned = stripSystemReminders(rawText);
        if (cleaned) blocks.push(cleaned);
      }
    }
  }
  return blocks;
}

function asCleanSingleLine(value: unknown, maxLen: number): string {
  if (value == null) return "";
  const str = typeof value === "string" ? value : JSON.stringify(value);
  if (!str) return "";
  const compact = str.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Extracts compact target (path/command/url/query) and brief args summary (<= 120 chars)
 * from tool arguments without ever leaking full file contents or huge payloads.
 */
export function summarizeToolArgs(
  rawArgs: unknown,
  maxArgsLen: number = 120,
): { readonly target: string | null; readonly argsSummary: string | null } {
  let obj: Record<string, unknown> | null = null;
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    obj = rawArgs as Record<string, unknown>;
  } else if (typeof rawArgs === "string" && rawArgs.trim().length > 0) {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        // Fallback to raw prefix
      }
    }
    if (!obj) {
      const compact = asCleanSingleLine(trimmed, maxArgsLen);
      return { target: null, argsSummary: compact || null };
    }
  }

  if (!obj) {
    return { target: null, argsSummary: null };
  }

  const targetKeys = [
    "file_path",
    "filePath",
    "path",
    "target_file",
    "AbsolutePath",
    "TargetFile",
    "SearchPath",
    "command",
    "CommandLine",
    "cmd",
    "url",
    "uri",
    "query",
    "pattern",
    "cwd",
    "workdir",
  ];
  let target: string | null = null;
  for (const key of targetKeys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      target = asCleanSingleLine(val, 80);
      break;
    }
  }

  const skipHeavyKeys = new Set([
    "content",
    "new_string",
    "old_string",
    "CodeContent",
    "ReplacementContent",
    "TargetContent",
    "input",
    "patch",
    "diff",
    "body",
    "html",
    "code",
  ]);
  const summaryParts: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    if (skipHeavyKeys.has(key)) {
      if (typeof val === "string") {
        summaryParts.push(`${key}=<${String(val.length)}c>`);
      }
      continue;
    }
    if (typeof val === "string") {
      const s = asCleanSingleLine(val, 48);
      if (s) summaryParts.push(`${key}=${s}`);
    } else if (typeof val === "number" || typeof val === "boolean") {
      summaryParts.push(`${key}=${String(val)}`);
    } else if (Array.isArray(val)) {
      summaryParts.push(`${key}=[${String(val.length)}]`);
    }
    if (summaryParts.length >= 4) break;
  }

  const argsSummary = summaryParts.length > 0
    ? asCleanSingleLine(summaryParts.join(", "), maxArgsLen)
    : null;

  return { target, argsSummary };
}

export function extractErrorCode(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    for (const k of ["code", "errorCode", "error_code", "exitCode", "exit_code"]) {
      const v = rec[k];
      if (typeof v === "string" && v.trim().length > 0) return v.trim().slice(0, 40);
      if (typeof v === "number" && Number.isFinite(v) && v !== 0) return `exit_${String(v)}`;
    }
  }
  if (typeof raw === "string") {
    const m = raw.match(/\b(E[A-Z0-9_]{2,24}|SQLITE_[A-Z_]+|ERR_[A-Z0-9_]+)\b/);
    if (m) return m[1]!;
    const exitMatch = raw.match(/exit(?:\s+code)?[:=\s]+(-?\d+)/i);
    if (exitMatch && exitMatch[1] !== "0") return `exit_${exitMatch[1]!}`;
  }
  return null;
}

// ── BigInt-Safe File Stat & Streaming Boundary-Checked JSONL Reader ──────────

export interface SafeFileStat {
  readonly size: number;
  readonly sizeBigInt: bigint;
  readonly mtimeNs: bigint;
  readonly mtimeMs: number;
}

export function statFileBigInt(filePath: string): SafeFileStat | null {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    const sizeNum = Number(st.size);
    const mtimeMs = Number(st.mtimeMs);
    return {
      size: Number.isSafeInteger(sizeNum) ? sizeNum : Math.trunc(sizeNum),
      sizeBigInt: st.size,
      mtimeNs: st.mtimeNs,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
    };
  } catch {
    return null;
  }
}

export function shouldSkipFileByWatermark(
  st: SafeFileStat,
  watermark: CorpusSourceWatermark | null,
  maxAgeDays?: number | null,
): "unchanged" | "too_old" | null {
  if (watermark && watermark.bytesTotal === st.size && sameMtimeNs(watermark.mtimeNs, st.mtimeNs)) {
    return "unchanged";
  }
  if (!watermark && !isWithinMaxAge(st.mtimeMs, maxAgeDays)) {
    return "too_old";
  }
  return null;
}

/**
 * Checks whether byte `offset - 1` of `filePath` is `0x0a` (`\n`), ensuring
 * incremental resume starts on an exact line boundary.
 */
export function verifyLineBoundaryAtOffset(filePath: string, offset: number): boolean {
  if (offset <= 0) return true;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const probe = Buffer.allocUnsafe(1);
    const bytesRead = readSync(fd, probe, 0, 1, offset - 1);
    return bytesRead === 1 && probe[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export interface StreamJsonlLineInfo {
  readonly lineNo: number;
  readonly byteFrom: number;
  readonly byteTo: number;
  readonly text: string;
}

export interface StreamJsonlOptions {
  readonly startOffset?: number;
  readonly startLineNo?: number;
  readonly maxLineBytes?: number;
  readonly signal?: AbortSignal;
  readonly onLine: (line: StreamJsonlLineInfo) => Promise<boolean | void> | boolean | void;
  readonly onOversizeLine?: (info: {
    readonly lineNo: number;
    readonly byteFrom: number;
    readonly byteTo: number;
    readonly byteLength: number;
  }) => Promise<void> | void;
}

export interface StreamJsonlResult {
  readonly resetToStart: boolean;
  readonly committedOffset: number;
  readonly lastLineNo: number;
  readonly linesProcessed: number;
  readonly oversizeLines: number;
  readonly aborted: boolean;
}

/**
 * Streaming, bounded-memory incremental JSONL line reader (`highWaterMark: 64 KiB`).
 *
 * Guarantees:
 *  - Never loads whole files into memory (safe for 350MB+ single files).
 *  - Validates `offset - 1 === 0x0a` when resuming from `startOffset > 0`; resets to 0 on mismatch.
 *  - Skips single lines exceeding `maxLineBytes` (default 8 MiB) without buffering them, invokes
 *    `onOversizeLine`, and advances byte offset cleanly.
 *  - Respects `AbortSignal` mid-stream and reports the exact last safely committed byte offset.
 */
export async function streamJsonlLines(
  filePath: string,
  options: StreamJsonlOptions,
): Promise<StreamJsonlResult> {
  const maxLineBytes =
    options.maxLineBytes != null && options.maxLineBytes > 0
      ? Math.trunc(options.maxLineBytes)
      : DEFAULT_MAX_LINE_BYTES;

  const st = statFileBigInt(filePath);
  if (!st) {
    return {
      resetToStart: false,
      committedOffset: 0,
      lastLineNo: 0,
      linesProcessed: 0,
      oversizeLines: 0,
      aborted: false,
    };
  }

  let effectiveStartOffset =
    options.startOffset != null && options.startOffset > 0 ? Math.trunc(options.startOffset) : 0;
  let effectiveStartLine =
    options.startLineNo != null && options.startLineNo > 0 ? Math.trunc(options.startLineNo) : 0;
  let resetToStart = false;

  if (effectiveStartOffset > st.size) {
    effectiveStartOffset = 0;
    effectiveStartLine = 0;
    resetToStart = true;
  } else if (effectiveStartOffset > 0 && !verifyLineBoundaryAtOffset(filePath, effectiveStartOffset)) {
    effectiveStartOffset = 0;
    effectiveStartLine = 0;
    resetToStart = true;
  }

  if (effectiveStartOffset === st.size) {
    return {
      resetToStart,
      committedOffset: effectiveStartOffset,
      lastLineNo: effectiveStartLine,
      linesProcessed: 0,
      oversizeLines: 0,
      aborted: false,
    };
  }

  let lineNo = effectiveStartLine;
  let currentLineStart = effectiveStartOffset;
  let committedOffset = effectiveStartOffset;
  let linesProcessed = 0;
  let oversizeLines = 0;
  let aborted = false;

  let chunks: Buffer[] = [];
  let pendingBytes = 0;
  let skippingOversize = false;

  const stream = createReadStream(filePath, {
    start: effectiveStartOffset,
    highWaterMark: 64 * 1024,
  });

  const onAbort = (): void => {
    aborted = true;
    stream.destroy();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      stream.destroy();
      return {
        resetToStart,
        committedOffset,
        lastLineNo: lineNo,
        linesProcessed,
        oversizeLines,
        aborted: true,
      };
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    for await (const rawChunk of stream) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      let pos = 0;

      while (pos < chunk.length) {
        if (options.signal?.aborted) {
          aborted = true;
          break;
        }
        const nlIdx = chunk.indexOf(0x0a, pos);
        if (nlIdx === -1) {
          const piece = chunk.subarray(pos);
          pendingBytes += piece.length;
          if (!skippingOversize) {
            if (pendingBytes > maxLineBytes) {
              skippingOversize = true;
              chunks = [];
            } else {
              chunks.push(Buffer.from(piece));
            }
          }
          pos = chunk.length;
          break;
        }

        // Complete line ending at nlIdx (inclusive of '\n')
        const piece = chunk.subarray(pos, nlIdx);
        const lineByteLen = pendingBytes + piece.length;
        const lineByteTo = currentLineStart + lineByteLen + 1;
        lineNo += 1;

        if (skippingOversize || lineByteLen > maxLineBytes) {
          oversizeLines += 1;
          chunks = [];
          pendingBytes = 0;
          skippingOversize = false;
          if (options.onOversizeLine) {
            await options.onOversizeLine({
              lineNo,
              byteFrom: currentLineStart,
              byteTo: lineByteTo,
              byteLength: lineByteLen,
            });
          }
          committedOffset = lineByteTo;
          currentLineStart = lineByteTo;
          pos = nlIdx + 1;
          continue;
        }

        const fullBuf =
          chunks.length === 0
            ? piece
            : Buffer.concat([...chunks, piece], lineByteLen);
        chunks = [];
        pendingBytes = 0;

        // Strip optional trailing '\r'
        const effectiveBuf =
          fullBuf.length > 0 && fullBuf[fullBuf.length - 1] === 0x0d
            ? fullBuf.subarray(0, fullBuf.length - 1)
            : fullBuf;

        const text = effectiveBuf.toString("utf8");
        linesProcessed += 1;
        const keep = await options.onLine({
          lineNo,
          byteFrom: currentLineStart,
          byteTo: lineByteTo,
          text,
        });
        if (keep !== false) {
          committedOffset = lineByteTo;
        }
        currentLineStart = lineByteTo;
        pos = nlIdx + 1;
      }

      if (aborted) break;
    }

    // Handle trailing line at EOF without trailing '\n'
    if (!aborted && pendingBytes > 0) {
      const lineByteTo = currentLineStart + pendingBytes;
      lineNo += 1;
      if (skippingOversize || pendingBytes > maxLineBytes) {
        oversizeLines += 1;
        if (options.onOversizeLine) {
          await options.onOversizeLine({
            lineNo,
            byteFrom: currentLineStart,
            byteTo: lineByteTo,
            byteLength: pendingBytes,
          });
        }
        committedOffset = lineByteTo;
      } else {
        const fullBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, pendingBytes);
        const effectiveBuf =
          fullBuf.length > 0 && fullBuf[fullBuf.length - 1] === 0x0d
            ? fullBuf.subarray(0, fullBuf.length - 1)
            : fullBuf;
        const text = effectiveBuf.toString("utf8");
        linesProcessed += 1;
        const accepted = await options.onLine({
          lineNo,
          byteFrom: currentLineStart,
          byteTo: lineByteTo,
          text,
        });
        // Only advance committedOffset across an EOF line without '\n' if caller accepted it;
        // if caller returned false (partial JSON being flushed), stay at previous '\n' boundary.
        if (accepted !== false) {
          committedOffset = lineByteTo;
        }
      }
    }
  } catch (err) {
    if (!aborted && !options.signal?.aborted) {
      throw err;
    }
    aborted = true;
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    if (!stream.destroyed) {
      stream.destroy();
    }
  }

  return {
    resetToStart,
    committedOffset,
    lastLineNo: lineNo,
    linesProcessed,
    oversizeLines,
    aborted,
  };
}

export function existingPathsOnly(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    if (existsSync(clean)) {
      out.push(clean);
    }
  }
  return out;
}

export interface WalkFilesOptions {
  readonly ext: string;
  readonly excludeExts?: readonly string[];
  readonly maxDepth?: number;
}

export interface WalkedFileEntry {
  readonly root: string;
  readonly filePath: string;
  readonly name: string;
}

/**
 * Recursively discovers regular files matching `ext` (case-insensitive) under `roots`,
 * deduplicated by absolute path and bounded by `maxDepth` (default 6).
 */
export function walkFilesByExtension(
  roots: readonly string[],
  opts: WalkFilesOptions,
): WalkedFileEntry[] {
  const extLower = opts.ext.toLowerCase();
  const excludeLower = (opts.excludeExts ?? []).map((e) => e.toLowerCase());
  const maxDepth = opts.maxDepth ?? 6;
  const out: WalkedFileEntry[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const walk = (dir: string, depth: number): void => {
      if (depth > maxDepth) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith(extLower)) continue;
        if (excludeLower.some((ex) => lower.endsWith(ex))) continue;
        if (!seen.has(full)) {
          seen.add(full);
          out.push({ root, filePath: full, name: entry.name });
        }
      }
    };
    walk(root, 0);
  }

  return out;
}

// ── v2.6 Cooperative Main-Thread Scheduling (Zero-Frozen-Event-Loop Invariant) ─

/** Max directory entries (or files) processed before an unconditional `yieldToEventLoop()`. */
export const WALK_DIRS_PER_SLICE = 32;
/** Max loop items (files/sessions/messages) processed before an unconditional yield. */
export const LOOP_ITEMS_PER_SLICE = 16;
/** Wall-clock slice budget in ms: the slice is released as soon as it is exhausted. */
export const SLICE_BUDGET_MS = 8;

/**
 * Monotonic high-resolution clock for cooperative slicing. `performance.now()` is sub-millisecond
 * (Windows `Date.now()` granularity is 1–15 ms, which would miss an 8 ms budget entirely).
 */
export function nowMonotonicMs(): number {
  const perf = globalThis.performance;
  return perf && typeof perf.now === "function" ? perf.now() : Date.now();
}

/**
 * Hands the main thread back to the event loop (`setImmediate` runs after pending I/O callbacks, so
 * queued HTTP panel requests, timers and Electron UI IPC are serviced before the scan resumes).
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export interface SliceBudget {
  opsSinceYield: number;
  sliceStartMs: number;
}

export function createSliceBudget(): SliceBudget {
  return { opsSinceYield: 0, sliceStartMs: nowMonotonicMs() };
}

/**
 * Cooperative tick: yields when `opsPerSlice` items have been handled or the slice budget has been
 * exhausted, whichever comes first. Cheap on the fast path (two integer comparisons, no timers).
 */
export async function sliceTick(
  budget: SliceBudget,
  opsPerSlice: number = LOOP_ITEMS_PER_SLICE,
  budgetMs: number = SLICE_BUDGET_MS,
): Promise<void> {
  budget.opsSinceYield += 1;
  const elapsed = nowMonotonicMs() - budget.sliceStartMs;
  if (budget.opsSinceYield < opsPerSlice && elapsed < budgetMs) return;
  budget.opsSinceYield = 0;
  budget.sliceStartMs = nowMonotonicMs();
  await yieldToEventLoop();
}

/**
 * Async `statSync({ bigint: true })` equivalent (`fs/promises`), so a multi-thousand-file directory
 * sweep never issues a blocking NTFS metadata round-trip on the main thread.
 */
export async function statFileBigIntAsync(filePath: string): Promise<SafeFileStat | null> {
  try {
    const st = await statAsync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    const sizeNum = Number(st.size);
    const mtimeMs = Number(st.mtimeMs);
    return {
      size: Number.isSafeInteger(sizeNum) ? sizeNum : Math.trunc(sizeNum),
      sizeBigInt: st.size,
      mtimeNs: st.mtimeNs,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
    };
  } catch {
    return null;
  }
}

export interface WalkFilesAsyncOptions extends WalkFilesOptions {
  /** Directories per yield slice (default `WALK_DIRS_PER_SLICE` = 32). */
  readonly dirsPerSlice?: number;
  /** Wall-clock budget per slice in ms (default `SLICE_BUDGET_MS` = 8). */
  readonly sliceBudgetMs?: number;
}

/**
 * Fully async, cooperatively-yielding equivalent of `walkFilesByExtension`.
 *
 * Contract parity with the synchronous version: identical `(roots, { ext, excludeExts, maxDepth })`
 * semantics, identical absolute-path dedupe, identical depth bound. The only difference is that
 * every `readdir` is awaited and the walk hands control back to the event loop at least every
 * `dirsPerSlice` directories / `sliceBudgetMs` ms — the fix for the 6.8 s main-thread freeze.
 */
export async function walkFilesByExtensionAsync(
  roots: readonly string[],
  opts: WalkFilesAsyncOptions,
): Promise<WalkedFileEntry[]> {
  const extLower = opts.ext.toLowerCase();
  const excludeLower = (opts.excludeExts ?? []).map((e) => e.toLowerCase());
  const maxDepth = opts.maxDepth ?? 6;
  const dirsPerSlice = opts.dirsPerSlice ?? WALK_DIRS_PER_SLICE;
  const sliceBudgetMs = opts.sliceBudgetMs ?? SLICE_BUDGET_MS;
  const out: WalkedFileEntry[] = [];
  const seen = new Set<string>();
  const budget = createSliceBudget();

  for (const root of roots) {
    if (!existsSync(root)) continue;
    // Iterative DFS (explicit stack) so we never build a deep call chain across 3,000 directories.
    const stack: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: root, depth: 0 }];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.depth > maxDepth) continue;

      let entries;
      try {
        entries = await readdirAsync(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      const subdirs: Array<{ readonly dir: string; readonly depth: number }> = [];
      for (const entry of entries) {
        const full = join(current.dir, entry.name);
        if (entry.isDirectory()) {
          subdirs.push({ dir: full, depth: current.depth + 1 });
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith(extLower)) continue;
        if (excludeLower.some((ex) => lower.endsWith(ex))) continue;
        if (!seen.has(full)) {
          seen.add(full);
          out.push({ root, filePath: full, name: entry.name });
        }
      }
      // Push in reverse so `pop()` visits subdirectories in the synchronous depth-first order.
      for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]!);

      await sliceTick(budget, dirsPerSlice, sliceBudgetMs);
    }
  }

  return out;
}
