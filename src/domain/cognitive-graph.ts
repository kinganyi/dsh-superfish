/**
 * Layer 2 Pure Domain — Dual-Brain Cognitive Graph & Memory Link Contracts
 * (`src/domain/cognitive-graph.ts`).
 *
 * Strictly zero host / sqlite / filesystem dependencies.
 * Aligns 1:1 with `memory/0005_v25_cognitive_graph.sql` (`mem_links.rel` & `vault_tag`).
 */

export const MEMORY_LINK_RELS = [
  "related",
  "supersedes",
  "derived_from",
  "contradicts",
  "part_of",
  "caused_by",
  "same_scope",
  "semantic",
  "provenance",
] as const;

export type MemoryLinkRel = (typeof MEMORY_LINK_RELS)[number];

const MEMORY_LINK_REL_SET: ReadonlySet<string> = new Set(MEMORY_LINK_RELS);

export function isValidMemoryLinkRel(rel: string): rel is MemoryLinkRel {
  return MEMORY_LINK_REL_SET.has(rel);
}

export interface MemoryLinkView {
  readonly linkId: string;
  readonly fromEntryId: string;
  readonly toEntryId: string;
  readonly rel: MemoryLinkRel;
  readonly weight: number;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface LinkMemoriesInput {
  readonly fromEntryId: string;
  readonly toEntryId: string;
  readonly rel: MemoryLinkRel;
  readonly weight?: number;
  readonly createdBy?: string;
}

export type LinkMemoriesResult =
  | {
      readonly ok: true;
      readonly created: boolean;
      readonly duplicate: boolean;
      readonly link: MemoryLinkView;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

export interface BuildMemoryLinksBatchInput {
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly maxSemanticPerEntry?: number;
}

export interface BuildMemoryLinksBatchResult {
  readonly entriesScanned: number;
  readonly createdTotal: number;
  readonly byRel: {
    readonly supersedes: number;
    readonly provenance: number;
    readonly semantic: number;
    readonly same_scope: number;
  };
  /**
   * Phase v2.7 (W3.3): how many `fish:<code>` legacy source refs were seen. They are NOT linked
   * (the original fish system is retired), but surfacing the count lets the panel explain why a
   * memory has no upstream provenance instead of silently showing "0 edges".
   */
  readonly legacyFishRefCount: number;
}

export interface VaultTagStatView {
  readonly tag: string;
  readonly count: number;
  readonly sources: readonly ("frontmatter" | "inline")[];
}

export interface VaultTagBackfillResult {
  readonly docsScanned: number;
  readonly tagsInserted: number;
}

export type BrainGraphDepth = 1 | 2 | 3 | "all";

export function normalizeBrainGraphDepth(
  raw: unknown,
  fallback: BrainGraphDepth = 1,
): BrainGraphDepth {
  if (raw === "all") return "all";
  if (raw === 1 || raw === "1") return 1;
  if (raw === 2 || raw === "2") return 2;
  if (raw === 3 || raw === "3") return 3;
  return fallback;
}

export type BrainGraphNodeKind = "vault_doc" | "function" | "memory";

export interface BrainGraphNode {
  readonly id: string;
  readonly label: string;
  readonly kind: BrainGraphNodeKind;
  readonly groupKey: string;
  readonly colorTag: string;
  readonly degree: number;
  readonly hop: number;
  readonly meta: Readonly<Record<string, unknown>>;
}

export interface BrainGraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly rel: string;
  readonly weight: number;
  readonly dashed: boolean;
}

export interface BrainGraphSide {
  readonly nodes: readonly BrainGraphNode[];
  readonly edges: readonly BrainGraphEdge[];
  readonly availableTags: readonly string[];
  readonly depth: BrainGraphDepth;
  readonly totalNodesInDb: number;
  readonly truncated: boolean;
}

export interface DualBrainGraphParams {
  readonly humanDepth?: BrainGraphDepth;
  readonly aiDepth?: BrainGraphDepth;
  readonly humanFocusId?: string | null;
  readonly aiFocusId?: string | null;
  readonly maxNodesPerSide?: number;
}

export interface DualBrainGraphView {
  readonly human: BrainGraphSide;
  readonly ai: BrainGraphSide;
  readonly stats: {
    readonly humanTotalDocs: number;
    readonly humanTotalLinks: number;
    readonly humanTotalTags: number;
    readonly aiTotalFunctions: number;
    readonly aiPublishedFunctions: number;
    readonly aiTotalMemories: number;
    readonly aiTotalLinks: number;
  };
}
