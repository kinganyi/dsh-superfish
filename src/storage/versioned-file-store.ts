/**
 * Canonical Kernel #5 — VersionedFileStore.
 *
 * Unified atomic filesystem writer & safe path resolver shared by:
 *  - `sf_docs` / `sf_content_versions` (project goals, bot prompts, decisions)
 *  - Personal Knowledge Base (Vault) AI batch ingestion & rollback
 *  - Exported `sffunction@1` skill packages & ETL receipt files
 *
 * Security invariants (v2.11 / audit O-09):
 *  - Rejects `..`, `.`, null bytes, drive-letter prefixes, UNC paths, NTFS alternate-data-stream
 *    colons, and symlink/Junction root escapes. The containment check uses `path.relative`
 *    (so a legitimate sibling named `..notes.md` is not mistaken for traversal).
 *  - `realpathSync.native` (Windows reparse points / junctions) is memoized by `RealpathCache` only
 *    after a successful resolution, and every cache hit re-validates lstat checkpoints for the
 *    whole ancestor chain (dev/ino/mode/size/mtime/ctime) plus a hard TTL. A symlink/Junction swap
 *    therefore invalidates the memo immediately; an escaping entry is never reused and is evicted.
 *  - Writes re-validate the physical location of the freshly-written temp file immediately before
 *    the atomic rename, so a directory swapped to an outside junction cannot redirect the commit.
 *  - Atomic write: temp sibling file -> write -> fsync -> `renameSync` with bounded Windows
 *    EPERM/EBUSY/EACCES retry.
 *  - Optional optimistic concurrency check (`expectedRawSha256`) throws `OptimisticLockError`.
 *  - Computes both raw byte SHA-256 and LF-normalized UTF-8 SHA-256 using `domain/hashing.ts`.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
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

/**
 * True only when `candidatePath` is `rootPath` itself or a descendant.
 * Uses `path.relative` (case-insensitive on win32) and requires the first segment to be exactly
 * `..` for an escape — `..notes.md` is a valid child name, not traversal.
 */
function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../");
}

interface PathCheckpoint {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

const REALPATH_CHECKPOINT_DEPTH_LIMIT = 64;
const DEFAULT_REALPATH_CACHE_TTL_MS = 30_000;

function capturePathCheckpoint(absPath: string): PathCheckpoint | null {
  try {
    const st = lstatSync(absPath);
    return {
      path: absPath,
      dev: st.dev,
      ino: st.ino,
      mode: st.mode,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
    };
  } catch {
    return null;
  }
}

/** `lstat` every ancestor from `absPath` up to the filesystem root (bounded depth). */
function buildPathCheckpoints(absPath: string): PathCheckpoint[] | null {
  const checkpoints: PathCheckpoint[] = [];
  let cursor = resolve(absPath);
  for (let depth = 0; depth < REALPATH_CHECKPOINT_DEPTH_LIMIT; depth += 1) {
    const checkpoint = capturePathCheckpoint(cursor);
    if (checkpoint === null) return null;
    checkpoints.push(checkpoint);
    const parent = dirname(cursor);
    if (parent === cursor) return checkpoints;
    cursor = parent;
  }
  return null;
}

function checkpointsUnchanged(checkpoints: readonly PathCheckpoint[]): boolean {
  for (const checkpoint of checkpoints) {
    let st;
    try {
      st = lstatSync(checkpoint.path);
    } catch {
      return false;
    }
    if (
      st.dev !== checkpoint.dev
      || st.ino !== checkpoint.ino
      || st.mode !== checkpoint.mode
      || st.size !== checkpoint.size
      || st.mtimeMs !== checkpoint.mtimeMs
      || st.ctimeMs !== checkpoint.ctimeMs
    ) {
      return false;
    }
  }
  return true;
}

export interface RealpathCacheOptions {
  /** Hard upper bound (ms) for any memoized entry (default 30 000ms). */
  readonly ttlMs?: number;
  /** Clock override (tests). */
  readonly now?: () => number;
}

interface RealpathCacheEntry {
  readonly real: string;
  readonly checkpoints: readonly PathCheckpoint[];
  readonly expiresAt: number;
}

/**
 * Bounded, self-validating memo of `realpathSync.native()` results.
 *
 * On Windows every `realpathSync` on a junction-heavy profile path costs several ms; `listBots()`
 * alone paid it 9× per call. A plain memo is unsafe: replacing a directory with a symlink/Junction
 * after the first resolution must never let a later lookup keep using the old in-root realpath.
 * Every hit therefore re-checks the lstat fingerprint of the full ancestor chain and a TTL; on
 * mismatch the entry is evicted and the path is re-resolved with the native realpath (which
 * resolves Windows reparse points). Failed lookups are never memoized.
 */
export class RealpathCache {
  private readonly entries = new Map<string, RealpathCacheEntry>();
  private readonly capacity: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(capacity = 512, options: RealpathCacheOptions = {}) {
    const requested = Number.isFinite(capacity) ? Math.floor(capacity) : 512;
    this.capacity = Math.max(8, Math.min(4096, requested));
    const requestedTtl = Number.isFinite(options.ttlMs) ? Math.floor(options.ttlMs as number) : DEFAULT_REALPATH_CACHE_TTL_MS;
    this.ttlMs = Math.max(0, requestedTtl);
    this.now = options.now ?? (() => Date.now());
  }

  /** Same contract as `realpathSync` (throws on missing/unresolvable paths), with validated memoization. */
  resolve(absPath: string): string {
    const probe = resolve(absPath);
    const key = normalizePathForCompare(probe);
    const nowMs = this.now();
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      if (nowMs < hit.expiresAt && checkpointsUnchanged(hit.checkpoints)) {
        // Refresh recency.
        this.entries.delete(key);
        this.entries.set(key, hit);
        return hit.real;
      }
      this.entries.delete(key);
    }
    const real = realpathSync.native(probe);
    if (this.ttlMs > 0) {
      const checkpoints = buildPathCheckpoints(probe);
      if (checkpoints !== null) {
        this.entries.set(key, { real, checkpoints, expiresAt: nowMs + this.ttlMs });
        while (this.entries.size > this.capacity) {
          const oldest = this.entries.keys().next();
          if (oldest.done === true) break;
          this.entries.delete(oldest.value);
        }
      }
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

  /** Drop the entry for `absPath` and every cached descendant of it. */
  invalidate(absPath: string): void {
    const key = normalizePathForCompare(absPath);
    const prefix = key.endsWith("/") ? key : `${key}/`;
    for (const candidate of [...this.entries.keys()]) {
      if (candidate === key || candidate.startsWith(prefix)) this.entries.delete(candidate);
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
 * Rejects absolute paths, drive letters, null bytes, NTFS alternate-data-stream colons,
 * backslashes attempting escape, `..` traversal, and symlinks / NTFS junctions pointing outside `rootDir`.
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
    if (seg.includes(":")) {
      throw new PathSecurityError(
        "ADS_PATH_REJECTED",
        `NTFS alternate data stream (':') is not allowed in path: ${relPath}`,
      );
    }
  }
  const absRoot = resolve(rootDir);
  const absTarget = resolve(absRoot, normalize(segments.join(sep)));
  if (!isWithinRoot(absRoot, absTarget)) {
    throw new PathSecurityError("ROOT_ESCAPE", `Resolved path escapes root: ${relPath}`);
  }

  // Symlink / Junction escape check: native realpath of rootDir and deepest existing ancestor.
  // The cache re-validates lstat checkpoints on every hit, so a swap after a previous lookup is
  // detected immediately; an escaping result is evicted and always throws below.
  if (existsSync(absRoot)) {
    const realRoot = realpathCache ? realpathCache.resolve(absRoot) : realpathSync.native(absRoot);
    const existingAncestor = findDeepestExistingAncestor(absTarget, absRoot);
    if (existingAncestor) {
      const realAncestor = realpathCache
        ? realpathCache.resolve(existingAncestor)
        : realpathSync.native(existingAncestor);
      if (!isWithinRoot(realRoot, realAncestor)) {
        realpathCache?.invalidate(existingAncestor);
        realpathCache?.invalidate(absTarget);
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

export interface AtomicWriteOptions {
  /**
   * Optional synchronous guard run after the temp file is fully written/fsynced and immediately
   * before the rename commit. Used by VersionedFileStore to re-verify the physical location of
   * the temp file (no stale cache) and clean up on escape.
   */
  readonly verifyBeforeCommit?: (context: { readonly tmpPath: string; readonly absPath: string }) => void;
}

export interface RenameRetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (ms: number) => void;
  readonly rename?: (from: string, to: string) => void;
}

const RENAME_TRANSIENT_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepForRename(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // very old/unusual runtime: skip the short backoff
  }
}

/**
 * Bounded retry for `renameSync` on transient Windows sharing violations. Only EPERM/EBUSY/EACCES
 * are retried (linear 10ms, 20ms, … backoff); ENOENT and other errors fail immediately.
 */
export function renameSyncWithRetry(from: string, to: string, options: RenameRetryOptions = {}): void {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 6));
  const delayMs = Math.max(0, Math.floor(options.delayMs ?? 10));
  const sleep = options.sleep ?? sleepForRename;
  const renameImpl = options.rename ?? renameSync;
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameImpl(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === undefined || !RENAME_TRANSIENT_CODES.has(code)) throw error;
      if (i < attempts - 1 && delayMs > 0) sleep(delayMs * (i + 1));
    }
  }
  throw lastError;
}

export function atomicWriteFile(absPath: string, data: string | Buffer, options?: AtomicWriteOptions): AtomicWriteResult {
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
    options?.verifyBeforeCommit?.({ tmpPath, absPath });
    renameSyncWithRetry(tmpPath, absPath);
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
    // Warm the (validated) root realpath once instead of on every readText().
    if (existsSync(this.rootDir)) {
      this.realpathCache.prime(this.rootDir);
    }
  }

  resolvePath(relPath: string): string {
    return resolveSafeSubpath(this.rootDir, relPath, this.realpathCache);
  }

  /** Post-read / pre-unlink re-check: the existing path must still physically live under the root. */
  private assertPhysicalInsideRoot(absPath: string, relPath: string): void {
    try {
      const realRoot = this.realpathCache.resolve(this.rootDir);
      const realTarget = this.realpathCache.resolve(absPath);
      if (isWithinRoot(realRoot, realTarget)) return;
    } catch {
      // fall through to the security error below
    }
    this.realpathCache.invalidate(absPath);
    throw new PathSecurityError("SYMLINK_ESCAPE", `Symlink/junction escapes root directory for path: ${relPath}`);
  }

  write(relPath: string, content: string | Buffer, options?: FileWriteOptions): AtomicWriteResult {
    const absPath = this.resolvePath(relPath);
    if (options && options.expectedRawSha256 !== undefined) {
      const actualSha = existsSync(absPath) ? sha256Hex(readFileSync(absPath)) : null;
      if (actualSha !== options.expectedRawSha256) {
        throw new OptimisticLockError(relPath, options.expectedRawSha256, actualSha);
      }
    }
    return atomicWriteFile(absPath, content, {
      verifyBeforeCommit: ({ tmpPath }) => {
        let realRoot: string;
        try {
          realRoot = this.realpathCache.resolve(this.rootDir);
        } catch {
          realRoot = realpathSync.native(this.rootDir);
        }
        let realTmp: string;
        try {
          realTmp = realpathSync.native(tmpPath);
        } catch {
          this.realpathCache.invalidate(absPath);
          throw new PathSecurityError(
            "SYMLINK_ESCAPE",
            `Symlink/junction escapes root directory for path: ${relPath}`,
          );
        }
        if (!isWithinRoot(realRoot, realTmp)) {
          this.realpathCache.invalidate(this.rootDir);
          this.realpathCache.invalidate(absPath);
          throw new PathSecurityError(
            "SYMLINK_ESCAPE",
            `Symlink/junction escapes root directory for path: ${relPath}`,
          );
        }
      },
    });
  }

  readBuffer(relPath: string): Buffer | null {
    const absPath = this.resolvePath(relPath);
    if (!existsSync(absPath)) return null;
    const buf = readFileSync(absPath);
    this.assertPhysicalInsideRoot(absPath, relPath);
    return buf;
  }

  readText(relPath: string): string | null {
    const buf = this.readBuffer(relPath);
    return buf === null ? null : buf.toString("utf8");
  }

  exists(relPath: string): boolean {
    const absPath = this.resolvePath(relPath);
    if (!existsSync(absPath)) return false;
    let isFile = false;
    try {
      isFile = statSync(absPath).isFile();
    } catch {
      return false;
    }
    if (!isFile) return false;
    this.assertPhysicalInsideRoot(absPath, relPath);
    return true;
  }

  remove(relPath: string): boolean {
    const absPath = this.resolvePath(relPath);
    if (!existsSync(absPath)) return false;
    this.assertPhysicalInsideRoot(absPath, relPath);
    unlinkSync(absPath);
    return true;
  }
}
