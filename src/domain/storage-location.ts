/**
 * Pure Domain Contracts for Managed Storage Locations, Relocation Jobs,
 * and Disk Self-Healing / Reconciliation (`src/domain/storage-location.ts`).
 *
 * Pure domain layer: zero `node:*` / SQLite / HTTP / host imports, zero hardcoded drive paths.
 */

export type ManagedStorageKind = "corpus" | "vault";

export const STORAGE_LOCATIONS_SCHEMA = "superfish/storage-locations@1" as const;

export interface StorageLocationsConfig {
  readonly schema: typeof STORAGE_LOCATIONS_SCHEMA;
  readonly corpusRoot: string;
  readonly vaultRoot: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export type RelocationPhase =
  | "idle"
  | "preflight"
  | "quiescing"
  | "copying"
  | "verifying"
  | "switching"
  | "cleanup"
  | "done"
  | "failed"
  | "aborted";

export type RelocationJobStatus = "running" | "done" | "failed" | "aborted";

export interface RelocationJobView {
  readonly jobId: string;
  readonly kind: ManagedStorageKind;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly phase: RelocationPhase;
  readonly status: RelocationJobStatus;
  readonly totalFiles: number;
  readonly copiedFiles: number;
  readonly verifiedFiles: number;
  readonly totalBytes: number;
  readonly copiedBytes: number;
  readonly percent: number;
  readonly currentFile: string | null;
  readonly cleanupSource: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly warnings: readonly string[];
}

export interface RelocationPreflightResult {
  readonly ok: boolean;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly targetExists: boolean;
  readonly targetNonEmpty: boolean;
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly requiredBytes: number;
  readonly availableBytes: number;
  readonly issues: readonly string[];
}

export type DiskReconcileSeverity = "info" | "warn" | "error";

export type DiskReconcileIssueCode =
  | "vault_file_missing"
  | "vault_root_missing"
  | "corpus_hot_missing"
  | "corpus_volume_missing"
  | "corpus_source_deleted"
  | "corpus_blob_missing";

export interface DiskReconcileIssue {
  readonly issueId: string;
  readonly kind: ManagedStorageKind;
  readonly code: DiskReconcileIssueCode;
  readonly severity: DiskReconcileSeverity;
  readonly targetId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly detail: string;
  readonly canRestoreFromSnapshot: boolean;
  readonly detectedAt: string;
}

export interface StorageReconcileReport {
  readonly checkedAt: string;
  readonly corpusRoot: string;
  readonly vaultRoot: string;
  readonly corpusHotPresent: boolean;
  readonly vaultRootPresent: boolean;
  readonly vaultMissingDocsCount: number;
  readonly corpusMissingVolumesCount: number;
  readonly corpusDeletedSourcesCount: number;
  readonly issues: readonly DiskReconcileIssue[];
}

export interface VaultMissingDocView {
  readonly docId: string;
  readonly relPath: string;
  readonly title: string;
  readonly currentVersion: number;
  readonly missingSince: string | null;
  readonly hasSnapshot: boolean;
  readonly lastCheckedAt: string | null;
}

export interface RelocationPathValidationResult {
  readonly ok: boolean;
  readonly normalizedSource: string;
  readonly normalizedTarget: string;
  readonly issues: readonly string[];
}

const WIN_DRIVE_RE = /^([A-Za-z]):[\\/]/;
const UNC_PREFIX_RE = /^\/\/[^/]+\/[^/]+/;

const PROTECTED_POSIX_ROOTS = new Set([
  "/",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/var",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/system",
]);

const PROTECTED_WIN_SUBDIRS = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "$recycle.bin",
  "system volume information",
]);

function isAbsolutePathString(raw: string): boolean {
  if (raw.startsWith("/") || WIN_DRIVE_RE.test(raw)) return true;
  if (raw.startsWith("\\\\") && /^\\\\[^\\]+\\[^\\]+/.test(raw)) return true;
  return false;
}

function normalizeForCompare(raw: string): {
  readonly normalized: string;
  readonly compareKey: string;
  readonly isWindows: boolean;
  readonly isRootOnly: boolean;
  readonly segments: readonly string[];
} {
  const trimmed = raw.trim();
  const isUnc = trimmed.startsWith("\\\\") || trimmed.startsWith("//");
  const isDrive = WIN_DRIVE_RE.test(trimmed);
  const isWindows = isDrive || isUnc;

  let slashPath = trimmed.replace(/\\/g, "/");
  if (isUnc) {
    slashPath = `//${slashPath.replace(/^\/+/, "").replace(/\/+/g, "/")}`;
  } else {
    slashPath = slashPath.replace(/\/+/g, "/");
  }

  let isRootOnly = false;
  if (isDrive) {
    const drive = slashPath[0]!.toUpperCase();
    const rest = slashPath.slice(2).replace(/\/+$/, "");
    slashPath = rest.length === 0 ? `${drive}:/` : `${drive}:${rest}`;
    isRootOnly = rest.length === 0;
  } else if (isUnc) {
    slashPath = slashPath.replace(/\/+$/, "");
    const parts = slashPath.slice(2).split("/").filter(Boolean);
    isRootOnly = parts.length <= 2;
  } else {
    const stripped = slashPath.replace(/\/+$/, "");
    slashPath = stripped.length === 0 ? "/" : stripped;
    isRootOnly = slashPath === "/";
  }

  const compareKey = isWindows ? slashPath.toLowerCase() : slashPath;
  const rawSegments = isDrive
    ? slashPath.slice(3).split("/").filter(Boolean)
    : isUnc
      ? slashPath.slice(2).split("/").filter(Boolean)
      : slashPath.slice(1).split("/").filter(Boolean);

  return {
    normalized: slashPath,
    compareKey,
    isWindows,
    isRootOnly,
    segments: rawSegments,
  };
}

function isSameOrSubPath(candidateKey: string, rootKey: string): boolean {
  if (candidateKey === rootKey) return true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return candidateKey.startsWith(prefix);
}

function checkProtectedPath(
  label: string,
  info: ReturnType<typeof normalizeForCompare>,
  issues: string[],
): void {
  if (info.isRootOnly) {
    issues.push(`${label} cannot be a filesystem root (${info.normalized})`);
    return;
  }

  if (info.isWindows) {
    const firstSeg = (info.segments[0] ?? "").toLowerCase();
    if (WIN_DRIVE_RE.test(info.normalized) && PROTECTED_WIN_SUBDIRS.has(firstSeg)) {
      issues.push(`${label} points inside a protected system directory (${info.normalized})`);
    }
  } else if (PROTECTED_POSIX_ROOTS.has(info.compareKey)) {
    issues.push(`${label} points to a protected system root (${info.normalized})`);
  }

  const lowerSegs = info.segments.map((s) => s.toLowerCase());
  if (lowerSegs.includes("profiles")) {
    issues.push(`${label} must not reference a protected profiles/ directory (${info.normalized})`);
  }
}

/**
 * Pure domain preflight validation for a managed-storage relocation `(sourcePath, targetPath)` pair.
 *
 * Rejects:
 *  - Empty / whitespace-only paths, NUL bytes, or `..` traversal segments
 *  - Relative paths
 *  - Identical source and target
 *  - Parent/child overlap in either direction (prevents infinite recursive copy)
 *  - Filesystem roots, OS system directories, protected `profiles/` directories,
 *    or any caller-supplied `forbiddenRoots`
 */
export function validateRelocationPathPair(
  sourcePath: string,
  targetPath: string,
  forbiddenRoots: readonly string[] = [],
): RelocationPathValidationResult {
  const issues: string[] = [];
  const rawSource = typeof sourcePath === "string" ? sourcePath.trim() : "";
  const rawTarget = typeof targetPath === "string" ? targetPath.trim() : "";

  if (rawSource.length === 0) {
    issues.push("sourcePath must not be empty");
  }
  if (rawTarget.length === 0) {
    issues.push("targetPath must not be empty");
  }
  if (rawSource.includes("\0") || rawTarget.includes("\0")) {
    issues.push("Paths must not contain NUL bytes");
  }

  const hasTraversal = (p: string): boolean =>
    p.split(/[\\/]+/).some((seg) => seg === "..");

  if (rawSource.length > 0 && hasTraversal(rawSource)) {
    issues.push("sourcePath must not contain parent traversal ('..') segments");
  }
  if (rawTarget.length > 0 && hasTraversal(rawTarget)) {
    issues.push("targetPath must not contain parent traversal ('..') segments");
  }

  if (rawSource.length > 0 && !isAbsolutePathString(rawSource)) {
    issues.push(`sourcePath must be an absolute path: ${rawSource}`);
  }
  if (rawTarget.length > 0 && !isAbsolutePathString(rawTarget)) {
    issues.push(`targetPath must be an absolute path: ${rawTarget}`);
  }

  if (issues.length > 0) {
    return {
      ok: false,
      normalizedSource: rawSource,
      normalizedTarget: rawTarget,
      issues,
    };
  }

  const src = normalizeForCompare(rawSource);
  const dst = normalizeForCompare(rawTarget);

  if (
    (src.normalized.startsWith("//") && !UNC_PREFIX_RE.test(src.normalized))
    || (dst.normalized.startsWith("//") && !UNC_PREFIX_RE.test(dst.normalized))
  ) {
    issues.push("UNC path must specify both server and share");
  }

  checkProtectedPath("sourcePath", src, issues);
  checkProtectedPath("targetPath", dst, issues);

  if (src.compareKey === dst.compareKey) {
    issues.push("sourcePath and targetPath must be different directories");
  } else if (isSameOrSubPath(dst.compareKey, src.compareKey)) {
    issues.push("targetPath cannot be inside sourcePath (would cause recursive copy)");
  } else if (isSameOrSubPath(src.compareKey, dst.compareKey)) {
    issues.push("sourcePath cannot be inside targetPath (overlapping parent directory)");
  }

  for (const forbidden of forbiddenRoots) {
    if (typeof forbidden !== "string" || forbidden.trim().length === 0) continue;
    if (!isAbsolutePathString(forbidden.trim())) continue;
    const fInfo = normalizeForCompare(forbidden);
    if (isSameOrSubPath(dst.compareKey, fInfo.compareKey)) {
      issues.push(`targetPath falls inside forbidden root (${fInfo.normalized})`);
    } else if (isSameOrSubPath(fInfo.compareKey, dst.compareKey)) {
      issues.push(`targetPath encloses forbidden root (${fInfo.normalized})`);
    }
  }

  return {
    ok: issues.length === 0,
    normalizedSource: src.normalized,
    normalizedTarget: dst.normalized,
    issues,
  };
}
