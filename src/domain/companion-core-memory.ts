/**
 * Companion core memory contracts: the small, owner-approved standing core about the owner,
 * the relationship, explicit agreements, preferences and boundaries.
 *
 * Core memory is NOT episodic/fact memory. Facts and episodes stay in sf_companion_records /
 * FTS. Nothing in this module grants tool permission, model routing, memory scope, or an
 * operator identity, and there is no delete API: retired/rejected/withdrawn rows remain as
 * audit history. Approval is always an explicit owner action; a Companion may only propose.
 */

/** Closed category whitelist. Unknown categories are rejected by store and SQL CHECK. */
export const COMPANION_CORE_MEMORY_CATEGORIES = Object.freeze([
  "owner",
  "relationship",
  "agreement",
  "preference",
  "boundary",
] as const);

export type CompanionCoreMemoryCategory = (typeof COMPANION_CORE_MEMORY_CATEGORIES)[number];

/** Closed lifecycle. Terminal rows are immutable and can never be revived or deleted. */
export const COMPANION_CORE_MEMORY_STATUSES = Object.freeze([
  "active",
  "retired",
  "proposed",
  "rejected",
  "withdrawn",
] as const);

export type CompanionCoreMemoryStatus = (typeof COMPANION_CORE_MEMORY_STATUSES)[number];

export const COMPANION_CORE_MEMORY_AUTHOR_KINDS = Object.freeze([
  "owner",
  "companion_model",
] as const);

export type CompanionCoreMemoryAuthorKind = (typeof COMPANION_CORE_MEMORY_AUTHOR_KINDS)[number];

/**
 * Hard quotas. Text lengths are counted in Unicode code points (matching SQLite `length()`),
 * not UTF-16 code units: 500 code points per entry, 32 active entries, 6000 active text
 * code points, 16 pending proposals, 8 optional source refs of at most 160 code points each.
 */
export const COMPANION_CORE_MEMORY_LIMITS = Object.freeze({
  textMaxChars: 500,
  maxActiveEntries: 32,
  maxActiveTextChars: 6000,
  maxPendingProposals: 16,
  maxSourceRefs: 8,
  maxSourceRefChars: 160,
  maxDecisionNoteChars: 500,
  maxIdChars: 128,
  maxPageSize: 500,
  sourceRefsJsonMaxChars: 8192,
} as const);

/** Safe read model. `version` is a per-row optimistic token (starts at 1, +1 per legal edge). */
export interface CompanionCoreMemoryEntry {
  readonly id: string;
  readonly ownerId: string;
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  /** Optional opaque provenance strings reserved for a future dependency/forgetting DAG. */
  readonly sourceRefs: readonly string[];
  readonly authorKind: CompanionCoreMemoryAuthorKind;
  readonly proposedBy: string;
  /** Only the bound owner id may appear here; null until the owner creates/approves the entry. */
  readonly approvedBy: string | null;
  readonly status: CompanionCoreMemoryStatus;
  readonly version: number;
  /** Replacement chain: this row supersedes the previously active row, or null for a root. */
  readonly supersedesId: string | null;
  readonly decisionNote: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activatedAt: string | null;
  readonly retiredAt: string | null;
}

/** Ready-to-map shape for ContextAssembler's future `coreMemory` input (not wired here). */
export interface CompanionCoreMemoryContextItem {
  readonly id: string;
  readonly version: number;
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  readonly sourceRefs: readonly string[];
  readonly approvedBy: string;
  readonly activatedAt: string;
}

export interface CompanionCoreMemoryContext {
  /** Active rows only, deterministic order: category, createdAt, id. */
  readonly items: readonly CompanionCoreMemoryContextItem[];
  readonly totalChars: number;
}

export type CompanionCoreMemoryErrorCode =
  | "CORE_MEMORY_INVALID"
  | "CORE_MEMORY_FORBIDDEN"
  | "CORE_MEMORY_NOT_FOUND"
  | "CORE_MEMORY_CONFLICT"
  | "CORE_MEMORY_QUOTA_EXCEEDED"
  | "CORE_MEMORY_STORAGE_FAILED";

export class CompanionCoreMemoryError extends Error {
  readonly code: CompanionCoreMemoryErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionCoreMemoryErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CompanionCoreMemoryError";
    this.code = code;
    this.detail = detail;
  }
}

export function isCompanionCoreMemoryCategory(value: unknown): value is CompanionCoreMemoryCategory {
  return typeof value === "string"
    && (COMPANION_CORE_MEMORY_CATEGORIES as readonly string[]).includes(value);
}

export function isCompanionCoreMemoryStatus(value: unknown): value is CompanionCoreMemoryStatus {
  return typeof value === "string"
    && (COMPANION_CORE_MEMORY_STATUSES as readonly string[]).includes(value);
}
