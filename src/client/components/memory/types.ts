/**
 * Shared types for the「记忆与原话」scene components.
 * Five lens labels: 记忆 / 知识库 / 语料 / 关系图谱 / 密码与凭证.
 */
import type { ThemeMode } from "../../theme.ts";

export type { ThemeMode };

export type MemoryLensId = "memory" | "knowledge" | "corpus" | "graph" | "credentials";

/** Shell deep-link target for the memory workspace (contract 17 §4.3 / §5.3). */
export interface MemoryNavTarget {
  readonly lens: MemoryLensId;
  readonly docId?: string;
  readonly entryId?: string;
  readonly version?: number;
  readonly line?: number;
  readonly query?: string;
  readonly seq: number;
}

export interface MemoryLensTab {
  readonly id: MemoryLensId;
  readonly label: string;
}

export const MEMORY_LENS_TABS: readonly MemoryLensTab[] = Object.freeze([
  { id: "memory", label: "记忆" },
  { id: "knowledge", label: "知识库" },
  { id: "corpus", label: "语料" },
  { id: "graph", label: "关系图谱" },
  { id: "credentials", label: "密码与凭证" },
]);

/** Category is now the real backend `kind` label (dynamic), never a fixed sandbox trio. */
export type MemoryCategory = string;
export type MemoryCategoryFilter = string;

/** Kept only for backwards-compatible imports; the live UI derives chips from real data. */
export const MEMORY_CATEGORY_FILTERS: readonly string[] = Object.freeze(["全部"]);

export interface ContextSnippet {
  readonly speaker: string;
  readonly time: string;
  readonly text: string;
  readonly loc?: string;
}

export interface MemorySourceRef {
  readonly kind?: string;
  readonly id?: string;
  readonly [key: string]: unknown;
}

export interface MemoryItem {
  readonly id: string;
  readonly title: string;
  readonly category: MemoryCategory;
  readonly body: string;
  readonly quote: string;
  readonly quoteTime: string;
  readonly sourceLabel: string;
  readonly sessionName: string;
  readonly aiVisible: boolean;
  readonly archived: boolean;
  readonly tags: readonly string[];
  readonly contextBefore: readonly ContextSnippet[];
  readonly contextAfter: readonly ContextSnippet[];
  readonly originLabel: string;
  readonly kind?: string;
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly sourceRefs?: readonly MemorySourceRef[];
}

export type ProposalStatus = "pending" | "accepted" | "deferred";

export interface MemoryProposal {
  readonly id: string;
  readonly title: string;
  readonly sourceLabel: string;
  readonly summary: string;
  readonly evidenceQuotes: readonly string[];
  readonly status: ProposalStatus;
  readonly edited: boolean;
  readonly acceptedMemoryId?: string;
  readonly kind?: string;
  readonly proposedBy?: string;
  readonly evidenceLoaded?: boolean;
  readonly evidenceLoading?: boolean;
  readonly evidenceError?: string;
  readonly evidenceCount?: number;
  readonly snoozed?: boolean;
  readonly blockingReason?: string;
  readonly linkedFunction?: boolean;
}

export interface DocVersionEntry {
  readonly version: number;
  readonly timeLabel: string;
  readonly note: string;
  readonly contentSnapshot: string;
  readonly titleSnapshot?: string;
  readonly sha256?: string;
  readonly createdAt?: string;
  readonly current?: boolean;
}

export interface KnowledgeDoc {
  readonly id: string;
  readonly folderId: string;
  readonly title: string;
  readonly version: number;
  readonly content: string;
  /** Lossless edit body from `editBodyMarkdown`; the editor draft always uses this when present. */
  readonly editContent?: string;
  readonly canEdit?: boolean;
  readonly updatedLabel: string;
  readonly sourceLink: string;
  readonly figureAsset?: "artworkV1" | "artworkV2";
  readonly figureCaption?: string;
  readonly versions: readonly DocVersionEntry[];
  readonly unsavedNew?: boolean;
  readonly relPath?: string;
  readonly baseSha256?: string;
  readonly loaded?: boolean;
  readonly presence?: string;
  readonly brokenLinkCount?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface VaultFolder {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

/** Real corpus source is a host string; displayed through a friendly Chinese label. */
export type CorpusSource = string;

export const CORPUS_SOURCE_FILTERS: readonly string[] = Object.freeze(["全部"]);

export interface CorpusSegment {
  readonly id: string;
  readonly segmentId: number;
  readonly sessionId: string;
  readonly host: string;
  readonly volumeId: string;
  readonly source: string;
  readonly dateLabel: string;
  readonly time: string;
  readonly speaker: string;
  readonly sessionName: string;
  readonly text: string;
  readonly loc: string;
  readonly role: string;
}

export interface CorpusHit extends CorpusSegment {
  readonly snippet: string;
  readonly occurredAt: string;
}

export interface CorpusGroup {
  readonly sessionId: string;
  readonly host: string;
  readonly volumeId: string;
  readonly title: string;
  readonly sourceLabel: string;
  readonly hitCount: number;
  readonly hits: readonly CorpusHit[];
  readonly lastEventAt: string;
}

export type GraphNodeType = "memory" | "doc" | "folder" | "skill" | "pending" | "other";

export type GraphRelationFilter = "all" | "memory-doc" | "skill";

/** Which of the two star clusters a node or edge belongs to (`/n1/knowledge/graph` v3 `side`). */
export type GraphSide = "knowledge" | "memory";

export interface GraphNodeSpec {
  readonly id: string;
  readonly kind: GraphNodeType;
  readonly side?: GraphSide;
  readonly label: string;
  readonly fullLabel: string;
  readonly x: number;
  readonly y: number;
  readonly memoryId?: string;
  readonly docId?: string;
  readonly proposalId?: string;
  readonly pendingCheck?: boolean;
  readonly originSnippet: string;
  readonly subtitle?: string;
  readonly preview?: string;
  readonly readerRef?: string;
  readonly sourceRefs?: readonly string[];
  readonly tags?: readonly string[];
  readonly degree?: number;
  readonly layer?: number;
  readonly weight?: number;
  readonly clusterKey?: string;
}

export interface GraphEdgeSpec {
  readonly id: string;
  readonly side?: GraphSide;
  readonly from: string;
  readonly to: string;
  readonly kind: "distinct" | "rel";
  readonly dashed: boolean;
  readonly label: string;
  readonly rel: string;
  readonly weight?: number;
}

export interface GraphNeighbor {
  readonly id: string;
  readonly kind: GraphNodeType;
  readonly side?: GraphSide;
  readonly label: string;
  readonly rel: string;
}
