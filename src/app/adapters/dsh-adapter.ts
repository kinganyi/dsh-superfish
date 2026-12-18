/**
 * DSH Native Host Corpus Adapter (`src/app/adapters/dsh-adapter.ts`).
 *
 * Provides two cohesive capabilities:
 *  1. `extractDshLiveEvent(sessionMeta, event, options?)` — pure synchronous extractor
 *     for real-time `SessionRuntime` event capture (Phase 2B integration).
 *  2. `DshBackfillAdapter` — revision-gated incremental cold backfill over DSH 0.3.0
 *     `sessionPersistence` / `sessionQuery` weak-typed structural interfaces (zero
 *     `@deepseek-ai/*` imports).
 *
 * Strict DSH 0.3.0 invariants honored:
 *  - Skips inherited fork/side/rewind prefixes (`seq < inheritedEventCount`).
 *  - Reads strictly `[max(inheritedEventCount, lastSeqSeen + 1), persistedEventCount)`
 *    to avoid synthetic `interrupted` tail events.
 *  - Preserves original human `dialogue` (`user/message`, `assistant/message`) with
 *    `shadowed = 0` on compaction/replace; ONLY marks compacted/pruned `tool/result`
 *    entries in `shadowLocs`.
 *  - Prevents recursive ingestion of `superfish-analyst` sessions and any descendant
 *    subagents by tracing `parentSession` chains.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  formatToolSummaryText,
  type CorpusAdapterId,
  type CorpusChannelKind,
  type CorpusIngestMode,
  type CorpusSegmentInput,
  type CorpusSessionInput,
} from "../../domain/corpus-v3.ts";
import {
  DEFAULT_BATCH_SEGMENT_LIMIT,
  createSliceBudget,
  emptyScanResult,
  existingPathsOnly,
  extractErrorCode,
  isWithinMaxAge,
  normalizeTimestampIso,
  readNonEmptyStr,
  readNonNegInt,
  sliceTick,
  summarizeToolArgs,
  type CorpusAdapter,
  type CorpusAdapterConfig,
  type CorpusAdapterContext,
  type CorpusAdapterScanResult,
} from "./types.ts";

// ── Weak-Typed DSH 0.3.0 Structural Contracts (Zero `@deepseek-ai/*` Imports) ─

export interface DshSurfaceOpObjectLike {
  readonly op?: string;
  readonly kind?: string;
  readonly startSeq?: number;
  readonly endSeq?: number;
  readonly seqs?: readonly number[];
}

export type DshSurfaceOpLike = string | DshSurfaceOpObjectLike | null | undefined;

export interface DshSessionHeaderLike {
  readonly id?: string;
  readonly cwd?: string | null;
  readonly title?: string | null;
  readonly parentSession?: string | null;
  readonly parentSessionId?: string | null;
  readonly delegationDepth?: number;
  readonly inheritedEventCount?: number;
  readonly persistedEventCount?: number;
  readonly eventCount?: number;
  readonly agentPreset?: string | null;
  readonly origin?: string | null;
  readonly createdAt?: string | number | null;
  readonly updatedAt?: string | number | null;
  readonly extra?: Readonly<Record<string, unknown>> | null;
}

export interface DshSessionMetaLike {
  readonly sessionId: string;
  readonly cwd?: string | null;
  readonly title?: string | null;
  readonly parentSession?: string | null;
  readonly delegationDepth?: number;
  readonly inheritedEventCount?: number;
  readonly agentPreset?: string | null;
  readonly origin?: string | null;
  readonly projectId?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
  readonly createdAt?: string | null;
  readonly revision?: string | null;
}

export interface DshEventLike {
  readonly seq?: number;
  readonly type?: string;
  readonly timestamp?: unknown;
  readonly createdAt?: unknown;
  readonly occurredAt?: unknown;
  readonly turn?: number | null;
  readonly step?: number | null;
  readonly id?: string | null;
  readonly msgId?: string | null;
  readonly surfaceOp?: DshSurfaceOpLike;
  readonly data?: Record<string, unknown>;
}

export interface DshListedSessionLike {
  readonly id: string;
  readonly header?: DshSessionHeaderLike | null;
  readonly revision?: string | number | null;
  readonly persistedEventCount?: number;
  readonly filePath?: string;
}

export interface DshReadHandleLike {
  readonly header?: DshSessionHeaderLike | null;
  readonly persistedEventCount?: number;
  readonly eventCount?: number;
  readonly events?: readonly DshEventLike[];
  readEvents?(startSeq: number, endSeq?: number): Promise<readonly DshEventLike[]> | readonly DshEventLike[];
  getEvents?(startSeq?: number, endSeq?: number): Promise<readonly DshEventLike[]> | readonly DshEventLike[];
  close?(): Promise<void> | void;
}

export interface DshSessionPersistenceLike {
  list(): Promise<readonly DshListedSessionLike[]> | readonly DshListedSessionLike[];
  open?(
    sessionId: string,
    mode?: "read" | "write" | string,
  ): Promise<DshReadHandleLike | null | undefined> | DshReadHandleLike | null | undefined;
}

export interface DshObservedSessionLike {
  readonly header?: DshSessionHeaderLike | null;
  readonly persistedEventCount?: number;
  readonly eventCount?: number;
  readonly events?: readonly DshEventLike[];
  readEvents?(startSeq: number, endSeq?: number): Promise<readonly DshEventLike[]> | readonly DshEventLike[];
}

export interface DshSessionQueryLike {
  listSessions?(): Promise<readonly DshListedSessionLike[]> | readonly DshListedSessionLike[];
  observeSession?(
    sessionId: string,
    options?: { readonly projectionMode?: string },
  ): Promise<DshObservedSessionLike | null | undefined> | DshObservedSessionLike | null | undefined;
}

export interface DshToolCallMemo {
  readonly toolName: string;
  readonly args?: unknown;
}

export interface ExtractDshLiveEventOptions {
  readonly includeReasoning?: boolean;
  readonly includeToolSummaries?: boolean;
  readonly ingestMode?: CorpusIngestMode;
  /** Optional per-session callId -> tool metadata map shared across events. */
  readonly toolCallCache?: Map<string, DshToolCallMemo>;
  /**
   * Optional per-session set of `seq` values known to be `tool/result` events.
   * When present, `surfaceOp = { op: 'replace', startSeq, endSeq }` restricts
   * `shadowLocs` strictly to `tool/result` seqs so human `dialogue` stays searchable.
   */
  readonly toolResultSeqs?: Set<number>;
  /** Optional per-session set of `seq` values known to be original human dialogue. */
  readonly dialogueSeqs?: Set<number>;
}

export interface DshLiveExtractResult {
  readonly segments: readonly CorpusSegmentInput[];
  readonly shadowLocs: readonly string[];
  readonly replacedRange: { readonly startSeq: number; readonly endSeq: number } | null;
  readonly titleUpdate: string | null;
  readonly cwdUpdate: string | null;
  readonly skippedReason: string | null;
}

// ── Internal Extraction Helpers ──────────────────────────────────────────────

const ANALYST_PRESET_ID = "superfish-analyst";

function parseSurfaceOp(raw: DshSurfaceOpLike): {
  readonly op: "append" | "replace" | "other";
  readonly startSeq: number | null;
  readonly endSeq: number | null;
  readonly seqs: readonly number[];
} {
  if (raw == null) {
    return { op: "append", startSeq: null, endSeq: null, seqs: [] };
  }
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (norm === "" || norm === "append") {
      return { op: "append", startSeq: null, endSeq: null, seqs: [] };
    }
    if (norm === "replace") {
      return { op: "replace", startSeq: null, endSeq: null, seqs: [] };
    }
    return { op: "other", startSeq: null, endSeq: null, seqs: [] };
  }
  const opStr = String(raw.op ?? raw.kind ?? "append").trim().toLowerCase();
  const startSeq = readNonNegInt(raw.startSeq);
  const endSeq = readNonNegInt(raw.endSeq);
  const seqs: number[] = [];
  if (Array.isArray(raw.seqs)) {
    for (const s of raw.seqs) {
      const n = readNonNegInt(s);
      if (n !== null) seqs.push(n);
    }
  }
  if (opStr === "" || opStr === "append") {
    return { op: "append", startSeq, endSeq, seqs };
  }
  if (opStr === "replace") {
    return { op: "replace", startSeq, endSeq, seqs };
  }
  return { op: "other", startSeq, endSeq, seqs };
}

function formatAttachmentFold(counts: Map<string, number>): string {
  if (counts.size === 0) return "";
  const parts: string[] = [];
  for (const [kind, count] of counts.entries()) {
    parts.push(`〔附件:${kind}×${String(count)}〕`);
  }
  return parts.join(" ");
}

function extractUserMessageText(data: Record<string, unknown>): string {
  const texts: string[] = [];
  const attachmentCounts = new Map<string, number>();

  const bumpAttachment = (rawKind: unknown): void => {
    const kind = readNonEmptyStr(rawKind)?.toLowerCase() ?? "file";
    attachmentCounts.set(kind, (attachmentCounts.get(kind) ?? 0) + 1);
  };

  const rawContent = data.content;
  if (typeof rawContent === "string") {
    const t = rawContent.trim();
    if (t) texts.push(t);
  } else if (Array.isArray(rawContent)) {
    for (const item of rawContent) {
      if (typeof item === "string") {
        const t = item.trim();
        if (t) texts.push(t);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const part = item as Record<string, unknown>;
      const pType = String(part.type ?? "").trim().toLowerCase();
      if (pType === "text" || pType === "input_text" || pType === "output_text" || pType === "") {
        const t = readNonEmptyStr(part.text) ?? readNonEmptyStr(part.content);
        if (t) texts.push(t);
      } else {
        const mediaKind =
          pType === "image" || pType === "input_image" || pType === "image_url"
            ? "image"
            : pType === "file" || pType === "attachment" || pType === "document"
              ? readNonEmptyStr(part.kind) ?? "file"
              : pType;
        bumpAttachment(mediaKind);
      }
    }
  }

  if (texts.length === 0) {
    const fallbackText = readNonEmptyStr(data.text) ?? readNonEmptyStr(data.message);
    if (fallbackText) texts.push(fallbackText);
  }

  if (Array.isArray(data.attachments)) {
    for (const att of data.attachments) {
      if (att && typeof att === "object") {
        const rec = att as Record<string, unknown>;
        const kind =
          readNonEmptyStr(rec.kind)
          ?? readNonEmptyStr(rec.type)
          ?? (typeof rec.mimeType === "string" && rec.mimeType.startsWith("image/") ? "image" : "file");
        bumpAttachment(kind);
      } else {
        bumpAttachment("file");
      }
    }
  }

  const folded = formatAttachmentFold(attachmentCounts);
  if (folded) texts.push(folded);
  return texts.join("\n").trim();
}

function summarizeToolResultOutput(data: Record<string, unknown>, isError: boolean): string | null {
  const errMsg =
    readNonEmptyStr(data.errorMessage)
    ?? readNonEmptyStr(data.error)
    ?? (data.error && typeof data.error === "object"
      ? readNonEmptyStr((data.error as Record<string, unknown>).message)
      : null);
  if (errMsg) {
    return errMsg.slice(0, 100);
  }
  if (isError) {
    const brief = readNonEmptyStr(data.summary) ?? readNonEmptyStr(data.message);
    if (brief) return brief.slice(0, 100);
    return "tool_error";
  }
  const summary = readNonEmptyStr(data.summary);
  if (summary) return summary.slice(0, 100);
  return null;
}

/**
 * v2.6: parses a session metadata timestamp (`updatedAt` / `createdAt`) into epoch ms without the
 * `nowIso()` fallback of `normalizeTimestampIso` (a fallback of "now" would defeat every age check).
 * Returns `NaN` when the value is absent or unparseable.
 */
function toEpochMsOrNaN(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === "bigint" && raw > 0n) {
    const num = Number(raw);
    return Number.isFinite(num) ? (num < 1e11 ? num * 1000 : num) : Number.NaN;
  }
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : Number.NaN;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return Number.NaN;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num < 1e11 ? num * 1000 : num;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/**
 * v2.6 deterministic synthetic revision token for DSH sessions whose `sessionPersistence.list()`
 * entry carries no `revision` (the 986 production rows that were stuck at `revision_token = ''`).
 * Being deterministic, the second backfill round hits the plain O(1) token-equality skip instead of
 * re-decompressing the whole `.jsonl.zstd` history.
 *
 * Returns `""` when neither a persisted event count nor a timestamp is available: a constant token
 * would become a permanent false "unchanged" and silently stop ingesting that session.
 */
function buildSyntheticRevisionToken(
  persistedCount: number | null,
  updatedAtIso: string,
): string {
  if (persistedCount === null && !updatedAtIso) return "";
  return `cnt:${persistedCount === null ? "" : String(persistedCount)}:u:${updatedAtIso}`;
}

// ── 1. Pure Real-Time Event Extractor ────────────────────────────────────────

/**
 * Pure synchronous DSH 0.3.0 event extractor for real-time `SessionRuntime` ingestion
 * and `DshBackfillAdapter` replay.
 */
export function extractDshLiveEvent(
  sessionMeta: DshSessionMetaLike,
  event: DshEventLike,
  options: ExtractDshLiveEventOptions = {},
): DshLiveExtractResult {
  const sessionId = sessionMeta.sessionId.trim();
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const seq = readNonNegInt(event.seq);
  const inheritedCount = readNonNegInt(sessionMeta.inheritedEventCount) ?? 0;

  // Rule 1: Skip inherited fork/side/rewind prefix events
  if (seq !== null && inheritedCount > 0 && seq < inheritedCount) {
    return {
      segments: [],
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: null,
      cwdUpdate: null,
      skippedReason: "inherited_prefix",
    };
  }

  const eventType = typeof event.type === "string" ? event.type.trim() : "";
  const surface = parseSurfaceOp(event.surfaceOp ?? (data.surfaceOp as DshSurfaceOpLike));
  const includeReasoning = options.includeReasoning === true;
  const includeToolSummaries = options.includeToolSummaries !== false;
  const ingestMode: CorpusIngestMode = options.ingestMode ?? "live";
  const occurredAt = normalizeTimestampIso(
    event.occurredAt ?? event.timestamp ?? event.createdAt ?? data.timestamp ?? data.createdAt,
  );
  const loc = seq !== null ? `seq=${String(seq)}` : `evt=${readNonEmptyStr(event.id) ?? "0"}`;
  const msgId = readNonEmptyStr(event.msgId) ?? readNonEmptyStr(event.id) ?? readNonEmptyStr(data.id);
  const turn = readNonNegInt(event.turn) ?? readNonNegInt(data.turn);
  const step = readNonNegInt(event.step) ?? readNonNegInt(data.step);

  // Structural metadata updates
  if (eventType === "session/title") {
    return {
      segments: [],
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: readNonEmptyStr(data.title),
      cwdUpdate: null,
      skippedReason: null,
    };
  }
  if (eventType === "workspace-root/change" || eventType === "session/cwd") {
    return {
      segments: [],
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: null,
      cwdUpdate: readNonEmptyStr(data.cwd) ?? readNonEmptyStr(data.root) ?? readNonEmptyStr(data.path),
      skippedReason: null,
    };
  }

  // Handle `surfaceOp = { op: 'replace', startSeq, endSeq }` (compaction / tool prune)
  let shadowLocs: string[] = [];
  let replacedRange: { readonly startSeq: number; readonly endSeq: number } | null = null;
  if (surface.op === "replace") {
    const startSeq = surface.startSeq ?? readNonNegInt(data.startSeq);
    const endSeq = surface.endSeq ?? readNonNegInt(data.endSeq);
    if (startSeq !== null && endSeq !== null && endSeq >= startSeq) {
      replacedRange = { startSeq, endSeq };
      const targetIsExplicitToolPrune =
        eventType === "tool/result"
        || data.kind === "prune"
        || data.targetKind === "tool_result"
        || data.scope === "tool_results";

      // Bound loop to avoid pathological range DOS
      const clampedEnd = Math.min(endSeq, startSeq + 50_000);
      for (let s = startSeq; s <= clampedEnd; s += 1) {
        if (options.dialogueSeqs?.has(s)) {
          continue;
        }
        if (options.toolResultSeqs) {
          if (options.toolResultSeqs.has(s)) {
            shadowLocs.push(`seq=${String(s)}`);
          }
        } else if (targetIsExplicitToolPrune) {
          shadowLocs.push(`seq=${String(s)}`);
        }
      }
    } else if (surface.seqs.length > 0) {
      for (const s of surface.seqs) {
        if (options.dialogueSeqs?.has(s)) continue;
        if (options.toolResultSeqs) {
          if (options.toolResultSeqs.has(s)) {
            shadowLocs.push(`seq=${String(s)}`);
          }
        } else if (eventType === "tool/result" || data.kind === "prune") {
          shadowLocs.push(`seq=${String(s)}`);
        }
      }
    }

    // Replaced/compacted synthetic summary messages are NOT appended as raw human dialogue.
    return {
      segments: [],
      shadowLocs,
      replacedRange,
      titleUpdate: null,
      cwdUpdate: null,
      skippedReason: "surface_replace",
    };
  }

  if (surface.op !== "append") {
    return {
      segments: [],
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: null,
      cwdUpdate: null,
      skippedReason: "non_append_surface_op",
    };
  }

  const segments: CorpusSegmentInput[] = [];

  if (eventType === "user/message") {
    const sourceObj =
      data.source && typeof data.source === "object"
        ? (data.source as Record<string, unknown>)
        : null;
    const sourceKind = readNonEmptyStr(sourceObj?.kind)?.toLowerCase() ?? "";
    if (sourceKind !== "user" && sourceKind !== "schedule") {
      return {
        segments: [],
        shadowLocs: [],
        replacedRange: null,
        titleUpdate: null,
        cwdUpdate: null,
        skippedReason: `unsupported_user_source:${sourceKind || "none"}`,
      };
    }

    const text = extractUserMessageText(data);
    if (!text) {
      return {
        segments: [],
        shadowLocs: [],
        replacedRange: null,
        titleUpdate: null,
        cwdUpdate: null,
        skippedReason: "empty_user_message",
      };
    }

    if (seq !== null) {
      options.dialogueSeqs?.add(seq);
    }

    segments.push({
      host: "dsh",
      sessionId,
      loc,
      part: 0,
      role: "user",
      msgId,
      turn,
      step,
      occurredAt,
      text,
      shadowed: false,
      recordKind: "dialogue",
      sourceKind,
      ingestMode,
    });
    return {
      segments,
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: null,
      cwdUpdate: null,
      skippedReason: null,
    };
  }

  if (eventType === "assistant/message") {
    // DSH rc.4 wraps assistant messages. Correlate only library calls here;
    // neither their arguments nor previously uncollected text enter the memo.
    const nested = data.message as Record<string, unknown> | undefined;
    if (Array.isArray(nested?.content) && options.toolCallCache) {
      for (const part of nested.content) {
        if (part?.type !== "tool-call" || part.name !== "superfish_project_resource") continue;
        const id = readNonEmptyStr(part.id) ?? readNonEmptyStr(part.toolCallId);
        if (id) options.toolCallCache.set(id, { toolName: part.name });
      }
    }
    const rawContent = data.content;
    let partIdx = 0;

    if (typeof rawContent === "string") {
      const text = rawContent.trim();
      if (text) {
        if (seq !== null) options.dialogueSeqs?.add(seq);
        segments.push({
          host: "dsh",
          sessionId,
          loc,
          part: partIdx,
          role: "assistant",
          msgId,
          turn,
          step,
          occurredAt,
          text,
          shadowed: false,
          recordKind: "dialogue",
          sourceKind: "assistant",
          ingestMode,
        });
      }
    } else if (Array.isArray(rawContent)) {
      for (const item of rawContent) {
        if (typeof item === "string") {
          const text = item.trim();
          if (!text) continue;
          if (seq !== null) options.dialogueSeqs?.add(seq);
          segments.push({
            host: "dsh",
            sessionId,
            loc,
            part: partIdx,
            role: "assistant",
            msgId,
            turn,
            step,
            occurredAt,
            text,
            shadowed: false,
            recordKind: "dialogue",
            sourceKind: "assistant",
            ingestMode,
          });
          partIdx += 1;
          continue;
        }
        if (!item || typeof item !== "object") continue;
        const block = item as Record<string, unknown>;
        const bType = String(block.type ?? "").trim().toLowerCase();

        if (bType === "text" || bType === "output_text") {
          const text = readNonEmptyStr(block.text) ?? readNonEmptyStr(block.content);
          if (!text) continue;
          if (seq !== null) options.dialogueSeqs?.add(seq);
          segments.push({
            host: "dsh",
            sessionId,
            loc,
            part: partIdx,
            role: "assistant",
            msgId,
            turn,
            step,
            occurredAt,
            text,
            shadowed: false,
            recordKind: "dialogue",
            sourceKind: "assistant",
            ingestMode,
          });
          partIdx += 1;
          continue;
        }

        if (bType === "reasoning" || bType === "thinking") {
          if (!includeReasoning) continue;
          const text =
            readNonEmptyStr(block.text)
            ?? readNonEmptyStr(block.reasoning)
            ?? readNonEmptyStr(block.thinking);
          if (!text) continue;
          segments.push({
            host: "dsh",
            sessionId,
            loc,
            part: partIdx,
            role: "assistant",
            msgId,
            turn,
            step,
            occurredAt,
            text,
            shadowed: false,
            recordKind: "reasoning",
            sourceKind: "reasoning",
            ingestMode,
          });
          partIdx += 1;
          continue;
        }

        if (bType === "tool-call" || bType === "tool_call" || bType === "tool_use") {
          const callId =
            readNonEmptyStr(block.toolCallId)
            ?? readNonEmptyStr(block.callId)
            ?? readNonEmptyStr(block.id);
          const toolName =
            readNonEmptyStr(block.toolName)
            ?? readNonEmptyStr(block.name)
            ?? "unknown_tool";
          const args = block.input ?? block.args ?? block.arguments;
          if (callId && options.toolCallCache) {
            options.toolCallCache.set(callId, toolName === "superfish_project_resource" ? { toolName } : { toolName, args });
          }
        }
      }
    }

    return {
      segments,
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: null,
      cwdUpdate: null,
      skippedReason: segments.length === 0 ? "no_extractable_assistant_blocks" : null,
    };
  }

  if (eventType === "tool/result") {
    if (seq !== null) {
      options.toolResultSeqs?.add(seq);
    }
    if (!includeToolSummaries) {
      return {
        segments: [],
        shadowLocs: [],
        replacedRange: null,
        titleUpdate: null,
        cwdUpdate: null,
        skippedReason: "tool_summaries_disabled",
      };
    }

    const nested = data.message as Record<string, unknown> | undefined;
    const callId =
      readNonEmptyStr(data.toolCallId)
      ?? readNonEmptyStr(nested?.toolCallId)
      ?? readNonEmptyStr(data.callId)
      ?? readNonEmptyStr(data.id);
    const cached = callId ? options.toolCallCache?.get(callId) : undefined;
    const toolName =
      readNonEmptyStr(data.toolName)
      ?? readNonEmptyStr(data.name)
      ?? cached?.toolName
      ?? "unknown_tool";

    // Never summarize a library operation. The host's result can include a
    // revealed value and error summaries may echo a malformed argument. This
    // applies equally to live events and replay from the DSH session log.
    if (toolName === "superfish_project_resource" || cached?.toolName === "superfish_project_resource") {
      return {
        segments: [], shadowLocs: [], replacedRange: null, titleUpdate: null, cwdUpdate: null,
        skippedReason: "private_library_tool",
      };
    }

    const isError =
      data.isError === true
      || data.ok === false
      || readNonEmptyStr(data.status)?.toLowerCase() === "error"
      || readNonEmptyStr(data.status)?.toLowerCase() === "failed"
      || data.error != null;
    const toolStatus =
      readNonEmptyStr(data.status)
      ?? (isError ? "error" : "ok");
    const errorCode = isError
      ? extractErrorCode(data.error ?? data.result ?? data.output ?? data)
      : null;
    const { target, argsSummary } = summarizeToolArgs(data.args ?? data.input ?? cached?.args, 120);
    const resultSummary = summarizeToolResultOutput(data, isError);
    const durationMs =
      typeof data.durationMs === "number" && Number.isFinite(data.durationMs)
        ? data.durationMs
        : null;

    const summaryText = formatToolSummaryText({
      toolName,
      status: toolStatus,
      target,
      argsSummary,
      resultSummary,
      durationMs,
      errorCode,
    });

    segments.push({
      host: "dsh",
      sessionId,
      loc,
      part: 0,
      role: "tool",
      msgId,
      turn,
      step,
      occurredAt,
      text: summaryText,
      shadowed: false,
      recordKind: "tool_summary",
      sourceKind: "tool_result",
      toolName,
      toolStatus,
      ingestMode,
    });

    return {
      segments,
      shadowLocs: [],
      replacedRange: null,
      titleUpdate: null,
      cwdUpdate: null,
      skippedReason: null,
    };
  }

  return {
    segments: [],
    shadowLocs: [],
    replacedRange: null,
    titleUpdate: null,
    cwdUpdate: null,
    skippedReason: `ignored_event_type:${eventType || "unknown"}`,
  };
}

// ── 2. Revision-Gated Incremental Cold Backfill Adapter ──────────────────────

export interface DshBackfillAdapterOptions {
  readonly sessionPersistence?: DshSessionPersistenceLike | null;
  readonly sessionQuery?: DshSessionQueryLike | null;
}

export class DshBackfillAdapter implements CorpusAdapter {
  readonly id: CorpusAdapterId = "dsh";
  readonly displayName = "DSH Native Sessions";
  readonly channelKind: CorpusChannelKind = "host_native";

  private readonly sessionPersistence: DshSessionPersistenceLike | null;
  private readonly sessionQuery: DshSessionQueryLike | null;

  constructor(options: DshBackfillAdapterOptions = {}) {
    this.sessionPersistence = options.sessionPersistence ?? null;
    this.sessionQuery = options.sessionQuery ?? null;
  }

  detectPaths(config?: CorpusAdapterConfig): readonly string[] {
    const custom = config?.customPaths?.dsh;
    if (custom && custom.length > 0) {
      return existingPathsOnly(custom);
    }
    const base =
      readNonEmptyStr(config?.dshHome)
      ?? readNonEmptyStr(process.env.DSH_HOME)
      ?? join(homedir(), ".dsh");
    return existingPathsOnly([
      join(base, "sessions"),
      join(base, "storages"),
      base,
    ]);
  }

  private async listAllSessions(): Promise<readonly DshListedSessionLike[]> {
    if (this.sessionPersistence && typeof this.sessionPersistence.list === "function") {
      return await this.sessionPersistence.list();
    }
    if (this.sessionQuery && typeof this.sessionQuery.listSessions === "function") {
      return await this.sessionQuery.listSessions();
    }
    return [];
  }

  private async readSessionEventsRange(
    sessionId: string,
    startSeq: number,
    fallbackPersistedCount: number | null,
  ): Promise<{
    readonly events: readonly DshEventLike[];
    readonly persistedEventCount: number;
    readonly header: DshSessionHeaderLike | null;
  }> {
    if (this.sessionPersistence && typeof this.sessionPersistence.open === "function") {
      const handle = await this.sessionPersistence.open(sessionId, "read");
      if (handle) {
        try {
          const persistedCount =
            readNonNegInt(handle.persistedEventCount)
            ?? readNonNegInt(handle.header?.persistedEventCount)
            ?? readNonNegInt(handle.eventCount)
            ?? readNonNegInt(handle.header?.eventCount)
            ?? fallbackPersistedCount;

          let events: readonly DshEventLike[] = [];
          if (typeof handle.readEvents === "function") {
            events = await handle.readEvents(startSeq, persistedCount ?? undefined);
          } else if (typeof handle.getEvents === "function") {
            events = await handle.getEvents(startSeq, persistedCount ?? undefined);
          } else if (Array.isArray(handle.events)) {
            events = handle.events;
          }

          const effectiveCount =
            persistedCount !== null
              ? persistedCount
              : events.reduce((max, ev, idx) => Math.max(max, (readNonNegInt(ev.seq) ?? idx) + 1), 0);

          const filtered = events.filter((ev, idx) => {
            const s = readNonNegInt(ev.seq) ?? idx;
            return s >= startSeq && s < effectiveCount;
          });
          return {
            events: filtered,
            persistedEventCount: effectiveCount,
            header: handle.header ?? null,
          };
        } finally {
          try {
            await handle.close?.();
          } catch {
            // ignore close errors
          }
        }
      }
    }

    if (this.sessionQuery && typeof this.sessionQuery.observeSession === "function") {
      const obs = await this.sessionQuery.observeSession(sessionId, {
        projectionMode: "none",
      });
      if (obs) {
        const persistedCount =
          readNonNegInt(obs.persistedEventCount)
          ?? readNonNegInt(obs.header?.persistedEventCount)
          ?? readNonNegInt(obs.eventCount)
          ?? readNonNegInt(obs.header?.eventCount)
          ?? fallbackPersistedCount;

        let events: readonly DshEventLike[] = [];
        if (typeof obs.readEvents === "function") {
          events = await obs.readEvents(startSeq, persistedCount ?? undefined);
        } else if (Array.isArray(obs.events)) {
          events = obs.events;
        }

        const effectiveCount =
          persistedCount !== null
            ? persistedCount
            : events.reduce((max, ev, idx) => Math.max(max, (readNonNegInt(ev.seq) ?? idx) + 1), 0);

        const filtered = events.filter((ev, idx) => {
          const s = readNonNegInt(ev.seq) ?? idx;
          return s >= startSeq && s < effectiveCount;
        });
        return {
          events: filtered,
          persistedEventCount: effectiveCount,
          header: obs.header ?? null,
        };
      }
    }

    return { events: [], persistedEventCount: 0, header: null };
  }

  async scanIncremental(ctx: CorpusAdapterContext): Promise<CorpusAdapterScanResult> {
    const warnings: string[] = [];
    if (!this.sessionPersistence && !this.sessionQuery) {
      return emptyScanResult(this.id, [
        "DSH persistence/sessionQuery provider not attached; backfill skipped.",
      ]);
    }

    let listed: readonly DshListedSessionLike[];
    try {
      listed = await this.listAllSessions();
    } catch (err) {
      return emptyScanResult(this.id, [
        `DSH session list failed: ${err instanceof Error ? err.message : String(err)}`,
      ]);
    }

    const headerMap = new Map<string, DshSessionHeaderLike | null>();
    for (const item of listed) {
      if (item.id) headerMap.set(item.id, item.header ?? null);
    }

    // Trace `parentSession` ancestry to block analyst sessions AND any subagent descendants
    const isAnalystOrDescendant = (sessionId: string, header: DshSessionHeaderLike | null): boolean => {
      const visited = new Set<string>();
      let curId: string | null = sessionId;
      let curHeader: DshSessionHeaderLike | null = header;
      let depth = 0;

      while (curId && depth < 16 && !visited.has(curId)) {
        visited.add(curId);
        const preset = readNonEmptyStr(curHeader?.agentPreset);
        const parentId =
          readNonEmptyStr(curHeader?.parentSession)
          ?? readNonEmptyStr(curHeader?.parentSessionId);
        if (preset === ANALYST_PRESET_ID || ctx.isAnalystSession("dsh", curId, parentId)) {
          return true;
        }
        if (!parentId) break;
        curId = parentId;
        curHeader = headerMap.get(parentId) ?? null;
        depth += 1;
      }
      return false;
    };

    const batchLimit = Math.max(16, ctx.config.batchSegmentLimit ?? DEFAULT_BATCH_SEGMENT_LIMIT);
    let filesScanned = 0;
    let filesSkipped = 0;
    let sessionsTouched = 0;
    let segmentsEmitted = 0;
    let aborted = false;

    ctx.onProgress?.({
      adapterId: this.id,
      totalFiles: listed.length,
      processedFiles: 0,
      currentFile: null,
    });

    // v2.6 cooperative slice: yields every 16 sessions or 8 ms so ~1,000 unchanged sessions can
    // never occupy the event loop (the sibling file adapters yield on the same budget).
    const sessionSlice = createSliceBudget();
    const eventSlice = createSliceBudget();

    for (let idx = 0; idx < listed.length; idx += 1) {
      if (ctx.signal.aborted) {
        aborted = true;
        break;
      }
      await sliceTick(sessionSlice);

      const entry = listed[idx]!;
      const sessionId = readNonEmptyStr(entry.id);
      if (!sessionId) {
        filesSkipped += 1;
        continue;
      }

      const header = entry.header ?? null;
      if (ctx.isTombstoned("dsh", sessionId) || isAnalystOrDescendant(sessionId, header)) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: listed.length,
          processedFiles: idx + 1,
          currentFile: sessionId,
        });
        continue;
      }

      const rawRevision =
        entry.revision != null && String(entry.revision).trim().length > 0
          ? String(entry.revision).trim()
          : "";
      const entryRecord = entry as unknown as Record<string, unknown>;
      const persistedCount =
        readNonNegInt(entry.persistedEventCount)
        ?? readNonNegInt(header?.persistedEventCount)
        ?? readNonNegInt(header?.eventCount);
      const sessionUpdatedAtMs = toEpochMsOrNaN(
        header?.updatedAt
        ?? header?.createdAt
        ?? entryRecord.updatedAt
        ?? entryRecord.createdAt
        ?? null,
      );
      const sessionUpdatedAtIso = Number.isFinite(sessionUpdatedAtMs)
        ? new Date(sessionUpdatedAtMs).toISOString()
        : "";

      // v2.6: fall back to a deterministic synthesized token when the host supplies no `revision`,
      // so the plain O(1) token-equality skip below also covers the 986 legacy empty-token rows.
      const revisionToken = rawRevision
        || buildSyntheticRevisionToken(persistedCount, sessionUpdatedAtIso);
      const watermark = ctx.getWatermark("dsh", sessionId);

      // (1) O(1) revision skip when session has not changed
      if (watermark && revisionToken && watermark.revisionToken === revisionToken) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: listed.length,
          processedFiles: idx + 1,
          currentFile: sessionId,
        });
        continue;
      }

      // (2) v2.6 O(1) event-count watermark skip for revisions the host never supplies: the host's
      // persisted event count is authoritative, so `persistedCount <= eventsSeen` means "nothing new"
      // even when `revision_token` is empty in the DB (no `.jsonl.zstd` decompression at all).
      if (
        watermark
        && !rawRevision
        && persistedCount !== null
        && persistedCount <= watermark.eventsSeen
      ) {
        filesSkipped += 1;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: listed.length,
          processedFiles: idx + 1,
          currentFile: sessionId,
        });
        continue;
      }

      // (3) v2.6 `maxAgeDays` window: an out-of-window session with no evidence of growth must never
      // be opened. This is the definitive fix for the "re-decompress 2.01 GB of DSH history on every
      // round" loop.
      if (
        Number.isFinite(sessionUpdatedAtMs)
        && !isWithinMaxAge(sessionUpdatedAtMs, ctx.config.maxAgeDays)
      ) {
        const noEvidenceOfGrowth = persistedCount === null
          ? watermark === null
          : watermark === null || persistedCount <= watermark.eventsSeen;
        if (noEvidenceOfGrowth) {
          filesSkipped += 1;
          ctx.onProgress?.({
            adapterId: this.id,
            totalFiles: listed.length,
            processedFiles: idx + 1,
            currentFile: sessionId,
          });
          continue;
        }
      }

      const inheritedCount = readNonNegInt(header?.inheritedEventCount) ?? 0;
      const lastSeqSeen = watermark?.lastSeqSeen ?? null;
      const startSeq = Math.max(inheritedCount, lastSeqSeen !== null ? lastSeqSeen + 1 : 0);
      const fallbackPersistedCount = persistedCount;

      let readRes: {
        readonly events: readonly DshEventLike[];
        readonly persistedEventCount: number;
        readonly header: DshSessionHeaderLike | null;
      };
      try {
        readRes = await this.readSessionEventsRange(sessionId, startSeq, fallbackPersistedCount);
      } catch (err) {
        warnings.push(
          `DSH session ${sessionId} read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        filesSkipped += 1;
        continue;
      }

      filesScanned += 1;
      const effHeader = readRes.header ?? header;
      let currentTitle = readNonEmptyStr(effHeader?.title);
      let currentCwd = readNonEmptyStr(effHeader?.cwd);
      const parentSession =
        readNonEmptyStr(effHeader?.parentSession)
        ?? readNonEmptyStr(effHeader?.parentSessionId);
      const delegationDepth =
        readNonNegInt(effHeader?.delegationDepth) ?? (parentSession ? 1 : 0);
      const origin =
        readNonEmptyStr(effHeader?.origin) ?? (parentSession ? "subagent" : "main");
      const startedAt =
        effHeader?.createdAt != null ? normalizeTimestampIso(effHeader.createdAt) : null;

      const meta: DshSessionMetaLike = {
        sessionId,
        cwd: currentCwd,
        title: currentTitle,
        parentSession,
        delegationDepth,
        inheritedEventCount: readNonNegInt(effHeader?.inheritedEventCount) ?? inheritedCount,
        agentPreset: readNonEmptyStr(effHeader?.agentPreset),
        origin,
        createdAt: startedAt,
        revision: revisionToken,
      };

      const toolCallCache = new Map<string, DshToolCallMemo>();
      const toolResultSeqs = new Set<number>();
      const dialogueSeqs = new Set<number>();
      const pendingSegments: CorpusSegmentInput[] = [];
      const pendingShadowLocs = new Set<string>();

      let maxSeqProcessed = lastSeqSeen;
      let sessionEmittedAny = false;

      const buildSessionInput = (): CorpusSessionInput => ({
        host: "dsh",
        sessionId,
        title: currentTitle,
        cwd: currentCwd,
        projectId: ctx.resolveProjectIdByCwd(currentCwd),
        origin,
        parentSession,
        delegationDepth,
        startedAt,
        channelKind: "host_native",
        privacyTier: "owner_private",
        isAnalyst: false,
      });

      const flushChunk = async (finalChunk: boolean): Promise<void> => {
        if (pendingSegments.length === 0 && !finalChunk) return;
        const slice = pendingSegments.splice(0, pendingSegments.length);
        const batchResult = await ctx.emitBatch(
          {
            session: buildSessionInput(),
            segments: slice,
            source: {
              path: entry.filePath ?? `dsh://sessions/${sessionId}`,
              format: "dsh_v4_events",
              eventsSeen: readRes.persistedEventCount,
              status: "ok",
              sourceKey: sessionId,
              lastSeqSeen: maxSeqProcessed,
              revisionToken,
            },
            ingestMode: "file_scan",
          },
          "backfill",
        );
        segmentsEmitted += batchResult.inserted + batchResult.updated;
        if (slice.length > 0) sessionEmittedAny = true;
        ctx.onProgress?.({
          adapterId: this.id,
          totalFiles: listed.length,
          processedFiles: idx + 1,
          segmentsAdded: batchResult.inserted + batchResult.updated,
          currentFile: sessionId,
          sessionId,
        });
      };

      for (const ev of readRes.events) {
        if (ctx.signal.aborted) {
          aborted = true;
          break;
        }
        await sliceTick(eventSlice);
        const evSeq = readNonNegInt(ev.seq);
        if (evSeq !== null && (maxSeqProcessed === null || evSeq > maxSeqProcessed)) {
          maxSeqProcessed = evSeq;
        }
        const extracted = extractDshLiveEvent(meta, ev, {
          includeReasoning: ctx.config.includeReasoning,
          includeToolSummaries: ctx.config.includeToolSummaries,
          ingestMode: "file_scan",
          toolCallCache,
          toolResultSeqs,
          dialogueSeqs,
        });
        if (extracted.titleUpdate) currentTitle = extracted.titleUpdate;
        if (extracted.cwdUpdate) currentCwd = extracted.cwdUpdate;
        for (const loc of extracted.shadowLocs) pendingShadowLocs.add(loc);
        for (const seg of extracted.segments) pendingSegments.push(seg);

        if (pendingSegments.length >= batchLimit) {
          await flushChunk(false);
        }
      }

      if (aborted) break;

      if (
        pendingSegments.length > 0
        || (revisionToken && revisionToken !== watermark?.revisionToken)
        || (maxSeqProcessed !== null && maxSeqProcessed !== lastSeqSeen)
      ) {
        await flushChunk(true);
      }

      if (pendingShadowLocs.size > 0 && ctx.markSessionShadowed) {
        try {
          await ctx.markSessionShadowed("dsh", sessionId, [...pendingShadowLocs]);
        } catch (err) {
          warnings.push(
            `DSH markSessionShadowed(${sessionId}) failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (sessionEmittedAny) {
        sessionsTouched += 1;
      }
    }

    return {
      adapterId: this.id,
      filesScanned,
      filesSkipped,
      sessionsTouched,
      segmentsEmitted,
      degradedCount: 0,
      warnings,
      aborted,
    };
  }
}
