/**
 * Function scorecard — observed accumulation & utility scoring (`src/domain/function-scorecard.ts`).
 *
 * v2.7 A3/A4. Before this, `recordFunctionOutcome` only touched `failure_streak` / `status` and
 * `sf_function_ops`; `observed_json` was NEVER written by any code path (grep confirmed zero
 * `UPDATE … observed_json`) and `utility_json` was a literal `'{}'` written at INSERT and never
 * computed. The product promise「变强可对账」therefore had no technical carrier at all: a Function
 * could be drafted, predicted and published, but the "how did it actually do" half never landed.
 *
 * This module supplies the two missing pure pieces:
 *   1. `appendOutcome`   — fold one observed outcome into a bounded, append-only summary.
 *   2. `computeUtility`  — turn that summary into a transparent 0–1 score.
 *
 * Layer discipline: pure domain, zero I/O, zero clock reads (caller passes `at`), fully unit-testable.
 * The scoring rule is deliberately simple and explainable — a score nobody can explain is worse than
 * no score, because it invites tuning against the number instead of against reality.
 */

/** How many recent outcomes to retain. Enough to see a trend, bounded so the JSON stays small. */
export const OUTCOME_TRAIL_LIMIT = 20;

/** Below this sample count a utility score is withheld (`null`) rather than guessed. */
export const MIN_SAMPLES_FOR_SCORE = 3;

export interface ObservedOutcomeSample {
  /** ISO timestamp supplied by the caller (this layer never reads the clock). */
  readonly at: string;
  readonly success: boolean;
  /** Free-form note from the reporter; trimmed and length-capped. */
  readonly note: string;
}

export interface ObservedSummary {
  readonly samples: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly lastOutcomes: readonly ObservedOutcomeSample[];
  readonly lastObservedAt: string;
}

export interface UtilityScore {
  /** `null` means "not enough samples to judge" — explicitly NOT zero, which would read as bad. */
  readonly score: number | null;
  readonly successRate: number;
  readonly samples: number;
  /** Sample-count confidence in `(0, 1]`, so a 3-sample 100% does not outrank a 30-sample 95%. */
  readonly confidence: number;
  readonly minSamples: number;
  readonly computedAt: string;
  readonly formula: string;
}

const NOTE_MAX = 200;

function clampNote(note: unknown): string {
  const text = typeof note === "string" ? note.trim() : "";
  return text.length > NOTE_MAX ? text.slice(0, NOTE_MAX) : text;
}

/** Tolerant reader for a stored `observed_json` payload (legacy / empty / partially written). */
export function parseObservedSummary(raw: unknown): ObservedSummary | null {
  if (raw === null || raw === undefined || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const samples = Number(obj.samples ?? 0);
  if (!Number.isFinite(samples) || samples < 0) return null;
  const trail = Array.isArray(obj.lastOutcomes) ? obj.lastOutcomes : [];
  const lastOutcomes: ObservedOutcomeSample[] = [];
  for (const item of trail) {
    if (item === null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.at !== "string") continue;
    lastOutcomes.push({ at: rec.at, success: rec.success === true, note: clampNote(rec.note) });
  }
  const successCount = Number(obj.successCount ?? 0);
  const failureCount = Number(obj.failureCount ?? 0);
  return {
    samples: Math.trunc(samples),
    successCount: Number.isFinite(successCount) ? Math.trunc(successCount) : 0,
    failureCount: Number.isFinite(failureCount) ? Math.trunc(failureCount) : 0,
    lastOutcomes,
    lastObservedAt: typeof obj.lastObservedAt === "string" ? obj.lastObservedAt : "",
  };
}

/**
 * Fold one observed outcome into the summary.
 *
 * Monotonic by construction: `samples` only ever grows and the counters only ever increment, so a
 * concurrent re-read can never produce a summary that "loses" history. The trail is trimmed from the
 * FRONT (oldest first) so the newest outcomes survive.
 */
export function appendOutcome(
  previous: ObservedSummary | null,
  outcome: ObservedOutcomeSample,
  trailLimit: number = OUTCOME_TRAIL_LIMIT,
): ObservedSummary {
  const base: ObservedSummary = previous ?? {
    samples: 0,
    successCount: 0,
    failureCount: 0,
    lastOutcomes: [],
    lastObservedAt: "",
  };
  const limit = Math.max(1, Math.trunc(trailLimit));
  const trail = [...base.lastOutcomes, { at: outcome.at, success: outcome.success, note: clampNote(outcome.note) }];
  return {
    samples: base.samples + 1,
    successCount: base.successCount + (outcome.success ? 1 : 0),
    failureCount: base.failureCount + (outcome.success ? 0 : 1),
    lastOutcomes: trail.length > limit ? trail.slice(trail.length - limit) : trail,
    lastObservedAt: outcome.at,
  };
}

/**
 * Turn an observed summary into a utility score.
 *
 * `score = successRate × confidence`, where `confidence = min(1, samples / (2 × minSamples))`.
 * Rationale, stated plainly so nobody has to reverse-engineer it later:
 *   - 3/3 successes must not look better than 30/32; sample size has to temper the rate.
 *   - Below `minSamples` the score is withheld entirely (`null`) — reporting 1.0 off one lucky run is
 *     exactly the "自欺欺人的数字游戏" the product红线 forbids.
 *
 * The formula string is stored alongside the number so an auditor can always recompute it by hand.
 */
export function computeUtility(
  observed: ObservedSummary,
  options: { readonly computedAt: string; readonly minSamples?: number },
): UtilityScore {
  const minSamples = Math.max(1, Math.trunc(options.minSamples ?? MIN_SAMPLES_FOR_SCORE));
  const samples = observed.samples;
  const successRate = samples > 0 ? observed.successCount / samples : 0;
  const confidence = Math.min(1, samples / (2 * minSamples));
  const score = samples >= minSamples ? Number((successRate * confidence).toFixed(4)) : null;
  return {
    score,
    successRate: Number(successRate.toFixed(4)),
    samples,
    confidence: Number(confidence.toFixed(4)),
    minSamples,
    computedAt: options.computedAt,
    formula: "score = successRate × min(1, samples / (2 × minSamples))；samples < minSamples 时 score = null",
  };
}

/**
 * Compare a candidate revision against the live baseline for the no_regression gate.
 *
 * IMPORTANT (aligned with the frozen legacy authority): the baseline is the CURRENTLY LIVE revision,
 * never "the previous proposal". Comparing against the previous proposal would wave through a
 * candidate that improves on that proposal while still being worse than what users actually have —
 * a negative optimisation dressed as progress.
 *
 * Returns `null` when either side lacks enough samples, so the caller must report `not_run` instead
 * of inventing a verdict.
 */
export function compareNoRegression(params: {
  readonly candidate: ObservedSummary | null;
  readonly baseline: ObservedSummary | null;
  readonly baselineLocator: string;
  readonly minSamples?: number;
}): { readonly failed: number; readonly passed: number; readonly baseline: string } | null {
  const minSamples = Math.max(1, Math.trunc(params.minSamples ?? MIN_SAMPLES_FOR_SCORE));
  const { candidate, baseline } = params;
  if (candidate === null || baseline === null) return null;
  if (candidate.samples < minSamples || baseline.samples < minSamples) return null;
  const candidateRate = candidate.successCount / candidate.samples;
  const baselineRate = baseline.successCount / baseline.samples;
  // One synthetic regression case: "candidate must not be worse than the live baseline".
  return {
    failed: candidateRate < baselineRate ? 1 : 0,
    passed: candidateRate < baselineRate ? 0 : 1,
    baseline: params.baselineLocator,
  };
}
