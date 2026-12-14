/**
 * Canonical Kernel #5 — VersionedFileStore.
 *
 * Unified atomic filesystem writer & safe path resolver shared by:
 *  - `sf_docs` / `sf_content_versions` (project goals, bot prompts, decisions)
 *  - Personal Knowledge Base (Vault) AI batch ingestion & rollback
 *  - Exported `sffunction@1` skill packages & ETL receipt files
 *
 * Security invariants:
 *  - Rejects `..`, null bytes, drive-letter prefixes, UNC paths, and symlink/Junction root escapes
 *    (verified via `realpathSync` on the deepest existing ancestor).
 *  - Atomic write: temp sibling file -> write -> fsync -> renameSync.
 *  - Optional optimistic concurrency check (`expectedRawSha256`) throws `OptimisticLockError`.
 *  - Computes both raw byte SHA-256 and LF-normalized UTF-8 SHA-256 using `domain/hashing.ts`.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { bodyHash, lfSha256Hex, sha256Hex } from "../domain/hashing.ts";

export class PathSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PathSecurityError";
    this.code = code;
  }
}

export class OptimisticLockError extends Error {
  readonly code = "OPTIMISTIC_LOCK_CONFLICT";
  readonly relPath: string;
  readonly expectedRawSha256: string | null;
  readonly actualRawSha256: string | null;

  constructor(relPath: string, expectedRawSha256: string | null, actualRawSha256: string | null) {
    super(
      `[OPTIMISTIC_LOCK_CONFLICT] File "${relPath}" changed concurrently: expected=${expectedRawSha256 ?? "<absent>"} actual=${actualRawSha256 ?? "<absent>"}`,
    );
    this.name = "OptimisticLockError";
    this.relPath = relPath;
    this.expectedRawSha256 = expectedRawSha256;
    this.actualRawSha256 = actualRawSha256;
  }
}

export interface FileWriteOptions {
  /**
   * Optimistic concurrency guard on raw file bytes:
   *  - Pass a 64-char SHA-256 hex string to require the existing file's raw hash to match.
   *  - Pass `null` to require the file to NOT exist yet.
   *  - Omit (`undefined`) to skip the concurrency check.
   */
  readonly expectedRawSha256?: string | null;
}

/**
 * Normalizes a Windows or POSIX path for safe comparison (lowercase drive letter, forward slashes, no trailing slash).
 */
export function normalizePathForCompare(input: string): string {
  const resolved = resolve(input).replace(/\\/g, "/");
  const trimmed = resolved.length > 3 ? resolved.replace(/\/+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Bounded memo of `realpathSync()` results.
 *
 * On Windows every `realpathSync` on a junction-heavy profile path costs ~4–5 ms; `listBots()`
 * alone paid it 9× per call (42.5 ms) just to re-validate the SAME immutable store root. The memo
 * keeps the security contract intact: a path is only memoized AFTER `realpathSync` succeeded, so a
 * failed/escaping lookup is always re-resolved and still throws.
 */
export class RealpathCache {
  private readonly entries = new Map<string, string>();
  private readonly capacity: number;

  constructor(capacity = 512) {
    const requested = Number.isFinite(capacity) ? Math.floor(capacity) : 512;
    this.capacity = Math.max(8, Math.min(4096, requested));
  }

  /** Same contract as `realpathSync` (throws on missing/unresolvable paths), with memoization. */
  resolve(absPath: string): string {
    const hit = this.entries.get(absPath);
    if (hit !== undefined) {
      // Refresh recency.
      this.entries.delete(absPath);
      this.entries.set(absPath, hit);
      return hit;
    }
    const real = realpathSync(absPath);
    this.entries.set(absPath, real);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
    return real;
  }

  /** Best-effort warm-up; never throws (a missing root is a legitimate pre-materialization state). */
  prime(absPath: string): void {
    try {
      this.resolve(absPath);
    } catch {
      // ignore: the path may not exist yet, or the filesystem refuses realpath
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

function findDeepestExistingAncestor(targetPath: string, stopAt: string): string | null {
  let cursor = targetPath;
  while (true) {
    if (existsSync(cursor)) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    if (normalizePathForCompare(cursor) === normalizePathForCompare(stopAt)) {
      return existsSync(stopAt) ? stopAt : null;
    }
    cursor = parent;
  }
}

/**
 * Validates and resolves a relative path inside `rootDir`.
 * Rejects absolute paths, drive letters, null bytes, backslashes attempting escape, `..` traversal,
 * and symlinks / NTFS junctions pointing outside `rootDir`.
 */
export function resolveSafeSubpath(
  rootDir: string,
  relPath: string,
  realpathCache?: RealpathCache,
): string {
  if (typeof relPath !== "string" || relPath.trim().length === 0) {
    throw new PathSecurityError("EMPTY_PATH", "Relative path cannot be empty");
  }
  if (relPath.includes("\0")) {
    throw new PathSecurityError("NULL_BYTE_PATH", "Path must not contain null bytes");
  }
  if (/^[A-Za-z]:/.test(relPath) || relPath.startsWith("\\\\") || relPath.startsWith("//") || isAbsolute(relPath)) {
    throw new PathSecurityError("ABSOLUTE_PATH_REJECTED", `Expected relative path, got: ${relPath}`);
  }
  const segments = relPath.replace(/\\/g, "/").split("/");
  for (const seg of segments) {
    if (seg === ".." || seg === ".") {
      throw new PathSecurityError("PATH_TRAVERSAL", `Dot segment not allowed in path: ${relPath}`);
    }
  }
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, normalize(segments.join(sep)));
  if (!isWithinRoot(absRoot, absTarget)) {
    throw new PathSecurityError("ROOT_ESCAPE", `Resolved path escapes root: ${relPath}`);
  }

  // Symlink / Junction escape check: resolve realpath of rootDir and deepest existing ancestor of target
  if (existsSync(absRoot)) {
    const realRoot = realpathCache ? realpathCache.resolve(absRoot) : realpathSync(absRoot);
    const existingAncestor = findDeepestExistingAncestor(absTarget, absRoot);
    if (existingAncestor) {
      const realAncestor = realpathCache ? realpathCache.resolve(existingAncestor) : realpathSync(existingAncestor);
      if (!isWithinRoot(realRoot, realAncestor)) {
        throw new PathSecurityError(
          "SYMLINK_ESCAPE",
          `Symlink/junction escapes root directory for path: ${relPath}`,
        );
      }
    }
  }

  return absTarget;
}

/**
 * Resolves a frozen-repo `sf_docs.path` to its physical file on the frozen repo root.
 * Verified rule from frozen production data:
 *   `docs/...` -> `<frozenRoot>/<path>`
 *   `roles/...` or `decisions/...` -> `<frozenRoot>/data/docs/<path>`
 */
export function resolveFrozenDocSourcePath(frozenRoot: string, docPath: string): string {
  if (docPath.startsWith("docs/")) {
    return resolveSafeSubpath(frozenRoot, docPath);
  }
  return resolveSafeSubpath(join(frozenRoot, "data", "docs"), docPath);
}

/**
 * Canonical target path inside v2.1 `dataDir` for `sf_docs.path`:
 * always stored under `<dataDir>/docs/<normalizedRelPath>`.
 */
export function canonicalTargetDocRelPath(frozenDocPath: string): string {
  const cleaned = frozenDocPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return cleaned.startsWith("docs/") ? cleaned : `docs/${cleaned}`;
}

export interface AtomicWriteResult {
  readonly absPath: string;
  readonly sizeBytes: number;
  readonly rawSha256: string;
  readonly lfSha256: string;
  readonly normalizedBodyHash: string;
}

export function atomicWriteFile(absPath: string, data: string | Buffer): AtomicWriteResult {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp.${process.pid}.${randomBytes(6).toString("hex")}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  return {
    absPath,
    sizeBytes: buf.length,
    rawSha256: sha256Hex(buf),
    lfSha256: lfSha256Hex(buf),
    normalizedBodyHash: bodyHash(buf.toString("utf8")),
  };
}

export class VersionedFileStore {
  readonly rootDir: string;
  private readonly realpathCache: RealpathCache;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    this.realpathCache = new RealpathCache();
    // Cache the (immutable for this instance) root realpath once instead of on every readText().
    if (existsSync(this.rootDir)) {
      this.realpathCache.prime(this.rootDir);
    }
  }

  resolvePath(relPath: string): string {
    return resolveSafeSubpath(this.rootDir, relPath, this.realpathCache);
  }

  write(relPath: string, content: string | Buffer, options?: FileWriteOptions): AtomicWriteResult {
    const absPath = this.resolvePath(relPath);
    if (options && options.expectedRawSha256 !== undefined) {
      const actualSha = existsSync(absPath) ? sha256Hex(readFileSync(absPath)) : null;
      if (actualSha !== options.expectedRawSha256) {
        throw new OptimisticLockError(relPath, options.expectedRawSha256, actualSha);
      }
    }
    return atomicWriteFile(absPath, content);
  }

  readBuffer(relPath: string): Buffer | null {
    const absPath = this.resolvePath(relPath);
    if (!existsSync(absPath)) return null;
    return readFileSync(absPath);
  }

  readText(relPath: string): string | null {
    const buf = this.readBuffer(relPath);
    return buf === null ? null : buf.toString("utf8");
  }

  exists(relPath: string): boolean {
    const absPath = this.resolvePath(relPath);
    return existsSync(absPath) && statSync(absPath).isFile();
  }

  remove(relPath: string): boolean {
    const absPath = this.resolvePath(relPath);
    if (!existsSync(absPath)) return false;
    unlinkSync(absPath);
    return true;
  }
}
