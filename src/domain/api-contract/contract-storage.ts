/**
 * Phase 0 v1 frozen contract — Unified Storage, Migration, Backup & Directory Picker (WP1).
 *
 * Sources:
 * - `02` D5.2: `sf_storage_bindings` / `sf_storage_path_aliases` DDL, `sf://` URI forms, internal
 *   single data root + externally registered (`外部登记纳管`) bindings.
 * - `02` D5.4–D5.5: `superfish-root.json` pointer phases, cold-migration intent phases, backup
 *   `manifest.json` shape and three-criterion isolated restore verification.
 * - HF-DIRPICK-1 (`HF-前端与交付契约核实报告.md` §2.1–2.3): official picker (`native`/`browse`
 *   capabilities over Typert Remote) vs SuperFish allowlist read-only directory tree for
 *   preview/offline environments (`official` / `allowlist_tree` two modes). Never treat official
 *   `browse` whole-filesystem listing as a security boundary, and never expect `preview-server`
 *   to provide `ctx.remote.directoryPicker`.
 *
 * Purity: zero `node:*` / host imports, pure types, `as const` sets and pure validators.
 */

export const CONTRACT_STORAGE_SCHEMA_VERSION = 1 as const;

/** Mandate-fixed directory selection modes. */
export const DIRECTORY_PICKER_MODES = ["official", "allowlist_tree"] as const;
export type DirectoryPickerMode = (typeof DIRECTORY_PICKER_MODES)[number];

/** Official Host `ctx.directoryPicker.capability()` kinds (HF-DIRPICK-1 §2.1). */
export const OFFICIAL_DIRECTORY_PICKER_KINDS = ["native", "browse"] as const;
export type OfficialDirectoryPickerKind = (typeof OFFICIAL_DIRECTORY_PICKER_KINDS)[number];

export const STORAGE_BINDING_ROLES = [
  "external_vault",
  "workspace_root",
  "artifact_source",
  "backup_target",
  "mirror_source",
] as const;
export type StorageBindingRole = (typeof STORAGE_BINDING_ROLES)[number];

export const STORAGE_BINDING_HEALTHS = ["online", "missing", "readonly", "degraded"] as const;
export type StorageBindingHealth = (typeof STORAGE_BINDING_HEALTHS)[number];

export const STORAGE_WRITE_POLICIES = ["read_index", "managed_write"] as const;
export type StorageWritePolicy = (typeof STORAGE_WRITE_POLICIES)[number];

export const STORAGE_ALIAS_KINDS = ["junction", "drive_move", "relocated_root"] as const;
export type StorageAliasKind = (typeof STORAGE_ALIAS_KINDS)[number];

export const STORAGE_BOOTSTRAP_PHASES = ["boot_unverified", "committed", "normal"] as const;
export type StorageBootstrapPhase = (typeof STORAGE_BOOTSTRAP_PHASES)[number];

export const STORAGE_MIGRATION_PHASES = ["planned", "copying", "verifying", "switching", "completed"] as const;
export type StorageMigrationPhase = (typeof STORAGE_MIGRATION_PHASES)[number];

export const STORAGE_API_PREFIX = "/storage" as const;
export const BACKUP_API_PREFIX = "/backups" as const;
export const ALLOWLIST_BROWSE_API_PATH = "/kb-ingest/browse" as const;

export const BACKUP_MANIFEST_FORMAT_VERSION = 1 as const;
export const STORAGE_POINTER_SCHEMA_VERSION = 2 as const;

/** Official `DirectoryEntry` structural mirror (paths are Host absolute paths; plugin never parses segments itself). */
export interface OfficialDirectoryEntryDto {
  readonly name: string;
  readonly path: string;
  readonly hidden: boolean;
}

/** Official `DirectoryListing` structural mirror (HF-DIRPICK-1 §2.1 `types.ts`). */
export interface OfficialDirectoryListingDto {
  readonly path: string;
  readonly home: string;
  readonly crumbs: readonly OfficialDirectoryEntryDto[];
  readonly entries: readonly OfficialDirectoryEntryDto[];
  readonly truncated: boolean;
}

/** Pure local structural port for `ctx.remote.directoryPicker` (no `@deepseek-ai/*` import). */
export type RemoteResultDto<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details?: unknown } };

export interface DirectoryPickerRemotePort {
  pick(signal?: AbortSignal): Promise<RemoteResultDto<string | null>>;
  list(path: string | undefined, signal?: AbortSignal): Promise<RemoteResultDto<OfficialDirectoryListingDto>>;
  createDirectory(path: string, name: string): Promise<RemoteResultDto<string>>;
}

export interface AllowlistRootDto {
  readonly rootId: string;
  readonly label: string;
  readonly role: StorageBindingRole | string;
}

/**
 * Read-only directory node in `allowlist_tree` mode. Only names and relative path segments are
 * exposed — never an absolute server path, never file content (`HF-DIRPICK-1` §2.3 rules 1–3).
 */
export interface AllowlistDirectoryNodeDto {
  readonly name: string;
  readonly relSegments: readonly string[];
  readonly hidden?: boolean;
}

export interface AllowlistDirectoryListingDto {
  readonly mode: "allowlist_tree";
  readonly rootId: string;
  readonly relSegments: readonly string[];
  readonly nodes: readonly AllowlistDirectoryNodeDto[];
  readonly truncated: boolean;
}

export interface DirectoryPickerBrowseRequestDto {
  readonly rootId: string;
  readonly relSegments: readonly string[];
}

/** Discriminated capability advertisement for `<DirectoryPickerDialog>` (both modes). */
export type DirectoryPickerCapabilityDescriptorDto =
  | {
      readonly mode: "official";
      readonly backendKind: OfficialDirectoryPickerKind;
    }
  | {
      readonly mode: "allowlist_tree";
      readonly reason: string;
      readonly roots: readonly AllowlistRootDto[];
    };

/** Unified dialog selection outcome (`null` path on cancel is not an error). */
export type DirectorySelectionOutcomeDto =
  | {
      readonly status: "selected";
      readonly mode: "official";
      readonly absolutePath: string;
    }
  | {
      readonly status: "selected";
      readonly mode: "allowlist_tree";
      readonly rootId: string;
      readonly relSegments: readonly string[];
      readonly resolvedAbsolutePath?: string;
    }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly code: string; readonly message: string };

export interface StorageBindingDto {
  readonly bindingId: string;
  readonly role: StorageBindingRole;
  readonly uri: string;
  readonly currentPath: string;
  readonly volumeSerial: string | null;
  readonly volumeLabel: string | null;
  readonly volumeGuid: string | null;
  readonly health: StorageBindingHealth;
  readonly healthDetail: string | null;
  readonly lastCheckedAt: string | null;
  readonly mirrorEnabled: boolean;
  readonly writePolicy: StorageWritePolicy;
  readonly label: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoragePathAliasDto {
  readonly aliasId: string;
  readonly aliasPrefix: string;
  readonly canonicalPrefix: string;
  readonly kind: StorageAliasKind;
  readonly createdAt: string;
}

/** `<DSH_HOME>/.dsh-data/superfish-root.json` (`02` D5.4). */
export interface StorageBootstrapPointerDto {
  readonly schemaVersion: number;
  readonly activeDataDir: string;
  readonly previousDataDir: string | null;
  readonly phase: StorageBootstrapPhase;
  readonly bootAttempts: number;
  readonly committedAt: string | null;
  readonly updatedAt: string;
}

/** Cold-migration intent JSON (`superfish-migration-intent.json`, `02` D5.4). */
export interface StorageMigrationIntentDto {
  readonly intentId: string;
  readonly fromDataDir: string;
  readonly toDataDir: string;
  readonly stagingDir: string;
  readonly phase: StorageMigrationPhase;
  readonly createdAt: string;
  readonly checksumManifestVersion: number;
}

export interface BackupFileManifestEntryDto {
  readonly relPath: string;
  readonly size: number;
  readonly sha256: string;
}

export interface BackupDatabaseSummaryDto {
  readonly userVersion: number;
  readonly migrationsCount: number;
  readonly rowCounts: Readonly<Record<string, number>>;
  readonly eventsMaxSeq?: number;
  readonly eventsTailHash?: string | null;
  readonly tables?: readonly string[];
}

/** `manifest.json` in a self-contained backup directory (`02` D5.5 (1)). */
export interface BackupManifestDto {
  readonly formatVersion: number;
  readonly createdAt: string;
  readonly pluginVersion: string;
  readonly gitCommit: string;
  readonly hostDshVersion: string;
  readonly files: readonly BackupFileManifestEntryDto[];
  readonly databases: {
    readonly control: BackupDatabaseSummaryDto;
    readonly memory: BackupDatabaseSummaryDto;
    readonly corpus: BackupDatabaseSummaryDto;
  };
  readonly credentialProtection: {
    readonly mechanism: string;
    readonly note: string;
  };
  readonly externalVaultInfo: {
    readonly path: string;
    readonly fileCount: number;
    readonly included: boolean;
  };
}

/** Three restore verification criteria numbers (`02` D5.5 (2): 1 physical, 2 logical, 3 smoke). */
export type RestoreCriterionNumber = 1 | 2 | 3;

export interface RestoreVerificationCriterionResultDto {
  readonly criterion: RestoreCriterionNumber;
  readonly ok: boolean;
  readonly detailZh: string;
}

export interface RestoreVerificationReportDto {
  readonly backupId: string;
  readonly ok: boolean;
  readonly verifiedAt: string;
  readonly criteria: readonly RestoreVerificationCriterionResultDto[];
}

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isDirectoryPickerMode(value: unknown): value is DirectoryPickerMode {
  return inClosedSet(DIRECTORY_PICKER_MODES, value);
}

export function isOfficialDirectoryPickerKind(value: unknown): value is OfficialDirectoryPickerKind {
  return inClosedSet(OFFICIAL_DIRECTORY_PICKER_KINDS, value);
}

export function isStorageBindingRole(value: unknown): value is StorageBindingRole {
  return inClosedSet(STORAGE_BINDING_ROLES, value);
}

export function isStorageBindingHealth(value: unknown): value is StorageBindingHealth {
  return inClosedSet(STORAGE_BINDING_HEALTHS, value);
}

export function isStorageWritePolicy(value: unknown): value is StorageWritePolicy {
  return inClosedSet(STORAGE_WRITE_POLICIES, value);
}

export function isStorageBootstrapPhase(value: unknown): value is StorageBootstrapPhase {
  return inClosedSet(STORAGE_BOOTSTRAP_PHASES, value);
}

export function isStorageMigrationPhase(value: unknown): value is StorageMigrationPhase {
  return inClosedSet(STORAGE_MIGRATION_PHASES, value);
}

/**
 * Validate relative directory segments for allowlist browsing.
 * Rejects empty segments, `.`/`..`, slashes/backslashes, NUL bytes, drive letters and UNC.
 */
export function isAllowlistRelativeSegments(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (const seg of value) {
    if (typeof seg !== "string" || seg.length === 0 || seg.length > 255) return false;
    if (seg === "." || seg === "..") return false;
    if (/[\\/:\0]/.test(seg)) return false;
    if (/^[a-z]:/i.test(seg)) return false;
  }
  return true;
}

/**
 * Structural validator for logical `sf://` storage URIs (`02` D5.2 (2)).
 * Canonical forms: `sf://blob/<64hex>`, `sf://local/<relPath>`, `sf://ext/<bindingId>/<urlEncodedRelPath>`.
 * Also tolerates `sf://external/<bindingId>` root handle appearing in the `sf_storage_bindings.uri` comment.
 */
export function isSfStorageUri(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("sf://")) return false;
  if (value.startsWith("sf://blob/")) return /^sf:\/\/blob\/[0-9a-f]{64}$/.test(value);
  if (value.startsWith("sf://local/")) {
    const rel = value.slice("sf://local/".length);
    return rel.length > 0 && !rel.includes("..") && !/^[\\/]/.test(rel);
  }
  if (value.startsWith("sf://ext/") || value.startsWith("sf://external/")) {
    const prefix = value.startsWith("sf://ext/") ? "sf://ext/" : "sf://external/";
    const rest = value.slice(prefix.length);
    const segments = rest.split("/");
    if (segments[0].length === 0) return false;
    return segments.slice(1).every((s) => s.length > 0 && s !== "." && s !== "..");
  }
  return false;
}
