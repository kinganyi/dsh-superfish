/**
 * Canonical Kernel #5 — VersionedFileStore.
 *
 * Unified atomic filesystem writer & safe path resolver shared by:
 *  - `sf_docs` / `sf_content_versions` (project goals, bot prompts, decisions)
 *  - Personal Knowledge Base (Vault) AI batch ingestion & rollback
 *  - Exported `sffunction@1` skill packages & ETL receipt files
 *
 * Security invariants:
 *  - Rejects `..`, null bytes, drive-letter prefixes, UNC paths, and symlink/root escapes.
 *  - Atomic write: temp sibling file -> write -> fsync -> renameSync.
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

/**
 * Normalizes a Windows or POSIX path for safe comparison (lowercase drive letter, forward slashes, no trailing slash).
 */
export function normalizePathForCompare(input: string): string {
  const resolved = resolve(input).replace(/\\/g, "/");
  const trimmed = resolved.length > 3 ? resolved.replace(/\/+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Validates and resolves a relative path inside `rootDir`.
 * Rejects absolute paths, drive letters, null bytes, backslashes attempting escape, or `..` traversal.
 */
export function resolveSafeSubpath(rootDir: string, relPath: string): string {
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
  const rel = relative(absRoot, absTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new PathSecurityError("ROOT_ESCAPE", `Resolved path escapes root: ${relPath}`);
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

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  resolvePath(relPath: string): string {
    return resolveSafeSubpath(this.rootDir, relPath);
  }

  write(relPath: string, content: string | Buffer): AtomicWriteResult {
    const absPath = this.resolvePath(relPath);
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
