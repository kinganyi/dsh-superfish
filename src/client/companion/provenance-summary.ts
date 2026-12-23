/**
 * Pure display helpers for the Companion provenance panel.
 *
 * Everything here is metadata-only: node kind labels, a defensive node picker (drops any
 * unknown field a tainted server might attach), and the "if forgotten now" bucket inference.
 * The inference is only a suggestion based on existing provenance links — never evidence,
 * never a promise about the real forgetting result.
 */
import type { CompanionProvenanceNodeKind } from "./provenance-client.ts";

export const PROVENANCE_KIND_LABEL: Readonly<Record<string, string>> = {
  record: "记录",
  message: "消息",
  thread_summary: "摘要",
  core_memory: "核心记忆",
  self_revision: "自我修订",
  summary_candidate: "摘要候选",
  self_suggestion: "自我修订建议",
};

/** The six source kinds used for byKind counts (record itself is the seed, not a source). */
export const PROVENANCE_SOURCE_KINDS: readonly CompanionProvenanceNodeKind[] = [
  "message", "thread_summary", "core_memory", "self_revision", "summary_candidate", "self_suggestion",
];

export function provenanceKindLabel(kind: string | null | undefined): string {
  return (kind && PROVENANCE_KIND_LABEL[kind]) || "其他类型";
}

export const PROVENANCE_IMPACT_BUCKETS = [
  "core_memory_active",
  "core_memory_proposed",
  "thread_summary_active",
  "self_revision_active",
  "summary_candidate_pending",
  "self_suggestion_pending",
] as const;

export type ProvenanceImpactBucket = (typeof PROVENANCE_IMPACT_BUCKETS)[number];

export const PROVENANCE_IMPACT_LABEL: Readonly<Record<ProvenanceImpactBucket, string>> = {
  core_memory_active: "生效中的核心记忆可能退出回答",
  core_memory_proposed: "待审核心记忆提案可能被驳回",
  thread_summary_active: "生效中的对话摘要可能失效",
  self_revision_active: "生效中的自我修订可能被记污点",
  summary_candidate_pending: "待审摘要候选可能作废",
  self_suggestion_pending: "待审自我修订建议可能作废",
};

/** The only kind+status pairs that suggest a possible forgetting impact. */
export function provenanceImpactBucket(kind: string, status: string | null): ProvenanceImpactBucket | null {
  if (kind === "core_memory" && status === "active") return "core_memory_active";
  if (kind === "core_memory" && status === "proposed") return "core_memory_proposed";
  if (kind === "thread_summary" && status === "active") return "thread_summary_active";
  if (kind === "self_revision" && status === "active") return "self_revision_active";
  if (kind === "summary_candidate" && status === "pending") return "summary_candidate_pending";
  if (kind === "self_suggestion" && status === "pending") return "self_suggestion_pending";
  return null;
}

export interface ProvenanceNodeView {
  readonly kind: string;
  readonly id: string;
  readonly status: string | null;
  readonly via: string;
}

/** Copy only the four whitelisted node fields; unknown/extra fields never survive this picker. */
export function pickProvenanceNode(raw: unknown): ProvenanceNodeView | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.kind !== "string" || typeof row.id !== "string" || row.id.length === 0) return null;
  return {
    kind: row.kind,
    id: row.id,
    status: typeof row.status === "string" ? row.status : null,
    via: typeof row.via === "string" ? row.via : "",
  };
}

export interface ProvenanceImpactGroup {
  readonly bucket: ProvenanceImpactBucket;
  readonly label: string;
  readonly count: number;
  readonly ids: readonly string[];
}

export interface ProvenanceImpactSummary {
  readonly groups: readonly ProvenanceImpactGroup[];
  readonly total: number;
  readonly unmapped: number;
}

/**
 * Infer possible forgetting impact from node kind+status only.
 * Not a causal explanation and not a promise: callers must show "可能…以实际为准".
 */
export function summarizeProvenanceImpact(rawNodes: readonly unknown[]): ProvenanceImpactSummary {
  const byBucket = new Map<ProvenanceImpactBucket, string[]>();
  let unmapped = 0;
  const list = Array.isArray(rawNodes) ? rawNodes : [];
  for (const raw of list) {
    const node = pickProvenanceNode(raw);
    if (!node) continue;
    const bucket = provenanceImpactBucket(node.kind, node.status);
    if (!bucket) { unmapped += 1; continue; }
    const bucketIds = byBucket.get(bucket);
    if (bucketIds) bucketIds.push(node.id);
    else byBucket.set(bucket, [node.id]);
  }
  const groups = PROVENANCE_IMPACT_BUCKETS.filter((bucket) => byBucket.has(bucket)).map((bucket) => {
    const ids = byBucket.get(bucket) ?? [];
    return { bucket, label: PROVENANCE_IMPACT_LABEL[bucket], count: ids.length, ids };
  });
  return { groups, total: groups.reduce((sum, group) => sum + group.count, 0), unmapped };
}
