/**
 * Canonical failure reasons shared by the Agent Link drivers, the command tool and the
 * forwarding surface (host and client). Pure functions only: no imports, no I/O.
 *
 * Quota / usage-limit exhaustion gets one exact machine code (`quota-exceeded`) so it can
 * never be mistaken by substring classifiers (for example the binding-status classifier in
 * `agent-link-service.ts`, which looks for busy/archived/auth/offline fragments). Human
 * wording for the same condition lives in `quotaExceededMessage`.
 */

/** Canonical, exact reason reported for target-application quota/usage exhaustion. */
export const QUOTA_EXCEEDED_REASON = "quota-exceeded";

/** Short label surfaced next to a quota failure. */
export const QUOTA_EXCEEDED_LABEL = "额度已用尽";

/**
 * Explicit quota/usage-limit exhaustion phrases only. A bare `429` or a plain `rate limit`
 * is a temporary throttle that may recover on its own and is deliberately NOT matched.
 */
const QUOTA_LIMIT_PATTERNS: readonly RegExp[] = [
  /usage\s+limit/i,
  /hit\s+your\s+usage\s+limit/i,
  /exceeded\s+(?:your\s+)?(?:current\s+)?quota/i,
  /insufficient[_\s-]*quota/i,
  /quota\s+(?:exceeded|exhausted|limit)/i,
  /额度(?:已)?(?:用尽|耗尽|不足|上限)/,
  /用量上限/,
  /配额(?:已)?(?:用尽|耗尽|不足)/,
];

/**
 * True only when the text explicitly says the quota / usage limit is exhausted. Rates such
 * as "rate limit exceeded, retry in 1s" or "429 Too Many Requests" are not quota exhaustion.
 */
export function isQuotaLimitText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const value = text.trim();
  if (value.length === 0) return false;
  return QUOTA_LIMIT_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * True for the canonical `quota-exceeded` code (also with a trailing `:` / `：` detail), and
 * as a compatibility fallback for raw quota wording already embedded in a reason string
 * (for example a historical `turn-failed: ... usage limit ...`).
 */
export function isQuotaExceededReason(reason: unknown): boolean {
  if (typeof reason !== "string") return false;
  const normalized = reason.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (
    normalized === QUOTA_EXCEEDED_REASON
    || normalized.startsWith(`${QUOTA_EXCEEDED_REASON}:`)
    || normalized.startsWith(`${QUOTA_EXCEEDED_REASON}：`)
  ) {
    return true;
  }
  return isQuotaLimitText(reason);
}

export type QuotaExceededMessageVariant = "command-rejected" | "command-uncertain" | "forward";

const QUOTA_EXCEEDED_MESSAGES: Readonly<Record<QuotaExceededMessageVariant, string>> = {
  "command-rejected": "目标应用额度已用尽，本次消息未执行成功。请等额度重置后再发送，不要自动重试或改投其它目标。",
  "command-uncertain": "检测到额度不足或配额耗尽迹象，且本次发送结果未确认。请勿自动重试或改投，请先核实目标会话是否已接收及额度重置时间。",
  forward: "目标应用额度已用尽，请等额度重置后再试；系统不会自动重发或改投。",
};

/** User-facing Chinese wording for quota exhaustion, one variant per surface. */
export function quotaExceededMessage(variant: QuotaExceededMessageVariant = "command-rejected"): string {
  return QUOTA_EXCEEDED_MESSAGES[variant] ?? QUOTA_EXCEEDED_MESSAGES["command-rejected"];
}
