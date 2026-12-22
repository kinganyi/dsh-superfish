/**
 * Companion model call audit — shared vocabulary for the append-only
 * `sf_companion_model_call_audit` ledger (control migration 0041 / v56).
 *
 * One row = one auxiliary Companion model call that actually reached `streamLlmText`
 * (summary_manual | summary_auto | candidate_extract | self_suggest). The ledger stores only
 * ids, fixed enums, timestamps and nullable token counters — never prompt, message, summary
 * text, reasoning, raw error text, stack, path or API key. It is an accounting side ledger,
 * not a success record and not an attempt ledger.
 */

export const COMPANION_MODEL_CALL_SOURCE_KINDS = [
  "summary_manual",
  "summary_auto",
  "candidate_extract",
  "self_suggest",
] as const;
export type CompanionModelCallSourceKind = (typeof COMPANION_MODEL_CALL_SOURCE_KINDS)[number];

export const COMPANION_MODEL_CALL_OUTCOMES = ["ok", "error", "aborted", "timeout"] as const;
export type CompanionModelCallOutcome = (typeof COMPANION_MODEL_CALL_OUTCOMES)[number];

export const COMPANION_MODEL_CALL_FINISH_KINDS = [
  "stop",
  "tool-calls",
  "max-tokens",
  "aborted",
  "error",
] as const;
export type CompanionModelCallFinishKind = (typeof COMPANION_MODEL_CALL_FINISH_KINDS)[number];

export const COMPANION_MODEL_CALL_ERROR_CODES = [
  "provider_error",
  "provider_timeout",
  "provider_aborted",
  "transport_error",
  "invalid_output",
  "unknown_error",
] as const;
export type CompanionModelCallErrorCode = (typeof COMPANION_MODEL_CALL_ERROR_CODES)[number];

/** Per-owner retention cap enforced inside CompanionModelCallAuditStore.record(). */
export const COMPANION_MODEL_CALL_AUDIT_MAX_ROWS_PER_OWNER = 10_000;
/** Canonical call id prefix; this is the value written to sf_companion_thread_summaries.model_run_id. */
export const COMPANION_MODEL_CALL_AUDIT_ID_PREFIX = "mca_";

/** Decoded audit row (owner-filtered; never includes the internal owner id). */
export interface CompanionModelCallAuditRecord {
  readonly seq: number;
  readonly callId: string;
  readonly sourceKind: CompanionModelCallSourceKind;
  readonly sourceId: string | null;
  readonly threadId: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly outcome: CompanionModelCallOutcome;
  readonly finishKind: CompanionModelCallFinishKind | null;
  readonly errorCode: CompanionModelCallErrorCode | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly durationMs: number | null;
  readonly jobId: string | null;
  readonly recordedAt: string;
}

/** The only accepted append input: ids/enums/counts/times, never any prose. */
export interface CompanionModelCallAuditEntry {
  readonly sourceKind: CompanionModelCallSourceKind;
  readonly sourceId?: string | null;
  readonly threadId: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly outcome: CompanionModelCallOutcome;
  readonly finishKind?: CompanionModelCallFinishKind | null;
  readonly errorCode?: CompanionModelCallErrorCode | null;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly durationMs?: number | null;
  readonly jobId?: string | null;
}

export interface CompanionModelCallAuditFilter {
  readonly sourceKind?: CompanionModelCallSourceKind;
  readonly threadId?: string;
  readonly outcome?: CompanionModelCallOutcome;
}
