/**
 * Phase 0 v1 frozen contract — Onboarding A/B & Directory Knowledge Ingest (WP10).
 *
 * Added per PM explicit ruling (`B`) to cover all 11 domain `exactFiles` in `write-scope-manifest.json`.
 *
 * Sources (closed sets verified against `02` DDL and shipped migration SQL, NOT invented):
 * - `02` D4.1:
 *   - `sf_scan_grants.status` CHECK `('active','revoked','expired')`.
 *   - `sf_onboarding_runs.kind` CHECK `('project_scan','folder_ingest')` (A / B unified run kinds).
 *   - `sf_onboarding_runs.status` CHECK (13 values in exact DDL order).
 *   - `sf_onboarding_items.status` CHECK (10 values in exact DDL order).
 *   - `applied_manifest_json` exact JSON keys, `config_json` / `progress_json` / `usage_json` keys.
 * - `02` D4.2 / D4.4–D4.5 / D4.9:
 *   - Scan-grant usability rule (`status='active'`, `expires_at > now`, `scopeHash` match).
 *   - Batch confirm body keys, honest `proposedByKind: 'bot'` (never `'human'`, never `createdByKind:'human'`).
 *   - IngestRunner JSON item shapes (`notes` and `memoryCandidates` literal unions `rule|lesson|procedure|preference`
 *     and `project|general`), slash command names `sf-init` / `sf-ingest`.
 * - Shipped SQL: `proposed_by_kind` CHECK `('bot', 'human', 'panel')` (`0004_v24` / `0013_v31`),
 *   `vault_import_batches.source_kind` CHECK (`0001_v21_memory.sql`).
 * - HF-DIRPICK-1 / PM ruling: directory picker mode `official | allowlist_tree`.
 * - Fields NOT fixed as closed sets by docs (external source adapter names, B-confirm body selection
 *   subkeys) are intentionally typed as `string` / open records with JSDoc so WP10 is not locked in.
 *
 * Purity: zero runtime imports; pure types, `as const` sets and pure validators.
 */

export const CONTRACT_ONBOARDING_SCHEMA_VERSION = 1 as const;

export const SCAN_GRANT_STATUSES = ["active", "revoked", "expired"] as const;
export type ScanGrantStatus = (typeof SCAN_GRANT_STATUSES)[number];

/** A (`project_scan`) and B (`folder_ingest`) unified run kind closed set (`sf_onboarding_runs.kind` CHECK). */
export const ONBOARDING_RUN_KINDS = ["project_scan", "folder_ingest"] as const;
export type OnboardingRunKind = (typeof ONBOARDING_RUN_KINDS)[number];
export const ONBOARDING_PIPELINES = ONBOARDING_RUN_KINDS;
export type OnboardingPipeline = OnboardingRunKind;

/** `sf_onboarding_runs.status` CHECK closed set (`02` lines 745–749 exact order, 13 values). */
export const ONBOARDING_RUN_STATUSES = [
  "granted",
  "scanning",
  "scanned",
  "generating",
  "preview",
  "awaiting_review",
  "confirming",
  "confirmed",
  "partially_failed",
  "paused",
  "cancelled",
  "rolled_back",
  "failed",
] as const;
export type OnboardingRunStatus = (typeof ONBOARDING_RUN_STATUSES)[number];

/** `sf_onboarding_items.status` CHECK closed set (`02` lines 774–775 exact order, 10 values). */
export const ONBOARDING_ITEM_STATUSES = [
  "pending",
  "reading",
  "extracting",
  "extracted",
  "skipped",
  "failed",
  "parked",
  "imported",
  "adopted",
  "rolled_back",
] as const;
export type OnboardingItemStatus = (typeof ONBOARDING_ITEM_STATUSES)[number];

/** Shipped `proposed_by_kind` CHECK `('bot', 'human', 'panel')`. */
export const KR_PROPOSED_BY_KINDS = ["bot", "human", "panel"] as const;
export type KrProposedByKind = (typeof KR_PROPOSED_BY_KINDS)[number];

/** Honest source constants for AI-generated onboarding proposals (`02` D4.4 line 933/942, D4.7 line 994). */
export const ONBOARDING_HONEST_PROPOSED_BY_KIND = "bot" as const;
export const ONBOARDING_HONEST_MEMORY_CREATED_BY_KIND = "bot" as const;

/** `usage_json.tokenSource` literal pair (`02` line 754 `'provider'|'estimated'`). */
export const ONBOARDING_TOKEN_SOURCES = ["provider", "estimated"] as const;
export type OnboardingTokenSource = (typeof ONBOARDING_TOKEN_SOURCES)[number];

/** IngestRunner `memoryCandidates[].kind` literal union (`02` line 959). */
export const ONBOARDING_MEMORY_CANDIDATE_KINDS = ["rule", "lesson", "procedure", "preference"] as const;
export type OnboardingMemoryCandidateKind = (typeof ONBOARDING_MEMORY_CANDIDATE_KINDS)[number];

/** IngestRunner `memoryCandidates[].scopeSuggestion` literal union (`02` line 959). */
export const ONBOARDING_MEMORY_SCOPE_SUGGESTIONS = ["project", "general"] as const;
export type OnboardingMemoryScopeSuggestion = (typeof ONBOARDING_MEMORY_SCOPE_SUGGESTIONS)[number];

/** Directory selection mode closed set for cold-start/onboarding picker (`official | allowlist_tree`). */
export const ONBOARDING_DIRECTORY_PICKER_MODES = ["official", "allowlist_tree"] as const;
export type OnboardingDirectoryPickerMode = (typeof ONBOARDING_DIRECTORY_PICKER_MODES)[number];

export const ONBOARDING_API_PREFIX = "/onboarding" as const;
export const KB_INGEST_API_PREFIX = "/kb-ingest" as const;
export const ONBOARDING_SCAN_GRANTS_API_PATH = "/onboarding/scan-grants" as const;
export const ONBOARDING_RUNS_API_PATH = "/onboarding/runs" as const;
export const KB_INGEST_RUNS_API_PATH = "/kb-ingest/runs" as const;

export const SF_INIT_COMMAND_NAME = "sf-init" as const;
export const SF_INGEST_COMMAND_NAME = "sf-ingest" as const;

/**
 * Scope payload hashed into `sf_scan_grants.scope_hash` (canonical JSON) and stored in `scope_json`.
 * `sourceType` is an OPEN string (external session adapters & workspace roots evolve independently;
 * known examples in `02` D4.2/D4.3: DSH host sessions, WorkBuddy, Codex, ZCode, Antigravity, Claude).
 */
export interface ScanGrantScopeDto {
  readonly sources: readonly {
    readonly sourceType: string;
    readonly roots?: readonly string[];
    readonly sessionIds?: readonly string[];
    readonly includeArchived?: boolean;
  }[];
  readonly excludeKeywords: readonly string[];
  readonly excludePaths: readonly string[];
}

/** `sf_scan_grants` row DTO. */
export interface ScanGrantDto {
  readonly grantId: string;
  readonly scopeHash: string;
  readonly scopeJson: string;
  readonly status: ScanGrantStatus;
  readonly expiresAt: string;
  readonly createdByPeer: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface CreateScanGrantRequestDto {
  readonly scope: ScanGrantScopeDto;
  readonly ttlMs?: number;
}

export interface CreateScanGrantResponseDto {
  readonly grantId: string;
  readonly scopeHash: string;
  readonly expiresAt: string;
}

export interface OnboardingModelRefDto {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/** `sf_onboarding_runs.config_json` keys (`02` line 752) plus `sessionId`/`commandId` (`02` line 1036). */
export interface OnboardingRunConfigDto {
  readonly localRulesOnly?: boolean;
  readonly piiMask?: boolean;
  readonly excludeKeywords?: readonly string[];
  readonly excludePaths?: readonly string[];
  readonly modelRef?: OnboardingModelRefDto | null;
  readonly targetVaultDir?: string;
  readonly categories?: readonly string[];
  readonly sessionId?: string;
  readonly commandId?: string;
  readonly directoryPickerMode?: OnboardingDirectoryPickerMode;
}

/** `sf_onboarding_runs.progress_json` keys (`02` line 753; column default `'{}'`, so keys optional). */
export interface OnboardingRunProgressDto {
  readonly sessionsTotal?: number;
  readonly sessionsScanned?: number;
  readonly realMessagesKept?: number;
  readonly clustersFound?: number;
  readonly filesTotal?: number;
  readonly filesScanned?: number;
  readonly bytesRead?: number;
  readonly itemsDone?: number;
  readonly itemsParked?: number;
  readonly draftDocs?: number;
  readonly draftMemories?: number;
}

/** `sf_onboarding_runs.usage_json` keys (`02` line 754). */
export interface OnboardingRunUsageDto {
  readonly llmCalls?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly estimatedCostUnits?: number;
  readonly tokenSource?: OnboardingTokenSource;
}

/** `sf_onboarding_runs.budget_limit_json` keys (`02` line 755). */
export interface OnboardingRunBudgetLimitDto {
  readonly maxLlmCalls?: number;
  readonly maxTokens?: number;
}

/** `applied_manifest_json` structure (`02` lines 787–805 exact keys; arrays optional while run is in flight). */
export interface OnboardingAppliedManifestDto {
  readonly projectsCreated?: readonly string[];
  readonly streamsCreated?: readonly string[];
  readonly rootsAdded?: readonly { readonly rootId: string; readonly projectId: string }[];
  readonly krProposalsCreated?: readonly string[];
  readonly krsApprovedViaBatch?: readonly string[];
  readonly botsCreated?: readonly string[];
  readonly membershipsCreated?: readonly { readonly membershipId: string; readonly statusBefore: string | null }[];
  readonly sessionsSpawned?: readonly { readonly sessionUid: string; readonly hostSessionId: string }[];
  readonly sessionAttributionsChanged?: readonly {
    readonly sessionUid: string;
    readonly beforeProjectId: string | null;
    readonly afterProjectId: string | null;
    readonly beforeStreamId: string | null;
    readonly afterStreamId: string | null;
  }[];
  readonly vaultBatches?: readonly { readonly batchId: string; readonly vaultRoot: string }[];
  readonly memoryEntriesCreated?: readonly string[];
  readonly admissionProposalsAdopted?: readonly string[];
}

export interface OnboardingRunDto {
  readonly runId: string;
  readonly kind: OnboardingRunKind;
  readonly status: OnboardingRunStatus;
  readonly grantId: string | null;
  readonly scopeHash: string;
  readonly config: OnboardingRunConfigDto;
  readonly progress: OnboardingRunProgressDto;
  readonly usage: OnboardingRunUsageDto;
  readonly budgetLimit: OnboardingRunBudgetLimitDto;
  readonly draftJson: string | null;
  readonly appliedManifest: OnboardingAppliedManifestDto | null;
  readonly version: number;
  readonly errorMessageZh: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

export interface OnboardingItemSourceRefDto {
  readonly sessionIds?: readonly string[];
  readonly paths?: readonly string[];
  readonly relPath?: string;
}

/** `sf_onboarding_items` row DTO. */
export interface OnboardingItemDto {
  readonly itemId: string;
  readonly runId: string;
  readonly itemKey: string;
  readonly sourceRef: OnboardingItemSourceRefDto;
  readonly contentSha256: string | null;
  readonly status: OnboardingItemStatus;
  readonly resultJson: string | null;
  readonly errorCode: string | null;
  readonly skipReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OnboardingNoteDraftDto {
  readonly title: string;
  readonly category: string;
  readonly markdown: string;
  readonly sourceFiles: readonly string[];
  readonly keyPoints: readonly string[];
}

export interface OnboardingMemoryCandidateDraftDto {
  readonly title: string;
  readonly body: string;
  readonly kind: OnboardingMemoryCandidateKind;
  readonly scopeSuggestion: OnboardingMemoryScopeSuggestion;
  readonly sourceFiles: readonly string[];
}

/**
 * KR proposal draft created during onboarding confirm.
 * `proposedByKind` is narrowed to literal `'bot'` (`proposedById = 'onboarding:<runId>'`) so AI never
 * impersonates the human signer (`02` D4.4 line 933/942).
 */
export interface OnboardingKrProposalDraftDto {
  readonly draftId: string;
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly requiredKinds: readonly ("link" | "path")[];
  readonly proposedByKind: "bot";
  readonly proposedById: string;
}

/** `POST /onboarding/runs/:runId/confirm` exact body keys (`02` D4.4 line 923). */
export interface OnboardingConfirmRequestDto {
  readonly selectedProjectDraftIds: readonly string[];
  readonly selectedKrIds: readonly string[];
  readonly approveSelectedKrs: boolean;
  readonly includeSessionAttribution: boolean;
  readonly spawnPmSessionProjectIds: readonly string[];
  /** Client local draft edits: open structure (field shape evolves with draft editor), validated server-side. */
  readonly localEdits?: Readonly<Record<string, unknown>>;
  readonly idempotencyKey: string;
  readonly baseVersion: number;
}

/**
 * `POST /kb-ingest/runs/:runId/confirm` request.
 * `02` fixes route, `requireOwner` and that owner selects which notes/memory candidates to write,
 * but does NOT hardcode body subkey names — selection subkeys are kept open for WP10 additive naming.
 */
export interface OnboardingKbIngestConfirmRequestDto {
  readonly idempotencyKey: string;
  readonly baseVersion: number;
  readonly selectedDraftIds?: readonly string[];
  readonly selectedMemoryCandidateIds?: readonly string[];
  readonly selections?: Readonly<Record<string, unknown>>;
}

export interface OnboardingDirectorySelectionDto {
  readonly mode: OnboardingDirectoryPickerMode;
  /** Present when chosen through `official` picker (or resolved by server for `allowlist_tree`). */
  readonly absolutePath?: string;
  /** Present in `allowlist_tree` mode: tokenized allowlist root + relative segments. */
  readonly rootId?: string;
  readonly relSegments?: readonly string[];
}

/** Pure mirror of `02` D4.2 item 5 scan-grant enforcement (`status='active'`, `expires_at > now`, `scopeHash` match). */
export function isScanGrantUsable(
  grant: Pick<ScanGrantDto, "status" | "expiresAt" | "scopeHash"> | null | undefined,
  expectedScopeHash: string,
  nowIso: string,
): boolean {
  if (!grant || grant.status !== "active") return false;
  if (typeof grant.scopeHash !== "string" || grant.scopeHash !== expectedScopeHash) return false;
  const expMs = Date.parse(grant.expiresAt);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(expMs) || !Number.isFinite(nowMs)) return false;
  return expMs > nowMs;
}

/** Pure string-friendly A/B label (`A` for `project_scan`, `B` for `folder_ingest`), not a DB enum. */
export function onboardingPipelineCode(kind: OnboardingRunKind): "A" | "B" | null {
  if (kind === "project_scan") return "A";
  if (kind === "folder_ingest") return "B";
  return null;
}

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isScanGrantStatus(value: unknown): value is ScanGrantStatus {
  return inClosedSet(SCAN_GRANT_STATUSES, value);
}

export function isOnboardingRunKind(value: unknown): value is OnboardingRunKind {
  return inClosedSet(ONBOARDING_RUN_KINDS, value);
}

export function isOnboardingRunStatus(value: unknown): value is OnboardingRunStatus {
  return inClosedSet(ONBOARDING_RUN_STATUSES, value);
}

export function isOnboardingItemStatus(value: unknown): value is OnboardingItemStatus {
  return inClosedSet(ONBOARDING_ITEM_STATUSES, value);
}

export function isOnboardingDirectoryPickerMode(value: unknown): value is OnboardingDirectoryPickerMode {
  return inClosedSet(ONBOARDING_DIRECTORY_PICKER_MODES, value);
}

export function isOnboardingConfirmRequest(value: unknown): value is OnboardingConfirmRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const isStringArray = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === "string");
  if (!isStringArray(v.selectedProjectDraftIds)) return false;
  if (!isStringArray(v.selectedKrIds)) return false;
  if (!isStringArray(v.spawnPmSessionProjectIds)) return false;
  if (typeof v.approveSelectedKrs !== "boolean") return false;
  if (typeof v.includeSessionAttribution !== "boolean") return false;
  if (typeof v.idempotencyKey !== "string" || v.idempotencyKey.trim().length === 0) return false;
  if (typeof v.baseVersion !== "number" || !Number.isSafeInteger(v.baseVersion) || v.baseVersion < 1) return false;
  if (v.localEdits !== undefined && (typeof v.localEdits !== "object" || v.localEdits === null || Array.isArray(v.localEdits))) {
    return false;
  }
  return true;
}

export function isOnboardingDirectorySelection(value: unknown): value is OnboardingDirectorySelectionDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (!isOnboardingDirectoryPickerMode(v.mode)) return false;
  if (v.mode === "official") {
    return typeof v.absolutePath === "string" && v.absolutePath.trim().length > 0;
  }
  if (typeof v.rootId !== "string" || v.rootId.trim().length === 0) return false;
  if (!Array.isArray(v.relSegments) || !v.relSegments.every((s) => typeof s === "string" && s.length > 0 && s !== "." && s !== ".." && !/[\\/:\0]/.test(s))) {
    return false;
  }
  return true;
}
