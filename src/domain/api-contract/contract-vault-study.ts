/**
 * Phase 0 v1 frozen contract — Vault Study & Incremental Analysis Metadata (WP2).
 *
 * Sources:
 * - HF-VAULTMETA-1 (`HF-后端契约核实报告.md` §4):
 *   - `sf_vault_doc_meta` lives in **control.sqlite** (NOT memory.sqlite; corrects `02` D4.6 wording).
 *   - Shipped DDL (`control/0002_v22_project_governance.sql`) has 5 columns:
 *     `doc_id PK / category NOT NULL DEFAULT '未分类' / summary NOT NULL DEFAULT '' / analyzed_batch_id TEXT NULL / updated_at NOT NULL`.
 *   - Legacy skip predicate in `pullNextAnalysisBatch` is pure `doc_id` existence in `analyzedSet`
 *     (plus `claimedDocSet` in `sf_analysis_batch_items` with `status='claimed'`); it has NO
 *     `content_hash` comparison. Editing paths (`editVaultDoc`, `syncVaultDocFromDiskBuffer`)
 *     invalidate by `DELETE FROM sf_vault_doc_meta`, but `ingestVaultBatch` overwrite path does
 *     NOT invalidate — so a hash-aware contract is required for 3.0.
 * - `02` D4.5–D4.6 and D7.3: vault study versions, restore, relink, save-from-artifact DTOs and
 *   `vault_import_batches.source_kind` CHECK (`memory/0001_v21_memory.sql`).
 *
 * Target v3 metadata carries `contentSha256` so WP2's migration + skip predicate can compare
 * analyzed hash with current body hash and never silently skip human-edited content.
 */

export const CONTRACT_VAULT_STUDY_SCHEMA_VERSION = 1 as const;

export const VAULT_DOC_META_TABLE = "sf_vault_doc_meta" as const;
export const VAULT_DOC_META_DATABASE = "control" as const;
export const VAULT_DOC_META_CURRENT_COLUMNS = [
  "doc_id",
  "category",
  "summary",
  "analyzed_batch_id",
  "updated_at",
] as const;

export const VAULT_IMPORT_SOURCE_KINDS = ["feishu", "markdown", "folder", "ai_ingest"] as const;
export type VaultImportSourceKind = (typeof VAULT_IMPORT_SOURCE_KINDS)[number];

/** The only two `sourceKind` values cold-start pipelines are allowed to pass to `ingestVaultBatch`. */
export const ONBOARDING_VAULT_SOURCE_KINDS = ["folder", "ai_ingest"] as const;
export type OnboardingVaultSourceKind = (typeof ONBOARDING_VAULT_SOURCE_KINDS)[number];

/** Policy when an existing meta row predates the `contentSha256` migration (hash is `null`). */
export const LEGACY_VAULT_META_HASH_POLICIES = ["reanalyze", "skip_by_presence"] as const;
export type LegacyVaultMetaHashPolicy = (typeof LEGACY_VAULT_META_HASH_POLICIES)[number];

export const VAULT_STUDY_API_PREFIX = "/vault" as const;

/**
 * Metadata DTO including `contentSha256` (`content_sha256` column added by WP2 migration).
 * Key is always present: `string` on post-migration writes, `null` only when projecting a legacy
 * 5-column row that has no stored hash. Never fake a hash to force a skip.
 */
export interface VaultDocAnalysisMetaDto {
  readonly docId: string;
  readonly category: string;
  readonly summary: string;
  readonly analyzedBatchId: string | null;
  readonly updatedAt: string;
  readonly contentSha256: string | null;
}

/** Write input for WP2's hash-aware upsert — `contentSha256` is mandatory so new rows never lack it. */
export interface VaultDocAnalysisMetaUpsertInputDto {
  readonly docId: string;
  readonly category: string;
  readonly summary: string;
  readonly analyzedBatchId: string | null;
  readonly updatedAt: string;
  readonly contentSha256: string;
}

export interface VaultDocAnalysisSkipInputDto {
  readonly docId: string;
  /** Current normalized content hash of the vault document (`vault_version.body_sha256` / raw sha per policy). */
  readonly currentContentSha256: string;
  /** Existing meta row, or `null` when no meta row exists. */
  readonly meta: VaultDocAnalysisMetaDto | null;
  /** Whether `sf_analysis_batch_items` already holds a `claimed` item for this doc. */
  readonly isClaimedInBatch?: boolean;
  /** Explicit fallback for legacy rows with `meta.contentSha256 === null`; defaults to `reanalyze` (fail-safe). */
  readonly legacyMissingHashPolicy?: LegacyVaultMetaHashPolicy;
}

export type VaultDocAnalysisSkipReason =
  | "no_meta"
  | "claimed_in_batch"
  | "content_hash_match"
  | "content_hash_changed"
  | "legacy_missing_hash_skip"
  | "legacy_missing_hash_reanalyze";

export interface VaultDocAnalysisSkipDecisionDto {
  readonly skip: boolean;
  readonly reason: VaultDocAnalysisSkipReason;
}

/**
 * Pure skip predicate:
 * - already claimed in an active batch -> skip (`claimed_in_batch`);
 * - no meta row -> do not skip;
 * - meta has `contentSha256` -> skip iff equal to `currentContentSha256` (hand edits re-analyze);
 * - legacy row with `contentSha256 === null` -> obey explicit `legacyMissingHashPolicy`
 *   (default `reanalyze`, never silently assume unchanged).
 */
export function evaluateVaultDocAnalysisSkip(input: VaultDocAnalysisSkipInputDto): VaultDocAnalysisSkipDecisionDto {
  if (input.isClaimedInBatch === true) return { skip: true, reason: "claimed_in_batch" };
  if (input.meta === null) return { skip: false, reason: "no_meta" };
  if (input.meta.contentSha256 !== null) {
    return input.meta.contentSha256 === input.currentContentSha256
      ? { skip: true, reason: "content_hash_match" }
      : { skip: false, reason: "content_hash_changed" };
  }
  const legacyPolicy = input.legacyMissingHashPolicy ?? "reanalyze";
  return legacyPolicy === "skip_by_presence"
    ? { skip: true, reason: "legacy_missing_hash_skip" }
    : { skip: false, reason: "legacy_missing_hash_reanalyze" };
}

export function shouldSkipVaultDocAnalysis(input: VaultDocAnalysisSkipInputDto): boolean {
  return evaluateVaultDocAnalysisSkip(input).skip;
}

export function isVaultImportSourceKind(value: unknown): value is VaultImportSourceKind {
  return typeof value === "string" && (VAULT_IMPORT_SOURCE_KINDS as readonly string[]).includes(value);
}

export function isOnboardingVaultSourceKind(value: unknown): value is OnboardingVaultSourceKind {
  return typeof value === "string" && (ONBOARDING_VAULT_SOURCE_KINDS as readonly string[]).includes(value);
}

export function isVaultDocAnalysisMetaDto(value: unknown): value is VaultDocAnalysisMetaDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.docId === "string" &&
    v.docId.trim().length > 0 &&
    typeof v.category === "string" &&
    typeof v.summary === "string" &&
    (v.analyzedBatchId === null || typeof v.analyzedBatchId === "string") &&
    typeof v.updatedAt === "string" &&
    (v.contentSha256 === null || (typeof v.contentSha256 === "string" && /^[0-9a-f]{64}$/.test(v.contentSha256)))
  );
}

/** `vault_version` row projection for version history (`02` D7.3 M12). */
export interface VaultDocVersionSummaryDto {
  readonly docId: string;
  readonly version: string;
  readonly versionNo: number;
  readonly sourceSha256: string;
  readonly bodySha256: string;
  readonly capturedBy: string | null;
  readonly createdAt: string;
  readonly summarySnippet: string;
}

export interface VaultVersionRestoreRequestDto {
  readonly targetVersion: number;
  readonly baseSha256: string;
}

export interface VaultRelinkRequestDto {
  readonly sourceDocId: string;
  readonly lineNumber: number;
  readonly oldLinkRaw: string;
  readonly targetDocId: string;
  readonly baseSha256: string;
}

export interface VaultSaveFromArtifactRequestDto {
  readonly artifactId: string;
  readonly versionId: string;
  readonly targetDir: string;
  readonly title?: string;
  readonly visibilityScope?: import("./contract-truth.ts").VisibilityScope;
}

export function isVaultVersionRestoreRequest(value: unknown): value is VaultVersionRestoreRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.targetVersion === "number" &&
    Number.isSafeInteger(v.targetVersion) &&
    v.targetVersion >= 1 &&
    typeof v.baseSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(v.baseSha256)
  );
}

export function isVaultRelinkRequest(value: unknown): value is VaultRelinkRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.sourceDocId === "string" &&
    v.sourceDocId.trim().length > 0 &&
    typeof v.targetDocId === "string" &&
    v.targetDocId.trim().length > 0 &&
    typeof v.oldLinkRaw === "string" &&
    v.oldLinkRaw.trim().length > 0 &&
    typeof v.lineNumber === "number" &&
    Number.isSafeInteger(v.lineNumber) &&
    v.lineNumber >= 1 &&
    typeof v.baseSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(v.baseSha256)
  );
}
