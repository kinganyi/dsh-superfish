/**
 * Pure compare-summary math for the V3 → V4 "adoption tracking" view.
 *
 * Author claim never equals owner verification: `verifiedByOwner` comes only from the
 * annotation row updated by the explicit owner verdict route.
 */

import type { CompareSummary, CompareSummaryItem } from "./sample1-contract.ts";

export function buildCompareSummary(
  fromVersionLabel: string,
  toVersionLabel: string,
  items: readonly CompareSummaryItem[],
): CompareSummary {
  let declaredDoneCount = 0;
  let declaredOpenCount = 0;
  for (const item of items) {
    if (item.authorClaim === "declared_done") declaredDoneCount += 1;
    else declaredOpenCount += 1;
  }
  return {
    fromVersionLabel,
    toVersionLabel,
    items: items.map((item) => ({ ...item })),
    declaredDoneCount,
    declaredOpenCount,
  };
}

/** Next display label after the given labels: V1..V3 → V4; malformed labels → V{n+1}. */
export function nextVersionLabel(labels: readonly string[]): string {
  let max = 0;
  for (const label of labels) {
    const m = /^V(\d+)$/i.exec(label.trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return `V${Math.max(1, max + 1)}`;
}
