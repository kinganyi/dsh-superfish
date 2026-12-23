/**
 * Best-effort audit hook for the three auxiliary Companion model-call generators.
 *
 * Design constraints (Phase II P2 modelrun-ledger):
 *  - The observation point is only the return of `streamLlmText` inside a generator — never
 *    the helper itself, so the main chat attempt chain (which owns sf_companion_model_runs)
 *    is not double-counted.
 *  - Every outcome is recorded: timeout > aborted > error > ok.
 *  - Any audit failure is swallowed; the generator's normal return/throw/error code and the
 *    existing summary/record write path are untouched. No retry, no unhandled rejection.
 *  - The audit row carries ids, enums, timestamps and nullable token counters only. Provider
 *    error text, prompts, replies or reasoning are never passed here.
 */
import type {
  CompanionModelCallAuditEntry,
  CompanionModelCallErrorCode,
  CompanionModelCallFinishKind,
  CompanionModelCallOutcome,
  CompanionModelCallSourceKind,
} from "../domain/companion-model-call-audit.ts";
import {
  COMPANION_MODEL_CALL_FINISH_KINDS,
} from "../domain/companion-model-call-audit.ts";
import type { DomainResult } from "../domain/types.ts";
import type { DshLlmStreamUsage } from "./llm-runtime-helper.ts";

/** Structural seam accepted by the generators; CompanionModelCallAuditStore satisfies it. */
export interface CompanionModelCallAuditSink {
  record(entry: CompanionModelCallAuditEntry): DomainResult<{ readonly callId: string; readonly seq: number }>;
}

export interface CompanionModelCallAuditDraft {
  readonly sourceKind: CompanionModelCallSourceKind;
  readonly sourceId?: string | null;
  readonly threadId: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly durationMs: number | null;
  readonly outcome: CompanionModelCallOutcome;
  readonly finishKind?: string | null;
  readonly errorCode?: string | null;
  readonly usage?: DshLlmStreamUsage | null;
}

export interface CompanionModelCallReplyLike {
  readonly ok?: boolean;
  readonly finishKind?: string;
  readonly timedOut?: boolean;
  readonly threw?: boolean;
}

function normalizedFinishKind(value: unknown): CompanionModelCallFinishKind | null {
  return typeof value === "string" && (COMPANION_MODEL_CALL_FINISH_KINDS as readonly string[]).includes(value)
    ? value as CompanionModelCallFinishKind
    : null;
}

/**
 * Call-layer outcome classification, in the fixed priority order:
 * timeout -> aborted -> error -> ok. It does not look at summary/text validation; that
 * post-stream validation is reported separately by the generator as error/invalid_output.
 */
export function classifyCompanionModelCallOutcome(
  reply: CompanionModelCallReplyLike,
  signal: AbortSignal | undefined,
): CompanionModelCallOutcome {
  if (reply.timedOut === true) return "timeout";
  if (signal?.aborted === true || reply.finishKind === "aborted") return "aborted";
  if (reply.threw === true || reply.ok === false || reply.finishKind !== "stop") return "error";
  return "ok";
}

/** Closed error_code for a non-ok outcome; null for ok. Never copies errorMsg or exception text. */
export function companionModelCallErrorCode(
  outcome: CompanionModelCallOutcome,
  reply: CompanionModelCallReplyLike,
  invalidOutput = false,
): CompanionModelCallErrorCode | null {
  if (outcome === "ok") return null;
  if (outcome === "timeout") return "provider_timeout";
  if (outcome === "aborted") return "provider_aborted";
  if (invalidOutput) return "invalid_output";
  if (reply.threw === true) return "transport_error";
  if (reply.finishKind === "error") return "provider_error";
  return "unknown_error";
}

/** The only finish_kind values the schema allows; unknown becomes NULL. */
export function companionModelCallFinishKind(value: unknown): CompanionModelCallFinishKind | null {
  return normalizedFinishKind(value);
}

function usageNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Record one model call audit row best-effort and return its call_id (or null). Any sink
 * throw, DomainResult error or invalid input is swallowed — the caller's outcome is unchanged.
 * finished_at is derived from started_at + duration_ms (never a second wall-clock reading).
 */
export function recordCompanionModelCallAuditBestEffort(
  sink: CompanionModelCallAuditSink | null | undefined,
  draft: CompanionModelCallAuditDraft,
): string | null {
  if (!sink) return null;
  try {
    const durationMs = typeof draft.durationMs === "number" && Number.isFinite(draft.durationMs)
      ? Math.max(0, Math.round(draft.durationMs))
      : null;
    const startedMs = Date.parse(draft.startedAt);
    const finishedAt = durationMs !== null && Number.isFinite(startedMs)
      ? new Date(startedMs + durationMs).toISOString()
      : draft.startedAt;
    const usage = draft.usage ?? null;
    const result = sink.record({
      sourceKind: draft.sourceKind,
      sourceId: draft.sourceId ?? null,
      threadId: draft.threadId,
      provider: draft.provider,
      model: draft.model,
      startedAt: draft.startedAt,
      finishedAt,
      outcome: draft.outcome,
      finishKind: normalizedFinishKind(draft.finishKind),
      errorCode: (draft.errorCode ?? null) as CompanionModelCallErrorCode | null,
      inputTokens: usageNumber(usage?.inputTokens),
      outputTokens: usageNumber(usage?.outputTokens),
      cacheReadTokens: usageNumber(usage?.cacheReadTokens),
      cacheWriteTokens: usageNumber(usage?.cacheWriteTokens),
      reasoningTokens: usageNumber(usage?.reasoningTokens),
      durationMs,
      jobId: null,
    });
    return result.ok ? result.data.callId : null;
  } catch {
    return null;
  }
}
