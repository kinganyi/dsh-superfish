/**
 * Real pending-response summary for the shell's 「超级肥鱼」 corner badge.
 *
 * The badge describes exactly the queue the user lands on when clicking it
 * (`她的进化` default 待拍板 bucket: ready proposals + high-risk approvals). It
 * deliberately does NOT read `overview.counts.pendingDecisions` (which also
 * counts brewing / snoozed / rate-limited / unrelated approvals) and never
 * counts brewing rows. Entries already handled or repeated are ignored too.
 *
 * Backend windows (storage/m4-decision-evolution-store.ts: ready LIMIT 60,
 * pending high-risk approvals LIMIT 30) mean a full window is only a lower
 * bound. When either window is full the badge shows the visible deduped count
 * with a "+" and the accessible name/title say "当前列出 N 条待回应，可能更多",
 * matching the evolution page's 60+ / 30+ semantics. Below both caps the count
 * is exact. The 99+ visual cap stays for compatibility.
 *
 * Data comes from the same shared `/evolution/inbox` SWR entry as the home
 * page — one cache source, no private polling loop and no legacy
 * `usePendingEvolutionSummary` hook.
 */
import { useMemo } from "react";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import type { EvolutionInboxDto } from "../../api.ts";

export const PENDING_BADGE_CAP = 99;
/** Mirrors storage/m4-decision-evolution-store.ts:741 (ready LIMIT 60). */
export const READY_WINDOW_LIMIT = 60;
/** Mirrors storage/m4-decision-evolution-store.ts:1804 (pending approvals LIMIT 30). */
export const APPROVAL_WINDOW_LIMIT = 30;

export interface PendingResponseSummary {
  /** Visible, unique, actionable rows in the triage queue the badge lands on. */
  readonly count: number;
  readonly proposalCount: number;
  readonly approvalCount: number;
  /** First pending ready proposal id (informational; the badge lands on the full queue). */
  readonly latestProposalId: string | null;
  /** True when a backend list window was hit; the true total may be larger than `count`. */
  readonly truncated: boolean;
  readonly readyWindowFull: boolean;
  readonly approvalWindowFull: boolean;
}

interface InboxListsLike {
  readonly ready?: readonly unknown[] | null;
  readonly highRiskApprovals?: readonly unknown[] | null;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isPendingProposal(item: unknown): item is { readonly proposalId: string } {
  if (!item || typeof item !== "object") return false;
  const record = item as { proposalId?: unknown; status?: unknown; readyState?: unknown };
  if (!nonEmptyString(record.proposalId)) return false;
  // Stale/optimistically kept handled rows must not be advertised as pending.
  if (typeof record.status === "string" && record.status !== "proposed") return false;
  if (typeof record.readyState === "string" && record.readyState !== "ready") return false;
  return true;
}

function isPendingApproval(item: unknown): item is { readonly approvalId: string } {
  if (!item || typeof item !== "object") return false;
  const record = item as { approvalId?: unknown; status?: unknown };
  if (!nonEmptyString(record.approvalId)) return false;
  if (typeof record.status === "string" && record.status !== "pending") return false;
  return true;
}

/**
 * Pure: count only unique actionable rows that belong to the visible pending
 * queue, and flag whether either backend window (60 ready / 30 approvals) was hit.
 */
export function summarizePendingResponses(inbox: InboxListsLike | null | undefined): PendingResponseSummary {
  const rawReady = Array.isArray(inbox?.ready) ? inbox!.ready : [];
  const rawApprovals = Array.isArray(inbox?.highRiskApprovals) ? inbox!.highRiskApprovals : [];
  const seenProposals = new Set<string>();
  const seenApprovals = new Set<string>();
  let proposalCount = 0;
  let approvalCount = 0;
  let latestProposalId: string | null = null;
  for (const item of rawReady) {
    if (!isPendingProposal(item)) continue;
    const id = nonEmptyString(item.proposalId);
    if (seenProposals.has(id)) continue;
    seenProposals.add(id);
    proposalCount += 1;
    if (latestProposalId === null) latestProposalId = id;
  }
  for (const item of rawApprovals) {
    if (!isPendingApproval(item)) continue;
    const id = nonEmptyString(item.approvalId);
    if (seenApprovals.has(id)) continue;
    seenApprovals.add(id);
    approvalCount += 1;
  }
  const readyWindowFull = rawReady.length >= READY_WINDOW_LIMIT;
  const approvalWindowFull = rawApprovals.length >= APPROVAL_WINDOW_LIMIT;
  return {
    count: proposalCount + approvalCount,
    proposalCount,
    approvalCount,
    latestProposalId,
    truncated: readyWindowFull || approvalWindowFull,
    readyWindowFull,
    approvalWindowFull,
  };
}

/**
 * Pure: compact visual label.
 * - below both windows: exact number, 99+ only above the legacy cap;
 * - window full: visible deduped count + "+", still capped to 99+ above 99.
 */
export function formatPendingBadgeCount(count: number, truncated = false): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  const whole = Math.floor(count);
  if (whole > PENDING_BADGE_CAP) return `${PENDING_BADGE_CAP}+`;
  return truncated ? `${whole}+` : String(whole);
}

/** Pure: accessible name; never claims an exact total once a window is full. */
export function pendingBadgeAriaLabel(count: number, truncated = false): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  const whole = Math.floor(count);
  return truncated
    ? `她的进化，当前列出 ${whole} 条待回应，可能更多`
    : `她的进化，${whole} 条待回应`;
}

/** Pure: hover title; explains the windowed list instead of claiming an exact total. */
export function pendingBadgeTitle(count: number, truncated = false): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  const whole = Math.floor(count);
  return truncated
    ? `当前列出 ${whole} 条待回应，可能更多（待拍板最多列出 ${READY_WINDOW_LIMIT} 条，高风险审批最多列出 ${APPROVAL_WINDOW_LIMIT} 条）；去她的进化处理`
    : `去她的进化处理 ${whole} 条待回应`;
}

/**
 * Shared-cache inbox summary. No timer: mutations invalidate the shared
 * `/evolution/inbox` entry, focus/visibility revalidates it, and the shell
 * refreshes when leaving 「她的进化」 after handling rows.
 */
export function usePendingResponseSummary(enabled = true): PendingResponseSummary & { readonly refresh: () => Promise<void> } {
  const query = useSwrSuperfish<EvolutionInboxDto>("/evolution/inbox", {
    enabled,
    staleTimeMs: 10_000,
    timeoutMs: 12_000,
    revalidateOnFocus: true,
  });
  const summary = useMemo(() => summarizePendingResponses(query.data), [query.data]);
  return { ...summary, refresh: query.refresh };
}
