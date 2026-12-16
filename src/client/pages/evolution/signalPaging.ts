/**
 * Pure paging plan for the evolution signals 「全部」 view
 * (`src/client/pages/evolution/signalPaging.ts`).
 *
 * The server endpoint pages all distilled signals (max limit 100). When the Owner selects a
 * kind filter, the client drains every remaining page before declaring that kind empty.
 */

export const SIGNALS_PAGE_LIMIT = 100;
/** Safety cap for one automatic filter drain: 40 * 100 = 4000 signals. */
export const SIGNALS_FILTER_DRAIN_MAX_PAGES = 40;

export const KNOWN_SIGNAL_KINDS: readonly string[] = [
  "edit_diff",
  "reject_reason",
  "snooze",
  "case_tag",
  "outcome_ack",
];

export interface SignalFilterDrainInput {
  readonly mode: "recent" | "all";
  readonly filter: string;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly draining: boolean;
  readonly failed: boolean;
  readonly stopped: boolean;
}

export interface SignalFilterDrainPlan {
  readonly drain: boolean;
  readonly limit: number;
  readonly maxPages: number;
}

export function planSignalFilterDrain(input: SignalFilterDrainInput): SignalFilterDrainPlan {
  const drain =
    input.mode === "all"
    && input.filter !== "all"
    && input.hasMore === true
    && !input.loading
    && !input.draining
    && !input.failed
    && !input.stopped;
  return { drain, limit: SIGNALS_PAGE_LIMIT, maxPages: SIGNALS_FILTER_DRAIN_MAX_PAGES };
}

/** Always offer every known signal kind (plus any unknown kind returned by the host). */
export function collectSignalFilterKinds<T extends { readonly kind: string }>(
  list: readonly T[],
): readonly string[] {
  const out: string[] = [...KNOWN_SIGNAL_KINDS];
  for (const signal of list) {
    if (signal.kind && !out.includes(signal.kind)) out.push(signal.kind);
  }
  return out;
}
