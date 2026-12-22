/**
 * Companion automatic thread-summary owner policy contracts (control migration 0035 / v35).
 *
 * This is a deliberately small owner-owned policy: a boolean opt-in plus two numeric thresholds.
 * It stores no conversation text, summary prose, model arguments, credentials or owner-supplied
 * identifiers. The default when no policy row exists is DISABLED at version 0 with
 * minNewMessages=8 and cooldownSeconds=300. Nothing in the store or scheduler enables itself.
 */
export const COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS = Object.freeze({
  enabled: false,
  minNewMessages: 8,
  cooldownSeconds: 300,
  version: 0,
} as const);

export const COMPANION_SUMMARY_AUTO_POLICY_LIMITS = Object.freeze({
  minNewMessages: Object.freeze({ min: 1, max: 50, default: 8 }),
  cooldownSeconds: Object.freeze({ min: 30, max: 86_400, default: 300 }),
} as const);

export interface CompanionSummaryAutoPolicy {
  readonly enabled: boolean;
  readonly minNewMessages: number;
  readonly cooldownSeconds: number;
  /** Optimistic concurrency token; 0 while no owner row exists (defaults only). */
  readonly version: number;
  /** Present only when an owner policy row has actually been stored. */
  readonly updatedAt?: string;
}

export type CompanionSummaryAutoPolicyErrorCode =
  | "POLICY_INVALID"
  | "POLICY_CONFLICT"
  | "POLICY_STORAGE_FAILED";

const POLICY_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  POLICY_INVALID: "自动摘要策略无效。",
  POLICY_CONFLICT: "自动摘要策略已变化，请刷新后重试。",
  POLICY_STORAGE_FAILED: "自动摘要策略保存失败，请稍后重试。",
  COMPANION_SUMMARY_AUTO_POLICY_DISABLED: "自动摘要策略功能未启用。",
  COMPANION_SUMMARY_AUTO_POLICY_ERROR: "此次自动摘要策略操作未完成，请稍后重试。",
});

/** Fixed, content-free message for a policy error code; raw storage/input detail never passes through. */
export function companionSummaryAutoPolicyErrorMessage(code: string): string {
  return POLICY_ERROR_MESSAGES[code] ?? POLICY_ERROR_MESSAGES.COMPANION_SUMMARY_AUTO_POLICY_ERROR!;
}

export function companionSummaryAutoPolicyErrorStatus(code: string): number {
  switch (code) {
    case "POLICY_INVALID":
      return 400;
    case "POLICY_CONFLICT":
      return 409;
    case "COMPANION_SUMMARY_AUTO_POLICY_DISABLED":
      return 404;
    default:
      return 500;
  }
}

export class CompanionSummaryAutoPolicyError extends Error {
  readonly code: CompanionSummaryAutoPolicyErrorCode;

  constructor(code: CompanionSummaryAutoPolicyErrorCode, message?: string) {
    super(message ?? companionSummaryAutoPolicyErrorMessage(code));
    this.name = "CompanionSummaryAutoPolicyError";
    this.code = code;
  }
}
